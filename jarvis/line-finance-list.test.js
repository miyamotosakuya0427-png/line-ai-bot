"use strict";
// Lists of saved sales and expenses, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF, UNLINKED } = require("./line-flow-fixture");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const bot = require("../line-finance-list");

const NOW = Date.parse("2026-12-31T03:00:00Z");
const sale = (id, date, net, tax = net / 10, gross = net + tax) => [id, date, "", "A邸", "得意先", "外壁工事", net, tax, gross, "", "", ""];
const expense = (id, date, net, tax = net / 10, gross = net + tax) => [id, date, "", "B邸", "材料費", "配管", "支払先", net, tax, gross, "", "", "秘密の備考", ""];

async function start(t, { sales = [], expenses = [], salesHeaders = SALES_HEADERS } = {}) {
  const flow = await startFlow(t, bot, { "04 売上": [[...salesHeaders], ...sales], "05 経費": [[...EXPENSE_HEADERS], ...expenses] });
  return { ...flow, ask: (message, user = ADMIN) => bot.handleCommand(message, user, NOW) };
}

test("a month's entries are listed newest first, with only the good ones in the total", async (t) => {
  const { ask, sheets } = await start(t, { expenses: [
    expense("EX-1", "2026-12-01", 1000), expense("EX-2", "2026-12-20", 2000), expense("EX-3", "2026-12-05", 500, 50, 999), expense("EX-4", "2026-11-30", 70)
  ] });
  const before = JSON.stringify(sheets["05 経費"].rows);
  const { text, choices } = await ask("経費一覧");
  assert.match(text, /^2026年12月の経費\(税抜\)\n集計に入る分:2件 3,000円\n保留:1件\n\n・12\/20 2,000円\(税込2,200円\)\n B邸 \/ 配管 \/ 支払先\n\n・12\/5 500円[\s\S]*保留:税抜500円 \+ 消費税50円が、税込999円と合いません\n\n・12\/1 1,000円/);
  assert.doesNotMatch(text, /秘密|11\/30/);
  assert.ok(choices.includes("保留一覧"));
  assert.match((await ask("先月の経費一覧")).text, /1件 70円\n\n・11\/30/);
  assert.match((await ask("売上一覧")).text, /登録はありません。$/);
  assert.equal(JSON.stringify(sheets["05 経費"].rows), before, "nothing is changed");
});

test("rows that the totals leave out are shown with their place and the reason", async (t) => {
  const { ask } = await start(t, {
    sales: [sale("SA-1", "2026-12-01", 1000), Array(12).fill(""), sale("SA-1", "2025-03-04", 1000), sale("SA-2", "2026-12-01", 5000)],
    expenses: [expense("EX-1", "いつか", 100), expense("", "2026-12-01", 100), expense("", "2026-12-01", 100)]
  });
  const { text } = await ask("保留一覧");
  assert.match(text, /^集計に入れていない売上・経費:3件\n/);
  assert.match(text, /・2026\/12\/1 1,000円[^・]*場所:「04 売上」の2行目\n ⚠ IDが4行目と同じです/);
  assert.match(text, /・2025\/3\/4 [^・]*「04 売上」の4行目\n ⚠ IDが2行目と同じです/, "empty rows are counted in the row number");
  assert.match(text, /・日付不明 100円[^・]*「05 経費」の2行目\n ⚠ 日付を読めません/);
  assert.match((await ask("経費一覧")).text, /集計に入る分:2件 200円[\s\S]*「保留一覧」と送ると/, "rows without an ID still count");
});

test("a sales sheet without the tax column can be listed", async (t) => {
  const row = sale("SA-1", "2026-12-01", 1000);
  row.splice(7, 1);
  const { ask } = await start(t, { sales: [row], salesHeaders: SALES_HEADERS.filter((name) => name !== "消費税") });
  assert.match((await ask("売上一覧")).text, /1件 1,000円\n\n・12\/1 1,000円\(税込1,100円\)/);
  assert.match((await ask("保留一覧")).text, /0件\n\n直す必要のある行はありません。$/);
});

test("more than ten entries are shown in pages that keep the month", async (t) => {
  const { ask } = await start(t, { expenses: Array.from({ length: 12 }, (_, i) => expense("EX-" + i, "2026-11-01", 100)) });
  const first = await ask("11月の経費一覧");
  assert.equal(first.text.match(/・11\/1 /g).length, 10);
  assert.equal(first.choices[0].text, "2026年11月の経費一覧 2ページ");
  assert.equal(bot.handles(first.choices[0].text, { type: "user", userId: ADMIN }), true);
  const second = await ask(first.choices[0].text);
  assert.match(second.text, /12件 1,200円/);
  assert.equal(second.text.match(/・11\/1 /g).length, 2);
  assert.match((await ask("11月の経費一覧 9ページ")).text, /このページにはありません/);
  assert.equal(bot.handles("経費一覧 1000ページ", { type: "user", userId: ADMIN }), true);
});

test("only administrators can see the lists, and other messages are left alone", async (t) => {
  const { ask } = await start(t, { expenses: [expense("EX-1", "2026-12-01", 1000)] });
  for (const user of [STAFF, UNLINKED]) for (const message of ["経費一覧", "売上一覧", "保留一覧"]) assert.match((await ask(message, user)).text, /管理者だけです/);
  assert.match((await ask("13月の経費一覧")).text, /1〜12/);
  const source = { type: "user", userId: ADMIN };
  for (const message of ["経費一覧を作って", "日報一覧", "経費 一覧表 500円", "保留"]) assert.equal(bot.handles(message, source), false, message);
  assert.equal(bot.handles("経費一覧", { type: "group", userId: ADMIN }), false);
});

test("one ID repeated in very many rows stays cheap and names only the first rows", async () => {
  const { readFinancialRows } = require("./core/financial-sheet-reader");
  const count = 40000;
  const started = Date.now();
  const rows = readFinancialRows([EXPENSE_HEADERS, ...Array.from({ length: count }, () => expense("EX-1", "2026-12-01", 100))], "expense");
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual([rows[0].sameIdRows, rows[0].sameIdCount], [[3, 4, 5, 6, 7], count - 1]);
  assert.deepEqual(rows.at(-1).sameIdRows, [2, 3, 4, 5, 6]);
});
