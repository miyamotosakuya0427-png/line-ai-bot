"use strict";
// Invoices and payments sent from the LINE bot, for administrators only.
const { INVOICE_SHEET, INVOICE_HEADERS, parseDate, parseYen } = require("./financial-sheet-reader");
const { readAllRows } = require("./sheet-rows");
const { requireLink, requireAdmin, splitTax } = require("./line-finance-entry");

const UUID = "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const INVOICE_ID = new RegExp(`^IN-${UUID}$`);
const PAYMENT_ID = new RegExp(`^PA-${UUID}$`);
const TEXT_LIMITS = { invoiceNumber: 50, siteName: 100, partner: 100, notes: 500 };
const PAGE_SIZE = 5;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

const isoDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseDate(value) : null;

function buildInvoiceRow(input) {
  if (typeof input?.invoiceId !== "string" || !INVOICE_ID.test(input.invoiceId)) throw fail(400, "Invalid invoice ID");
  const text = {};
  for (const [key, max] of Object.entries(TEXT_LIMITS)) {
    const value = input[key] ?? "";
    if (typeof value !== "string" || value.trim().length > max) throw fail(400, "入力内容を確認してください");
    text[key] = value.trim();
  }
  const amounts = splitTax(input);
  const issueDate = isoDate(input.issueDate);
  const dueDate = isoDate(input.dueDate);
  if (!amounts || !issueDate || !dueDate || dueDate < issueDate || !text.partner) throw fail(400, "入力内容を確認してください");
  const cells = {
    "請求ID": input.invoiceId, "請求書番号": text.invoiceNumber, "発行日": issueDate, "支払期限": dueDate,
    "現場名": text.siteName, "得意先": text.partner, "税抜金額": amounts.net, "消費税": amounts.tax,
    "請求金額": amounts.gross, "入金済額": 0, "未入金額": amounts.gross, "状態": "未入金", "備考": text.notes
  };
  return INVOICE_HEADERS.map((header) => cells[header] ?? "");
}

async function saveInvoice({ input, callSheets }) {
  const row = buildInvoiceRow(input);
  requireAdmin(await requireLink(input.lineUserId, callSheets));
  const { saved, reason } = await callSheets("appendInvoice", { adminLineUserId: input.lineUserId, row });
  return { ok: true, saved: saved === true, reason: reason || "" };
}

// The rules match readReceivablesSheets, but one unreadable row is counted, not fatal.
// Rows that share an invoice ID, or whose balance does not add up, are held back from the totals.
function readInvoices(rows) {
  const header = (rows[0] || []).slice(0, INVOICE_HEADERS.length).map((value) => String(value).trim());
  if (JSON.stringify(header) !== JSON.stringify(INVOICE_HEADERS)) throw fail(503, "請求シートの見出しを確認してください");
  const filled = rows.slice(1).filter((row) => row.some((value) => String(value ?? "").trim()));
  const readable = [];
  for (const row of filled) {
    const text = (name) => String(row[INVOICE_HEADERS.indexOf(name)] ?? "").trim();
    const amountYen = parseYen(text("請求金額"));
    const receivedYen = text("入金済額") ? parseYen(text("入金済額")) : 0;
    const outstandingYen = text("未入金額") ? parseYen(text("未入金額")) : amountYen - receivedYen;
    const dueDate = text("支払期限") ? parseDate(text("支払期限")) : "";
    if (!text("請求ID") || amountYen === null || receivedYen === null || outstandingYen === null || outstandingYen < 0 || dueDate === null) continue;
    readable.push({
      invoiceId: text("請求ID"), invoiceNumber: text("請求書番号"), siteName: text("現場名"), partner: text("得意先"),
      dueDate, amountYen, receivedYen, outstandingYen
    });
  }
  const idCount = new Map();
  // An unreadable row may still repeat the ID of a readable one.
  for (const row of filled) {
    const id = String(row[INVOICE_HEADERS.indexOf("請求ID")] ?? "").trim();
    idCount.set(id, (idCount.get(id) || 0) + 1);
  }
  const invoices = readable.filter((invoice) => idCount.get(invoice.invoiceId) === 1 &&
    invoice.receivedYen + invoice.outstandingYen === invoice.amountYen);
  return { invoices, skipped: filled.length - readable.length, held: readable.length - invoices.length };
}

async function listUnpaidInvoices({ input, callSheets, now = () => new Date() }) {
  const { invoiceId, overdueOnly = false, offset = 0 } = input || {};
  if ((invoiceId !== undefined && (typeof invoiceId !== "string" || !invoiceId || invoiceId.length > 100)) ||
      typeof overdueOnly !== "boolean" || !Number.isSafeInteger(offset) || offset < 0) throw fail(400, "Invalid invoice search");
  requireAdmin(await requireLink(input.lineUserId, callSheets));
  const today = now().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
  const { sheets } = await callSheets("listSheets");
  const { invoices, skipped, held } = sheets.includes(INVOICE_SHEET)
    ? readInvoices(await readAllRows((range) => callSheets("readRows", range), INVOICE_SHEET))
    : { invoices: [], skipped: 0, held: 0 };
  const unpaid = invoices.filter((invoice) => invoice.outstandingYen > 0)
    .map((invoice) => ({ ...invoice, overdue: Boolean(invoice.dueDate) && invoice.dueDate < today }));
  const overdue = unpaid.filter((invoice) => invoice.overdue);
  const found = (overdueOnly ? overdue : unpaid).filter((invoice) => invoiceId === undefined || invoice.invoiceId === invoiceId)
    // The earliest due date first; without one, last.
    .sort((a, b) => (a.dueDate || "9999").localeCompare(b.dueDate || "9999"));
  const sum = (list) => list.reduce((total, invoice) => total + invoice.outstandingYen, 0);
  return {
    ok: true, total: found.length, unpaidCount: unpaid.length, unpaidYen: sum(unpaid),
    overdueCount: overdue.length, overdueYen: sum(overdue), skipped, held,
    invoices: found.slice(offset, offset + PAGE_SIZE)
  };
}

// receivedYen is what the sender saw; a payment recorded since then stops this one.
async function savePayment({ input, callSheets }) {
  const { paymentId, invoiceId, date, amountYen, receivedYen, method = "" } = input || {};
  if (typeof paymentId !== "string" || !PAYMENT_ID.test(paymentId) || typeof invoiceId !== "string" || !invoiceId || invoiceId.length > 100 ||
      !isoDate(date) || !Number.isSafeInteger(amountYen) || amountYen < 1 || !Number.isSafeInteger(receivedYen) || receivedYen < 0 ||
      typeof method !== "string" || method.length > 50) throw fail(400, "入力内容を確認してください");
  requireAdmin(await requireLink(input.lineUserId, callSheets));
  const { saved, reason, outstandingYen } = await callSheets("recordPayment", {
    adminLineUserId: input.lineUserId, paymentId, invoiceId, date, amountYen, receivedYen, method: method.trim()
  });
  return { ok: true, saved: saved === true, reason: reason || "", outstandingYen };
}

module.exports = { saveInvoice, listUnpaidInvoices, savePayment, readInvoices };
