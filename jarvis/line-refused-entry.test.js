"use strict";
// What LINE says when the spreadsheet refuses an entry because its headers differ.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF } = require("./line-flow-fixture");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const bot = require("../line-finance");

const SALE = { date: null, siteName: "A邸", item: "工事", partner: "B建設", category: null, paymentMethod: null, notes: null, amountYen: 1100, taxBasis: "included", taxRate: 10 };

test("a refused sale names the cause, and can be saved once the sheet is right", async (t) => {
  const old = SALES_HEADERS.filter((name) => name !== "消費税");
  const app = await startFlow(t, bot, { "04 売上": [[...old]], "05 経費": [[...EXPENSE_HEADERS]] });
  await bot.createDraft("売上 1", ADMIN, async () => JSON.stringify(SALE));
  const { text, choices } = await app.say(ADMIN, "売上を登録");
  assert.match(text, /受け付けませんでした[\s\S]*「接続確認」/);
  assert.deepEqual(choices, ["接続確認", "売上を登録", "売上をやめる"]);
  assert.equal(app.sheets["04 売上"].rows.length, 1);

  app.runScript("addSalesTaxColumn");
  assert.match((await app.say(ADMIN, "売上を登録")).text, /売上を登録しました/);
  assert.deepEqual(app.sheets["04 売上"].rows[1].slice(6, 9), [1000, 100, 1100]);
});

test("a lost answer still asks only to try again", async (t) => {
  const app = await startFlow(t, bot, { "04 売上": [[...SALES_HEADERS]], "05 経費": [[...EXPENSE_HEADERS]] });
  await bot.createDraft("売上 1", ADMIN, async () => JSON.stringify(SALE));
  app.loseNextResponse();
  const { text, choices } = await app.say(ADMIN, "売上を登録");
  assert.match(text, /確認できませんでした。少し待ってから/);
  assert.deepEqual(choices, ["売上を登録", "売上をやめる"]);
});

test("an entry corrected in the sheet after a lost answer is not asked for again and again", async (t) => {
  const finance = (name) => async () => { await bot.createDraft(name + " 1", ADMIN, async () => JSON.stringify(SALE)); };
  const cases = [
    { form: bot, name: "売上", sheet: "04 売上", column: 6, prepare: finance("売上") },
    { form: bot, name: "経費", sheet: "05 経費", column: 7, prepare: finance("経費") },
    { form: bot, name: "経費", sheet: "15 経費申請", column: 7, user: STAFF,
      prepare: async () => { await bot.createDraft("経費 1", STAFF, async () => JSON.stringify(SALE)); } },
    { form: require("../line-budget"), name: "予算", sheet: "17 現場予算", column: 3, prepare: (app) => app.say(ADMIN, "予算 A邸 30万円") },
    { form: require("../line-tax"), name: "税務設定", sheet: "18 税務設定", column: 3, value: "簡易", prepare: (app) => app.say(ADMIN, "税務設定 決算日3月末 本則 年2回") }
  ];
  for (const { form, name, sheet, column, value = 777, user = ADMIN, prepare } of cases) {
    const app = await startFlow(t, form, { "04 売上": [[...SALES_HEADERS]], "05 経費": [[...EXPENSE_HEADERS]] });
    await prepare(app);
    app.loseNextResponse();
    assert.match((await app.say(user, name + "を登録")).text, /もう一度登録を押して/, sheet);
    app.sheets[sheet].rows[1][column] = value;
    const { text, choices } = await app.say(user, name + "を登録");
    assert.match(text, /行いませんでした[\s\S]*すでに登録されている可能性/, sheet);
    assert.ok(text.includes(`「${sheet}」`), sheet);
    assert.equal(choices, undefined, sheet);
    assert.match((await app.say(user, name + "を登録")).text, /登録待ちの.+はありません/, sheet);
    assert.equal(app.sheets[sheet].rows.length, 2, sheet);
  }
});
