"use strict";
// Sales - expenses - labour for each site in one month, for administrators.
// Labour is the employee's pay per day for each day with a daily report. A day
// spent at several sites is divided by working time.
const { readAllRows } = require("./sheet-rows");
const { DAILY_REPORT_SHEET, EMPLOYEE_SHEET, readDailyReports, readDayRates, countUnreadableReports } = require("./company-reader");
const { SALES_SHEET, EXPENSE_SHEET, readFinancialRecords, inPeriod } = require("./financial-sheet-reader");
const { workingTime } = require("./attendance");
const { requireLink, requireAdmin } = require("./line-finance-entry");

const MAX_SITES = 10;

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

// Divides whole yen in proportion to the weights without losing any.
function divide(amount, weights) {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let left = amount;
  return weights.map((weight, i) => {
    const share = i === weights.length - 1 ? left : Math.floor(amount * (total ? weight / total : 1 / weights.length));
    left -= share;
    return share;
  });
}

// An empty month means the whole period.
function calculateSiteProfit({ month, to = month, salesRows, expenseRows, reportRows, employeeRows, maxSites = MAX_SITES, budgets = [] }) {
  const { records, held, sales, expenses, siteLabel } = readFinancialRecords({ salesRows, expenseRows, includeSiteNames: true });
  const rates = readDayRates(employeeRows);
  const sites = new Map();
  const site = (name) => {
    if (!sites.has(name)) sites.set(name, { name, salesYen: 0, expenseYen: 0, laborYen: 0 });
    return sites.get(name);
  };

  let possibleDoubleYen = 0;
  for (const record of records.filter((item) => inPeriod(item.date, month, to))) {
    site(record.project)[record.kind === "revenue" ? "salesYen" : "expenseYen"] += record.amountYen;
    if (record.isLabor) possibleDoubleYen += record.amountYen;
  }

  const monthReports = readDailyReports(reportRows).filter((report) => inPeriod(report.workDate, month, to));
  const reports = monthReports.filter((report) => report.employeeId && workingTime(report))
    .map((report) => ({ ...report, minutes: workingTime(report).minutes, site: siteLabel({ id: "", name: report.siteName }) }));
  let daysWithoutRate = 0;
  for (const day of groupBy(reports, (report) => report.employeeId + "\n" + report.workDate).values()) {
    const rate = rates.get(day[0].employeeId);
    if (!rate) daysWithoutRate++;
    divide(rate || 0, day.map((report) => report.minutes)).forEach((share, i) => { site(day[i].site).laborYen += share; });
  }
  // The largest head count written for a site and day, less the people who reported themselves.
  let peopleWithoutReport = 0;
  for (const day of groupBy(reports, (report) => report.site + "\n" + report.workDate).values()) {
    const written = Math.max(...day.map((report) => Number.isFinite(report.workerCount) ? report.workerCount : 0));
    peopleWithoutReport += Math.max(0, written - new Set(day.map((report) => report.employeeId)).size);
  }

  // The latest budget for a site is the one in force.
  const budgetBySite = new Map(budgets.map((budget) => [siteLabel({ id: "", name: budget.siteName }), budget.amountYen]));
  for (const name of budgetBySite.keys()) site(name).budgetYen = budgetBySite.get(name);
  for (const { siteName } of budgets) if (siteLabel.isAmbiguous(siteName)) site(siteLabel({ id: "", name: siteName })).ambiguous = true;

  // Only sites already listed: what is left out is not added to any amount.
  for (const item of held.filter((record) => record.kind === "expense" && inPeriod(record.date, month, to))) {
    if (!sites.has(item.project)) continue;
    const entry = site(item.project);
    entry.heldExpense = { count: (entry.heldExpense?.count || 0) + 1, yen: (entry.heldExpense?.yen || 0) + item.amountYen,
      refundYen: (entry.heldExpense?.refundYen || 0) + Math.min(0, item.amountYen) };
  }

  const list = [...sites.values()].map((item) => ({ ...item, profitYen: item.salesYen - item.expenseYen - item.laborYen }))
    .sort((a, b) => b.salesYen - a.salesYen || a.profitYen - b.profitYen);
  const sum = (key) => list.reduce((total, item) => total + item[key], 0);
  const heldOf = (kind) => {
    const found = held.filter((item) => item.kind === kind && inPeriod(item.date, month, to));
    return { count: found.length, yen: found.reduce((total, item) => total + item.amountYen, 0) };
  };
  return {
    held: { sales: heldOf("revenue"), expenses: heldOf("expense") },
    total: { salesYen: sum("salesYen"), expenseYen: sum("expenseYen"), laborYen: sum("laborYen"), profitYen: sum("profitYen") },
    sites: list.slice(0, maxSites), siteCount: list.length,
    daysWithoutRate, peopleWithoutReport, possibleDoubleYen,
    // Rows without a readable date could belong to any month.
    skipped: { sales: sales.skipped, expenses: expenses.skipped, reports: monthReports.length - reports.length + countUnreadableReports(reportRows) }
  };
}

async function readSiteProfit({ input, callSheets }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input?.month || "")) throw Object.assign(new Error("Invalid month"), { statusCode: 400 });
  requireAdmin(await requireLink(input.lineUserId, callSheets));
  const [salesRows, expenseRows, reportRows, employeeRows] = await Promise.all(
    [SALES_SHEET, EXPENSE_SHEET, DAILY_REPORT_SHEET, EMPLOYEE_SHEET]
      .map((sheetName) => readAllRows((range) => callSheets("readRows", range), sheetName)));
  return { ok: true, month: input.month, ...calculateSiteProfit({ month: input.month, salesRows, expenseRows, reportRows, employeeRows }) };
}

module.exports = { readSiteProfit, calculateSiteProfit };
