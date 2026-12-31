"use strict";
// The expense request and approval flow, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { startFlow, ADMIN, STAFF, OTHER, UNLINKED } = require("./line-flow-fixture");
const { EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const bot = require("../line-finance");

const EXPENSE = {
  date: "2026-12-30", siteName: "A邸", item: "ガソリン", partner: "=石油", category: null, paymentMethod: null,
  notes: null, amountYen: 6800, taxBasis: "included", taxRate: 10
};

async function start(t) {
  const flow = await startFlow(t, bot, { "05 経費": [[...EXPENSE_HEADERS]] });
  const { sheets, say } = flow;
  return {
    ...flow,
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

test("rejecting a request whose approval was cut off after the copy reports it as approved", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const { rows } = app.sheets["15 経費申請"];
  app.sheets["05 経費"].rows.push(rows[1].slice(0, 14));
  const reply = await app.say(ADMIN, `経費却下 ${rows[1][0]}`);
  assert.match(reply.text, /すでに処理済みです\(承認済み\)/);
  assert.equal(rows[1][17], "承認済み");
  assert.equal(app.sheets["05 経費"].rows.length, 2);
});

test("a request is held when the expense sheet has its ID with other contents or twice", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const request = app.requests()[0];
  const copy = (changes) => Object.assign(request.slice(0, EXPENSE_HEADERS.length), changes);
  const spaced = request[0] + " ";
  for (const rows of [[copy({ 0: spaced, 9: 9999 })], [copy({ 9: 9999 })], [copy({ 5: "別の品" })], [copy({ 1: "不明" })], [copy({}), copy({ 0: spaced })]]) {
    app.sheets["05 経費"].rows.push(...rows);
    for (const action of ["承認", "却下"]) {
      assert.match((await app.say(ADMIN, `経費${action} ${request[0]}`)).text, /処理していません[\s\S]*05 経費/);
    }
    assert.equal(app.requests()[0][17], "確認待ち");
    assert.equal(app.expenses().length, rows.length);
    app.sheets["05 経費"].rows.splice(1);
  }
  // The same expense, only with a space after its ID, was copied before: finish it.
  app.sheets["05 経費"].rows.push(copy({ 0: spaced }));
  assert.match((await app.say(ADMIN, `経費承認 ${request[0]}`)).text, /承認しました/);
  assert.equal(app.expenses().length, 1);
});

test("unreadable amounts or dates are never taken for the same expense", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const request = app.requests()[0];
  const original = [...request];
  for (const [column, inRequest, inSheet] of [[9, "不明", "未定"], [9, "不明", "不明"], [1, "不明", "未定"], [1, "不明", "不明"], [8, "x", "y"]]) {
    request.splice(0, request.length, ...original);
    request[column] = inRequest;
    app.sheets["05 経費"].rows.push(Object.assign(original.slice(0, EXPENSE_HEADERS.length), { [column]: inSheet }));
    for (const action of ["承認", "却下"]) {
      assert.match((await app.say(ADMIN, `経費${action} ${request[0]}`)).text, /処理していません/, `${column} ${inRequest} ${inSheet}`);
    }
    assert.equal(request[17], "確認待ち");
    app.sheets["05 経費"].rows.splice(1);
  }
});

test("only one row with the same contents counts as already saved, for every kind of record", async (t) => {
  const { SALES_HEADERS, INVOICE_HEADERS } = require("./core/financial-sheet-reader");
  const app = await startFlow(t, bot, {
    "04 売上": [[...SALES_HEADERS]], "05 経費": [[...EXPENSE_HEADERS]], "09 請求": [[...INVOICE_HEADERS]]
  });
  const expense = ["EX-1", "2026-12-30", "", "A邸", "経費", "ガソリン", "", 1000, 100, 1100, "", "", "", "t1"];
  const kinds = [
    ["04 売上", { action: "appendFinancialRecord", sheetName: "04 売上" }, ["SA-1", "2026-12-30", "", "A邸", "取引先", "工事", 1000, 100, 1100, "", "", "t1"], 8],
    ["05 経費", { action: "appendFinancialRecord", sheetName: "05 経費" }, expense, 9],
    ["15 経費申請", { action: "submitExpenseRequest", lineUserId: STAFF, employeeId: "EMP901", employeeName: "社員B" }, expense, 9],
    ["09 請求", { action: "appendInvoice", adminLineUserId: ADMIN }, ["IN-1", "N-1", "2026-12-30", "2027-01-31", "", "A邸", "取引先", 1000, 100, 1100, 0, 1100, "未入金", ""], 9],
    ["17 現場予算", { action: "appendBudget" }, ["BU-1", "t1", "A邸", 1000, ADMIN], 3],
    ["18 税務設定", { action: "saveTaxSettings" }, ["TX-1", "t1", "03-31", "本則", "年2回", ADMIN], 3]
  ];
  for (const [name, request, row, changed] of kinds) {
    const send = (fields) => app.callScript({ ...request, row: Object.assign([...row], fields) }).saved;
    const saved = () => app.sheets[name].rows.length - 1;
    assert.equal(send({}), true, name);
    assert.equal(send({}), true, name + " is confirmed when sent again");
    assert.equal(send({ [changed]: typeof row[changed] === "number" ? 9999 : "別" }), false, name + " with other contents");
    assert.equal(send({ 0: row[0] + " ", [changed]: typeof row[changed] === "number" ? 9999 : "別" }), false, name + " with a space");
    assert.equal(saved(), 1, name);
    app.sheets[name].rows.push([...app.sheets[name].rows[1]]);
    assert.equal(send({}), false, name + " with two rows");
    assert.equal(saved(), 2, name);
  }
});
