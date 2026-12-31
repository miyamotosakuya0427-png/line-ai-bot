"use strict";
// Correcting and cancelling daily reports, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, STAFF, OTHER, UNLINKED } = require("./line-flow-fixture");
const bot = require("../line-daily-report");

const HISTORY = "16 日報変更履歴";
const REPORT = {
  workDate: "2026-12-30", siteName: "A邸", workDetails: "掘削", startTime: "08:00", endTime: "17:00",
  equipment: "バックホウ", materials: null, notes: null, breakMinutes: 60, workerCount: 3
};
const NOTHING = Object.fromEntries(Object.keys(REPORT).map((key) => [key, null]));

async function start(t) {
  const flow = await startFlow(t, bot);
  const ask = (user, message, answer) => bot.createDraft(message, user, async (request) => {
    ask.input = request.input;
    return JSON.stringify(answer);
  });
  return {
    ...flow, ask,
    reports: () => flow.sheets["03 日報"].rows.slice(1),
    history: () => flow.sheets[HISTORY]?.rows.slice(1) || [],
    submit: async (user, fields = {}) => {
      await ask(user, "日報 内容", { ...REPORT, ...fields });
      assert.match((await flow.say(user, "日報を登録")).text, /登録しました/);
    },
    pick: async (user, label) => {
      const { choices } = await flow.say(user, "日報一覧");
      return flow.say(user, choices.find((choice) => choice.label === label).text);
    },
    correct: (user, changes) => ask(user, "日報訂正 直す所", { ...NOTHING, ...changes })
  };
}

test("a correction changes only the named fields and keeps the original in the history", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  await app.submit(OTHER, { siteName: "B邸" });
  assert.match((await app.pick(STAFF, "1を訂正")).text, /A邸[\s\S]*08:00〜17:00/);
  const preview = await app.correct(STAFF, { endTime: "18:00", equipment: "", notes: "=連絡" });
  assert.match(app.ask.input, /"endTime":"17:00"[\s\S]*訂正:直す所/);
  assert.match(preview.text, /終了時刻:17:00 → 18:00[\s\S]*使用機械・車両:バックホウ → \(なし\)/);
  assert.doesNotMatch(preview.text, /開始時刻/);
  assert.equal(app.reports()[0][8], "17:00", "nothing changes before it is confirmed");

  const before = [...app.reports()[0]];
  assert.match((await app.say(STAFF, "日報の訂正を確定")).text, /訂正しました/);
  const after = [...before];
  [after[8], after[11], after[13]] = ["18:00", "", "=連絡"];
  assert.deepEqual(app.reports()[0], after);
  assert.equal(app.sheets["03 日報"].writes.at(-1)[0].at(-1), "'=連絡", "text must not become a formula");
  assert.equal(app.reports()[1][5], "B邸");
  assert.equal(app.history().length, 1);
  assert.deepEqual(app.history()[0].slice(2, 4), [STAFF, "訂正"]);
  assert.deepEqual(app.history()[0].slice(4), before.map(String));
});

test("a cancelled report leaves the report sheet and stays in the history", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  await app.submit(STAFF, { siteName: "C邸" });
  assert.match((await app.pick(STAFF, "1を取消")).text, /取り消しますか[\s\S]*C邸/);
  assert.equal(app.reports().length, 2);
  assert.match((await app.say(STAFF, "日報の取消を確定")).text, /取り消しました/);
  assert.deepEqual(app.reports().map((row) => row[5]), ["A邸"]);
  assert.deepEqual([app.history()[0][3], app.history()[0][9]], ["取消", "C邸"]);
  assert.match((await app.say(STAFF, "日報の取消を確定")).text, /確定待ちの変更はありません/);
});

test("people cannot see, correct or cancel another person's report", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const reportId = app.reports()[0][0];
  assert.match((await app.say(OTHER, "日報一覧")).text, /登録済みの日報はありません/);
  assert.match((await app.say(OTHER, "日報取消 " + reportId)).text, /選べません/);
  assert.match((await app.say(UNLINKED, "日報一覧")).text, /従業員だけ/);
  // The sheet side refuses too, even if the bot is bypassed.
  const response = await fetch(process.env.JARVIS_BASE_URL + "/v1/line-bot/daily-reports/change", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.JARVIS_LINE_BOT_TOKEN },
    body: JSON.stringify({ lineUserId: OTHER, operation: "cancel", reportId, changeId: "DC-" + reportId.slice(3) })
  });
  assert.equal((await response.json()).found, false);
  assert.equal(app.reports().length, 1);
  assert.equal(app.history().length, 0);
});

test("a lost response can be retried without applying the change twice", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  await app.pick(STAFF, "1を訂正");
  await app.correct(STAFF, { workerCount: 4 });
  app.loseNextResponse();
  assert.match((await app.say(STAFF, "日報の訂正を確定")).text, /確認できませんでした/);
  assert.match((await app.say(STAFF, "日報の訂正を確定")).text, /訂正しました/);
  assert.equal(app.history().length, 1);
  assert.equal(app.history()[0][14], "3");
  await app.pick(STAFF, "1を取消");
  app.loseNextResponse();
  assert.match((await app.say(STAFF, "日報の取消を確定")).text, /確認できませんでした/);
  assert.match((await app.say(STAFF, "日報の取消を確定")).text, /取り消しました/);
  assert.equal(app.reports().length, 0);
  assert.equal(app.history().length, 2);
});

test("corrections build on each other, and unclear or empty ones are not saved", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  assert.match((await app.say(STAFF, "日報訂正 終了を18時")).text, /先に「日報一覧」/);
  await app.pick(STAFF, "1を訂正");
  assert.match((await app.correct(STAFF, {})).text, /変わる所がありません/);
  assert.match((await app.correct(STAFF, { workDate: "2026-02-30" })).text, /分かりませんでした:作業日/);
  assert.match((await app.say(STAFF, "日報の訂正を確定")).text, /確定待ちの変更はありません/);
  await app.correct(STAFF, { endTime: "18:00" });
  assert.match((await app.correct(STAFF, { workerCount: 5 })).text, /17:00 → 18:00[\s\S]*人数:3 → 5/);
  assert.match((await app.say(STAFF, "日報をやめる")).text, /変わっていません/);
  assert.equal(app.history().length, 0);
});

test("dates and times are read even when Sheets displays them differently", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const row = app.sheets["03 日報"].rows[1];
  [row[2], row[7], row[8]] = ["2026/12/30", "8:00:00", "17:00:00"];
  assert.match((await app.say(STAFF, "日報一覧")).text, /2026-12-30 A邸\n08:00〜17:00/);
});
