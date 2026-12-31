"use strict";
// What LINE says when the spreadsheet refuses an entry because its headers differ.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN } = require("./line-flow-fixture");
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
