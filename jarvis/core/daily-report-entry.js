"use strict";
// Saving, listing, correcting and cancelling daily reports. The caller has
// already verified the LINE user ID; the employee comes from the link sheet.
const { parseDate } = require("./financial-sheet-reader");
const { requireLink } = require("./line-finance-entry");

const LINK_SHEET = "13 LINE連携";
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const TEXT_LIMITS = { siteName: 100, workDetails: 2000, equipment: 300, materials: 500, notes: 1000 };
// Older reports have short IDs such as DR-1.
const REPORT_ID = /^DR-[\w-]{1,60}$/;
const CHANGE_ID = /^DC-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function parseReport(input) {
  const text = (key) => typeof input?.[key] === "string" ? input[key].trim() : "";
  const report = {
    workDate: text("workDate"), siteName: text("siteName"), workDetails: text("workDetails"),
    startTime: text("startTime"), endTime: text("endTime"),
    breakMinutes: Number(input?.breakMinutes), workerCount: Number(input?.workerCount),
    equipment: text("equipment"), materials: text("materials"), notes: text("notes")
  };
  const within = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(report.workDate) || !parseDate(report.workDate) ||
      !report.siteName || !report.workDetails || !TIME.test(report.startTime) || !TIME.test(report.endTime) ||
      !within(report.breakMinutes, 0, 600) || !within(report.workerCount, 1, 100) ||
      Object.entries(TEXT_LIMITS).some(([key, max]) => report[key].length > max)) {
    throw fail(400, "入力内容を確認してください");
  }
  return report;
}

async function findEmployee(lineUserId, callSheets) {
  const linked = await callSheets("readRows", { sheetName: LINK_SHEET, startRow: 1, numRows: 100 });
  const rows = Array.isArray(linked.rows) ? linked.rows : [];
  const header = rows[0] || [];
  const [line, employee, status] = ["LINEユーザーID", "従業員ID", "状態"].map((name) => header.indexOf(name));
  if ([line, employee, status].some((index) => index < 0)) throw fail(503, "LINE連携シートの見出しを確認してください");
  const cell = (row, index) => String(row[index] || "").trim();
  const link = rows.slice(1).find((row) => Array.isArray(row) && cell(row, line) === lineUserId && cell(row, status) === "有効");
  if (!link) throw fail(403, "有効な従業員LINE連携が必要です。管理者に確認してください。");
  const found = { employeeId: cell(link, employee), employeeName: cell(link, 4) };
  if (!found.employeeId || !found.employeeName) throw fail(403, "従業員情報を確認できません。管理者に確認してください。");
  return found;
}

// The same reportId sent again is not saved twice.
async function saveReport({ input, lineUserId, reportId, callSheets, now = () => new Date() }) {
  const report = parseReport(input);
  const { employeeId, employeeName } = await findEmployee(lineUserId, callSheets);
  const saved = await callSheets("appendDailyReport", {
    report: { reportId, recordedAt: now().toISOString(), employeeId, employeeName, ...report }
  });
  return { ok: true, reportId, employeeName, workDate: report.workDate, saved: saved.saved === true };
}

// Sheets may display a stored date as 2026/12/31 and a time as 8:00 or 8:00:00.
function normalizeTime(value) {
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(String(value ?? "").trim());
  return match ? match[1].padStart(2, "0") + ":" + match[2] : "";
}

// Administrators may list and change everyone's reports, others only their own.
async function findScope(lineUserId, callSheets) {
  const link = await requireLink(lineUserId, callSheets);
  if (!link.isAdmin && !link.employeeId) throw fail(403, "従業員情報を確認できません。管理者に確認してください。");
  return link;
}

async function listReports({ input, callSheets }) {
  const { reportId, from, to, keyword, offset = 0 } = input || {};
  const isDate = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  if ((reportId !== undefined && !REPORT_ID.test(reportId)) ||
      ((from !== undefined || to !== undefined) && !(isDate(from) && isDate(to))) ||
      (keyword !== undefined && (typeof keyword !== "string" || keyword.length > 100)) ||
      !Number.isSafeInteger(offset) || offset < 0) throw fail(400, "Invalid daily report search");
  const link = await findScope(input.lineUserId, callSheets);
  const { total, reports } = await callSheets("listDailyReports", {
    ...(link.isAdmin ? { adminLineUserId: input.lineUserId } : { employeeId: link.employeeId }),
    reportId, from, to, keyword, offset
  });
  return {
    ok: true,
    scope: link.isAdmin ? "all" : "own",
    total,
    reports: reports.map((report) => ({
      reportId: report.reportId,
      // Without a usable ID the row cannot be told apart from others.
      selectable: REPORT_ID.test(report.reportId),
      version: report.version,
      employeeName: report.employeeName,
      workDate: parseDate(report.workDate) || "",
      startTime: normalizeTime(report.startTime),
      endTime: normalizeTime(report.endTime),
      breakMinutes: Number(report.breakMinutes),
      workerCount: Number(report.workerCount),
      ...Object.fromEntries(Object.keys(TEXT_LIMITS).map((key) => [key, String(report[key] ?? "")]))
    }))
  };
}

async function changeReport({ input, callSheets }) {
  if (!["correct", "cancel"].includes(input?.operation) || typeof input.version !== "string" || input.version.length > 40 ||
      !REPORT_ID.test(input.reportId || "") || !CHANGE_ID.test(input.changeId || "")) throw fail(400, "Invalid daily report change");
  const report = input.operation === "correct" ? parseReport(input.report) : undefined;
  const link = await findScope(input.lineUserId, callSheets);
  const { found, changed, cancelled } = await callSheets("changeDailyReport", {
    operation: input.operation, reportId: input.reportId, changeId: input.changeId, version: input.version,
    lineUserId: input.lineUserId, ...(!link.isAdmin && { employeeId: link.employeeId }), report
  });
  return { ok: true, found: found === true, changed: changed === true, cancelled: cancelled === true };
}

module.exports = { saveReport, listReports, changeReport };
