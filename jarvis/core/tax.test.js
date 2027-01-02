"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { listDeadlines, fiscalYear, twoMonthsAfter, isFiscalEnd } = require("./tax");

test("the filing period is two months from the day after the fiscal year ends", () => {
  for (const [end, due] of [["2026-03-31", "2026-05-31"], ["2026-05-15", "2026-07-15"], ["2026-06-30", "2026-08-31"], ["2026-12-31", "2027-02-28"],
    ["2027-12-31", "2028-02-29"], ["2026-12-29", "2027-02-28"], ["2027-02-28", "2027-04-30"], ["2026-11-10", "2027-01-10"]]) {
    assert.equal(twoMonthsAfter(end), due, end);
  }
});

test("fiscal years follow each other without gaps, also at the end of February", () => {
  assert.deepEqual(fiscalYear("2026-05-15", "05-15"), { start: "2025-05-16", end: "2026-05-15" });
  assert.deepEqual(fiscalYear("2026-05-16", "05-15"), { start: "2026-05-16", end: "2027-05-15" });
  assert.deepEqual(fiscalYear("2026-05-16", "05-15", true), { start: "2025-05-16", end: "2026-05-15" });
  assert.deepEqual(fiscalYear("2028-02-29", "02-29"), { start: "2027-03-01", end: "2028-02-29" });
  assert.deepEqual(fiscalYear("2027-01-01", "02-29"), { start: "2026-03-01", end: "2027-02-28" });
  for (const value of ["13-01", "04-31", "02-30", "00-10", "3-31"]) assert.equal(isFiscalEnd(value), false, value);
});

test("the coming year's deadlines are listed, moved from weekends", () => {
  const settings = { fiscalEnd: "05-15", consumption: "本則", withholding: "年2回" };
  assert.deepEqual(listDeadlines(settings, "2026-12-31").map(({ date, name, detail }) => [date, name, detail]), [
    ["2027-01-20", "源泉所得税の納付", "2026年7〜12月に支払った給与・退職金と、税理士などの報酬の分(納期の特例の承認を受けている場合)。税額が0円でも、徴収高計算書の提出が必要"],
    // The Agency's guide gives this date for 2026.
    ["2027-02-01", "給与支払報告書の提出(市区町村)", "2026年に支払った給与の分。2027年1月1日に従業員が住む市区町村へ(年の途中で辞めた人は、退職時の住所)。年の途中で辞めた人で、支払いが30万円以下の分は省略できるが、提出を求める市区町村もある"],
    ["2027-02-01", "法定調書の提出(税務署)", "2026年分。市区町村へ出した給与支払報告書に載せた人の分は、給与の源泉徴収票を税務署へ出さなくてよい。従業員への源泉徴収票の交付(1月31日まで。年の途中で辞めた人は、退職日から1か月以内)と、該当がある場合のほかの法定調書の提出は、別に必要"],
    ["2027-07-12", "源泉所得税の納付", "2027年1〜6月に支払った給与・退職金と、税理士などの報酬の分(納期の特例の承認を受けている場合)。税額が0円でも、徴収高計算書の提出が必要"],
    ["2027-07-15", "法人税・地方法人税の申告と納付", "2026-05-16〜2027-05-15"],
    ["2027-07-15", "消費税の申告と納付", "2026-05-16〜2027-05-15"]
  ]);
  // On the day itself it is still listed; a filing for a year that has ended is too.
  assert.equal(listDeadlines(settings, "2027-01-20")[0].date, "2027-01-20");
  assert.equal(listDeadlines({ ...settings, fiscalEnd: "11-10" }, "2026-12-31")[0].detail, "2025-11-11〜2026-11-10");
});

test("monthly withholding tax and exemption from consumption tax", () => {
  const list = listDeadlines({ fiscalEnd: "03-31", consumption: "免税", withholding: "毎月" }, "2026-12-11");
  assert.deepEqual(list.filter(({ name }) => name.startsWith("源泉")).map(({ date, detail }) => [date, detail]), [
    ["2027-01-11", "2026年12月に支払った分。税額が0円でも、徴収高計算書の提出が必要(毎月同じ)"], ["2027-02-10", "2027年1月に支払った分"], ["2027-03-10", "2027年2月に支払った分"],
    ["2027-04-12", "2027年3月に支払った分"], ["2027-05-10", "2027年4月に支払った分"], ["2027-06-10", "2027年5月に支払った分"],
    ["2027-07-12", "2027年6月に支払った分"], ["2027-08-10", "2027年7月に支払った分"], ["2027-09-10", "2027年8月に支払った分"],
    ["2027-10-11", "2027年9月に支払った分"], ["2027-11-10", "2027年10月に支払った分"], ["2027-12-10", "2027年11月に支払った分"]
  ]);
  // On the day itself, this month's date and the one a year later are both listed.
  const onTheDay = listDeadlines({ fiscalEnd: "03-31", consumption: "免税", withholding: "毎月" }, "2026-12-10").filter(({ name }) => name.startsWith("源泉"));
  assert.deepEqual([onTheDay.length, onTheDay[0].date, onTheDay.at(-1).date], [13, "2026-12-10", "2027-12-10"]);
  assert.equal(list.some(({ name }) => name.startsWith("消費税")), false);
});

test("the municipal payroll report replaces the slips for the tax office only from 2027", () => {
  const settings = { fiscalEnd: "03-31", consumption: "免税", withholding: "毎月" };
  const reports = (today) => listDeadlines(settings, today).filter(({ name }) => /報告書|法定調書/.test(name));
  const [municipal, statutory] = reports("2025-12-31");
  assert.deepEqual([municipal.date, statutory.date], ["2026-02-02", "2026-02-02"]);
  assert.match(municipal.detail, /^2025年に支払った給与の分。2026年1月1日/);
  assert.equal(statutory.detail, "2025年分。従業員への源泉徴収票の交付(1月31日まで。年の途中で辞めた人は、退職日から1か月以内)も、別に必要");
  assert.deepEqual(reports("2027-12-31").map(({ date }) => date), ["2028-01-31", "2028-01-31"]);
  assert.match(reports("2027-12-31")[1].detail, /^2027年分。.*税務署へ出さなくてよい.*退職日から1か月以内/);
});
