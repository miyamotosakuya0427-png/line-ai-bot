"use strict";
// Runs the expense request and approval flow through the real bot module, the
// real JARVIS server and the real Apps Script code, over in-memory sheets.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createServer } = require("./server");
const { EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const bot = require("../line-finance");

const TOKEN = "line-bot-token-".padEnd(40, "x");
const id = (letter) => "U" + letter.repeat(32);
const [ADMIN, STAFF, OTHER, UNLINKED] = ["a", "b", "c", "d"].map(id);
const EXPENSE = {
  date: "2026-12-30", siteName: "A邸", item: "ガソリン", partner: "=石油", category: null, paymentMethod: null,
  notes: null, amountYen: 6800, taxBasis: "included", taxRate: 10
};

function makeSheet(rows) {
  // Like Sheets, a leading apostrophe marks text and is not part of the value.
  const store = (value) => typeof value === "string" ? value.replace(/^'/, "") : value;
  return {
    rows,
    writes: [],
    getLastRow: () => rows.length,
    getLastColumn: () => Math.max(...rows.map((row) => row.length)),
    getDataRange: () => ({ getValues: () => rows.map((row) => [...row]) }),
    getRange(row, column, height = 1, width = 1) {
      return {
        getDisplayValues: () => Array.from({ length: height }, (_, r) =>
          Array.from({ length: width }, (_, c) => String(rows[row - 1 + r]?.[column - 1 + c] ?? ""))),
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

async function start(t) {
  const sheets = {
    "13 LINE連携": makeSheet([
      ["連携ID", "LINEユーザーID", "LINE表示名", "従業員ID", "氏名", "", "権限", "状態"],
      ["L1", ADMIN, "", "EMP900", "管理者A", "", "管理者", "有効"],
      ["L2", STAFF, "", "EMP901", "社員B", "", "一般", "有効"],
      ["L3", OTHER, "", "EMP902", "社員C", "", "一般", "有効"]
    ]),
    "05 経費": makeSheet([[...EXPENSE_HEADERS]])
  };
  const ss = {
    getSheetByName: (name) => sheets[name] || null,
    insertSheet: (name) => (sheets[name] = makeSheet([]))
  };
  const script = {
    console,
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (name) => ({ JARVIS_SHEETS_TOKEN: "s".repeat(64), SPREADSHEET_ID: "sheet" })[name] || null
    }) },
    SpreadsheetApp: { openById: () => ss },
    ContentService: { MimeType: {}, createTextOutput: (content) => ({ content, setMimeType() { return this; } }) }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../apps-script/Code.gs"), "utf8"), script);
  let failNext = false;
  const server = createServer({
    token: "t".repeat(40), lineBotToken: TOKEN,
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
  return {
    sheets, say,
    loseNextResponse: () => { failNext = true; },
    expenses: () => sheets["05 経費"].rows.slice(1),
    requests: () => sheets["15 経費申請"]?.rows.slice(1) || [],
    submit: async (user, fields = {}) => {
      await bot.createDraft("経費 1", user, async () => JSON.stringify({ ...EXPENSE, ...fields }));
      return say(user, "経費を登録");
    }
  };
}

test("a staff expense reaches the expense sheet only after an administrator approves it", async (t) => {
  const app = await start(t);
  assert.match((await app.submit(STAFF)).text, /申請しました。管理者の承認待ち/);
  assert.equal(app.expenses().length, 0);
  assert.match((await app.say(STAFF, "経費状況")).text, /ガソリン[\s\S]*状態:確認待ち/);

  const list = await app.say(ADMIN, "経費承認");
  assert.match(list.text, /承認待ちの経費:1件[\s\S]*税込6800[\s\S]*申請者:社員B/);
  assert.deepEqual(list.choices.map((choice) => choice.label), ["1を承認", "1を却下"]);
  assert.match((await app.say(ADMIN, list.choices[0].text)).text, /承認しました/);

  assert.equal(app.expenses().length, 1);
  assert.equal(app.expenses()[0].length, EXPENSE_HEADERS.length);
  assert.equal(app.expenses()[0][9], 6800);
  assert.equal(app.sheets["05 経費"].writes[0][0][6], "'=石油", "copied text must not become a formula");
  assert.match((await app.say(STAFF, "経費状況")).text, /状態:承認済み/);
  assert.match((await app.say(ADMIN, list.choices[1].text)).text, /すでに処理済みです\(承認済み\)/);
  assert.match((await app.say(ADMIN, "経費承認")).text, /承認待ちの経費はありません/);
  const audit = app.sheets["14 管理者操作履歴"].rows;
  assert.deepEqual(audit.slice(1).map((row) => [row[1], row[2], row[7]]), [[ADMIN, "経費承認", "開始"], [ADMIN, "経費承認", "成功"]]);
});

test("a rejected expense never reaches the expense sheet", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const list = await app.say(ADMIN, "経費承認");
  assert.match((await app.say(ADMIN, list.choices[1].text)).text, /却下しました/);
  assert.match((await app.say(ADMIN, list.choices[0].text)).text, /すでに処理済みです\(却下\)/);
  assert.equal(app.expenses().length, 0);
});

test("staff cannot approve, and see only their own requests", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const recordId = app.requests()[0][0];
  assert.match((await app.say(STAFF, "経費承認")).text, /管理者だけ/);
  assert.match((await app.say(STAFF, "経費承認 " + recordId)).text, /管理者だけ/);
  assert.equal(app.requests()[0][17], "確認待ち");
  assert.match((await app.say(OTHER, "経費状況")).text, /経費の申請はありません/);
  assert.match((await app.submit(UNLINKED)).text, /連携が必要/);
  assert.equal(app.requests().length, 1);
  assert.equal(app.expenses().length, 0);
});

test("lost responses can be retried without duplicate requests or expenses", async (t) => {
  const app = await start(t);
  app.loseNextResponse();
  assert.match((await app.submit(STAFF)).text, /確認できませんでした/);
  assert.match((await app.say(STAFF, "経費を登録")).text, /申請しました/);
  assert.equal(app.requests().length, 1);
  const approve = (await app.say(ADMIN, "経費承認")).choices[0].text;
  app.loseNextResponse();
  assert.match((await app.say(ADMIN, approve)).text, /確認できませんでした/);
  assert.match((await app.say(ADMIN, approve)).text, /すでに処理済みです\(承認済み\)/);
  assert.equal(app.expenses().length, 1);
});

test("an approval interrupted after copying finishes without copying twice", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  app.sheets["05 経費"].rows.push(app.requests()[0].slice(0, EXPENSE_HEADERS.length));
  const list = await app.say(ADMIN, "経費承認");
  assert.match((await app.say(ADMIN, list.choices[0].text)).text, /承認しました/);
  assert.equal(app.expenses().length, 1);
});

test("administrators still save directly, long lists are cut, and unknown IDs are reported", async (t) => {
  const app = await start(t);
  assert.match((await app.submit(ADMIN)).text, /経費を登録しました/);
  assert.equal(app.expenses().length, 1);
  for (let i = 0; i < 7; i++) await app.submit(STAFF, { item: "品" + i });
  const list = await app.say(ADMIN, "経費承認");
  assert.match(list.text, /7件[\s\S]*品0[\s\S]*品4[\s\S]*ほか2件/);
  assert.equal(list.choices.length, 10);
  assert.match((await app.say(ADMIN, "経費承認 EX-" + crypto.randomUUID())).text, /見つかりません/);
});
