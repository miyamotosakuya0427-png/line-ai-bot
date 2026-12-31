"use strict";
// Expenses and sales sent from the LINE bot. Only an administrator whose LINE
// link is active may save them; the amounts are recalculated and checked here.
const { SALES_SHEET, EXPENSE_SHEET, SALES_HEADERS, EXPENSE_HEADERS, parseDate } = require("./financial-sheet-reader");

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

function isActiveAdmin(rows, lineUserId) {
  const header = Array.isArray(rows?.[0]) ? rows[0].map((value) => String(value).trim()) : [];
  const [line, role, status] = ["LINEユーザーID", "権限", "状態"].map((name) => header.indexOf(name));
  if ([line, role, status].some((index) => index < 0)) throw fail(503, "LINE連携シートの見出しを確認してください");
  return rows.slice(1).some((row) => Array.isArray(row) &&
    String(row[line] ?? "").trim() === lineUserId &&
    String(row[role] ?? "").trim() === "管理者" &&
    String(row[status] ?? "").trim() === "有効");
}

async function saveLineFinanceEntry({ input, callSheets, now = () => new Date() }) {
  if (typeof input?.lineUserId !== "string" || !/^U[0-9a-f]{32}$/i.test(input.lineUserId)) throw fail(400, "Invalid LINE user ID");
  const { sheetName, row } = buildRow(input, now().toISOString());
  const links = await callSheets("readRows", { sheetName: LINK_SHEET, startRow: 1, numRows: 100 });
  if (!isActiveAdmin(links.rows, input.lineUserId)) throw fail(403, "管理者のLINE連携が必要です");
  const result = await callSheets("appendFinancialRecord", { sheetName, row });
  return { ok: true, recordId: input.recordId, saved: result.saved === true };
}

module.exports = { saveLineFinanceEntry, buildRow, splitTax };
