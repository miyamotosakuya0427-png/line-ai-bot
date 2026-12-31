"use strict";
// Site profit, attendance and accounting checks for the owner's screen,
// for one month or a period of up to 12 months.
// A problem in one sheet leaves only the parts that need it empty.
const { readAllRows } = require("./sheet-rows");
const { DAILY_REPORT_SHEET, EMPLOYEE_SHEET } = require("./company-reader");
const { SALES_SHEET, EXPENSE_SHEET, PAYMENT_SHEET } = require("./financial-sheet-reader");
const { summarizeCompanyAttendance } = require("./attendance");
const { calculateSiteProfit } = require("./site-profit");
const { buildAccounting, buildJournalCsv, buildReportCsv } = require("./accounting");

const MAX_SITES = 200;
const MAX_MONTHS = 12;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function listMonths(from, to) {
  const start = Number(from.slice(0, 4)) * 12 + Number(from.slice(5)) - 1;
  const count = Number(to.slice(0, 4)) * 12 + Number(to.slice(5)) - start;
  if (count < 1 || count > MAX_MONTHS) throw fail(400, "期間は、開始月から12か月以内で選んでください");
  return Array.from({ length: count }, (_, i) => `${Math.floor((start + i) / 12)}-${String((start + i) % 12 + 1).padStart(2, "0")}`);
}

async function readMonth({ month, to: end, callSheets, now = () => new Date() }) {
  const to = end || month;
  if (!MONTH.test(month || "") || !MONTH.test(to)) throw fail(400, "月を選んでください");
  const monthNames = listMonths(month, to);
  const read = (sheetName) => readAllRows((range) => callSheets("readRows", range), sheetName);
  const [reports, sales, expenses] = [DAILY_REPORT_SHEET, SALES_SHEET, EXPENSE_SHEET].map(read);
  // The payment sheet is optional, but one that exists and cannot be read is a problem.
  const payments = callSheets("listSheets").then(({ sheets }) => sheets.includes(PAYMENT_SHEET) ? read(PAYMENT_SHEET) : null);
  const today = now().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
  const [profit, attendance, accounting] = (await Promise.allSettled([
    Promise.all([sales, expenses, reports, read(EMPLOYEE_SHEET)])
      .then(([salesRows, expenseRows, reportRows, employeeRows]) =>
      {
        const calculate = (from, until, maxSites) => calculateSiteProfit({ month: from, to: until, salesRows, expenseRows, reportRows, employeeRows, maxSites });
        return { ...calculate(month, to, MAX_SITES), months: monthNames.map((name) => ({ month: name, ...calculate(name, name, 0).total })) };
      }),
    reports.then((rows) => summarizeCompanyAttendance(month, rows, to)),
    Promise.all([sales, expenses, payments])
      .then(([salesRows, expenseRows, paymentRows]) => buildAccounting({ month, to, today, salesRows, expenseRows, paymentRows }))
  ])).map((result) => result.value ?? null);
  if (!profit && !attendance && !accounting) throw fail(503, "シートを読めないため、集計できません");
  return { month, to, profit, attendance, accounting };
}

async function readMonthlyReview(options) {
  const { month, to, profit, attendance, accounting } = await readMonth(options);
  return { ok: true, month, to, profit, attendance, accounting: accounting?.summary ?? null };
}

// Returns { name, csv }. "journal" is for bookkeeping software or the tax accountant.
async function readMonthlyFile({ type, ...options }) {
  if (!["report", "journal"].includes(type)) throw fail(400, "ファイルの種類を選んでください");
  const data = await readMonth(options);
  const period = data.to === data.month ? data.month : `${data.month}_${data.to}`;
  if (type === "report") return { name: `one-report-${period}.csv`, csv: buildReportCsv({ ...data, months: data.profit?.months }) };
  if (!data.accounting) throw fail(503, "シートを読めないため、仕訳データを作れません");
  return { name: `one-journal-${period}.csv`, csv: buildJournalCsv(data.accounting) };
}

module.exports = { readMonthlyReview, readMonthlyFile };
