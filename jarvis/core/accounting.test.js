"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAccounting, buildJournalCsv, buildReportCsv, taxRate, accountFor } = require("./accounting");
const { SALES_HEADERS, EXPENSE_HEADERS, PAYMENT_HEADERS } = require("./financial-sheet-reader");

const sale = (id, date, net, tax, gross = net + tax) => [id, date, "", "A邸", "B建設", "工事", net, tax, gross, "", "", ""];
const expense = (id, date, item, net, tax, { gross = net + tax, partner = "C商店", method = "現金", receipt = "https://example.invalid/r" } = {}) =>
  [id, date, "", "A邸", "", item, partner, net, tax, gross, method, receipt, "", ""];
const build = ({ sales = [], expenses = [], payments = null }) => buildAccounting({
  month: "2026-12", today: "2026-12-31", salesRows: [SALES_HEADERS, ...sales], expenseRows: [EXPENSE_HEADERS, ...expenses],
  paymentRows: payments && [PAYMENT_HEADERS, ...payments]
});

test("consumption tax is totalled by rate for the month", () => {
  const { summary } = build({
    sales: [sale("S1", "2026/12/1", 1000000, 100000), sale("S2", "2026-11-30", 5, 0)],
    expenses: [expense("E1", "2026-12-02", "ガソリン", 6182, 618), expense("E2", "2026-12-03", "会食のお茶", 1000, 80), expense("E3", "2026-12-04", "収入印紙", 200, 0)]
  });
  assert.deepEqual(summary.salesTax, [{ rate: 10, count: 1, netYen: 1000000, taxYen: 100000 }]);
  assert.deepEqual(summary.expenseTax.map((line) => [line.rate, line.taxYen]), [[10, 618], [8, 80], [0, 0]]);
  assert.equal(summary.taxDifferenceYen, 99302);
  assert.deepEqual(summary.accounts.map((account) => account.name), ["車両費", "接待交際費", "租税公課"]);
  assert.equal(summary.issueCount, 0);
  assert.match(summary.note, /税理士の確認が必要/);
});

test("a rate is recognized whichever way the tax was rounded", () => {
  for (const net of [101, 999, 6182, 123456]) for (const rate of [8, 10]) for (const round of [Math.floor, Math.ceil]) {
    assert.equal(taxRate(net, round(net * rate / 100)), rate);
  }
  assert.equal(taxRate(-1000, -100), 10);
  assert.equal(taxRate(1000, 50), null);
});

test("entries that need checking are listed, not corrected", () => {
  const { summary } = build({
    sales: [sale("S1", "2026-12-01", 1000, 100), sale("S2", "2026-12-01", 1000, 100), sale("S3", "未定", 1, 0)],
    expenses: [expense("E1", "2027-01-01", "x", 1, 0), expense("E2", "2026-12-31", "ナゾの品", 1000, 50, { gross: 1100, partner: "", receipt: "" })]
  });
  assert.deepEqual(summary.issueCounts, {
    "読めない行": 1, "重複の可能性": 1, "金額の不一致": 1, "税率が不明": 1, "領収書の記録なし": 1, "支払先なし": 1, "勘定科目が不明": 1
  });
  assert.match(summary.issues.find((issue) => issue.kind === "重複の可能性").detail, /S1と/);
  assert.equal(summary.salesTax[0].count, 2, "possible duplicates are still counted");
});

test("the journal has balanced entries, reversed for refunds, and unknown accounts are marked", () => {
  const csv = buildJournalCsv(build({
    sales: [sale("S1", "2026-12-01", 1000, 100)],
    expenses: [expense("E1", "2026-12-02", "型枠用の木材", -1000, -100, { method: "会社カード" }), expense("E2", "2026-12-02", "ナゾ", 500, 50, { method: "" })],
    payments: [["P1", "2026-12-03", "I1", "", "A邸", "B建設", 1100, "振込", "", ""]]
  }));
  const lines = csv.split("\r\n");
  assert.equal(csv.charCodeAt(0), 0xFEFF);
  assert.match(lines[1], /^"2026-12-01","売掛金","売上高",1100,100,"10%"/);
  assert.match(lines[2], /^"2026-12-02","未払金","材料費",1100,100/);
  assert.match(lines[3], /^"2026-12-02","要確認","要確認",550,50/);
  assert.match(lines[4], /^"2026-12-03","普通預金","売掛金",1100,"","対象外"/);
  assert.match(csv, /税理士の確認が必要/);
});

test("text cannot become a formula or break the file", () => {
  const accounting = build({ expenses: [expense("E1", "2026-12-02", '=HYPERLINK("x"),\n次', 1, 0, { receipt: "" })] });
  assert.match(buildReportCsv({ month: "2026-12", profit: null, attendance: null, accounting }), /"'=HYPERLINK\(""x""\),\n次 C商店"/);
  assert.match(buildJournalCsv(accounting), /"A邸 C商店 =HYPERLINK\(""x""\),\n次"/);
});

test("account candidates", () => {
  for (const [text, account] of [["材料費 生コン", "材料費"], ["外注費 足場材料", "外注費"], ["ガソリン", "車両費"], ["高速代", "旅費交通費"], ["何か", "要確認"]]) assert.equal(accountFor(text), account);
});

test("words that only contain an account's keyword are not mistaken for it", () => {
  for (const [text, account] of [["人工芝", "要確認"], ["人工 2人", "外注費"], ["グリース", "要確認"], ["リース料", "賃借料"], ["水道管", "要確認"], ["水道代", "水道光熱費"]]) {
    assert.equal(accountFor(text), account, text);
  }
});

test("the journal names the reason next to each entry that needs checking", () => {
  const lines = buildJournalCsv(build({ sales: [sale("S1", "2026-12-01", 1000, 100), sale("S1", "2026-12-02", 1000, 100, 5000)] })).split("\r\n");
  assert.match(lines[0], /"要確認"$/);
  assert.match(lines[1], /"S1",""$/);
  assert.match(lines[2], /"S1","IDの重複、金額の不一致"$/);
});
