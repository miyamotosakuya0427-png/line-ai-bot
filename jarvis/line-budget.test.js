"use strict";
// Site budgets, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF, UNLINKED } = require("./line-flow-fixture");
const { DAILY_REPORT_HEADERS, EMPLOYEE_HEADERS } = require("./core/company-reader");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const bot = require("../line-budget");

let number = 0;
const expense = (date, site, net, id = "") => ["EX-" + ++number, date, id, site, "材料費", "品", "", net, 0, net, "", "", "", ""];
async function start(t, expenses = []) {
  const app = await startFlow(t, bot, {
    "04 売上": [[...SALES_HEADERS]], "05 経費": [[...EXPENSE_HEADERS], ...expenses],
    "03 日報": [[...DAILY_REPORT_HEADERS], ["DR-1", "", "2025-12-01", "E1", "社員B", "Ａ邸", "作業", "08:00", "17:00", 60, 1, "", "", ""]],
    "01 従業員": [[...EMPLOYEE_HEADERS], ["E1", "社員B", "", "", "", "20000", "", "", "", "有効", ""]]
  });
  const set = async (message, user = ADMIN) => { await app.say(user, message); return (await app.say(user, "予算を登録")).text; };
  return { ...app, set, budgets: () => app.sheets["17 現場予算"]?.rows.slice(1) || [] };
}

test("a budget is compared with all expenses and labour of the site", async (t) => {
  const app = await start(t, [expense("2025-01-05", "A邸", 230000, "P1"), expense("2026-12-01", "A邸", 5000), expense("2026-12-01", "B邸", 100001)]);
  assert.match((await app.say(ADMIN, "予算一覧")).text, /登録済みの予算はありません/);
  assert.match((await app.say(ADMIN, "予算 A邸 30万円")).text, /現場名:A邸\n予算\(税抜\):300,000円/);
  assert.equal(app.budgets().length, 0, "nothing is saved before confirmation");
  assert.match((await app.say(ADMIN, "予算を登録")).text, /登録しました/);
  await app.set("予算 B邸 100,000円");
  await app.set("予算 C邸 新築 1万円");
  const { text } = await app.say(ADMIN, "予算一覧");
  assert.match(text, /3件、うち超過1件/);
  assert.match(text, /・B邸 ⚠予算超過\n 予算100,000円のうち100,001円\(100%\)[\s\S]* 1円の超過\n\n・A邸（P1） ⚠残りわずか\n 予算300,000円のうち255,000円\(85%\)\n 経費235,000円 \+ 人件費20,000円\n 残り45,000円\n\n・C邸 新築\n/);
});

test("the latest amount is in force, the history is kept, and a budget can be removed", async (t) => {
  const app = await start(t);
  await app.set("予算 A邸 30万円");
  await app.set("予算 Ａ邸 50万円");
  assert.match((await app.say(ADMIN, "予算一覧")).text, /1件\n[\s\S]*予算500,000円/);
  assert.match(await app.set("予算 A邸 なし"), /取り消しました/);
  assert.match((await app.say(ADMIN, "予算一覧")).text, /登録済みの予算はありません/);
  assert.equal(app.budgets().length, 3);
});

test("only administrators can use budgets, also in the Apps Script", async (t) => {
  const app = await start(t);
  for (const user of [STAFF, UNLINKED]) {
    assert.match(await app.set("予算 A邸 30万円", user), /管理者だけ/);
    assert.match((await app.say(user, "予算一覧")).text, /管理者だけ/);
  }
  assert.equal(app.callScript({ action: "appendBudget", row: ["BU-1", "", "A邸", 1, STAFF] }).ok, false);
  assert.equal(app.budgets().length, 0);
});

test("a lost response can be retried without saving twice", async (t) => {
  const app = await start(t);
  await app.say(ADMIN, "予算 A邸 30万円");
  app.loseNextResponse();
  assert.match((await app.say(ADMIN, "予算を登録")).text, /確認できませんでした/);
  assert.match((await app.say(ADMIN, "予算を登録")).text, /登録しました/);
  assert.equal(app.budgets().length, 1);
  assert.match((await app.say(ADMIN, "予算を登録")).text, /登録待ちの予算はありません/);
});

test("ordinary questions are left to the AI chat", async (t) => {
  await start(t);
  const source = { type: "user", userId: ADMIN };
  for (const message of ["予算の立て方を教えて", "予算 どう決める?", "予算内で済ませるには"]) assert.equal(bot.handles(message, source), false, message);
  for (const message of ["予算", "予算 A邸 300万円", "予算一覧 2ページ"]) assert.equal(bot.handles(message, source), true, message);
});

test("a site name shared by several site IDs is pointed out, because its costs cannot be matched", async (t) => {
  const app = await start(t, [expense("2026-12-01", "A邸", 900000, "P1"), expense("2026-12-01", "A邸", 900000, "P2")]);
  await app.set("予算 A邸 100万円");
  await app.set("予算 B邸 100万円");
  const { text } = await app.say(ADMIN, "予算一覧");
  assert.match(text, /2件、算定保留1件/);
  assert.match(text, /・Ａ邸 ⚠算定保留\n[^・]*計算できません\n ⚠ 同じ名前の現場IDが複数あり/);
  assert.doesNotMatch(text.match(/・Ａ邸[^・]*/)[0], /残り\d|%/);
  await app.set("予算 A邸 1万円");
  assert.match((await app.say(ADMIN, "予算一覧")).text, /うち超過1件\n[\s\S]*・Ａ邸 ⚠予算超過\n[^・]*分かっている分だけで10,000円の超過/);
  assert.equal(text.match(/現場IDが複数/g).length, 1);
});

test("an expense entered twice does not use up the budget, and is pointed out", async (t) => {
  const twice = expense("2026-12-01", "A邸", 70000);
  const app = await start(t, [twice, [...twice], expense("2026-12-02", "A邸", 10000)]);
  await app.set("予算 A邸 10万円");
  await app.set("予算 B邸 10万円");
  const { text } = await app.say(ADMIN, "予算一覧");
  assert.match(text, /2件、算定保留1件\n[\s\S]*入れていない経費:2件 140,000円/);
  assert.match(text, /・A邸 ⚠算定保留\n 予算100,000円\n 分かっている分:経費10,000円 \+ 人件費20,000円\n 残りと割合は計算できません\n ⚠ 保留の経費2件 140,000円が入っていません/);
  assert.match(text, /・B邸\n[^・]*残り100,000円/, "other sites are not affected");
  await app.set("予算 A邸 2万円");
  assert.match((await app.say(ADMIN, "予算一覧")).text, /うち超過1件\n[\s\S]*・A邸 ⚠予算超過\n[^・]*分かっている分だけで10,000円の超過\n ⚠ 保留の経費2件/);
});

test("a held refund leaves it open whether the budget is used up", async (t) => {
  const refund = expense("2026-12-02", "A邸", -30000);
  const app = await start(t, [expense("2026-12-01", "A邸", 90000), refund, [...refund]]);
  await app.set("予算 A邸 10万円");
  const { text } = await app.say(ADMIN, "予算一覧");
  assert.match(text, /1件、算定保留1件\n[\s\S]*・A邸 ⚠算定保留\n[^・]*計算できません\n ⚠ 保留の経費2件 -60,000円/);
  await app.set("予算 A邸 1万円");
  assert.match((await app.say(ADMIN, "予算一覧")).text, /うち超過1件\n[\s\S]*・A邸 ⚠予算超過/, "over in any case");
});
