"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("./server");
const { DAILY_REPORT_HEADERS, EMPLOYEE_HEADERS } = require("./core/company-reader");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");

const TOKEN = "t".repeat(40);
const OWNER = "o".repeat(40);

async function start(t, { ownerToken = OWNER, change = () => {} } = {}) {
  const sheets = {
    "04 売上": [SALES_HEADERS, ["SA", "2026-12-01", "", "A邸", "", "工事", 100000, 0, 100000, "", "", ""], ["SA", "2026-11-01", "", "A邸", "", "工事", 7, 0, 7, "", "", ""]],
    "05 経費": [EXPENSE_HEADERS, ["EX", "2026-12-02", "", "A邸", "材料費", "品", "", 10000, 0, 10000, "", "", "", ""]],
    "03 日報": [DAILY_REPORT_HEADERS, ["DR-1", "", "2026-12-01", "E1", "社員B", "A邸", "作業", "08:00", "17:00", 60, 1, "", "", ""]],
    "01 従業員": [EMPLOYEE_HEADERS, ["E1", "社員B", "", "", "", "21234", "", "", "", "有効", ""]]
  };
  change(sheets);
  const calls = [];
  const app = createServer({
    token: TOKEN, ownerToken, sheetsUrl: "https://script.google.com/macros/s/x/exec", sheetsToken: "s".repeat(64),
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      if (body.action === "listSheets") return Response.json({ ok: true, sheets: Object.keys(sheets) });
      const rows = sheets[body.sheetName];
      return Response.json(rows ? { ok: true, rows: rows.slice(body.startRow - 1), total: rows.length } : { ok: false, error: "Sheet not found" });
    }
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => app.close(resolve)));
  const file = (type, month, token = OWNER) => fetch(`http://127.0.0.1:${app.address().port}/v1/company/monthly/file?type=${type}&month=${month}`, { headers: { Authorization: `Bearer ${token}` } });
  const get = async (month, token = OWNER, method = "GET") => {
    const response = await fetch(`http://127.0.0.1:${app.address().port}/v1/company/monthly?month=${month}`, { method, headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, body: await response.json() };
  };
  return { get, file, calls };
}

test("the owner sees one month's profit and attendance together", async (t) => {
  const { get, calls } = await start(t);
  const { status, body } = await get("2026-12");
  assert.equal(status, 200);
  assert.deepEqual(body.profit.total, { salesYen: 100000, expenseYen: 10000, laborYen: 21234, profitYen: 68766 });
  assert.deepEqual(body.attendance.people, [{ name: "社員B", minutes: 480, overtimeMinutes: 0, manDays: 1, dayCount: 1, overlappingDays: 0 }]);
  assert.equal(calls.filter((call) => call.sheetName === "03 日報").length, 1, "the reports are read once");
  assert.ok(calls.every((call) => ["readRows", "listSheets"].includes(call.action)), "nothing is written");
});

test("the general API token cannot see labour cost, and the month is checked", async (t) => {
  const { get, calls } = await start(t);
  assert.equal((await get("2026-12", TOKEN)).status, 401);
  assert.equal((await get("2026-13")).status, 400);
  assert.equal((await get("2026-12", OWNER, "POST")).status, 405);
  assert.equal(calls.length, 0);
  assert.equal((await (await start(t, { ownerToken: "" })).get("2026-12", TOKEN)).status, 503);
});

test("a broken sheet empties only the part that needs it", async (t) => {
  const broken = await start(t, { change: (sheets) => { delete sheets["04 売上"]; } });
  const { status, body } = await broken.get("2026-12");
  assert.equal(status, 200);
  assert.equal(body.profit, null);
  assert.equal(body.attendance.people.length, 1);
  assert.equal(body.accounting, null);
  const noReports = await start(t, { change: (sheets) => { delete sheets["03 日報"]; } });
  const partial = (await noReports.get("2026-12")).body;
  assert.deepEqual([partial.profit, partial.attendance], [null, null]);
  assert.equal(partial.accounting.salesTax[0].netYen, 100000);
  const none = await start(t, { change: (sheets) => { delete sheets["03 日報"]; delete sheets["04 売上"]; } });
  assert.equal((await none.get("2026-12")).status, 503);
});

test("the report and journal files are for the owner and never contain pay per day", async (t) => {
  const { file, calls } = await start(t, { change: (sheets) => { sheets["01 従業員"].push(["E2", "未出勤C", "", "", "", "33333", "", "", "", "有効", ""]); } });
  for (const type of ["report", "journal"]) assert.equal((await file(type, "2026-12", TOKEN)).status, 401);
  assert.equal(calls.length, 0);
  assert.equal((await file("other", "2026-12")).status, 400);
  const report = await file("report", "2026-12");
  assert.match(report.headers.get("content-disposition"), /one-report-2026-12\.csv/);
  const text = await report.text();
  assert.match(text, /"合計",100000,10000,21234,68766/);
  assert.match(text, /"社員B",1,480,0/);
  assert.match(text, /税理士の確認が必要/);
  assert.doesNotMatch(text, /33333|未出勤C/);
  assert.match(await (await file("journal", "2026-12")).text(), /"2026-12-01","売掛金","売上高",100000/);
});

test("a period of up to 12 months shows the total and each month", async (t) => {
  const { get, file, calls } = await start(t);
  const { body } = await get("2026-11&to=2026-12");
  assert.equal(body.profit.total.salesYen, 100007);
  assert.deepEqual(body.profit.months, [
    { month: "2026-11", salesYen: 7, expenseYen: 0, laborYen: 0, profitYen: 7 },
    { month: "2026-12", salesYen: 100000, expenseYen: 10000, laborYen: 21234, profitYen: 68766 }
  ]);
  assert.equal(body.accounting.salesTax[0].netYen, 100007);
  assert.equal(body.attendance.people[0].dayCount, 1);
  assert.equal((await get("2026-01&to=2026-12")).body.profit.months.length, 12);
  assert.deepEqual((await get("2026-10&to=2027-01")).body.profit.months.map((line) => line.month), ["2026-10", "2026-11", "2026-12", "2027-01"]);
  const report = await file("report", "2026-11&to=2026-12");
  assert.match(report.headers.get("content-disposition"), /one-report-2026-11_2026-12\.csv/);
  assert.match(await report.text(), /2026-11〜2026-12 月次レポート[\s\S]*"2026-11",7,0,0,7/);
  const before = calls.length;
  for (const period of ["2026-01&to=2027-01", "2026-12&to=2026-11", "2026-12&to=x"]) assert.equal((await get(period)).status, 400, period);
  assert.equal(calls.length, before);
});
