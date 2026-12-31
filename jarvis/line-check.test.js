"use strict";
// The connection check, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF, UNLINKED } = require("./line-flow-fixture");
const { EMPLOYEE_HEADERS, DAILY_REPORT_HEADERS } = require("./core/company-reader");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const bot = require("../line-check");

const sale = (date) => ["SA", date, "", "秘密邸", "", "工事", 100, 10, 110, "", "", ""];
const start = (t, sheets = {}) => startFlow(t, bot, {
  "01 従業員": [[...EMPLOYEE_HEADERS]], "03 日報": [[...DAILY_REPORT_HEADERS]], "04 売上": [[...SALES_HEADERS]], "05 経費": [[...EXPENSE_HEADERS]], ...sheets
});

test("an administrator sees the state of each sheet, never its contents", async (t) => {
  const swapped = [...EXPENSE_HEADERS];
  [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  const app = await start(t, { "04 売上": [[...SALES_HEADERS], sale("2026/12/1"), sale("12月2日"), sale("12/3/2026")], "05 経費": [swapped] });
  delete app.sheets["01 従業員"];
  const { text } = await app.say(ADMIN, "接続確認");
  assert.match(text, /すべてつながっています[\s\S]*連携:管理者/);
  assert.match(text, /❌ 01 従業員:シートがありません\n✅ 03 日報:0件\n⚠ 04 売上:3件のうち2件の日付を読めず/);
  assert.match(text, /❌ 05 経費:2列目の見出しが「日付」ではありません\n○ 09 請求:まだありません/);
  assert.doesNotMatch(text, /秘密/);
  assert.deepEqual(Object.values(app.sheets).flatMap((sheet) => sheet.writes), [], "nothing is written");
});

test("staff and people who are not linked learn only about their own link", async (t) => {
  const app = await start(t);
  assert.match((await app.say(STAFF, "連携確認")).text, /連携:スタッフ/);
  assert.match((await app.say(UNLINKED, "接続テスト")).text, /まだ従業員と連携されていません/);
  for (const user of [STAFF, UNLINKED]) assert.doesNotMatch((await app.say(user, "接続確認")).text, /売上|件/);
});

test("each kind of failure names what to look at", async (t) => {
  const app = await start(t);
  const ask = async () => (await app.say(ADMIN, "接続確認")).text;
  const { JARVIS_BASE_URL: url, JARVIS_LINE_BOT_TOKEN: token } = process.env;
  process.env.JARVIS_LINE_BOT_TOKEN = "wrong";
  assert.match(await ask(), /断られました。[\s\S]*古い版[\s\S]*JARVIS_LINE_BOT_TOKEN/);
  process.env.JARVIS_LINE_BOT_TOKEN = token;
  process.env.JARVIS_BASE_URL = "http://127.0.0.1:1";
  assert.match(await ask(), /返事がありません/);
  process.env.JARVIS_BASE_URL = url;
  delete app.sheets["13 LINE連携"];
  assert.match(await ask(), /処理に失敗しました\(番号\d{3}\)/);
  delete process.env.JARVIS_BASE_URL;
  assert.match(await ask(), /まだつながっていません[\s\S]*JARVIS_BASE_URL/);
  assert.equal(bot.handles("接続確認の方法を教えて", { type: "user", userId: ADMIN }), false);
  assert.equal(bot.handles("接続確認", { type: "group", userId: ADMIN }), false);
});

test("a JARVIS server without this feature is reported as possibly old", async (t) => {
  const app = await start(t);
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  // An unknown path with the bot's token: this is what an older server answers here.
  globalThis.fetch = (url, options) => realFetch(String(url).replace("/check", "/not-there"), options);
  assert.match((await app.say(ADMIN, "接続確認")).text, /古い版のまま → 最新のmain/);
});
