"use strict";
// Budgets for each site, compared with all expenses and labour so far. Administrators only.
const { readAllRows } = require("./sheet-rows");
const { DAILY_REPORT_SHEET, EMPLOYEE_SHEET } = require("./company-reader");
const { SALES_SHEET, EXPENSE_SHEET, parseYen } = require("./financial-sheet-reader");
const { requireLink, requireAdmin } = require("./line-finance-entry");
const { calculateSiteProfit } = require("./site-profit");

const BUDGET_SHEET = "17 現場予算";
const BUDGET_HEADERS = ["予算ID", "登録日時", "現場名", "予算（税抜）", "登録者LINEユーザーID"];
const PAGE_SIZE = 10;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

async function saveBudget({ input, callSheets, now = () => new Date() }) {
  const { budgetId, siteName, amountYen, lineUserId } = input || {};
  if (typeof budgetId !== "string" || !/^BU-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(budgetId) ||
      typeof siteName !== "string" || !siteName.trim() || siteName.length > 100 ||
      !Number.isSafeInteger(amountYen) || amountYen < 0 || amountYen > 10_000_000_000) throw fail(400, "入力内容を確認してください");
  requireAdmin(await requireLink(lineUserId, callSheets));
  const { saved, reason } = await callSheets("appendBudget", { row: [budgetId, now().toISOString(), siteName.trim(), amountYen, lineUserId] });
  return { ok: true, saved: saved === true, reason: reason || "" };
}

function readBudgets(rows) {
  const header = (rows[0] || []).slice(0, BUDGET_HEADERS.length).map((value) => String(value).trim());
  if (JSON.stringify(header) !== JSON.stringify(BUDGET_HEADERS)) throw fail(503, "予算シートの見出しを確認してください");
  const filled = rows.slice(1).filter((row) => row.some((value) => String(value ?? "").trim()));
  const budgets = filled.map((row) => ({ siteName: String(row[2] ?? "").trim(), amountYen: parseYen(row[3]) }))
    .filter((budget) => budget.siteName && budget.amountYen !== null);
  return { budgets, skipped: filled.length - budgets.length };
}

async function listBudgets({ input, callSheets }) {
  const { offset = 0 } = input || {};
  if (!Number.isSafeInteger(offset) || offset < 0) throw fail(400, "Invalid budget search");
  requireAdmin(await requireLink(input.lineUserId, callSheets));
  const empty = { ok: true, total: 0, sites: [], overCount: 0, skipped: {} };
  if (!(await callSheets("listSheets")).sheets.includes(BUDGET_SHEET)) return empty;
  const read = (sheetName) => readAllRows((range) => callSheets("readRows", range), sheetName);
  const [budgetRows, salesRows, expenseRows, reportRows, employeeRows] =
    await Promise.all([BUDGET_SHEET, SALES_SHEET, EXPENSE_SHEET, DAILY_REPORT_SHEET, EMPLOYEE_SHEET].map(read));
  const { budgets, skipped } = readBudgets(budgetRows);
  const result = calculateSiteProfit({ month: "", salesRows, expenseRows, reportRows, employeeRows, budgets, maxSites: Infinity });
  const sites = result.sites.filter((site) => site.budgetYen > 0)
    .map(({ name, budgetYen, expenseYen, laborYen, ambiguous = false, heldExpense }) => ({ name, ambiguous, heldExpense, budgetYen, expenseYen, laborYen, usedYen: expenseYen + laborYen }))
    .sort((a, b) => b.usedYen / b.budgetYen - a.usedYen / a.budgetYen);
  // A held refund could still bring the site back within its budget.
  const isOver = (site) => site.usedYen + (site.heldExpense?.refundYen || 0) > site.budgetYen;
  return {
    ok: true, total: sites.length, sites: sites.slice(offset, offset + PAGE_SIZE),
    // Costs of an ambiguous site or one with held expenses are only partly known, so it is over budget only when that part already is.
    unknownCount: sites.filter((site) => (site.ambiguous || site.heldExpense) && !isOver(site)).length,
    overCount: sites.filter(isOver).length,
    heldExpenses: result.held.expenses,
    daysWithoutRate: result.daysWithoutRate, peopleWithoutReport: result.peopleWithoutReport,
    skipped: { expenses: result.skipped.expenses, reports: result.skipped.reports, budgets: skipped }
  };
}

module.exports = { saveBudget, listBudgets, BUDGET_HEADERS };
