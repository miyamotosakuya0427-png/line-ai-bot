"use strict";
// Material for the bookkeeper and the tax accountant: consumption tax by rate,
// entries that need checking, and two CSV files. It never states a tax payable:
// that depends on the filing method, input tax rules and an accountant's review.
const { SALES_SHEET, EXPENSE_SHEET, PAYMENT_SHEET, SALES_HEADERS, EXPENSE_HEADERS, PAYMENT_HEADERS, plainSiteName, parseDate, parseSignedYen, inPeriod, withTaxColumn } = require("./financial-sheet-reader");

const NOTE = "試算・整理用です。確定した税額や申告書ではありません。申告前に税理士の確認が必要です。";
const UNKNOWN = "要確認";
const MAX_ISSUES = 50;
// Entries with these problems are left out of every total and the journal, and shown apart.
const HOLD = ["IDの重複", "金額の不一致"];

// The first match wins. These are candidates; the accountant decides.
const ACCOUNTS = [
  [/外注|人工(?!芝|木|石|大理石)|応援/, "外注費"], [/材料|資材|生コン|砕石|鉄筋|木材/, "材料費"], [/ガソリン|軽油|燃料|給油/, "車両費"],
  [/高速|駐車|電車|タクシー|交通|宿泊|ホテル/, "旅費交通費"], [/(?<!グ)リース|レンタル/, "賃借料"], [/修理|修繕|車検/, "修繕費"],
  [/保険/, "保険料"], [/印紙|自動車税|固定資産税/, "租税公課"], [/電話|通信|インターネット|切手/, "通信費"],
  [/電気代|水道(代|料|光熱)|ガス代|光熱/, "水道光熱費"], [/接待|会食/, "接待交際費"], [/工具|消耗|文具|事務用品/, "消耗品費"]
];
const accountFor = (text) => ACCOUNTS.find(([pattern]) => pattern.test(text.normalize("NFKC")))?.[1] || UNKNOWN;
function moneyAccount(method) {
  const text = method.normalize("NFKC");
  return /現金/.test(text) ? "現金" : /カード/.test(text) ? "未払金" : /振込|引落|口座/.test(text) ? "普通預金" : UNKNOWN;
}

// The rate whose tax is within 1 yen, the closest one first; null when none is.
function taxRate(net, tax) {
  if (tax === 0) return 0;
  const [best] = [10, 8].map((rate) => ({ rate, gap: Math.abs(net * rate / 100 - tax) })).sort((a, b) => a.gap - b.gap);
  return best.gap <= 1 ? best.rate : null;
}

function readRows(rows, headers, sheetName) {
  const header = (rows[0] || []).slice(0, headers.length).map((value) => String(value).trim());
  if (JSON.stringify(header) !== JSON.stringify(headers)) throw new Error("Unexpected headers: " + sheetName);
  return rows.slice(1).filter((row) => row.some((value) => String(value ?? "").trim()))
    .map((row) => (name) => String(row[headers.indexOf(name)] ?? "").trim());
}

const idKey = (entry) => JSON.stringify([entry.sheet, entry.id]);

function readEntries({ month, to, salesRows, expenseRows, paymentRows }) {
  const unreadable = [];
  // Every row of the sheet counts, because an ID can come back in another month.
  const idCount = new Map();
  const readKind = (rows, headers, sheetName, toEntry) => readRows(rows, headers, sheetName).flatMap((get) => {
    const entry = toEntry(get);
    idCount.set(idKey(entry), (idCount.get(idKey(entry)) || 0) + 1);
    // A row without a readable date could belong to any month.
    if (entry.date && !inPeriod(entry.date, month, to)) return [];
    const readable = entry.date && [entry.gross, entry.net, entry.tax].every((value) => value !== null);
    if (!readable) unreadable.push({ kind: "読めない行", sheet: sheetName, id: entry.id, date: entry.date || "", detail: "日付か金額を読めません" });
    return readable ? [entry] : [];
  });
  const taxed = (get, netName, grossName) => {
    const [net, written, gross] = [netName, "消費税", grossName].map((name) => parseSignedYen(get(name)));
    // Without a written tax, the difference is used and the entry is marked for checking.
    const taxMissing = !get("消費税");
    const tax = taxMissing && net !== null && gross !== null ? gross - net : written;
    return { date: parseDate(get("日付")), net, tax, gross, taxMissing, rate: net === null || tax === null ? null : taxRate(net, tax) };
  };
  const sales = readKind(withTaxColumn(salesRows), SALES_HEADERS, SALES_SHEET, (get) => ({
    ...taxed(get, "税抜売上", "税込売上"), kind: "sales", sheet: SALES_SHEET, id: get("売上ID"),
    site: get("現場名"), partner: get("得意先"), item: get("内容")
  }));
  const expenses = readKind(expenseRows, EXPENSE_HEADERS, EXPENSE_SHEET, (get) => ({
    ...taxed(get, "税抜金額", "税込金額"), kind: "expense", sheet: EXPENSE_SHEET, id: get("経費ID"),
    site: get("現場名"), partner: get("支払先"), item: get("項目"), account: accountFor(get("区分") + " " + get("項目")),
    method: get("支払方法"), receipt: get("領収書URL")
  }));
  const payments = paymentRows ? readKind(paymentRows, PAYMENT_HEADERS, PAYMENT_SHEET, (get) => ({
    date: parseDate(get("入金日")), gross: parseSignedYen(get("入金額")), kind: "payment", sheet: PAYMENT_SHEET, id: get("入金ID"),
    site: get("現場名"), partner: get("得意先"), item: "入金", method: get("入金方法")
  })) : [];
  return { sales, expenses, payments, unreadable, idCount };
}

function findIssues({ sales, expenses, payments, unreadable, idCount }, today) {
  const issues = [...unreadable];
  const add = (kind, entry, detail) => issues.push({ kind, sheet: entry.sheet, id: entry.id, date: entry.date, detail: [entry.item, entry.partner, detail].filter(Boolean).join(" ") });
  // Entries that need a look are marked; the ones in HOLD do not enter the totals.
  const addReview = (kind, entry, detail) => { add(kind, entry, detail); entry.review = [...(entry.review || []), kind]; };
  const seen = new Map();
  for (const entry of [...sales, ...expenses, ...payments]) {
    // Width, spaces and case are ignored: the same slip typed twice is rarely typed the same way.
    const key = JSON.stringify([entry.sheet, entry.date, entry.gross, ...[entry.partner, entry.item, entry.site].map(plainSiteName)]);
    if (entry.id && idCount.get(idKey(entry)) > 1) addReview("IDの重複", entry, "同じIDの行がほかにあります");
    if (!entry.id) add("IDなし", entry, "IDの重複を確かめられません");
    if (seen.has(key)) addReview("重複の可能性", entry, `${seen.get(key)}と日付・金額・内容が同じです`);
    else seen.set(key, entry.id || "別の行");
    if (entry.date > today) add("未来の日付", entry, "");
    if (entry.kind === "payment") continue;
    if (entry.net + entry.tax !== entry.gross) addReview("金額の不一致", entry, "税抜と消費税の合計が税込と違います");
    if (entry.rate === null) addReview("税率が不明", entry, "10%・8%・0%のどれにも合いません");
    if (entry.taxMissing) addReview("消費税の記入なし", entry, "税込と税抜の差を消費税として計算しています");
    if (entry.kind !== "expense") continue;
    if (!entry.receipt) add("領収書の記録なし", entry, "");
    if (!entry.partner) add("支払先なし", entry, "");
    if (entry.account === UNKNOWN) add("勘定科目が不明", entry, "");
  }
  return issues;
}

function summarizeTax(entries) {
  return [10, 8, 0, null].map((rate) => {
    const found = entries.filter((entry) => entry.rate === rate);
    const sum = (key) => found.reduce((total, entry) => total + entry[key], 0);
    return { rate, count: found.length, netYen: sum("net"), taxYen: sum("tax") };
  }).filter((line) => line.count);
}

function buildAccounting({ month, to = month, today, salesRows, expenseRows, paymentRows = null }) {
  const read = readEntries({ month, to, salesRows, expenseRows, paymentRows });
  const issues = findIssues(read, today);
  const isHeld = (entry) => HOLD.some((kind) => entry.review?.includes(kind));
  const keep = (list) => list.filter((entry) => !isHeld(entry));
  const entries = { sales: keep(read.sales), expenses: keep(read.expenses), payments: keep(read.payments) };
  const held = { sales: read.sales.filter(isHeld), expenses: read.expenses.filter(isHeld), payments: read.payments.filter(isHeld) };
  const issueCounts = {};
  for (const issue of issues) issueCounts[issue.kind] = (issueCounts[issue.kind] || 0) + 1;
  const accounts = new Map();
  for (const { account, net } of entries.expenses) accounts.set(account, (accounts.get(account) || 0) + net);
  const review = (list) => list.filter((entry) => entry.review);
  const total = (list, key = "tax") => list.reduce((sum, entry) => sum + entry[key], 0);
  return {
    entries, held, allIssues: issues,
    summary: {
      salesTax: summarizeTax(entries.sales), expenseTax: summarizeTax(entries.expenses),
      taxDifferenceYen: total(entries.sales) - total(entries.expenses),
      held: {
        salesNetYen: total(held.sales, "net"),
        salesCount: held.sales.length, salesTaxYen: total(held.sales), expenseCount: held.expenses.length, expenseTaxYen: total(held.expenses),
        paymentCount: held.payments.length
      },
      review: {
        salesCount: review(entries.sales).length, salesTaxYen: total(review(entries.sales)),
        expenseCount: review(entries.expenses).length, expenseTaxYen: total(review(entries.expenses))
      },
      accounts: [...accounts].map(([name, netYen]) => ({ name, netYen })).sort((a, b) => b.netYen - a.netYen),
      issues: issues.slice(0, MAX_ISSUES), issueCount: issues.length, issueCounts, paymentsRead: paymentRows !== null, note: NOTE
    }
  };
}

// Text that a spreadsheet would run as a formula gets a leading apostrophe.
function csvCell(value) {
  if (typeof value === "number") return String(value);
  const text = String(value ?? "");
  return `"${(/^[\s]*[=+\-@]/.test(text) ? "'" + text : text).replace(/"/g, '""')}"`;
}
// The byte order mark lets Excel read the file as UTF-8.
const toCsv = (rows) => "\uFEFF" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";

const rateLabel = (rate) => rate === null ? "税率不明" : `${rate}%`;

function buildJournalCsv({ entries, held }) {
  const line = (entry, debit, credit) => {
    // Refunds and corrections are the reverse entry.
    const [left, right] = entry.gross < 0 ? [credit, debit] : [debit, credit];
    return [entry.date, left, right, Math.abs(entry.gross), entry.kind === "payment" ? "" : Math.abs(entry.tax),
      entry.kind === "payment" ? "対象外" : rateLabel(entry.rate), [entry.site, entry.partner, entry.item].filter(Boolean).join(" "), entry.sheet, entry.id, (entry.review || []).join("、")];
  };
  const toRows = (entries) => [
    ...entries.sales.map((entry) => line(entry, "売掛金", "売上高")),
    ...entries.expenses.map((entry) => line(entry, entry.account, moneyAccount(entry.method))),
    ...entries.payments.map((entry) => line(entry, moneyAccount(entry.method), "売掛金"))
  ].sort((a, b) => a[0].localeCompare(b[0]));
  const heldRows = toRows(held);
  return toCsv([
    ["取引日", "借方科目(候補)", "貸方科目(候補)", "金額(税込)", "うち消費税", "税率", "摘要", "元のシート", "元のID", "要確認"], ...toRows(entries), [], [NOTE],
    ["科目は文字から推定した候補です。人件費(給与)、減価償却、未払いの費用は入っていません。入金は請求と照合していません。"],
    ...(heldRows.length ? [[], [`保留:次の${heldRows.length}件は、IDの重複か金額の不一致があるため、上の仕訳に入れていません。元のシートを直してください。`], ...heldRows] : [])
  ]);
}

function buildReportCsv({ month, to = month, months = [], profit, attendance, accounting }) {
  const missing = [["シートを読めないため、集計できません"]];
  const section = (title, rows) => [[title], ...rows, []];
  const taxRows = (name, lines) => lines.map((line) => [name, rateLabel(line.rate), line.count, line.netYen, line.taxYen]);
  const summary = accounting?.summary;
  return toCsv([
    [`${to === month ? month : `${month}〜${to}`} 月次レポート`], [NOTE], [],
    ...(months.length > 1 ? section("月別の収支(税抜)", [
      ["月", "売上", "経費", "人件費", "差引"],
      ...months.map((line) => [line.month, line.salesYen, line.expenseYen, line.laborYen, line.profitYen])
    ]) : []),
    ...section("収支(税抜)", profit ? [
      ["", "売上", "経費", "人件費", "差引"],
      ...[{ name: "合計", ...profit.total }, ...profit.sites].map((site) => [site.name, site.salesYen, site.expenseYen, site.laborYen, site.profitYen]),
      ["人件費は「単価 × 日報が出た日数」です。残業や半日の調整はしていません"],
      ...[["売上", profit.held.sales], ["経費", profit.held.expenses]].filter(([, held]) => held.count)
        .map(([name, held]) => [`保留にした${name}(IDの重複か金額の不一致。上の金額に入っていない)`, held.count, held.yen]),
      ...(profit.daysWithoutRate ? [["単価が空欄で人件費に入っていない日数", profit.daysWithoutRate]] : []),
      ...(profit.peopleWithoutReport ? [["本人の日報がなく人件費に入っていない延べ人数", profit.peopleWithoutReport]] : []),
      ...(profit.possibleDoubleYen ? [["人件費と二重の可能性がある経費(外注費・給与など)", profit.possibleDoubleYen]] : [])
    ] : missing),
    ...section("勤怠", attendance ? [
      ["氏名", "出勤日数", "作業時間(分)", "日報が重なる日数", "残業(分)", "人工"],
      ...attendance.people.map((person) => [person.name, person.dayCount, person.minutes, person.overlappingDays, person.overtimeMinutes, person.manDays]),
      ["給与計算の確定した数字ではありません"]
    ] : missing),
    ...section("消費税の内訳", summary ? [
      ["", "税率", "件数", "税抜", "消費税"], ...taxRows("売上", summary.salesTax), ...taxRows("経費", summary.expenseTax),
      ["売上の消費税 − 経費の消費税(納税額ではありません)", "", "", "", summary.taxDifferenceYen],
      ["保留にした売上(上の金額に入っていない)", "", summary.held.salesCount, "", summary.held.salesTaxYen],
      ["保留にした経費(上の金額に入っていない)", "", summary.held.expenseCount, "", summary.held.expenseTaxYen],
      ["うち要確認の売上(上の金額に含む)", "", summary.review.salesCount, "", summary.review.salesTaxYen],
      ["うち要確認の経費(上の金額に含む)", "", summary.review.expenseCount, "", summary.review.expenseTaxYen]
    ] : missing),
    ...section("経費の勘定科目(候補、税抜)", summary ? summary.accounts.map((account) => [account.name, account.netYen]) : missing),
    ...section("確認が必要なもの", summary ? [
      ["種類", "シート", "ID", "日付", "内容"],
      ...accounting.allIssues.map((issue) => [issue.kind, issue.sheet, issue.id, issue.date, issue.detail])
    ] : missing)
  ]);
}

module.exports = { buildAccounting, buildJournalCsv, buildReportCsv, taxRate, accountFor };
