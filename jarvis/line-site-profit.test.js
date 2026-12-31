"use strict";
// Site profit with labour, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF, UNLINKED } = require("./line-flow-fixture");
const { DAILY_REPORT_HEADERS, EMPLOYEE_HEADERS } = require("./core/company-reader");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const bot = require("../line-site-profit");

const NOW = Date.parse("2026-12-31T03:00:00Z");
let number = 0;
const sale = (date, site, net, id = "") => ["SA-" + ++number, date, id, site, "", "工事", net, 0, net, "", "", ""];
const expense = (date, site, net, category = "材料費") => ["EX-" + ++number, date, "", site, category, "品", "", net, 0, net, "", "", "", ""];
const report = (date, employee, site, start, end, workers = 1) =>
  ["DR-" + ++number, "", date, employee, "氏名", site, "作業", start, end, 0, workers, "", "", ""];
const employee = (id, rate) => [id, "氏名" + id, "", "", "", rate, "", "", "", "有効", ""];

async function start(t, { sales = [], expenses = [], reports = [], employees = [employee("E1", "¥20,000"), employee("E2", "15000")] }) {
  const flow = await startFlow(t, bot, {
    "04 売上": [[...SALES_HEADERS], ...sales], "05 経費": [[...EXPENSE_HEADERS], ...expenses],
    "03 日報": [[...DAILY_REPORT_HEADERS], ...reports], "01 従業員": [[...EMPLOYEE_HEADERS], ...employees]
  });
  return async (user, message = "今月の収支") => (await bot.handleCommand(message, user, NOW)).text;
}

test("labour is the pay per day, divided between the day's sites by working time", async (t) => {
  const ask = await start(t, {
    sales: [sale("2026-12-01", "A邸", 100000, "P1"), sale("2026-11-01", "A邸", 7)],
    expenses: [expense("2026/12/2", "Ａ邸", 10000)],
    reports: [
      report("2026-12-01", "E1", "A邸", "08:00", "17:00"), report("2026-12-01", "E2", "A邸", "08:00", "17:00"),
      report("2026-12-02", "E1", "A邸", "08:00", "14:00"), report("2026-12-02", "E1", "B邸", "14:00", "16:00"),
      report("2026-11-30", "E1", "A邸", "08:00", "17:00")
    ]
  });
  const text = await ask(ADMIN);
  // E1 two days and E2 one day: 55,000, of which 5,000 is the two hours at B邸.
  assert.match(text, /2026年12月の収支\(税抜\)\n\n差引:35,000円\n売上100,000円 − 経費10,000円 − 人件費55,000円/);
  assert.match(text, /・A邸（P1）\n 差引40,000円\n 売上100,000円 − 経費10,000円 − 人件費50,000円/);
  assert.match(text, /・B邸\n 差引-5,000円\n 売上0円 − 経費0円 − 人件費5,000円/);
  assert.doesNotMatch(text, /⚠|氏名|20,000円|15,000円/, "nobody's pay is shown");
});

test("two reports for one site and day cost one day, and no yen is lost when dividing", async (t) => {
  const ask = await start(t, {
    employees: [employee("E1", "10000")],
    reports: [
      report("2026-12-01", "E1", "A邸", "08:00", "12:00"), report("2026-12-01", "E1", "A邸", "13:00", "17:00"),
      report("2026-12-02", "E1", "A邸", "07:00", "08:00"), report("2026-12-02", "E1", "B邸", "08:00", "09:00"), report("2026-12-02", "E1", "C邸", "09:00", "10:00")
    ]
  });
  assert.match(await ask(ADMIN), /差引:-20,000円\n売上0円 − 経費0円 − 人件費20,000円/);
});

test("labour that is missing or may be counted twice is pointed out", async (t) => {
  const ask = await start(t, {
    employees: [employee("E1", "20000"), employee("E2", "")],
    expenses: [expense("2026-12-01", "A邸", 30000, "外注費"), expense("いつか", "A邸", 1)],
    reports: [
      report("2026-12-01", "E1", "A邸", "08:00", "17:00", 4), report("2026-12-01", "E2", "A邸", "08:00", "17:00", 4),
      report("2026-12-03", "E1", "A邸", "未定", "17:00")
    ]
  });
  const text = await ask(ADMIN);
  assert.match(text, /単価が空欄の人:1日分/);
  assert.match(text, /本人の日報がない人:延べ2人/);
  assert.match(text, /外注費や給与が30,000円/);
  assert.match(text, /入っていないもの:経費1件、日報1件/);
});

test("only administrators can see it", async (t) => {
  const ask = await start(t, { sales: [sale("2026-12-01", "A邸", 100000)] });
  for (const user of [STAFF, UNLINKED]) assert.equal(await ask(user), "収支を確認できるのは管理者だけです。");
  assert.match(await ask(ADMIN, "13月の収支"), /1〜12/);
  const source = { type: "user", userId: ADMIN };
  for (const message of ["収支", "先月の現場別収支", "2025年3月の収支"]) assert.equal(bot.handles(message, source), true, message);
  assert.equal(bot.handles("収支を改善する方法", source), false);
});

test("artificial turf and sunlight work are not taken for labour cost", async (t) => {
  const row = (item) => ["EX-" + item, "2026-12-01", "", "A邸", "材料費", item, "", 100, 0, 100, "", "", "", ""];
  const ask = await start(t, { expenses: [row("人工芝"), row("日当たり改善の窓")] });
  assert.doesNotMatch(await ask(ADMIN), /二重の可能性/);
});

test("entries with a repeated ID or a wrong amount are left out, in the month of each row, and shown", async (t) => {
  const twice = sale("2026-12-01", "A邸", 5000);
  const wrong = expense("2026-12-02", "A邸", 300);
  wrong[9] = 999;
  const noTax = expense("2026-12-03", "A邸", 40);
  noTax[8] = "";
  noTax[9] = 44;
  const ask = await start(t, {
    sales: [sale("2026-12-01", "A邸", 1000), twice, [twice[0], "2026-11-30", ...twice.slice(2)]], expenses: [wrong, noTax, expense("2026-12-04", "A邸", 60)]
  });
  const text = await ask(ADMIN);
  assert.match(text, /差引:900円\n売上1,000円 − 経費100円/);
  assert.match(text, /保留にし、入れていないもの:売上1件 5,000円、経費1件 300円。/);
  assert.match(await ask(ADMIN, "先月の収支"), /差引:0円[\s\S]*入れていないもの:売上1件 5,000円。/);
});
