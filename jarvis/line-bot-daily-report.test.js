"use strict";
// Runs the LINE bot's daily report flow against the real JARVIS server.
// Only the AI and Google Sheets are stubbed.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createServer } = require("./server");
const bot = require("../line-daily-report");

const BOT_TOKEN = "line-bot-token-".padEnd(40, "x");
const EMPLOYEE = "U" + "a".repeat(32);
const STRANGER = "U" + "b".repeat(32);
const FILLED = {
  workDate: "2026-12-31", siteName: "岡山現場", workDetails: "掘削", startTime: "08:00", endTime: "17:00",
  equipment: "バックホウ", materials: null, notes: null, breakMinutes: 60, workerCount: 3
};

async function start(t, { lineBotToken = BOT_TOKEN, append } = {}) {
  const saved = [];
  const server = createServer({
    token: "t".repeat(40), lineBotToken,
    sheetsUrl: "https://script.google.com/macros/s/test-id/exec", sheetsToken: "s".repeat(64),
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      if (body.action === "readRows") return Response.json({ ok: true, rows: [
        ["連携ID", "LINEユーザーID", "LINE表示名", "従業員ID", "氏名", "", "権限", "状態"],
        ["L1", EMPLOYEE, "テスト", "EMP900", "山田太郎", "", "一般", "有効"],
        ["L2", STRANGER, "申請中", "EMP901", "佐藤花子", "", "一般", "確認待ち"]
      ] });
      assert.equal(body.action, "appendDailyReport");
      if (append) return append(body.report);
      saved.push(body.report);
      return Response.json({ ok: true, saved: true });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  process.env.JARVIS_BASE_URL = base;
  process.env.JARVIS_LINE_BOT_TOKEN = BOT_TOKEN;
  t.mock.method(console, "error", () => {});
  t.after(async () => {
    delete process.env.JARVIS_BASE_URL;
    delete process.env.JARVIS_LINE_BOT_TOKEN;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const post = (body, token = BOT_TOKEN) => fetch(base + "/v1/line-bot/daily-report", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body)
  });
  return { saved, post };
}
const draft = (userId, fields = {}) =>
  bot.createDraft("日報 テスト", userId, async () => JSON.stringify({ ...FILLED, ...fields }));

test("a confirmed report is saved once under the linked employee's name", async (t) => {
  const { saved } = await start(t);
  const preview = await draft(EMPLOYEE);
  assert.match(preview.text, /岡山現場[\s\S]*08:00〜17:00/);
  assert.equal(saved.length, 0, "nothing is saved before confirmation");
  assert.match((await bot.handleCommand("日報を登録", EMPLOYEE)).text, /登録しました/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].employeeId, "EMP900");
  assert.equal(saved[0].employeeName, "山田太郎");
  assert.equal(saved[0].workerCount, 3);
  assert.match((await bot.handleCommand("日報を登録", EMPLOYEE)).text, /登録待ちの日報はありません/);
  assert.equal(saved.length, 1);
});

test("an employee whose link is not approved cannot save", async (t) => {
  const { saved } = await start(t);
  await draft(STRANGER);
  assert.match((await bot.handleCommand("日報を登録", STRANGER)).text, /管理者に確認/);
  assert.equal(saved.length, 0);
});

test("a failed save can be retried with the same report ID", async (t) => {
  const ids = [];
  await start(t, { append: (report) => {
    ids.push(report.reportId);
    return ids.length === 1 ? new Response("", { status: 500 }) : Response.json({ ok: true, saved: true, duplicate: true });
  } });
  await draft(EMPLOYEE);
  const failed = await bot.handleCommand("日報を登録", EMPLOYEE);
  assert.deepEqual(failed.choices, ["日報を登録", "日報をやめる"]);
  assert.match((await bot.handleCommand("日報を登録", EMPLOYEE)).text, /登録しました/);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test("missing fields are asked for, never guessed, and discard the earlier draft", async (t) => {
  const { saved } = await start(t);
  await draft(EMPLOYEE);
  const result = await draft(EMPLOYEE, { startTime: null, workDate: "2026-02-30" });
  assert.match(result.text, /作業日、開始時刻/);
  assert.match((await bot.handleCommand("日報を登録", EMPLOYEE)).text, /登録待ちの日報はありません/);
  assert.equal(saved.length, 0);
  const assumed = await draft(EMPLOYEE, { breakMinutes: null, workerCount: null });
  assert.match(assumed.text, /休憩:60分\(記載がないため仮の値\)/);
  assert.match(assumed.text, /人数:1人\(記載がないため仮の値\)/);
  assert.match((await bot.handleCommand("日報をやめる", EMPLOYEE)).text, /やめました/);
});

test("the endpoint rejects wrong tokens, bad IDs and invalid reports", async (t) => {
  const { saved, post } = await start(t);
  const body = { ...FILLED, notes: "", materials: "", lineUserId: EMPLOYEE, reportId: "DR-" + crypto.randomUUID() };
  assert.equal((await post(body, "t".repeat(40))).status, 401, "the general API token is not accepted");
  assert.equal((await post({ ...body, lineUserId: "someone" })).status, 400);
  assert.equal((await post({ ...body, reportId: "1" })).status, 400);
  assert.equal((await post({ ...body, startTime: "25:00" })).status, 400);
  assert.equal(saved.length, 0);
});

test("the endpoint stays off until its token is configured", async (t) => {
  const { post } = await start(t, { lineBotToken: "" });
  assert.equal((await post({})).status, 503);
});
