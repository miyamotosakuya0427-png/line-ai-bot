"use strict";
// Copying the old 16-column daily reports into the present sheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF } = require("./line-flow-fixture");
const { DAILY_REPORT_HEADERS } = require("./core/company-reader");
const bot = require("../line-daily-report");
const attendance = require("../line-attendance");

// The order differs from the script's list on purpose.
const OLD_HEADERS = ["日報ID", "日付", "現場ID", "現場名", "従業員ID", "従業員名", "作業内容", "開始時刻", "終了時刻", "休憩", "実働時間", "人工", "残業", "交通費", "備考", "登録日時"];
const old = (id, fields = {}) => {
  const row = {
    日報ID: id, 日付: "2026/11/20", 現場ID: "P1", 現場名: "A邸", 従業員ID: "EMP901", 従業員名: "社員B", 作業内容: "掘削",
    開始時刻: "8:00:00", 終了時刻: "18:00:00", 休憩: 60, 実働時間: 9, 人工: 1.16, 残業: 1, 交通費: 800, 備考: "", 登録日時: "2026/11/20 18:30:00", ...fields
  };
  return OLD_HEADERS.map((name) => row[name]);
};

async function start(t, oldRows, currentRows = [], extra = {}) {
  const app = await startFlow(t, bot, {
    "03 日報": [[...DAILY_REPORT_HEADERS], ...currentRows], "03 日報 旧": [[...OLD_HEADERS], ...oldRows], ...extra
  });
  return { ...app, reports: () => app.sheets["03 日報"].rows.slice(1) };
}

test("old reports are previewed, copied once and usable in LINE, and the old sheet is untouched", async (t) => {
  const app = await start(t, [old("DR-1"), old("R2", { 従業員ID: "EMP902", 従業員名: "社員C", 休憩: "1:00:00", 備考: "=1+1" }), old("R3", { 日付: "2026/11/21", 休憩: "", 実働時間: 9 })]);
  const before = JSON.stringify(app.sheets["03 日報 旧"].rows);
  const preview = app.runScript("previewOldDailyReports");
  assert.match(preview, /変更なし[\s\S]*旧シートの日報: 3件\n写す日報: 3件（2026-11-20〜2026-11-21）/);
  assert.match(preview, /計算が違う: 1件（旧シートの行: 4）/);
  assert.doesNotMatch(preview, /社員|A邸/);
  assert.equal(app.reports().length, 0, "a preview changes nothing");
  assert.equal(app.sheets["14 管理者操作履歴"], undefined);

  app.runScript("copyOldDailyReports");
  assert.match(app.runScript("copyOldDailyReports"), /写す日報: 0件\n[^\n]*: 3件/);
  assert.equal(app.reports().length, 3);
  assert.deepEqual(app.reports().map((row) => row[0]), ["DR-1", "DR-OLD-R2", "DR-OLD-R3"]);
  assert.equal(JSON.stringify(app.sheets["03 日報 旧"].rows), before);
  assert.deepEqual(app.reports()[1].slice(2), ["2026/11/20", "EMP902", "社員C", "A邸", "掘削", "8:00:00", "18:00:00", 60, 1, "", "", "=1+1"]);
  assert.match((await attendance.handleCommand("2026年11月の勤怠", ADMIN)).text, /社員B[\s\S]*2日[\s\S]*社員C[\s\S]*1日[\s\S]*9時間/);
  assert.match((await app.say(STAFF, "日報一覧 2026年11月")).text, /2件[\s\S]*A邸/);
});

test("a copied report that is cancelled later does not come back", async (t) => {
  const app = await start(t, [old("R1")]);
  app.runScript("copyOldDailyReports");
  const { choices } = await app.say(STAFF, "日報一覧 2026年11月");
  await app.say(STAFF, choices.find(({ label }) => label === "1を取消").text);
  assert.match((await app.say(STAFF, "日報の取消を確定")).text, /取り消しました|取消しました/);
  assert.equal(app.reports().length, 0);
  app.runScript("copyOldDailyReports");
  assert.equal(app.reports().length, 0);
});

test("unreadable, repeated and re-entered reports are listed instead of being copied", async (t) => {
  const entered = ["DR-9", "", "2026/11/20", "EMP901", "社員B", "Ａ邸", "掘削", "8:00:00", "17:00:00", 60, 1, "", "", ""];
  const app = await start(t, [
    old("R1"), old("R2", { 日付: "先週" }), old("", { 日付: "2026/11/22" }), old("R4", { 日付: "2026/11/23" }), old("R4", { 日付: "2026/11/24" }),
    old("R5", { 日付: "2026/11/25", 終了時刻: "" }), old("R6", { 日付: "2026/11/26" }), OLD_HEADERS.map(() => "")
  ], [entered]);
  const text = app.runScript("copyOldDailyReports");
  assert.match(text, /旧シートの日報: 7件\n写す日報: 1件/);
  assert.match(text, /別のIDであるため、写さない: 1件（旧シートの行: 2）/);
  assert.match(text, /重なっているため、写さない: 2件（旧シートの行: 5, 6）/);
  assert.match(text, /読めないため、写さない: 3件（旧シートの行: 3, 4, 7）/);
  assert.deepEqual(app.reports().map((row) => row[0]), ["DR-9", "DR-OLD-R6"]);
});

test("nothing is copied when the old sheet is not certain, and it cannot be started from outside", async (t) => {
  const app = await start(t, [old("R1")], [], { "控え": [[...OLD_HEADERS], old("R1")] });
  for (const name of ["previewOldDailyReports", "copyOldDailyReports"]) assert.throws(() => app.runScript(name), /2枚見つかりました/);
  delete app.sheets["控え"];
  delete app.sheets["03 日報 旧"];
  assert.throws(() => app.runScript("copyOldDailyReports"), /0枚見つかりました/);
  assert.equal(app.callScript({ action: "copyOldDailyReports" }).ok, false);
  assert.equal(app.reports().length, 0);
});
