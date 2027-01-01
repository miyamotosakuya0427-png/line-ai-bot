"use strict";
// Attendance and missing reports, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF, OTHER, UNLINKED } = require("./line-flow-fixture");
const { DAILY_REPORT_HEADERS, EMPLOYEE_HEADERS } = require("./core/company-reader");
const bot = require("../line-attendance");

const NOW = Date.parse("2026-12-31T03:00:00Z");
const NAMES = { EMP901: "社員B", EMP902: "社員C" };
let number = 0;
const report = (date, employee, start, end, { rest = 60, site = "A邸", workers = 1 } = {}) =>
  ["DR-" + ++number, "", date, employee, NAMES[employee], site, "作業", start, end, rest, workers, "", "", ""];
const employee = (id, status) => [id, NAMES[id], "", "", "", "", "", "", "", status, ""];

async function start(t, reports, statuses = {}) {
  const flow = await startFlow(t, bot, {
    "03 日報": [[...DAILY_REPORT_HEADERS], ...reports],
    "01 従業員": [[...EMPLOYEE_HEADERS], ...Object.keys(NAMES).map((id) => employee(id, statuses[id] || "有効"))]
  });
  return { ...flow, ask: async (user, message, now = NOW) => (await bot.handleCommand(message, user, now)).text };
}

test("an administrator sees everyone's days and hours for the month", async (t) => {
  const { ask } = await start(t, [
    report("2026-12-01", "EMP901", "08:00", "12:00", { rest: 0 }), report("2026-12-01", "EMP901", "13:00", "17:30", { rest: 0, site: "B邸" }),
    report("2026/12/2", "EMP901", "22:00", "5:00:00", { workers: 3 }), report("2026-11-30", "EMP901", "08:00", "17:00"),
    report("2026-12-01", "EMP902", "08:00", "17:00"), report("2026-12-03", "EMP902", "未定", "17:00")
  ]);
  const text = await ask(ADMIN, "今月の勤怠");
  assert.match(text, /^2026年12月の勤怠\n/);
  assert.match(text, /・社員B 2日 14時間30分\(残業(0時間)?30分\) 1\.83人工\n・社員C 1日 8時間 1人工\n/);
  assert.match(text, /・A邸 5人\(重複の可能性あり\)\n・B邸 1人/);
  assert.match(text, /集計に入っていない日報:1件/);
  assert.match(text, /給与計算の確定した数字ではありません/);
  assert.match(await ask(ADMIN, "先月の勤怠"), /11月の勤怠[\s\S]*社員B 1日 8時間/);
});

test("staff see only their own days, and reports for the same hours are pointed out", async (t) => {
  const { ask } = await start(t, [
    report("2026-12-02", "EMP901", "08:00", "17:00"), report("2026-12-01", "EMP901", "08:00", "17:00"),
    report("2026-12-01", "EMP901", "16:00", "18:00", { rest: 0 }), report("2026-12-05", "EMP902", "08:00", "17:00")
  ]);
  const text = await ask(STAFF, "勤怠");
  assert.match(text, /あなたの勤怠\n\n出勤:2日\n作業時間:18時間[^\n]*\n残業:2時間\n人工:2\.31\n\n1日 10時間 ※\n2日 8時間\n\n※同じ時間帯/);
  assert.doesNotMatch(text, /社員|邸|5日/);
  assert.doesNotMatch(await ask(OTHER, "勤怠"), /※/);
  assert.match(await ask(OTHER, "1月の勤怠"), /2026年1月[\s\S]*日報はありません/);
  assert.match(await ask(UNLINKED, "勤怠"), /従業員だけ/);
});

test("missing reports list linked staff without a report, for administrators only", async (t) => {
  const { ask, sheets } = await start(t, [report("2026/12/31", "EMP901", "08:00", "17:00"), report("2026-12-30", "EMP902", "08:00", "17:00")]);
  assert.match(await ask(ADMIN, "今日の未提出"), /12月31日[\s\S]*2人中1人\n・社員C\n/);
  assert.match(await ask(ADMIN, "昨日の日報未提出"), /12月30日[\s\S]*・社員B/);
  assert.match(await ask(ADMIN, "１２月２９日の未提出"), /2人中2人/);
  assert.match(await ask(ADMIN, "2月30日の未提出"), /日付を確認/);
  // Just after midnight in Japan it is still the previous day in UTC.
  assert.match(await ask(ADMIN, "未提出", Date.parse("2026-12-30T15:00:00Z")), /12月31日/);
  assert.match(await ask(STAFF, "今日の未提出"), /管理者だけ/);
  sheets["01 従業員"].rows[2][9] = "無効";
  assert.match(await ask(ADMIN, "今日の未提出"), /全員\(1人\)から届いています/);
});

test("only exact commands are taken, so reports and questions still work", () => {
  process.env.JARVIS_BASE_URL = "http://127.0.0.1:1";
  process.env.JARVIS_LINE_BOT_TOKEN = "x";
  const source = { type: "user", userId: ADMIN };
  for (const message of ["勤怠", "今月の勤怠", "2025年3月の勤怠", "日報未提出", "今日の日報の未提出者"]) assert.equal(bot.handles(message, source), true, message);
  for (const message of ["日報 今日 A邸", "日報一覧", "勤怠管理のコツを教えて", "請求書が未提出です"]) assert.equal(bot.handles(message, source), false, message);
  assert.equal(bot.handles("勤怠", { type: "group", userId: ADMIN }), false);
  delete process.env.JARVIS_BASE_URL;
  delete process.env.JARVIS_LINE_BOT_TOKEN;
});

test("figures that an older JARVIS server does not send yet are left out", async (t) => {
  const { ask } = await start(t, []);
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const reply = (result) => { globalThis.fetch = async () => Response.json({ ok: true, month: "2026-12", skipped: 0, ...result }); };
  reply({ scope: "company", sites: [], people: [{ name: "社員B", dayCount: 1, minutes: 540, overlappingDays: 0 }] });
  assert.match(await ask(ADMIN, "勤怠"), /・社員B 1日 9時間\n/);
  reply({ scope: "own", person: { minutes: 540, days: [{ date: "2026-12-01", minutes: 540, overlapping: false }] } });
  assert.match(await ask(STAFF, "勤怠"), /作業時間:9時間\(休憩を除く\)\n\n1日 9時間/);
});

test("one site written in different ways is one site, and the same people written twice are pointed out", async (t) => {
  const { ask } = await start(t, [
    report("2026-12-01", "EMP901", "08:00", "17:00", { workers: 2 }), report("2026-12-01", "EMP902", "08:00", "17:00", { site: "Ａ 邸", workers: 2 }),
    report("2026-12-02", "EMP901", "08:00", "17:00", { site: "B邸" })
  ]);
  const text = await ask(ADMIN, "今月の勤怠");
  assert.match(text, /・A邸 4人\(重複の可能性あり\)\n・B邸 1人\n/);
  assert.doesNotMatch(text, /Ａ/);
});
