"use strict";
// Working days and hours taken from the daily reports. Administrators see everyone,
// other employees only themselves. This is a summary, not a payroll calculation.
const { readAllRows } = require("./sheet-rows");
const { DAILY_REPORT_SHEET, EMPLOYEE_SHEET, readDailyReports, readEmployees, countUnreadableReports } = require("./company-reader");
const { parseDate, inPeriod, plainSiteName } = require("./financial-sheet-reader");
const { requireLink, requireAdmin, readActiveLinks } = require("./line-finance-entry");

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function clock(text) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  return match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
}

// Minutes from midnight; work that passes midnight ends after 1440.
function workingTime(report) {
  const start = clock(report.startTime);
  const end = clock(report.endTime);
  if (![start, end, report.breakMinutes].every(Number.isFinite) || report.breakMinutes < 0) return null;
  const finish = end < start ? end + 1440 : end;
  return { start, finish, minutes: Math.max(0, finish - start - report.breakMinutes) };
}

// The same rule as the company's earlier sheet: over 8 hours in a day is overtime and
// counts 1.25 times in the man-days. For reference only, not for calculating wages.
const NORMAL_MINUTES = 480;
const OVERTIME_RATE = 1.25;
function manDays(minutes) {
  const overtime = Math.max(0, minutes - NORMAL_MINUTES);
  return Math.round((minutes - overtime + overtime * OVERTIME_RATE) / NORMAL_MINUTES * 100) / 100;
}

function summarizeAttendance(reports) {
  const people = new Map();
  const sites = new Map();
  let skipped = 0;
  for (const report of reports) {
    const time = workingTime(report);
    if (!report.employeeId || !time || !(report.workerCount > 0)) { skipped++; continue; }
    if (!people.has(report.employeeId)) people.set(report.employeeId, { name: report.employeeName, days: new Map() });
    const { days } = people.get(report.employeeId);
    if (!days.has(report.workDate)) days.set(report.workDate, []);
    days.get(report.workDate).push(time);
    const site = plainSiteName(report.siteName || "");
    if (!sites.has(site)) sites.set(site, { name: report.siteName || "現場の記載なし", workers: 0, seen: new Set(), overlaps: 0 });
    const total = sites.get(site);
    total.workers += report.workerCount;
    if (total.seen.has(report.workDate)) total.overlaps++;
    total.seen.add(report.workDate);
  }
  return {
    skipped,
    people: [...people.values()].map(({ name, days }) => {
      const list = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([date, times]) => {
        const sorted = [...times].sort((a, b) => a.start - b.start);
        return {
          date,
          minutes: times.reduce((sum, time) => sum + time.minutes, 0),
          // Two reports for the same hours are both counted, so they are pointed out.
          overlapping: sorted.some((time, i) => sorted.slice(0, i).some((earlier) => earlier.finish > time.start))
        };
      });
      return {
        name, days: list, minutes: list.reduce((sum, day) => sum + day.minutes, 0),
        overtimeMinutes: list.reduce((sum, day) => sum + Math.max(0, day.minutes - NORMAL_MINUTES), 0),
        // Added in hundredths, so that the total has no rounding noise.
        manDays: list.reduce((sum, day) => sum + Math.round(manDays(day.minutes) * 100), 0) / 100
      };
    }).sort((a, b) => a.name.localeCompare(b.name, "ja")),
    sites: [...sites.values()].map(({ name, workers, overlaps }) => ({ name, workers, overlaps }))
      .sort((a, b) => b.workers - a.workers)
  };
}

function summarizeCompanyAttendance(month, rows, to = month) {
  const { people, sites, skipped } = summarizeAttendance(readDailyReports(rows).filter((report) => inPeriod(report.workDate, month, to)));
  return {
    sites,
    // A row without a readable date could belong to any month.
    skipped: skipped + countUnreadableReports(rows),
    people: people.map(({ name, days, minutes, overtimeMinutes, manDays }) => ({
      name, minutes, overtimeMinutes, manDays, dayCount: days.length, overlappingDays: days.filter((day) => day.overlapping).length
    }))
  };
}

async function readMonthlyAttendance({ input, callSheets }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input?.month || "")) throw fail(400, "Invalid month");
  const link = await requireLink(input.lineUserId, callSheets);
  if (!link.isAdmin && !link.employeeId) throw fail(403, "従業員情報を確認できません");
  const rows = await readAllRows((range) => callSheets("readRows", range), DAILY_REPORT_SHEET);
  if (link.isAdmin) return { ok: true, scope: "company", month: input.month, ...summarizeCompanyAttendance(input.month, rows) };
  const { people, skipped } = summarizeAttendance(readDailyReports(rows).filter((report) =>
    report.workDate.startsWith(input.month) && report.employeeId === link.employeeId));
  return { ok: true, scope: "own", month: input.month, skipped, person: people[0] || null };
}

// People who can report in LINE but have no report for the date.
async function listMissingReports({ input, callSheets }) {
  if (typeof input?.date !== "string" || parseDate(input.date) !== input.date) throw fail(400, "Invalid date");
  requireAdmin(await requireLink(input.lineUserId, callSheets));
  const read = (sheetName) => readAllRows((range) => callSheets("readRows", range), sheetName);
  const [links, reportRows, employeeRows] = await Promise.all([
    readActiveLinks(callSheets), read(DAILY_REPORT_SHEET), read(EMPLOYEE_SHEET)
  ]);
  const reported = new Set(readDailyReports(reportRows)
    .filter((report) => report.workDate === input.date).map((report) => report.employeeId));
  const retired = new Set(readEmployees(employeeRows)
    .filter((employee) => employee.status === "無効").map((employee) => employee.employeeId));
  const expected = new Map(links.filter((link) => !link.isAdmin && link.employeeId && !retired.has(link.employeeId))
    .map((link) => [link.employeeId, link.employeeName]));
  const missing = [...expected].filter(([employeeId]) => !reported.has(employeeId));
  return { ok: true, date: input.date, expected: expected.size, missing: missing.map(([, name]) => name) };
}

module.exports = { workingTime, readMonthlyAttendance, listMissingReports, summarizeCompanyAttendance };
