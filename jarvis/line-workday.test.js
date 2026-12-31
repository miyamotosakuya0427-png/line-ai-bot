"use strict";
// One working day through the bot's real webhook, the real JARVIS server and the
// real Apps Script. Only the AI, LINE and the spreadsheet itself are stand-ins.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { startFlow, ADMIN, STAFF, OTHER, UNLINKED } = require("./line-flow-fixture");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const { EMPLOYEE_HEADERS } = require("./core/company-reader");
const { createServer } = require("../server");

const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
const REPORT = {
  workDate: today, siteName: "A邸", workDetails: "掘削", startTime: "08:00", endTime: "17:00",
  equipment: null, materials: null, notes: null, breakMinutes: 60, workerCount: 1
};
const UNCHANGED = Object.fromEntries(Object.keys(REPORT).map((key) => [key, null]));
const MONEY = {
  date: today, siteName: "A邸", partner: "取引先", category: null, paymentMethod: null, notes: null, taxBasis: "included", taxRate: 10
};

async function start(t) {
  const flow = await startFlow(t, null, {
    "01 従業員": [[...EMPLOYEE_HEADERS], ["EMP901", "社員B", "", "", "", "20000", "", "", "", "有効", ""]],
    "04 売上": [[...SALES_HEADERS]], "05 経費": [[...EXPENSE_HEADERS]]
  });
  const secret = "test-channel-secret";
  const env = { LINE_CHANNEL_SECRET: secret, LINE_CHANNEL_ACCESS_TOKEN: "x", OPENAI_API_KEY: "x", LINE_ALLOWED_USER_IDS: "" };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.mock.method(console, "info", () => {});
  const realFetch = globalThis.fetch;
  const replies = new Map();
  let answer = null;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith("http://127.0.0.1:")) return realFetch(url, options);
    const body = JSON.parse(options.body);
    if (String(url).startsWith("https://api.openai.com/")) {
      assert.ok(answer, "the AI is used only for new entries");
      return Response.json({ output_text: JSON.stringify(answer) });
    }
    assert.equal(url, "https://api.line.me/v2/bot/message/reply");
    const [{ text, quickReply }] = body.messages;
    replies.get(body.replyToken)({ text, choices: (quickReply?.items || []).map(({ action }) => action) });
    return Response.json({});
  };
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const post = async (event) => {
    const body = JSON.stringify({ events: [event] });
    const signature = crypto.createHmac("sha256", secret).update(body).digest("base64");
    const url = `http://127.0.0.1:${server.address().port}/webhook`;
    assert.equal((await realFetch(url, { method: "POST", headers: { "x-line-signature": signature }, body })).status, 200);
  };
  const send = async (user, text, aiAnswer = null) => {
    answer = aiAnswer;
    const event = {
      type: "message", webhookEventId: crypto.randomUUID(), replyToken: crypto.randomUUID(),
      source: { type: "user", userId: user }, message: { type: "text", text }
    };
    const reply = new Promise((resolve) => replies.set(event.replyToken, resolve));
    await post(event);
    return { ...(await reply), redeliver: () => post(event) };
  };
  const press = async (user, reply, label) => send(user, reply.choices.find((choice) => choice.label === label || choice.text === label).text);
  return { ...flow, send, press, rows: (name) => flow.sheets[name]?.rows.slice(1) || [] };
}

test("a working day from the LINE messages to the monthly figures", async (t) => {
  const { send, press, rows } = await start(t);

  // Daily reports: file, look up, correct, cancel.
  const saved = await press(STAFF, await send(STAFF, "日報 今日 A邸 掘削 8時から17時", REPORT), "日報を登録");
  assert.match(saved.text, /登録しました/);
  await saved.redeliver();
  assert.match((await send(STAFF, "日報を登録")).text, /ありません/);
  assert.equal(rows("03 日報").length, 1, "neither a redelivery nor a second press saves twice");
  await press(OTHER, await send(OTHER, "日報 B邸", { ...REPORT, siteName: "B邸" }), "日報を登録");

  const own = await send(STAFF, "日報一覧");
  assert.match(own.text, /A邸/);
  assert.doesNotMatch(own.text, /B邸/, "staff see only their own reports");
  await press(STAFF, own, "1を訂正");
  await send(STAFF, "日報訂正 終了は18時", { ...UNCHANGED, endTime: "18:00" });
  assert.match((await send(STAFF, "日報の訂正を確定")).text, /訂正しました/);
  await press(OTHER, await send(OTHER, "日報一覧"), "1を取消");
  const cancelled = await send(OTHER, "日報の取消を確定");
  assert.match(cancelled.text, /取り消しました|取消しました/);
  assert.equal(rows("03 日報").length, 1);
  assert.deepEqual(rows("16 日報変更履歴").map((row) => row[3]), ["訂正", "取消"]);

  // Money: staff ask, an administrator decides.
  const request = await send(STAFF, "経費 ガソリン 5500円", { ...MONEY, item: "ガソリン", amountYen: 5500 });
  assert.match((await press(STAFF, request, "経費を登録")).text, /承認待ち/);
  assert.equal(rows("05 経費").length, 0);
  const pending = await send(ADMIN, "経費承認");
  const approve = pending.choices.find(({ label }) => label === "1を承認").text;
  assert.doesNotMatch((await send(STAFF, approve)).text, /承認しました/);
  assert.equal(rows("05 経費").length, 0, "staff cannot approve, even with the exact message");
  assert.match((await send(ADMIN, approve)).text, /承認しました/);
  await send(ADMIN, approve);
  assert.equal(rows("05 経費").length, 1);

  const staffSale = await send(STAFF, "売上 A邸 11万円", { ...MONEY, item: "工事", amountYen: 110000 });
  if (staffSale.choices.length) await press(STAFF, staffSale, "売上を登録");
  assert.equal(rows("04 売上").length, 0, "staff cannot save sales");
  await press(ADMIN, await send(ADMIN, "売上 A邸 11万円", { ...MONEY, item: "工事", amountYen: 110000 }), "売上を登録");
  assert.equal(rows("04 売上").length, 1);

  // Figures: the company for administrators, only their own days for staff.
  assert.match((await send(ADMIN, "今月の集計")).text, /100,000円[\s\S]*5,000円/);
  assert.match((await send(ADMIN, "今月の収支")).text, /75,000円/); // 100,000 - 5,000 - one day at 20,000
  assert.match((await send(ADMIN, "今月の勤怠")).text, /社員B[\s\S]*9時間/);
  const mine = await send(STAFF, "今月の集計");
  assert.doesNotMatch(mine.text, /円/);
  for (const command of ["今月の収支", "未入金", "予算一覧", "税金の期限", "経費承認", "今日の未提出"]) {
    for (const user of [STAFF, UNLINKED]) {
      const { text } = await send(user, command);
      assert.match(text, /管理者/, command);
      assert.doesNotMatch(text, /\d円/, command);
    }
  }
  const stranger = await send(UNLINKED, "日報 今日", REPORT);
  await press(UNLINKED, stranger, "日報を登録");
  assert.equal(rows("03 日報").length, 1, "someone who is not linked cannot save");
});
