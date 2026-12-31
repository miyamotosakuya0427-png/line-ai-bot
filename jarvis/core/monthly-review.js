"use strict";
// One month's site profit, attendance and accounting checks for the owner's screen.
// A problem in one sheet leaves only the parts that need it empty.
const { readAllRows } = require("./sheet-rows");
const { DAILY_REPORT_SHEET, EMPLOYEE_SHEET } = require("./company-reader");
const { SALES_SHEET, EXPENSE_SHEET, PAYMENT_SHEET } = require("./financial-sheet-reader");
const { summarizeCompanyAttendance } = require("./attendance");
const { calculateSiteProfit } = require("./site-profit");
const { buildAccounting, buildJournalCsv, buildReportCsv } = require("./accounting");

const MAX_SITES = 200;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

async function readMonth({ month, callSheets, now = () => new Date() }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || "")) throw fail(400, "月を選んでください");
  const read = (sheetName) => readAllRows((range) => callSheets("readRows", range), sheetName);
  const [reports, sales, expenses] = [DAILY_REPORT_SHEET, SALES_SHEET, EXPENSE_SHEET].map(read);
  // The payment sheet is optional, but one that exists and cannot be read is a problem.
  const payments = callSheets("listSheets").then(({ sheets }) => sheets.includes(PAYMENT_SHEET) ? read(PAYMENT_SHEET) : null);
  const today = now().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
  const [profit, attendance, accounting] = (await Promise.allSettled([
    Promise.all([sales, expenses, reports, read(EMPLOYEE_SHEET)])
      .then(([salesRows, expenseRows, reportRows, employeeRows]) =>
        calculateSiteProfit({ month, salesRows, expenseRows, reportRows, employeeRows, maxSites: MAX_SITES })),
    reports.then((rows) => summarizeCompanyAttendance(month, rows)),
    Promise.all([sales, expenses, payments])
      .then(([salesRows, expenseRows, paymentRows]) => buildAccounting({ month, today, salesRows, expenseRows, paymentRows }))
  ])).map((result) => result.value ?? null);
  if (!profit && !attendance && !accounting) throw fail(503, "シートを読めないため、集計できません");
  return { month, profit, attendance, accounting };
}

async function readMonthlyReview(options) {
  const { month, profit, attendance, accounting } = await readMonth(options);
  return { ok: true, month, profit, attendance, accounting: accounting?.summary ?? null };
}

// Returns { name, csv }. "journal" is for bookkeeping software or the tax accountant.
async function readMonthlyFile({ type, ...options }) {
  if (!["report", "journal"].includes(type)) throw fail(400, "ファイルの種類を選んでください");
  const data = await readMonth(options);
  if (type === "report") return { name: `one-report-${data.month}.csv`, csv: buildReportCsv(data) };
  if (!data.accounting) throw fail(503, "シートを読めないため、仕訳データを作れません");
  return { name: `one-journal-${data.month}.csv`, csv: buildJournalCsv(data.accounting) };
}

module.exports = { readMonthlyReview, readMonthlyFile };
