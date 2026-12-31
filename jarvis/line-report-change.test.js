"use strict";
// Correcting and cancelling daily reports, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF, OTHER, UNLINKED } = require("./line-flow-fixture");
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
  assert.equal(app.reports()[0][8], "17:00:00", "nothing changes before it is confirmed");

  const before = [...app.reports()[0]];
  assert.match((await app.say(STAFF, "日報の訂正を確定")).text, /訂正しました/);
  const after = [...before];
  [after[8], after[11], after[13]] = ["18:00:00", "", "=連絡"];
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
    body: JSON.stringify({ lineUserId: OTHER, operation: "cancel", reportId, changeId: "DC-" + reportId.slice(3), version: "1:1" })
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

test("an administrator can find and correct or cancel anyone's report", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  await app.submit(OTHER, { siteName: "B邸" });
  const list = await app.say(ADMIN, "日報一覧");
  assert.match(list.text, /全員の日報:2件[\s\S]*B邸\n記入者:社員C[\s\S]*A邸\n記入者:社員B/);
  assert.match((await app.pick(ADMIN, "2を訂正")).text, /記入者:社員B/);
  assert.match((await app.correct(ADMIN, { workerCount: 5 })).text, /記入者:社員B[\s\S]*人数:3 → 5/);
  assert.match((await app.say(ADMIN, "日報の訂正を確定")).text, /訂正しました/);
  assert.deepEqual([app.reports()[0][4], app.reports()[0][10]], ["社員B", 5], "the author stays the same");
  await app.pick(ADMIN, "1を取消");
  assert.match((await app.say(ADMIN, "日報の取消を確定")).text, /取り消しました/);
  assert.deepEqual(app.reports().map((row) => row[5]), ["A邸"]);
  assert.deepEqual(app.history().map((row) => [row[2], row[3]]), [[ADMIN, "訂正"], [ADMIN, "取消"]]);
});

test("old reports are found by page, date, month, name and site", async (t) => {
  const app = await start(t);
  for (let day = 10; day < 22; day++) await app.submit(STAFF, { workDate: "2025-10-" + day, siteName: "現場" + day });
  await app.submit(OTHER, { workDate: "2025-10-15", siteName: "B邸" });
  app.sheets["03 日報"].rows[1][0] = "DR-1";
  const first = await app.say(STAFF, "日報一覧");
  assert.match(first.text, /あなたの日報:12件\(1ページ目\)[\s\S]*現場21[\s\S]*現場17/);
  assert.deepEqual(first.choices.slice(10), [{ label: "次の5件", text: "日報一覧 2ページ" }]);
  const last = await app.say(STAFF, "日報一覧 2025年10月 3ページ");
  assert.match(last.text, /1\. 2025-10-11[\s\S]*2\. 2025-10-10/);
  assert.deepEqual(last.choices.at(-1), { label: "前の5件", text: "日報一覧 2025年10月 2ページ" });
  assert.match((await app.say(STAFF, last.choices[2].text)).text, /この日報を訂正します[\s\S]*現場10/, "short old IDs work");

  const total = async (user, message) => Number(/:(\d+)件/.exec((await app.say(user, message)).text)?.[1] || 0);
  assert.equal(await total(ADMIN, "日報一覧 2025/10/15"), 2);
  assert.equal(await total(STAFF, "日報一覧 ２０２５年１０月１５日"), 1);
  assert.equal(await total(ADMIN, "日報一覧 社員Cさん"), 1);
  assert.equal(await total(ADMIN, "日報一覧 2025年10月 現場1"), 10);
  assert.equal(await total(STAFF, "日報一覧 社員C"), 0);
  assert.equal(await total(STAFF, "日報一覧 2025年9月"), 0);
  assert.match((await app.say(STAFF, "日報一覧 2月30日")).text, /日付を確認/);
});

test("a change is refused when someone else changed the report meanwhile", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  await app.pick(STAFF, "1を訂正");
  await app.correct(STAFF, { workerCount: 4 });
  await app.pick(ADMIN, "1を訂正");
  await app.correct(ADMIN, { endTime: "19:00" });
  await app.say(ADMIN, "日報の訂正を確定");
  assert.match((await app.say(STAFF, "日報の訂正を確定")).text, /反映しませんでした/);
  assert.deepEqual([app.reports()[0][8], app.reports()[0][10]], ["19:00:00", 3]);
  assert.equal(app.history().length, 1);
});

test("the sheet side also refuses other people's reports to anyone but an administrator", async (t) => {
  const app = await start(t);
  await app.submit(OTHER);
  const reportId = app.reports()[0][0];
  const change = { action: "changeDailyReport", operation: "cancel", changeId: "DC-1", reportId, lineUserId: STAFF };
  assert.equal(app.callScript({ action: "listDailyReports", adminLineUserId: STAFF }).ok, false);
  assert.equal(app.callScript({ action: "listDailyReports" }).ok, false);
  assert.equal(app.callScript(change).ok, false);
  assert.equal(app.callScript({ ...change, employeeId: "EMP901" }).found, false);
  assert.equal(app.reports().length, 1);
});

test("a message sent while a chosen report is loading wins over the choice", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const choice = (await app.say(STAFF, "日報一覧")).choices[0].text;

  // The AI answers the newer report only after the older choice has loaded.
  const choosing = app.say(STAFF, choice);
  const drafting = bot.createDraft("日報 新しい内容", STAFF, async () => {
    await choosing;
    return JSON.stringify({ ...REPORT, siteName: "新しい現場" });
  });
  assert.match((await choosing).text, /この内容は使いませんでした/);
  assert.match((await drafting).text, /登録しますか[\s\S]*新しい現場/);
  assert.match((await app.say(STAFF, "日報を登録")).text, /登録しました/);
  assert.equal(app.reports().length, 2);

  const cancelled = app.say(STAFF, choice);
  assert.match((await app.say(STAFF, "日報をやめる")).text, /やめました/);
  assert.match((await cancelled).text, /この内容は使いませんでした/);
  assert.match((await app.say(STAFF, "日報訂正 終了を18時")).text, /先に「日報一覧」/);
});

test("choosing a report replaces an earlier message the AI is still reading", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const choice = (await app.say(STAFF, "日報一覧")).choices[0].text;
  let finish;
  const drafting = bot.createDraft("日報 前の内容", STAFF, () => new Promise((resolve) => {
    finish = () => resolve(JSON.stringify(REPORT));
  }));
  assert.match((await app.say(STAFF, choice)).text, /この日報を訂正します/);
  finish();
  assert.match((await drafting).text, /この内容は使いませんでした/);
  assert.match((await app.correct(STAFF, { workerCount: 4 })).text, /人数:3 → 4/);
});

test("text that looks like a number, date or formula is stored exactly as written", async (t) => {
  const app = await start(t);
  await app.submit(STAFF, { siteName: "10-5", notes: "09012345678", materials: "+81", equipment: "3/4" });
  const text = () => [5, 11, 12, 13].map((column) => app.reports()[0][column]);
  assert.deepEqual(text(), ["10-5", "3/4", "+81", "09012345678"]);
  await app.pick(STAFF, "1を訂正");
  await app.correct(STAFF, { siteName: "11-6" });
  await app.say(STAFF, "日報の訂正を確定");
  assert.deepEqual(text(), ["11-6", "3/4", "+81", "09012345678"]);
  assert.equal(app.history()[0][9], "10-5");
  assert.equal(app.sheets["03 日報"].writes.at(1)[0][2], "2026-12-30", "dates stay dates");
});

test("reports can still be saved and corrected after the first 1000 rows", async (t) => {
  const app = await start(t);
  await app.submit(STAFF);
  const { rows } = app.sheets["03 日報"];
  while (rows.length < 1000) rows.push([...rows[1].slice(0, 2), "2025-01-01", "EMP999", "", "", "", "", "", 0, 1, "", "", ""]);
  await app.submit(STAFF, { workDate: "2026-12-31", siteName: "千件目" });
  assert.equal(rows.length, 1001);
  assert.match((await app.say(STAFF, "日報一覧")).text, /千件目/);
});

test("a report whose saved response was lost is not saved twice when it is sent again", async (t) => {
  const app = await start(t);
  await app.ask(STAFF, "日報 内容", REPORT);
  app.loseNextResponse();
  assert.doesNotMatch((await app.say(STAFF, "日報を登録")).text, /登録しました/);
  assert.equal(app.reports().length, 1);
  assert.match((await app.say(STAFF, "日報を登録")).text, /登録しました/);
  assert.equal(app.reports().length, 1);
});
