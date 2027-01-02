"use strict";
// Test support: runs a LINE bot module against the real JARVIS server and the
// real Apps Script code, over in-memory sheets.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createServer } = require("./server");

const OWNER_TOKEN = "o".repeat(40);
const TOKEN = "line-bot-token-".padEnd(40, "x");
const id = (letter) => "U" + letter.repeat(32);
const [ADMIN, STAFF, OTHER, UNLINKED] = ["a", "b", "c", "d"].map(id);

function makeSheet(rows) {
  // Like Sheets, a leading apostrophe marks text and is not part of the value.
  // Other text is converted when it looks like a number, a date or a time, and is
  // then shown in the format of the sheet instead of as it was sent.
  const store = (value) => {
    // A Date is shown in the format of the spreadsheet's locale, whatever that is.
    if (Object.prototype.toString.call(value) === "[object Date]") return value.toLocaleDateString("en-US", { timeZone: "Asia/Tokyo" });
    if (typeof value !== "string") return value;
    if (value.startsWith("'")) return value.slice(1);
    if (/^\d+$/.test(value)) return Number(value);
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value.replaceAll("-", "/");
    if (/^\d{2}:\d{2}$/.test(value)) return Number(value.slice(0, 2)) + value.slice(2) + ":00";
    return /^\d{1,2}[-/]\d{1,2}$/.test(value) ? "2026-" + value.split(/[-/]/).map((part) => part.padStart(2, "0")).join("-") : value;
  };
  // What a script reads from a converted cell is a Date, not text.
  const read = (value) => {
    if (/^\d{4}\/\d{2}\/\d{2}$/.test(value)) return new Date(value.replaceAll("/", "-") + "T00:00:00+09:00");
    if (/^\d{1,2}:\d{2}:00$/.test(value)) return new Date("1899-12-30T" + value.padStart(8, "0") + "+09:00");
    return value;
  };
  // A cell with a function works like a formula: it is calculated each time it is read.
  const calc = (value) => typeof value === "function" ? value() : value;
  let maxRows = Math.max(1000, rows.length);
  return {
    rows,
    writes: [],
    formulas: {}, // "row,column" to a formula; its shown value stays in rows
    getLastRow: () => rows.length,
    getLastColumn: () => Math.max(...rows.map((row) => row.length)),
    getDataRange: () => ({
      getValues: () => rows.map((row) => row.map(read)),
      getDisplayValues: () => rows.map((row) => row.map((value) => String(calc(value) ?? "")))
    }),
    getMaxRows: () => maxRows,
    insertRowsAfter: (row, count) => { maxRows += count; },
    insertColumnAfter: (column) => { for (const row of rows) row.splice(column, 0, ""); },
    copyTo: (ss) => ({ setName: (name) => ss.insertSheet(name).rows.push(...rows.map((row) => row.slice())) }),
    deleteRow: (row) => { rows.splice(row - 1, 1); maxRows--; },
    getRange(row, column, height = 1, width = 1) {
      if (row + height - 1 > maxRows) throw new Error("The coordinates of the range are outside the dimensions of the sheet.");
      return {
        getDisplayValues: () => Array.from({ length: height }, (_, r) =>
          Array.from({ length: width }, (_, c) => String(calc(rows[row - 1 + r]?.[column - 1 + c]) ?? ""))),
        getFormulas: () => Array.from({ length: height }, (_, r) =>
          Array.from({ length: width }, (_, c) => this.formulas[`${row + r},${column + c}`] || "")),
        setValue: (value) => { rows[row - 1][column - 1] = store(value); },
        setValues: (values) => {
          this.writes.push(values);
          values.forEach((cells, r) => {
            rows[row - 1 + r] ??= [];
            cells.forEach((value, c) => { rows[row - 1 + r][column - 1 + c] = store(value); });
          });
        }
      };
    }
  };
}

async function startFlow(t, bot, extraSheets = {}) {
  const sheets = {
    "13 LINE連携": makeSheet([
      ["連携ID", "LINEユーザーID", "LINE表示名", "従業員ID", "氏名", "", "権限", "状態"],
      ["L1", ADMIN, "", "EMP900", "管理者A", "", "管理者", "有効"],
      ["L2", STAFF, "", "EMP901", "社員B", "", "一般", "有効"],
      ["L3", OTHER, "", "EMP902", "社員C", "", "一般", "有効"]
    ]),
    ...Object.fromEntries(Object.entries(extraSheets).map(([name, rows]) => [name, makeSheet(rows)]))
  };
  const ss = {
    getSheetByName: (name) => sheets[name] || null,
    getSheets: () => Object.entries(sheets).map(([name, sheet]) => Object.assign(sheet, { getName: () => name })),
    getSpreadsheetTimeZone: () => "Asia/Tokyo",
    insertSheet: (name) => (sheets[name] = makeSheet([]))
  };
  const script = {
    console,
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (name) => ({ JARVIS_SHEETS_TOKEN: "s".repeat(64), SPREADSHEET_ID: "sheet" })[name] || null
    }) },
    Logger: { log() {} },
    Utilities: { formatDate: (date, timeZone, format) => format === "HH:mm"
      ? date.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }) : new Intl.DateTimeFormat("sv-SE", { timeZone }).format(date) },
    SpreadsheetApp: { openById: () => ss, flush() {} },
    ContentService: { MimeType: {}, createTextOutput: (content) => ({ content, setMimeType() { return this; } }) }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../apps-script/Code.gs"), "utf8"), script);
  let failNext = false;
  const server = createServer({
    token: "t".repeat(40), ownerToken: OWNER_TOKEN, lineBotToken: TOKEN,
    sheetsUrl: "https://script.google.com/macros/s/test-id/exec", sheetsToken: "s".repeat(64),
    fetchImpl: async (url, options) => {
      const { content } = script.doPost({ postData: { contents: options.body } });
      if (failNext && !options.body.includes('"readRows"')) {
        failNext = false;
        return new Response("", { status: 500 });
      }
      return new Response(content);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.JARVIS_BASE_URL = "http://127.0.0.1:" + server.address().port;
  process.env.JARVIS_LINE_BOT_TOKEN = TOKEN;
  t.mock.method(console, "error", () => {});
  t.after(async () => {
    delete process.env.JARVIS_BASE_URL;
    delete process.env.JARVIS_LINE_BOT_TOKEN;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const say = async (user, message) => {
    assert.equal(bot.handles(message, { type: "user", userId: user }), true, message);
    return bot.handleCommand(message, user);
  };
  // Calls the Apps Script directly, without the checks in JARVIS.
  const callScript = (fields) => JSON.parse(script.doPost({
    postData: { contents: JSON.stringify({ token: "s".repeat(64), ...fields }) }
  }).content);
  // Runs a function by hand, as in the Apps Script editor.
  const runScript = (name) => script[name]();
  return { sheets, say, callScript, runScript, loseNextResponse: () => { failNext = true; } };
}

module.exports = { startFlow, OWNER_TOKEN, ADMIN, STAFF, OTHER, UNLINKED };
