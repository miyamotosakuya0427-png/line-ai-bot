"use strict";
// The monthly summary, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, OWNER_TOKEN, ADMIN, STAFF, OTHER, UNLINKED } = require("./line-flow-fixture");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const bot = require("../line-summary");

const NOW = Date.parse("2026-12-31T03:00:00Z");
const REPORT_HEADERS = require("node:fs").readFileSync(require.resolve("../apps-script/Code.gs"), "utf8")
  .match(/const DAILY_REPORT_HEADERS = (\[[\s\S]*?\]);/)[1];
let recordNumber = 0;
const withTax = (net) => [net, Math.floor(net / 10), net + Math.floor(net / 10)];
const sale = (date, site, net) => ["SA-" + ++recordNumber, date, "", site, "", "工事", ...withTax(net), "", "", ""];
const expense = (date, site, net) => ["EX-" + ++recordNumber, date, "", site, "経費", "材料", "", ...withTax(net), "", "", "", ""];
const report = (date, employee, site, start, end, workers = 1) =>
  ["DR", "", date, employee, "", site, "作業", start, end, 60, workers, "", "", ""];

async function start(t, { sales = [], expenses = [], reports = [], extra = {} } = {}) {
  const flow = await startFlow(t, bot, {
    "04 売上": [[...SALES_HEADERS], ...sales],
    "05 経費": [[...EXPENSE_HEADERS], ...expenses],
    "03 日報": [JSON.parse(REPORT_HEADERS), ...reports],
    ...extra
  });
  return { ...flow, ask: (user, message = "今月の集計", now = NOW) => bot.handleCommand(message, user, now) };
}

test("an administrator sees the company's month, counting only that month", async (t) => {
  const { ask } = await start(t, {
    // The first instant of January in Japan is still December in UTC.
    sales: [sale("2026-12-01", "A邸", 1000000), sale(new Date("2026-12-30T15:00:00Z"), "B邸", 200000),
      sale(new Date("2026-12-31T15:00:00Z"), "A邸", 7), sale("2026/11/30", "A邸", 9)],
    expenses: [expense("2026/12/5", "A邸", 300000), expense("2026-12-06", "", 1000)],
    reports: [report("2026-12-01", "EMP901", "A邸", "08:00", "17:00", 3), report("2026-12-01", "EMP902", "A邸", "08:00", "17:00", 2)]
  });
  const { text, choices } = await ask(ADMIN);
  assert.match(text, /^2026年12月の集計/);
  assert.match(text, /売上:1,200,000円\(税込1,320,000円、2件\)/);
  assert.match(text, /経費:301,000円\(税込331,100円、2件\)/);
  assert.match(text, /差額:899,000円/);
  assert.match(text, /日報:2件\(提出者2人\)\n延べ人数:5人[^\n]*\n※同じ日・同じ現場[^\n]*1件/);
  assert.match(text, /A邸\n 売上1,000,000円 \/ 経費300,000円[\s\S]*現場名なし\n 売上0円 \/ 経費1,000円/);
  assert.doesNotMatch(text, /⚠/);
  assert.deepEqual(choices, ["先月の集計"]);
  assert.match((await ask(ADMIN, "先月の集計")).text, /^2026年11月[\s\S]*売上:9円/);
});

test("staff see only their own reports, never company money", async (t) => {
  const { ask } = await start(t, {
    sales: [sale("2026-12-01", "A邸", 1000000)],
    reports: [report("2026-12-01", "EMP901", "A邸", "08:00", "17:30"), report("2026-12-02", "EMP901", "A邸", "22:00", "5:00:00"),
      report("2026-12-03", "EMP902", "B邸", "08:00", "17:00")]
  });
  const { text } = await ask(STAFF);
  assert.match(text, /あなたの日報\n\n日報:2件\(2日分\)\n作業時間の合計:14時間30分/);
  assert.doesNotMatch(text, /売上|経費|円|邸/);
  assert.match((await ask(OTHER)).text, /日報:1件/);
  assert.match((await ask(UNLINKED)).text, /従業員だけ/);
});

test("more than 100 rows are all counted", async (t) => {
  const { ask } = await start(t, { sales: Array.from({ length: 250 }, (_, i) => sale("2026-12-10", "現場" + i % 7, 10000)) });
  assert.match((await ask(ADMIN)).text, /売上:2,500,000円[^\n]*250件[\s\S]*ほか2現場/);
});

test("unreadable rows and sheets are reported instead of being hidden", async (t) => {
  const { ask, sheets } = await start(t, {
    sales: [sale("12月ごろ", "A邸", 100), sale("2026-12-01", "A邸", 500), [...sale("2026-12-02", "A邸", 0).fill("未定", 6, 7)],
      Array(12).fill("")],
    expenses: [expense("2026-12-01", "A邸", 100)]
  });
  assert.match((await ask(ADMIN)).text, /売上:500円[^\n]*1件[\s\S]*入っていない行があります:売上2行/);
  sheets["05 経費"].rows[0][1] = "日にち";
  const { text } = await ask(ADMIN);
  assert.match(text, /経費:シートを確認できません/);
  assert.doesNotMatch(text, /差額:/);
});

test("expenses waiting for approval are shown separately", async (t) => {
  const headers = [...EXPENSE_HEADERS, "申請者LINEユーザーID", "申請者従業員ID", "申請者", "状態", "処理者LINEユーザーID", "処理日時"];
  const request = (date, status) => [...expense(date, "A邸", 1000), STAFF, "EMP901", "社員B", status, "", ""];
  const flow = await start(t, { extra: { "15 経費申請": [headers, request("2026-12-01", "確認待ち"), request("2026-12-01", "却下"), request("2026-11-01", "確認待ち")] } });
  const { text, choices } = await flow.ask(ADMIN);
  assert.match(text, /経費:0円[\s\S]*承認待ちの経費:1件 税込1,100円/);
  assert.deepEqual(choices, ["先月の集計", "経費承認"]);
});

test("the month is read from the message, across years and full-width digits", async (t) => {
  const { ask } = await start(t);
  const january = Date.parse("2026-12-31T15:00:00Z");
  const title = async (message, now) => (await ask(ADMIN, message, now)).text.split("\n")[0];
  assert.equal(await title("今月の売上", january), "2027年1月の集計");
  assert.equal(await title("先月の集計", january), "2026年12月の集計");
  assert.equal(await title("１２月の経費", january), "2026年12月の集計");
  assert.equal(await title("2025年3月の集計"), "2025年3月の集計");
  assert.equal(await title("経費集計"), "2026年12月の集計");
  assert.match((await ask(ADMIN, "13月の集計")).text, /1〜12/);
  const source = { type: "user", userId: ADMIN };
  for (const message of ["今月の売上を伸ばす方法", "売上 12月1日 A邸 100円", "日報 今日 A邸", "日報一覧"]) {
    assert.equal(bot.handles(message, source), false, message);
  }
  assert.equal(bot.handles("今月の集計", { type: "group", userId: ADMIN }), false);
});

test("a suspended administrator can no longer see the summary", async (t) => {
  const { ask, sheets } = await start(t);
  assert.match((await ask(ADMIN)).text, /集計/);
  sheets["13 LINE連携"].rows[1][7] = "停止";
  assert.match((await ask(ADMIN)).text, /従業員だけ/);
});

test("the sheet side also refuses company totals to anyone but an administrator", async (t) => {
  const { callScript } = await start(t);
  const request = (fields) => callScript({ action: "monthlySummary", month: "2026-12", ...fields });
  assert.equal(request({ adminLineUserId: ADMIN }).ok, true);
  assert.deepEqual(request({ adminLineUserId: STAFF }), { ok: false, error: "Administrator authorization required" });
  assert.equal(request({}).ok, false);
  assert.deepEqual(Object.keys(request({ employeeId: "EMP901" })), ["ok", "reports"]);
});

test("the JARVIS screen and LINE show the same totals beyond 100 rows", async (t) => {
  const many = (make) => Array.from({ length: 250 }, (_, i) => make(i % 2 ? "2026-12-10" : "2026/11/5", i));
  const { ask, sheets } = await start(t, {
    sales: [...many((date, i) => sale(date, "A邸", 1000 + i)), sale("2026-12-11", "A邸", -500), sale("不明", "A邸", 9)],
    expenses: many((date, i) => expense(date, "A邸", 100 + i)),
    reports: many((date) => report(date, "EMP901", "A邸", "8:00", "17:00", 2))
  });
  sheets["03 日報"].rows.slice(1).forEach((row, i) => { row[0] = "DR-" + i; });
  const get = async (path) => (await fetch(process.env.JARVIS_BASE_URL + path, { headers: { Authorization: "Bearer " + OWNER_TOKEN } })).json();
  const { financials } = await get("/v1/company/financials");
  const { analytics } = await get("/v1/company/analytics");
  const text = (await ask(ADMIN)).text;
  const line = (name) => Number(new RegExp(`${name}:(-?[\\d,]+)円`).exec(text)[1].replaceAll(",", ""));
  assert.deepEqual(financials.byProject.map((site) => site.name), ["A邸"], "LINE entries have no site ID");
  const [december] = financials.byMonth;
  assert.equal(december.name, "2026-12");
  assert.deepEqual([december.revenueYen, december.expenseYen, december.profitYen], [line("売上"), line("経費"), line("差額")]);
  assert.deepEqual([financials.salesRecordCount, financials.expenseRecordCount, financials.skippedSalesRows], [251, 250, 1]);
  assert.deepEqual([analytics.reportCount, analytics.workerDays, analytics.estimatedPersonHours], [250, 500, 4000]);
});

test("a broken invoice sheet does not hide sales and expenses on the screen", async (t) => {
  const { INVOICE_HEADERS, PAYMENT_HEADERS } = require("./core/financial-sheet-reader");
  await start(t, { sales: [sale("2026-12-10", "A邸", 5000)], extra: {
    "09 請求": [[...INVOICE_HEADERS], ["I-1", "", "", "不明", "", "", "", "", "", "未定"]], "10 入金": [[...PAYMENT_HEADERS]]
  } });
  const response = await fetch(process.env.JARVIS_BASE_URL + "/v1/company/financials", { headers: { Authorization: "Bearer " + OWNER_TOKEN } });
  const { financials } = await response.json();
  assert.equal(financials.revenueYen, 5000);
  assert.equal(financials.receivables, undefined);
  assert.match(financials.receivablesStatus, /未収金は集計していません/);
});

test("held entries stay out of the summary as in the site profit, and are pointed out", async (t) => {
  const twice = sale("2026-12-01", "A邸", 5000);
  const wrong = expense("2026-12-02", "B邸", 300);
  wrong[9] = 999;
  const { ask } = await start(t, {
    sales: [sale("2026-12-01", "A邸", 1000), twice, [...twice]], expenses: [wrong, expense("2026-12-03", "A邸", 100)]
  });
  const { text, choices } = await ask(ADMIN);
  assert.match(text, /売上:1,000円[^\n]*1件\)\n経費:100円[^\n]*1件\)\n差額:900円/);
  assert.match(text, /・A邸\n 売上1,000円 \/ 経費100円/);
  assert.doesNotMatch(text, /B邸/);
  assert.match(text, /入れていないもの:売上2件、経費1件。「保留一覧」/);
  assert.ok(choices.includes("保留一覧"));
  assert.doesNotMatch((await ask(ADMIN, "先月の集計")).text, /保留/);
  assert.doesNotMatch((await ask(STAFF)).text, /保留|円/);
});

test("sales are totalled even when the Apps Script cannot read their sheet", async (t) => {
  // As with a script made before the tax column could be missing.
  const { summarizeMonth } = require("./core/line-finance-entry");
  const rows = {
    "13 LINE連携": [["", "LINEユーザーID", "", "", "", "", "権限", "状態"], ["L1", ADMIN, "", "E1", "A", "", "管理者", "有効"]],
    "04 売上": [SALES_HEADERS.filter((name) => name !== "消費税"), sale("2026-12-01", "A邸", 1000).filter((_, i) => i !== 7)],
    "05 経費": [EXPENSE_HEADERS]
  };
  const callSheets = async (action, { sheetName }) => action === "readRows" ? { rows: rows[sheetName], total: rows[sheetName].length }
    : { ok: true, sales: null, expenses: { count: 0, net: 0, gross: 0, skipped: 0 }, sites: [], siteCount: 0 };
  const result = await summarizeMonth({ input: { month: "2026-12", lineUserId: ADMIN }, callSheets });
  assert.deepEqual([result.sales.net, result.sales.gross, result.siteCount], [1000, 1100, 1]);
});

test("totals that may include held entries are never shown as settled", async (t) => {
  const twice = sale("2026-12-01", "A邸", 5000);
  // A date that only the Apps Script can read.
  const { ask } = await start(t, { sales: [twice, [...twice]], expenses: [expense(new Date("2026-12-02T00:00:00Z"), "A邸", 100)] });
  const { text, choices } = await ask(ADMIN);
  assert.match(text, /^2026年12月の集計\n\n⚠ 売上・経費・差額は暫定です。[^\n]*IDの重複[^\n]*\n\n売上:10,000円/);
  assert.ok(choices.includes("接続確認"));
  assert.doesNotMatch((await ask(STAFF)).text, /暫定/);
});

test("a sheet that cannot be read a second time leaves the totals provisional", async () => {
  const { summarizeMonth } = require("./core/line-finance-entry");
  const rows = { "13 LINE連携": [["", "LINEユーザーID", "", "", "", "", "権限", "状態"], ["L1", ADMIN, "", "E1", "A", "", "管理者", "有効"]], "04 売上": [SALES_HEADERS] };
  const total = { count: 2, net: 10, gross: 11, skipped: 0 };
  const callSheets = async (action, { sheetName }) => {
    if (action !== "readRows") return { ok: true, sales: total, expenses: total, sites: [], siteCount: 0 };
    if (!rows[sheetName]) throw new Error("Google Sheets request failed");
    return { rows: rows[sheetName], total: rows[sheetName].length };
  };
  const result = await summarizeMonth({ input: { month: "2026-12", lineUserId: ADMIN }, callSheets });
  assert.deepEqual([result.unchecked, result.expenses], [true, total]);
});

test("one site written in different ways is one site, as in the site profit", async (t) => {
  const profit = require("../line-site-profit");
  const withId = expense("2026-12-04", "A邸", 40);
  withId[2] = "S-1";
  const { ask } = await start(t, {
    sales: [sale("2026-12-01", "A邸", 1000), sale("2026-12-02", "B邸", 500)],
    expenses: [expense("2026-12-02", "Ａ邸", 100), expense("2026-12-03", "A 邸", 20), withId, expense("2026-12-05", "", 3)],
    extra: { "01 従業員": [["従業員ID", "氏名", "LINE表示名", "職種", "役職", "単価", "電話番号", "入社日", "登録日", "状態", "備考"]] }
  });
  const { text } = await ask(ADMIN);
  assert.match(text, /・A邸\n 売上1,000円 \/ 経費160円\n・B邸\n 売上500円 \/ 経費0円\n・現場名なし\n 売上0円 \/ 経費3円/);
  assert.doesNotMatch(text, /Ａ邸|A 邸/);
  const profitText = (await profit.handleCommand("今月の収支", ADMIN, NOW)).text;
  assert.match(profitText, /A邸[^\n]*\n 差引840円/);
});

test("different sites are never added together because their names look alike", async (t) => {
  const profit = require("../line-site-profit");
  const long = "長".repeat(60);
  const withId = (row, id) => Object.assign(row, { 2: id });
  const { ask } = await start(t, {
    sales: [sale("2026-12-01", long + "北", 9000), sale("2026-12-01", long + "南", 8000),
      withId(sale("2026-12-01", "A邸", 700), "S-1"), withId(sale("2026-12-01", "A邸", 60), "S-2"), sale("2026-12-01", "A邸（S-1）", 5)],
    extra: { "01 従業員": [["従業員ID", "氏名", "LINE表示名", "職種", "役職", "単価", "電話番号", "入社日", "登録日", "状態", "備考"]] }
  });
  const { text } = await ask(ADMIN);
  for (const line of [`・${long}北\n 売上9,000円`, `・${long}南\n 売上8,000円`, "・A邸（S-1）\n 売上700円", "・A邸（S-2）\n 売上60円", "・A邸（S-1）〔2〕\n 売上5円"]) assert.ok(text.includes(line), line);
  const names = text.match(/^・.+$/gm);
  assert.deepEqual([names.length, new Set(names).size], [5, 5], "every name shown is different");
  const profitText = (await profit.handleCommand("今月の収支", ADMIN, NOW)).text;
  for (const amount of ["9,000", "8,000", "700", "60", "5"]) assert.ok(profitText.includes(`\n 差引${amount}円`), amount);
});
