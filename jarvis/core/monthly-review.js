"use strict";
// One month's site profit and attendance for the owner's screen. A problem in one
// sheet leaves only the part that needs it empty.
const { readAllRows } = require("./sheet-rows");
const { DAILY_REPORT_SHEET, EMPLOYEE_SHEET } = require("./company-reader");
const { SALES_SHEET, EXPENSE_SHEET } = require("./financial-sheet-reader");
const { summarizeCompanyAttendance } = require("./attendance");
const { calculateSiteProfit } = require("./site-profit");

const MAX_SITES = 200;

async function readMonthlyReview({ month, callSheets }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || "")) throw Object.assign(new Error("月を選んでください"), { statusCode: 400 });
  const read = (sheetName) => readAllRows((range) => callSheets("readRows", range), sheetName);
  const reports = read(DAILY_REPORT_SHEET);
  const [profit, attendance] = await Promise.allSettled([
    Promise.all([read(SALES_SHEET), read(EXPENSE_SHEET), reports, read(EMPLOYEE_SHEET)])
      .then(([salesRows, expenseRows, reportRows, employeeRows]) =>
        calculateSiteProfit({ month, salesRows, expenseRows, reportRows, employeeRows, maxSites: MAX_SITES })),
    reports.then((rows) => summarizeCompanyAttendance(month, rows))
  ]);
  if (profit.status === "rejected" && attendance.status === "rejected") {
    throw Object.assign(new Error("シートを読めないため、集計できません"), { statusCode: 503 });
  }
  return { ok: true, month, profit: profit.value ?? null, attendance: attendance.value ?? null };
}

module.exports = { readMonthlyReview };
