"use strict";
// Tax settings, filing deadlines and a rough consumption tax figure, for administrators.
// These are for preparation only; a tax accountant decides the amounts and the filing.
//
// Sources (National Tax Agency):
// - Corporation and consumption tax, two months: publication/pamph/koho/kurashi/html/06_1.htm, taxanswer/shohi/6610.htm
// - Withholding tax, the 10th of the next month, or 10 July and 20 January: taxanswer/gensen/2505.htm
//   Withholding statement even when nothing is payable: publication/pamph/gensen/zeigakuhyo2027/data/25-28.pdf
// - Statutory reports, 31 January: tetsuzuki/shinsei/annai/hotei/01.htm
// - From 1 January 2027 a payroll report to the municipality (31 January) also counts as the
//   employee's slip for the tax office; the employee still gets one: users/gensen/hotei/index/minashi.htm
// - Slips for employees, 31 January, or one month after leaving: taxanswer/hotei/7411.htm
// - Payroll reports for people who left, 300,000 yen or less: publication/pamph/hotei/tebikihtml/2-2.htm
// - Full input tax credit, sales up to 500 million yen and 95% taxable: taxanswer/shohi/6401.htm
const { readAllRows } = require("./sheet-rows");
const { SALES_SHEET, EXPENSE_SHEET } = require("./financial-sheet-reader");
const { requireLink, requireAdmin } = require("./line-finance-entry");
const { buildAccounting } = require("./accounting");

const SETTINGS_SHEET = "18 税務設定";
const SETTINGS_HEADERS = ["設定ID", "登録日時", "決算日", "消費税", "源泉所得税", "登録者LINEユーザーID"];
const CONSUMPTION = ["本則", "簡易", "免税"];
const WITHHOLDING = ["毎月", "年2回"];
const FULL_CREDIT_LIMIT_YEN = 500_000_000;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

const iso = (date) => date.toISOString().slice(0, 10);
const addDays = (value, days) => iso(new Date(Date.parse(value + "T00:00:00Z") + days * 86400000));
const lastDay = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();
// The day in that month, or its last day when the month is shorter.
function dayIn(year, month, day) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const [y, m] = [first.getUTCFullYear(), first.getUTCMonth() + 1];
  return iso(new Date(Date.UTC(y, m - 1, Math.min(day, lastDay(y, m)))));
}

// "MM-DD"; 02-29 means the last day of February.
function isFiscalEnd(value) {
  const match = /^(\d{2})-(\d{2})$/.exec(value);
  return Boolean(match) && Number(match[1]) >= 1 && Number(match[1]) <= 12 && Number(match[2]) >= 1 && Number(match[2]) <= lastDay(2028, Number(match[1]));
}

function fiscalEndIn(year, fiscalEnd) {
  const [month, day] = fiscalEnd.split("-").map(Number);
  return dayIn(year, month, day);
}

// The fiscal year that contains the date, or the one before it.
function fiscalYear(date, fiscalEnd, previous = false) {
  let year = Number(date.slice(0, 4));
  if (fiscalEndIn(year, fiscalEnd) < date) year++;
  if (previous) year--;
  return { start: addDays(fiscalEndIn(year - 1, fiscalEnd), 1), end: fiscalEndIn(year, fiscalEnd) };
}

// "Within two months from the day after": a period that starts on the 27th ends on the
// 26th two months later; without such a day, on the last day of that month.
function twoMonthsAfter(end) {
  const [year, month, day] = addDays(end, 1).split("-").map(Number);
  const target = new Date(Date.UTC(year, month + 1, 1));
  const [y, m] = [target.getUTCFullYear(), target.getUTCMonth() + 1];
  return day > lastDay(y, m) ? dayIn(y, m, 31) : addDays(dayIn(y, m, day), -1);
}

// Only weekends are moved. On a public holiday the true deadline is later, never earlier.
function afterWeekend(date) {
  const weekday = new Date(date + "T00:00:00Z").getUTCDay();
  return addDays(date, weekday === 6 ? 2 : weekday === 0 ? 1 : 0);
}

const ZERO_TAX = "。税額が0円でも、徴収高計算書の提出が必要";

const SLIPS = "従業員への源泉徴収票の交付(1月31日まで。年の途中で辞めた人は、退職日から1か月以内)";

// What is filed for the year before "year", which is when it is due.
function statutoryDetail(year) {
  return year < 2027 ? `${year - 1}年分。${SLIPS}も、別に必要`
    : `${year - 1}年分。市区町村へ出した給与支払報告書に載せた人の分は、給与の源泉徴収票を税務署へ出さなくてよい。${SLIPS}と、該当がある場合のほかの法定調書の提出は、別に必要`;
}

function listDeadlines({ fiscalEnd, consumption, withholding }, today) {
  const year = Number(today.slice(0, 4));
  const deadlines = [];
  const add = (date, name, detail) => deadlines.push({ date: afterWeekend(date), name, detail });
  for (let y = year - 1; y <= year + 1; y++) {
    const end = fiscalEndIn(y, fiscalEnd);
    const period = `${addDays(fiscalEndIn(y - 1, fiscalEnd), 1)}〜${end}`;
    add(twoMonthsAfter(end), "法人税・地方法人税の申告と納付", period);
    if (consumption !== "免税") add(twoMonthsAfter(end), "消費税の申告と納付", period);
    add(`${y}-01-31`, "給与支払報告書の提出(市区町村)", `${y - 1}年に支払った給与の分。${y}年1月1日に従業員が住む市区町村へ(年の途中で辞めた人は、退職時の住所)。年の途中で辞めた人で、支払いが30万円以下の分は省略できるが、提出を求める市区町村もある`);
    add(`${y}-01-31`, "法定調書の提出(税務署)", statutoryDetail(y));
    if (withholding === "年2回") {
      add(`${y}-01-20`, "源泉所得税の納付", `${y - 1}年7〜12月に支払った給与・退職金と、税理士などの報酬の分(納期の特例の承認を受けている場合)${ZERO_TAX}`);
      add(`${y}-07-10`, "源泉所得税の納付", `${y}年1〜6月に支払った給与・退職金と、税理士などの報酬の分(納期の特例の承認を受けている場合)${ZERO_TAX}`);
    }
  }
  if (withholding === "毎月") {
    const month = Number(today.slice(5, 7));
    for (let next = 0; next <= 12; next++) {
      const due = dayIn(year, month + next, 10);
      const paid = dayIn(year, month + next - 1, 1);
      add(due, "源泉所得税の納付", `${Number(paid.slice(0, 4))}年${Number(paid.slice(5, 7))}月に支払った分`);
    }
  }
  const until = `${year + 1}${today.slice(4)}`;
  const coming = deadlines.filter(({ date }) => date >= today && date <= until).sort((a, b) => a.date.localeCompare(b.date));
  // Once is enough for the monthly dates: the answer has to fit in one LINE message.
  if (withholding === "毎月") coming.find(({ name }) => name === "源泉所得税の納付").detail += ZERO_TAX + "(毎月同じ)";
  return coming;
}

async function saveTaxSettings({ input, callSheets, now = () => new Date() }) {
  const { settingId, fiscalEnd, consumption, withholding, lineUserId } = input || {};
  if (typeof settingId !== "string" || !/^TX-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(settingId) || typeof fiscalEnd !== "string" ||
      !isFiscalEnd(fiscalEnd) || !CONSUMPTION.includes(consumption) || !WITHHOLDING.includes(withholding)) throw fail(400, "入力内容を確認してください");
  requireAdmin(await requireLink(lineUserId, callSheets));
  const { saved, reason } = await callSheets("saveTaxSettings", { row: [settingId, now().toISOString(), fiscalEnd, consumption, withholding, lineUserId] });
  return { ok: true, saved: saved === true, reason: reason || "" };
}

// The last row is in force. Returns null when nothing has been saved.
async function readSettings(callSheets) {
  if (!(await callSheets("listSheets")).sheets.includes(SETTINGS_SHEET)) return null;
  const rows = await readAllRows((range) => callSheets("readRows", range), SETTINGS_SHEET);
  const cells = (row) => (row || []).slice(0, SETTINGS_HEADERS.length).map((value) => String(value ?? "").trim());
  if (JSON.stringify(cells(rows[0])) !== JSON.stringify(SETTINGS_HEADERS)) throw fail(503, "税務設定シートの見出しを確認してください");
  const last = rows.slice(1).map(cells).filter((row) => row.some(Boolean)).at(-1);
  if (!last) return null;
  const [, , fiscalEnd, consumption, withholding] = last;
  // Falling back to an older row could show wrong deadlines without notice.
  if (!isFiscalEnd(fiscalEnd) || !CONSUMPTION.includes(consumption) || !WITHHOLDING.includes(withholding)) throw fail(503, "税務設定シートの内容を確認してください");
  return { fiscalEnd, consumption, withholding };
}

const japanDate = (now) => now().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });

async function readDeadlines({ input, callSheets, now = () => new Date() }) {
  requireAdmin(await requireLink(input?.lineUserId, callSheets));
  const settings = await readSettings(callSheets);
  return { ok: true, settings, deadlines: settings ? listDeadlines(settings, japanDate(now)) : [] };
}

async function estimateConsumptionTax({ input, callSheets, now = () => new Date() }) {
  requireAdmin(await requireLink(input?.lineUserId, callSheets));
  const settings = await readSettings(callSheets);
  if (settings?.consumption !== "本則") return { ok: true, settings };
  const today = japanDate(now);
  const { start, end } = fiscalYear(today, settings.fiscalEnd, input.previous === true);
  const to = end < today ? end : today;
  const read = (sheetName) => readAllRows((range) => callSheets("readRows", range), sheetName);
  const [salesRows, expenseRows] = await Promise.all([read(SALES_SHEET), read(EXPENSE_SHEET)]);
  const { summary } = buildAccounting({ month: start, to, today, salesRows, expenseRows });
  const sum = (lines, key) => lines.reduce((total, line) => total + line[key], 0);
  const taxable = summary.salesTax.filter((line) => line.rate !== 0);
  return {
    ok: true, settings, start, end, to,
    salesTaxYen: sum(summary.salesTax, "taxYen"), expenseTaxYen: sum(summary.expenseTax, "taxYen"),
    // Sales that are held back may still count, so the warning includes them.
    overFullCreditLimit: sum(taxable, "netYen") + summary.held.salesNetYen > FULL_CREDIT_LIMIT_YEN,
    zeroRateSalesCount: summary.salesTax.find((line) => line.rate === 0)?.count || 0,
    unreadableCount: summary.issueCounts["読めない行"] || 0, unknownRateCount: summary.issueCounts["税率が不明"] || 0,
    duplicateCount: summary.issueCounts["重複の可能性"] || 0, duplicateIdCount: summary.issueCounts["IDの重複"] || 0,
    mismatchCount: summary.issueCounts["金額の不一致"] || 0, taxMissingCount: summary.issueCounts["消費税の記入なし"] || 0,
    review: summary.review, held: summary.held
  };
}

module.exports = { saveTaxSettings, readDeadlines, estimateConsumptionTax, listDeadlines, fiscalYear, twoMonthsAfter, isFiscalEnd };
