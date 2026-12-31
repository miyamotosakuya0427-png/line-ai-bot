"use strict";
// Tells an administrator whether the sheets are ready to use. It only reads,
// and returns no contents: just sheet names, header names and counts.
const { readAllRows } = require("./sheet-rows");
const {
  SALES_SHEET, EXPENSE_SHEET, INVOICE_SHEET, PAYMENT_SHEET, SALES_HEADERS, EXPENSE_HEADERS, INVOICE_HEADERS, PAYMENT_HEADERS, parseDate
} = require("./financial-sheet-reader");
const { EMPLOYEE_SHEET, DAILY_REPORT_SHEET, EMPLOYEE_HEADERS, DAILY_REPORT_HEADERS } = require("./company-reader");
const { readActiveLinks } = require("./line-finance-entry");

// Sheets marked "auto" are created by the first entry.
const SHEETS = [
  { name: EMPLOYEE_SHEET, headers: EMPLOYEE_HEADERS },
  { name: DAILY_REPORT_SHEET, headers: DAILY_REPORT_HEADERS, date: "作業日", auto: true },
  { name: SALES_SHEET, headers: SALES_HEADERS, date: "日付" },
  { name: EXPENSE_SHEET, headers: EXPENSE_HEADERS, date: "日付" },
  { name: INVOICE_SHEET, headers: INVOICE_HEADERS, date: "発行日", auto: true },
  { name: PAYMENT_SHEET, headers: PAYMENT_HEADERS, date: "入金日", auto: true }
];

async function checkSheet({ name, headers, date, auto = false }, existing, callSheets) {
  if (!existing.includes(name)) return { name, state: auto ? "created-later" : "missing" };
  let rows;
  try {
    rows = await readAllRows((range) => callSheets("readRows", range), name);
  } catch {
    return { name, state: "unreadable" };
  }
  const shown = headers.map((_, i) => String(rows[0]?.[i] ?? "").trim());
  const wrong = headers.findIndex((header, i) => header !== shown[i]);
  if (wrong >= 0) return { name, state: "headers", column: wrong + 1, expected: headers[wrong] };
  const filled = rows.slice(1).filter((row) => row.some((value) => String(value ?? "").trim()));
  const column = headers.indexOf(date);
  const unreadableDates = date ? filled.filter((row) => !parseDate(String(row[column] ?? "").trim())).length : 0;
  return { name, state: "ok", rows: filled.length, unreadableDates };
}

async function checkConnection({ input, callSheets }) {
  const link = (await readActiveLinks(callSheets)).find(({ lineUserId }) => lineUserId && lineUserId === input?.lineUserId);
  if (!link?.isAdmin) return { ok: true, role: link ? "staff" : "none" };
  const { sheets: existing } = await callSheets("listSheets");
  return { ok: true, role: "admin", sheets: await Promise.all(SHEETS.map((sheet) => checkSheet(sheet, existing, callSheets))) };
}

module.exports = { checkConnection };
