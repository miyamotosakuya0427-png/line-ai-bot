"use strict";
// Invoices and payments, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF, UNLINKED } = require("./line-flow-fixture");
const { INVOICE_HEADERS, PAYMENT_HEADERS, readReceivablesSheets } = require("./core/financial-sheet-reader");
const bot = require("../line-receivables");

const NOW = Date.now();
const day = (offset) => new Date(NOW + (9 + 24 * offset) * 3600 * 1000).toISOString().slice(0, 10);
const INVOICE = {
  issueDate: day(-40), dueDate: day(-10), invoiceNumber: "10-5", siteName: "A邸", partner: "B建設", notes: null,
  amountYen: 1000000, taxBasis: "excluded", taxRate: 10
};

async function start(t, extraSheets) {
  const app = await startFlow(t, bot, extraSheets);
  const draft = (user, fields = {}) => bot.createDraft("請求 1", user, async () => JSON.stringify({ ...INVOICE, ...fields }));
  return {
    ...app, draft,
    invoices: () => app.sheets["09 請求"].rows.slice(1),
    payments: () => app.sheets["10 入金"]?.rows.slice(1) || [],
    submit: async (user, fields) => { await draft(user, fields); return app.say(user, "請求を登録"); },
    choose: async (user = ADMIN, index = 0) => app.say(user, (await app.say(user, "未入金")).choices[index].text)
  };
}

test("an invoice is saved after confirmation, then paid in two parts", async (t) => {
  const app = await start(t);
  assert.match((await app.draft(ADMIN)).text, /請求金額\(税込\):1,100,000円\n税抜:1,000,000円 \/ 消費税10%:100,000円/);
  assert.equal(app.sheets["09 請求"], undefined, "nothing is saved before confirmation");
  assert.match((await app.say(ADMIN, "請求を登録")).text, /請求を登録しました/);
  assert.equal(app.invoices()[0][1], "10-5", "the number is not turned into a date");

  const list = await app.say(ADMIN, "未入金");
  assert.match(list.text, /未入金:1件 1,100,000円\nうち期限切れ:1件 1,100,000円[\s\S]*B建設 A邸 No\.10-5[\s\S]*⚠期限切れ/);
  assert.match((await app.say(ADMIN, list.choices[0].text)).text, /未入金:1,100,000円/);
  assert.match((await app.say(ADMIN, "入金 昨日 60万5,000円 振込")).text, /入金額:605,000円\n入金方法:振込\n登録後の未入金:495,000円/);
  assert.equal(app.payments().length, 0);
  assert.match((await app.say(ADMIN, "入金を登録")).text, /残りの未入金:495,000円/);
  assert.deepEqual(app.invoices()[0].slice(10, 13), [605000, 495000, "一部入金"]);

  await app.choose();
  await app.say(ADMIN, "入金 今日 全額");
  assert.match((await app.say(ADMIN, "入金を登録")).text, /入金済みになりました/);
  assert.deepEqual(app.invoices()[0].slice(10, 13), [1100000, 0, "入金済"]);
  assert.match((await app.say(ADMIN, "未入金")).text, /未入金の請求はありません/);
  const summary = readReceivablesSheets({ invoiceRows: app.sheets["09 請求"].rows, paymentRows: app.sheets["10 入金"].rows, asOfDate: day(0) });
  assert.equal(summary.paymentReconciliationDifferenceYen, 0, "the JARVIS screen agrees");
});

test("only administrators can use invoices and payments, also in the Apps Script", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  for (const user of [STAFF, UNLINKED]) {
    assert.match((await app.say(user, "未入金")).text, /管理者だけ/);
    assert.match((await app.submit(user, { invoiceNumber: "x" })).text, /管理者だけ/);
    assert.match((await app.say(user, `入金する請求 ${app.invoices()[0][0]}`)).text, /管理者だけ/);
  }
  const payment = { action: "recordPayment", paymentId: "PA-1", invoiceId: app.invoices()[0][0], date: day(0), amountYen: 1, receivedYen: 0 };
  assert.equal(app.callScript({ ...payment, adminLineUserId: STAFF }).ok, false);
  assert.equal(app.callScript({ action: "appendInvoice", adminLineUserId: STAFF, row: app.invoices()[0].map(String) }).ok, false);
  assert.equal(app.invoices().length, 1);
  assert.equal(app.payments().length, 0);
});

test("lost responses can be retried without saving twice", async (t) => {
  const app = await start(t);
  await app.draft(ADMIN);
  app.loseNextResponse();
  assert.match((await app.say(ADMIN, "請求を登録")).text, /確認できませんでした/);
  assert.match((await app.say(ADMIN, "請求を登録")).text, /登録しました/);
  assert.equal(app.invoices().length, 1);

  await app.choose();
  await app.say(ADMIN, "入金 今日 100円");
  app.loseNextResponse();
  assert.match((await app.say(ADMIN, "入金を登録")).text, /確認できませんでした/);
  assert.match((await app.say(ADMIN, "入金を登録")).text, /登録しました/);
  assert.equal(app.payments().length, 1);
  assert.equal(app.invoices()[0][10], 100);
});

test("a payment cut off before the invoice was updated is completed by sending it again", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  await app.choose();
  await app.say(ADMIN, "入金 今日 100円");
  app.loseNextResponse();
  await app.say(ADMIN, "入金を登録");
  app.invoices()[0].splice(10, 3, 0, 1100000, "未入金");
  assert.match((await app.say(ADMIN, "入金を登録")).text, /登録しました/);
  assert.equal(app.payments().length, 1);
  assert.deepEqual(app.invoices()[0].slice(10, 13), [100, 1099900, "一部入金"]);
  // Entered afresh instead, the difference between the sheets is noticed.
  app.invoices()[0].splice(10, 3, 0, 1100000, "未入金");
  await app.choose();
  await app.say(ADMIN, "入金 今日 100円");
  assert.match((await app.say(ADMIN, "入金を登録")).text, /登録しませんでした[\s\S]*入金シートの合計/);
  assert.equal(app.payments().length, 1);
});

test("two administrators' payments for one invoice do not overwrite each other", async (t) => {
  const app = await start(t);
  app.sheets["13 LINE連携"].rows[2][6] = "管理者";
  await app.submit(ADMIN);
  for (const user of [ADMIN, STAFF]) { await app.choose(user); await app.say(user, "入金 今日 全額"); }
  assert.match((await app.say(ADMIN, "入金を登録")).text, /登録しました/);
  assert.match((await app.say(STAFF, "入金を登録")).text, /登録しませんでした[\s\S]*変わりました/);
  assert.equal(app.payments().length, 1);
});

test("unclear or excessive payments are not accepted", async (t) => {
  const app = await start(t);
  assert.match((await app.say(ADMIN, "入金 今日 100円")).text, /請求を選んで/);
  await app.submit(ADMIN);
  await app.choose();
  for (const message of ["入金 100円", "入金 今日 100円 200円", "入金 2月30日 100円", "入金 今日 100ドル", "入金 今日 昨日 100円"]) {
    assert.match((await app.say(ADMIN, message)).text, /1つずつ/, message);
  }
  assert.match((await app.say(ADMIN, "入金 今日 1,100,001円")).text, /より多い/);
  assert.match((await app.say(ADMIN, "入金を登録")).text, /請求を選んで/, "an earlier amount is not kept");
  assert.equal(app.payments().length, 0);
});

test("an incomplete or repeated invoice is not saved", async (t) => {
  const app = await start(t);
  assert.match((await app.draft(ADMIN, { partner: null, dueDate: null, taxBasis: null })).text, /得意先、税込か税抜か、支払期限/);
  assert.match((await app.draft(ADMIN, { dueDate: day(-41) })).text, /発行日.*より前/);
  await app.submit(ADMIN);
  assert.match((await app.submit(ADMIN)).text, /同じ請求書番号/);
  assert.match((await app.submit(ADMIN, { invoiceNumber: null })).text, /登録しました/);
  assert.equal(app.invoices().length, 2);
});

test("existing rows are listed by due date, and unreadable ones are counted", async (t) => {
  const row = (id, due, amount, received = "", outstanding = "") => [id, "", day(-60), due, "", "", "得意先" + id, "", "", amount, received, outstanding, "", ""];
  const app = await start(t, {
    "09 請求": [[...INVOICE_HEADERS], row("I-1", "", "¥1,000"), row("I 2", day(5).replaceAll("-", "/"), 2000, 500), row("I-3", day(-1), 3000),
      row("I-4", "未定", 1), row("I-5", day(1), 9, 9, 0), ...[6, 7, 8].map((n) => row("I-" + n, day(n), 10))],
    "10 入金": [[...PAYMENT_HEADERS]]
  });
  const list = await app.say(ADMIN, "未入金");
  assert.match(list.text, /未入金:6件 5,530円\nうち期限切れ:1件 3,000円\n\n1\. 得意先I-3[\s\S]*2\. 得意先I 2\n未入金:1,500円\(請求2,000円\)/);
  assert.match(list.text, /入っていない請求:1件/);
  assert.match((await app.say(ADMIN, list.choices.at(-1).text)).text, /1\. 得意先I-1\n[\s\S]*記載なし/);
  assert.match((await app.say(ADMIN, "期限切れ")).text, /全1件/);
  await app.say(ADMIN, list.choices[1].text);
  await app.say(ADMIN, "入金 今日 1500円");
  await app.say(ADMIN, "入金を登録");
  assert.deepEqual(app.sheets["09 請求"].rows[2].slice(10, 13), [2000, 0, "入金済"]);
});

test("ordinary questions are left to the AI chat", () => {
  process.env.JARVIS_BASE_URL = "http://127.0.0.1:1";
  process.env.JARVIS_LINE_BOT_TOKEN = "x";
  const source = { type: "user", userId: ADMIN };
  for (const message of ["請求書の書き方を教えて", "請求 どうすればいい", "入金が遅い時は?", "未入金の対策"]) assert.equal(bot.handles(message, source), false, message);
  for (const message of ["請求", "請求 A 100円", "入金 今日 全額", "期限切れ", "未入金 2ページ"]) assert.equal(bot.handles(message, source), true, message);
  delete process.env.JARVIS_BASE_URL;
  delete process.env.JARVIS_LINE_BOT_TOKEN;
});

// The received amount of the first invoice becomes the total of its payments.
function totalByFormula(app) {
  app.sheets["09 請求"].formulas["2,11"] = "=SUMIF('10 入金'!C:C,A2,'10 入金'!G:G)";
  app.invoices()[0][10] = () => app.payments().filter((row) => row[2] === app.invoices()[0][0]).reduce((sum, row) => sum + Number(row[6]), 0);
}

test("formulas in the invoice sheet are not replaced by numbers", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  totalByFormula(app);
  await app.choose();
  await app.say(ADMIN, "入金 今日 100円");
  assert.match((await app.say(ADMIN, "入金を登録")).text, /登録しました/);
  assert.equal(typeof app.invoices()[0][10], "function", "the formula is still there");
  assert.deepEqual([app.invoices()[0][10](), ...app.invoices()[0].slice(11, 13)], [100, 1099900, "一部入金"]);
});

test("the invoice's received amount, balance and status are written in one step", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  await app.choose();
  await app.say(ADMIN, "入金 今日 100円");
  const before = app.sheets["09 請求"].writes.length;
  await app.say(ADMIN, "入金を登録");
  assert.equal(JSON.stringify(app.sheets["09 請求"].writes.slice(before)), JSON.stringify([[[100, 1099900, "一部入金"]]]));
});

test("a payment cut off in a sheet that totals received amounts by formula is completed by sending it again", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  totalByFormula(app);
  const [invoiceId] = app.invoices()[0];
  const payment = { action: "recordPayment", adminLineUserId: ADMIN, paymentId: "PA-1", invoiceId, date: day(0), amountYen: 100, receivedYen: 0 };
  assert.equal(app.callScript(payment).saved, true);
  // Cut off after the payment was added: only the formula has followed.
  const cutOff = () => app.invoices()[0].splice(10, 3, 100, 1100000, "未入金");
  cutOff();
  for (const change of [{ amountYen: 200 }, { date: day(-1) }, { invoiceId: "I-OTHER" }]) {
    if (change.invoiceId) app.sheets["09 請求"].rows.push([change.invoiceId, "", day(-1), day(9), "", "", "C建設", 1000, 0, 1000, 0, 1000, "未入金", ""]);
    const { saved, reason } = app.callScript({ ...payment, ...change });
    assert.deepEqual([saved, reason], [false, "conflict"]);
  }
  assert.deepEqual(app.invoices()[0].slice(10, 13), [100, 1100000, "未入金"], "a different payment repairs nothing");
  assert.deepEqual(app.invoices()[1].slice(10, 13), [0, 1000, "未入金"]);
  const again = app.callScript(payment);
  assert.deepEqual([again.duplicate, again.outstandingYen], [true, 1099900]);
  assert.deepEqual(app.invoices()[0].slice(10, 13), [100, 1099900, "一部入金"]);
  assert.equal(app.payments().length, 1);
  // When the received amount and the payment sheet disagree, nothing is guessed.
  app.invoices()[0].splice(10, 3, 300, 1100000, "未入金");
  const { saved, reason } = app.callScript(payment);
  assert.deepEqual([saved, reason], [false, "unrepaired"], "an invoice that is still wrong is not reported as done");
  assert.deepEqual(app.invoices()[0].slice(10, 13), [300, 1100000, "未入金"]);
});

test("a payment whose invoice does not follow is not reported as done, and is not to be entered again", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  app.sheets["09 請求"].formulas["2,12"] = "=broken";
  await app.choose();
  await app.say(ADMIN, "入金 今日 100円");
  const { text } = await app.say(ADMIN, "入金を登録");
  assert.match(text, /記録しましたが[\s\S]*もう一度登録せず/);
  assert.equal(app.payments().length, 1);
});

test("the balance shown after a retry is the one in the sheet, including later payments", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  const [invoiceId] = app.invoices()[0];
  await app.choose();
  await app.say(ADMIN, "入金 今日 100円");
  app.loseNextResponse();
  await app.say(ADMIN, "入金を登録");
  assert.equal(app.callScript({ action: "recordPayment", adminLineUserId: ADMIN, paymentId: "PA-2", invoiceId, date: day(0), amountYen: 900, receivedYen: 100 }).saved, true);
  assert.match((await app.say(ADMIN, "入金を登録")).text, /残りの未入金:1,099,000円/);
  assert.equal(app.payments().length, 2);
});

test("a payment is refused when its ID is repeated, its method differs, or the invoice does not add up", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  const [invoiceId] = app.invoices()[0];
  const payment = { action: "recordPayment", adminLineUserId: ADMIN, paymentId: "PA-1", invoiceId, date: day(0), amountYen: 100, receivedYen: 0, method: "振込" };
  assert.equal(app.callScript(payment).saved, true);
  assert.equal(app.callScript({ ...payment, method: "現金" }).reason, "conflict");
  app.sheets["10 入金"].rows.push([...app.payments()[0]]);
  assert.equal(app.callScript(payment).reason, "duplicatePayment");
  app.sheets["10 入金"].rows.pop();
  app.invoices()[0][11] = 5;
  assert.equal(app.callScript({ ...payment, paymentId: "PA-2", amountYen: 1, receivedYen: 100 }).reason, "unbalanced");
  assert.equal(app.payments().length, 1);
});

test("invoices with a repeated ID or a balance that does not add up are left out of the total and reported", async (t) => {
  const row = (id, amount, received, outstanding) => [id, "", day(-60), day(5), "", "", "得意先" + id, "", "", amount, received, outstanding, "", ""];
  const app = await start(t, { "09 請求": [[...INVOICE_HEADERS],
    row("I-1", 1000, 400, 600), row("I-2", 500, 0, 500), row("I-2", 500, 0, 500), row("I-3", 700, 0, 900), row("I-4", 50, 0, 50), row("I-4", "不明", 0, 1)] });
  const { text, choices } = await app.say(ADMIN, "未入金");
  assert.match(text, /未入金:1件 600円[\s\S]*金額を読めず、入っていない請求:1件[\s\S]*合計に入れていない請求:4件/);
  assert.equal(choices.length, 1);
  assert.match((await app.say(ADMIN, "入金する請求 I-3")).text, /シートの確認が必要/);
});

test("a formula that counts too much is noticed, even when the balance and status agree with it", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  const [invoiceId] = app.invoices()[0];
  const total = () => app.payments().reduce((sum, row) => sum + Number(row[6]) * 2, 0);
  Object.assign(app.sheets["09 請求"].formulas, { "2,11": "=a", "2,12": "=b", "2,13": "=c" });
  app.invoices()[0].splice(10, 3, total, () => 1100000 - total(), () => total() ? "一部入金" : "未入金");
  const payment = { action: "recordPayment", adminLineUserId: ADMIN, paymentId: "PA-1", invoiceId, date: day(0), amountYen: 100, receivedYen: 0 };
  for (const attempt of ["first", "again", "and again"]) {
    const { saved, reason } = app.callScript(payment);
    assert.deepEqual([saved, reason], [false, "unrepaired"], attempt);
  }
  assert.equal(app.payments().length, 1);
});

test("a payment sent again is confirmed when the invoice already had money without payment rows", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  const [invoiceId] = app.invoices()[0];
  app.invoices()[0].splice(10, 3, 500000, 600000, "一部入金");
  const payment = { action: "recordPayment", adminLineUserId: ADMIN, paymentId: "PA-1", invoiceId, date: day(0), amountYen: 100, receivedYen: 500000 };
  assert.equal(app.callScript(payment).outstandingYen, 599900);
  assert.equal(app.callScript({ ...payment, paymentId: "PA-2", receivedYen: 500100 }).saved, true);
  const again = app.callScript(payment);
  assert.deepEqual([again.saved, again.duplicate, again.outstandingYen], [true, true, 599800]);
});

test("the JARVIS screen holds back the same invoices as LINE and counts payments that need checking", () => {
  const row = (id, amount, received, outstanding) => [id, "", day(-60), day(5), "", "", "", "", "", amount, received, outstanding, "", ""];
  const paid = (id, invoice, amount) => [id, day(0), invoice, "", "", "", amount, "", "", ""];
  const screen = readReceivablesSheets({
    invoiceRows: [INVOICE_HEADERS, row("I-1", 1000, 400, 600), row("I-2", 500, 0, 500), row("I-2", 500, 0, 500), row("I-3", 700, 0, 900), row("I-5", 100, 200, "")],
    paymentRows: [PAYMENT_HEADERS, paid("P-1", "I-1", 400), paid("P-2", "I-3", 50), paid("P-2", "I-9", 5), paid("", "I-3", 1)], asOfDate: day(0)
  });
  assert.deepEqual([screen.invoiceCount, screen.outstandingYen, screen.heldInvoiceCount, screen.paymentReconciliationDifferenceYen], [1, 600, 4, 5]);
  assert.deepEqual([screen.duplicatePaymentIdCount, screen.orphanPaymentCount, screen.blankPaymentIdCount], [1, 1, 1]);
  assert.match(screen.note, /4件は、合計に入れていません/);
});

test("a payment sent again with another starting amount, or followed by a doubtful one, is never confirmed", async (t) => {
  const app = await start(t);
  await app.submit(ADMIN);
  const [invoiceId] = app.invoices()[0];
  const payment = { action: "recordPayment", adminLineUserId: ADMIN, paymentId: "PA-1", invoiceId, date: day(0), amountYen: 100, receivedYen: 0 };
  assert.equal(app.callScript(payment).saved, true);
  assert.equal(app.payments()[0][9], "登録前の入金済額:0円");
  const send = (fields) => { const { saved, reason } = app.callScript({ ...payment, ...fields }); return saved ? "saved" : reason; };
  const invoice = () => app.invoices()[0].slice(10, 13);

  // A formula that counts twice, and a request changed to fit it.
  app.invoices()[0].splice(10, 3, 200, 1099800, "一部入金");
  assert.equal(send({ receivedYen: 100 }), "conflict");
  assert.equal(send({ receivedYen: 200 }), "conflict");
  assert.equal(send({}), "unrepaired");
  assert.deepEqual(invoice(), [200, 1099800, "一部入金"], "nothing is rewritten");

  // Later payments must be sound before they are counted.
  const later = (id, amount) => [id, day(0), invoiceId, "", "", "", amount, "", "", ""];
  for (const rows of [[later("PA-2", 50), later("PA-2", 50)], [later("PA-2", 50), later("PA-2 ", 50)], [later("PA-1 ", 100)], [later("", 100)], [later(" ", 100)], [later("PA-2", 200), later("PA-3", -100)]]) {
    app.sheets["10 入金"].rows.push(...rows);
    assert.equal(send({}), rows[0][0] === "PA-1 " ? "duplicatePayment" : "unrepaired");
    app.sheets["10 入金"].rows.splice(2);
  }
  app.sheets["10 入金"].rows.push(later("PA-2", 100));
  assert.equal(send({}), "saved");
  app.invoices()[0].splice(10, 3, 0, 1100000, "未入金");
  assert.equal(send({}), "unrepaired", "a later payment is not lost by writing the invoice again");
  assert.deepEqual(invoice(), [0, 1100000, "未入金"]);
  app.sheets["10 入金"].rows.splice(2);

  // A space after the ID does not make it another payment, also when the invoice is written again.
  app.payments()[0][0] = "PA-1 ";
  assert.equal(send({}), "saved");
  assert.deepEqual([app.payments().length, ...invoice()], [1, 100, 1099900, "一部入金"]);

  // Nor does a space in the ID that is sent.
  const other = { paymentId: "PA-1 ", receivedYen: 100, amountYen: 100 };
  assert.equal(send(other), "conflict");
  assert.deepEqual([app.payments().length, ...invoice()], [1, 100, 1099900, "一部入金"]);

  // Without the amount kept at the first time there is nothing to compare with.
  app.payments()[0][9] = "";
  assert.equal(send({}), "unrepaired");
  assert.equal(app.payments().length, 1);
});
