"use strict";
// Tax settings, deadlines and the consumption tax estimate, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF, UNLINKED } = require("./line-flow-fixture");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const { fiscalYear } = require("./core/tax");
const bot = require("../line-tax");

const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
// A fiscal year ending on today's date in the calendar, so that today belongs to it.
const END = today.slice(5);
const spoken = `${Number(END.slice(0, 2))}月${Number(END.slice(3))}日`;
const current = fiscalYear(today, END);
const previous = fiscalYear(today, END, true);
const sale = (date, net, tax) => ["SA", date, "", "A邸", "", "工事", net, tax, net + tax, "", "", ""];
const expense = (date, net, tax) => ["EX", date, "", "A邸", "材料費", "品", "", net, tax, net + tax, "", "", "", ""];

async function start(t, sales = [], expenses = []) {
  const app = await startFlow(t, bot, { "04 売上": [[...SALES_HEADERS], ...sales], "05 経費": [[...EXPENSE_HEADERS], ...expenses] });
  const set = async (message, user = ADMIN) => { await app.say(user, message); return (await app.say(user, "税務設定を登録")).text; };
  return { ...app, set, settings: () => app.sheets["18 税務設定"]?.rows.slice(1) || [] };
}

test("settings are saved after confirmation, and the latest are used", async (t) => {
  const app = await start(t);
  assert.match((await app.say(ADMIN, "税金の期限")).text, /先に、決算日と納め方を登録/);
  assert.match((await app.say(ADMIN, "税務設定 決算日5月15日 本則課税 源泉年2回")).text, /決算日:5月15日\n消費税:本則課税\n源泉所得税:年2回/);
  assert.equal(app.settings().length, 0);
  assert.match((await app.say(ADMIN, "税務設定を登録")).text, /登録しました/);
  assert.equal(app.settings()[0][2], "05-15", "not turned into a date");
  assert.match((await app.say(ADMIN, "税金の期限")).text, /05-16〜\d{4}-05-15[\s\S]*決算日:5月15日[\s\S]*決算日が月末ではない[\s\S]*他の報酬の分は、支払った翌月10日[\s\S]*税理士か税務署に確認/);
  await app.set("税務設定 決算日2月末 簡易 毎月");
  assert.doesNotMatch((await app.say(ADMIN, "申告期限")).text, /月末ではない/);
  assert.match((await app.say(ADMIN, "申告期限")).text, /決算日:2月末日\n消費税:簡易課税\n源泉所得税:毎月/);
  assert.match((await app.say(ADMIN, "消費税の試算")).text, /対応していません/);
  assert.equal(app.settings().length, 2);
});

test("the estimate covers the fiscal year by day and gives a range", async (t) => {
  const app = await start(t,
    [sale(current.start, 1000000, 100000), sale(previous.end, 500000, 50000), sale(today, 100, 0)],
    [expense(current.start, 300000, 30000), expense(previous.end, 700000, 70000), expense("不明", 1, 0)]);
  await app.set(`税務設定 決算日${spoken} 本則課税 源泉年2回`);
  const { text } = await app.say(ADMIN, "消費税の試算");
  assert.match(text, /売上の消費税:100,000円\n経費の消費税:30,000円[\s\S]*全部ある場合:70,000円\n・1件もない場合:最大100,000円/);
  assert.match(text, /入っていない行:1件[\s\S]*消費税0円の売上:1件/);
  assert.match(text, /確定した税額や申告書ではありません/);
  assert.match((await app.say(ADMIN, "前期の消費税の試算")).text, /前期の[\s\S]*全部ある場合:-20,000円\n[\s\S]*還付/);
});

test("only administrators can use it, also in the Apps Script", async (t) => {
  const app = await start(t);
  for (const user of [STAFF, UNLINKED]) {
    assert.match(await app.set("税務設定 決算日3月末 本則 年2回", user), /管理者だけ/);
    for (const message of ["税金の期限", "消費税の試算"]) assert.match((await app.say(user, message)).text, /管理者だけ/);
  }
  assert.equal(app.callScript({ action: "saveTaxSettings", row: ["TX-1", "", "03-31", "本則", "年2回", STAFF] }).ok, false);
  assert.equal(app.settings().length, 0);
});

test("unclear settings are refused, and a broken row is not skipped silently", async (t) => {
  const app = await start(t);
  assert.match((await app.say(ADMIN, "税務設定 決算日2月30日 本則")).text, /分かりませんでした:決算日、源泉所得税/);
  assert.match((await app.say(ADMIN, "税務設定を登録")).text, /登録待ちの税務設定はありません/);
  await app.set("税務設定 決算日3月末 本則 年2回");
  app.sheets["18 税務設定"].rows.push(["TX-9", "", "3月", "本則", "年2回", ""]);
  assert.match((await app.say(ADMIN, "税金の期限")).text, /確認できませんでした/);
});

test("a lost response can be retried, and ordinary questions are left to the AI chat", async (t) => {
  const app = await start(t);
  await app.say(ADMIN, "税務設定 決算日3月末 本則 年2回");
  app.loseNextResponse();
  assert.match((await app.say(ADMIN, "税務設定を登録")).text, /確認できませんでした/);
  assert.match((await app.say(ADMIN, "税務設定を登録")).text, /登録しました/);
  assert.equal(app.settings().length, 1);
  const source = { type: "user", userId: ADMIN };
  for (const message of ["消費税って何?", "税務署はどこ?", "申告期限を過ぎたら?"]) assert.equal(bot.handles(message, source), false, message);
});

test("the closing day is not taken from the start of a period", async (t) => {
  const app = await start(t);
  for (const text of ["決算日 期間4月1日から3月31日 本則 年2回", "4月1日〜3月31日 決算日3月31日 本則 年2回", "3月31日決算 4月1日から 本則 年二回"]) {
    assert.match((await app.say(ADMIN, "税務設定 " + text)).text, /決算日:3月31日\n[\s\S]*源泉所得税:年2回/, text);
  }
  assert.match((await app.say(ADMIN, "税務設定 4月1日と3月31日 本則 年2回")).text, /分かりませんでした:決算日/);
  assert.match((await app.say(ADMIN, "税務設定 決算日2月28日 本則 年2回")).text, /月末の場合は「2月末」/);
  assert.doesNotMatch((await app.say(ADMIN, "税務設定 決算日2月末 本則 年2回")).text, /月末の場合は/);
});
