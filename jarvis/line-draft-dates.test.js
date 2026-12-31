"use strict";
// On 1 January "12月31日" means yesterday, not the end of the new year.
const test = require("node:test");
const assert = require("node:assert/strict");
const report = require("../line-daily-report");
const finance = require("../line-finance");

const NEW_YEAR = Date.parse("2026-12-31T16:00:00Z"); // 2027-01-01 01:00 in Japan
const DAILY = { siteName: "A邸", workDetails: "掘削", startTime: "08:00", endTime: "17:00", breakMinutes: 60, workerCount: 1, equipment: null, materials: null, notes: null };
const EXPENSE = { item: "ガソリン", amountYen: 100, taxBasis: "included", taxRate: 10 };

for (const [name, bot, message, key, fields] of [
  ["daily report", report, "日報 12月31日 A邸", "workDate", DAILY],
  ["expense", finance, "経費 12月31日 ガソリン 100円", "date", EXPENSE]
]) {
  test(`${name}: the AI is told how to choose the year, and a future date is pointed out`, async () => {
    let asked;
    const draft = async (date) => (await bot.createDraft(message, "U-" + name, async (request) => {
      asked = request.instructions;
      return JSON.stringify({ ...fields, [key]: date });
    }, NEW_YEAR)).text;
    assert.match(await draft("2027-12-31"), /2027-12-31 ⚠未来の日付です/);
    assert.match(asked, /年が書かれていない日付は、今日以前でいちばん近い日/);
    assert.doesNotMatch(await draft("2026-12-31"), /⚠/);
    assert.doesNotMatch(await draft("2027-01-01"), /⚠/, "today in Japan is not the future");
  });
}
