"use strict";
// Expenses and sales sent from the LINE bot. An administrator's entry is saved
// directly. Other linked employees may only request an expense, which reaches
// the expense sheet once an administrator approves it.
const { createSiteLabeler, SALES_SHEET, EXPENSE_SHEET, SALES_HEADERS, EXPENSE_HEADERS, parseDate, readFinancialRows } = require("./financial-sheet-reader");
const { readAllRows } = require("./sheet-rows");

const LINK_SHEET = "13 LINE連携";
const MAX_AMOUNT_YEN = 1_000_000_000;
const KINDS = {
  expense: { prefix: "EX-", sheet: EXPENSE_SHEET, headers: EXPENSE_HEADERS, required: ["item"] },
  sales: { prefix: "SA-", sheet: SALES_SHEET, headers: SALES_HEADERS, required: ["siteName", "item"] }
};
const TEXT_LIMITS = { siteName: 100, item: 300, partner: 100, category: 50, paymentMethod: 50, notes: 500 };

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

// The tax is rounded down to a whole yen.
function splitTax({ amountYen, taxBasis, taxRate }) {
  if (!Number.isSafeInteger(amountYen) || amountYen < 1 || amountYen > MAX_AMOUNT_YEN ||
      !["included", "excluded"].includes(taxBasis) || ![0, 8, 10].includes(taxRate)) return null;
  if (taxBasis === "included") {
    const tax = Math.floor(amountYen * taxRate / (100 + taxRate));
    return { net: amountYen - tax, tax, gross: amountYen };
  }
  const tax = Math.floor(amountYen * taxRate / 100);
  return { net: amountYen, tax, gross: amountYen + tax };
}

function buildRow(input, recordedAt) {
  const kind = Object.hasOwn(KINDS, input?.kind || "") ? KINDS[input.kind] : null;
  if (!kind) throw fail(400, "Invalid record kind");
  if (typeof input.recordId !== "string" || !input.recordId.startsWith(kind.prefix) ||
      !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.recordId.slice(3))) throw fail(400, "Invalid record ID");
  const text = {};
  for (const [key, max] of Object.entries(TEXT_LIMITS)) {
    const value = input[key] ?? "";
    if (typeof value !== "string" || value.trim().length > max) throw fail(400, "入力内容を確認してください");
    text[key] = value.trim();
  }
  const amounts = splitTax(input);
  const date = typeof input.date === "string" ? parseDate(input.date) : null;
  if (!amounts || !date || kind.required.some((key) => !text[key])) throw fail(400, "入力内容を確認してください");

  const cells = input.kind === "expense" ? {
    "経費ID": input.recordId, "日付": date, "現場名": text.siteName, "区分": text.category || "経費",
    "項目": text.item, "支払先": text.partner, "税抜金額": amounts.net, "消費税": amounts.tax,
    "税込金額": amounts.gross, "支払方法": text.paymentMethod, "備考": text.notes, "登録日時": recordedAt
  } : {
    "売上ID": input.recordId, "日付": date, "現場名": text.siteName, "得意先": text.partner,
    "内容": text.item, "税抜売上": amounts.net, "消費税": amounts.tax, "税込売上": amounts.gross,
    "備考": text.notes, "登録日時": recordedAt
  };
  return { sheetName: kind.sheet, row: kind.headers.map((header) => cells[header] ?? "") };
}

function activeLinks(rows) {
  const header = Array.isArray(rows?.[0]) ? rows[0].map((value) => String(value).trim()) : [];
  const [line, role, status] = ["LINEユーザーID", "権限", "状態"].map((name) => header.indexOf(name));
  if ([line, role, status].some((index) => index < 0)) throw fail(503, "LINE連携シートの見出しを確認してください");
  return rows.slice(1).filter((row) => Array.isArray(row) && String(row[status] ?? "").trim() === "有効").map((row) => ({
    lineUserId: String(row[line] ?? "").trim(),
    isAdmin: String(row[role] ?? "").trim() === "管理者",
    employeeId: String(row[3] ?? "").trim(),
    employeeName: String(row[4] ?? "").trim()
  }));
}

async function readActiveLinks(callSheets) {
  return activeLinks(await readAllRows((range) => callSheets("readRows", range), LINK_SHEET));
}

async function requireLink(lineUserId, callSheets) {
  if (typeof lineUserId !== "string" || !/^U[0-9a-f]{32}$/i.test(lineUserId)) throw fail(400, "Invalid LINE user ID");
  const links = (await readActiveLinks(callSheets)).filter((link) => link.lineUserId === lineUserId);
  if (!links.length) throw fail(403, "有効な従業員LINE連携が必要です");
  return { ...links[0], isAdmin: links.some((link) => link.isAdmin) };
}

function requireAdmin(link) {
  if (!link.isAdmin) throw fail(403, "管理者のLINE連携が必要です");
}

async function saveLineFinanceEntry({ input, callSheets, now = () => new Date() }) {
  const { sheetName, row } = buildRow(input, now().toISOString());
  const link = await requireLink(input.lineUserId, callSheets);
  if (!link.isAdmin && input.kind === "expense") {
    if (!link.employeeId || !link.employeeName) throw fail(403, "従業員情報を確認できません");
    const requested = await callSheets("submitExpenseRequest", {
      row, lineUserId: input.lineUserId, employeeId: link.employeeId, employeeName: link.employeeName
    });
    return { ok: true, recordId: input.recordId, saved: requested.saved === true, reason: requested.reason || "", pending: true };
  }
  requireAdmin(link);
  const result = await callSheets("appendFinancialRecord", { sheetName, row });
  return { ok: true, recordId: input.recordId, saved: result.saved === true, reason: result.reason || "" };
}

// scope "pending" lists every waiting request and is for administrators only.
async function listLineExpenseRequests({ input, callSheets }) {
  if (!["pending", "own"].includes(input?.scope)) throw fail(400, "Invalid request scope");
  const link = await requireLink(input.lineUserId, callSheets);
  if (input.scope === "pending") requireAdmin(link);
  const result = await callSheets("listExpenseRequests", input.scope === "own" ? { lineUserId: input.lineUserId } : {});
  return { ok: true, total: result.total, requests: result.requests };
}

async function reviewLineExpenseRequest({ input, callSheets }) {
  if (!["approve", "reject"].includes(input?.decision) || typeof input.recordId !== "string" ||
      !/^EX-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.recordId)) throw fail(400, "Invalid review request");
  requireAdmin(await requireLink(input.lineUserId, callSheets));
  const { found, changed, status } = await callSheets("reviewExpenseRequest", {
    adminLineUserId: input.lineUserId, recordId: input.recordId, decision: input.decision
  });
  return { ok: true, found: found === true, changed: changed === true, status: status || "" };
}

const MAX_SUMMARY_SITES = 5;

// The month's money by the same rules as the site profit, so that held rows stay out here too.
// The script's own totals stay, marked "unchecked" if they may include held rows, when a sheet
// cannot be read here as well as there: the script knows a date from its value, while here it
// is only text in the sheet's own format.
async function summarizeMoney(month, script, callSheets) {
  const readKind = async (kind, sheetName, scriptTotal) => {
    let rows;
    try {
      rows = readFinancialRows(await readAllRows((range) => callSheets("readRows", range), sheetName), kind);
    } catch {
      return { usable: !scriptTotal, suspect: Boolean(scriptTotal), total: null, rows: [], allRows: [] };
    }
    const inMonth = rows.filter((row) => !row.date || row.date.startsWith(month));
    const ok = inMonth.filter((row) => row.status === "ok");
    const count = (status) => inMonth.filter((row) => row.status === status).length;
    const sum = (key) => ok.reduce((total, row) => total + row[key], 0);
    const total = { count: ok.length, net: sum("amountYen"), gross: sum("grossYen"), skipped: count("unreadable"), held: count("held") };
    // IDs and amounts can be compared even in a row whose date is not understood.
    const suspect = inMonth.some((row) => row.sameIdCount || row.amountMismatch);
    return { usable: !scriptTotal || total.skipped <= scriptTotal.skipped, suspect, total, rows: ok, allRows: rows };
  };
  const [sales, expenses] = await Promise.all([
    readKind("sales", SALES_SHEET, script.sales), readKind("expense", EXPENSE_SHEET, script.expenses)
  ]);
  if (!sales.usable || !expenses.usable) return { unchecked: sales.suspect || expenses.suspect };
  // The same spellings are one site as in the site profit. The first name found is shown.
  const siteOf = (row) => ({ id: row.siteId, name: row.siteName });
  const siteLabel = createSiteLabeler([...sales.allRows, ...expenses.allRows].map(siteOf), true);
  const sites = new Map();
  for (const [key, { rows }] of [["salesNet", sales], ["expenseNet", expenses]]) {
    for (const row of rows) {
      const label = siteLabel(siteOf(row));
      if (!sites.has(label)) sites.set(label, { label, name: row.siteName || row.siteId || "現場名なし", salesNet: 0, expenseNet: 0 });
      sites.get(label)[key] += row.amountYen;
    }
  }
  const list = [...sites.values()].sort((a, b) => b.salesNet - a.salesNet || b.expenseNet - a.expenseNet);
  // A name that another site has, or is labelled with, is replaced by the label, which is unique.
  const isShared = (site) => list.some((other) => other !== site && (other.name === site.name || other.label === site.name));
  return {
    sales: sales.total, expenses: expenses.total, siteCount: list.length,
    sites: list.slice(0, MAX_SUMMARY_SITES).map((site) => ({ name: isShared(site) ? site.label : site.name, salesNet: site.salesNet, expenseNet: site.expenseNet }))
  };
}

// Administrators get the whole company; everyone else only their own reports.
async function summarizeMonth({ input, callSheets }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input?.month || "")) throw fail(400, "Invalid month");
  const link = await requireLink(input.lineUserId, callSheets);
  if (!link.isAdmin && !link.employeeId) throw fail(403, "従業員情報を確認できません");
  const { ok, ...summary } = await callSheets("monthlySummary", link.isAdmin
    ? { month: input.month, adminLineUserId: input.lineUserId }
    : { month: input.month, employeeId: link.employeeId });
  const money = link.isAdmin ? await summarizeMoney(input.month, summary, callSheets) : null;
  return { ok: true, scope: link.isAdmin ? "company" : "own", month: input.month, ...summary, ...money };
}

module.exports = { requireLink, requireAdmin, readActiveLinks, listLineExpenseRequests, summarizeMonth, reviewLineExpenseRequest, saveLineFinanceEntry, buildRow, splitTax };
