"use strict";
// Tax settings, deadlines and the consumption tax estimate, from the LINE bot to the spreadsheet.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN, STAFF, UNLINKED } = require("./line-flow-fixture");
const { SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const { fiscalYear } = require("./core/tax");
const bot = require("../line-tax");

const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
// A fiscal year ending on today's date in the calendar, so that today belongs to it.
const END = today.slice(5);
const spoken = `${Number(END.slice(0, 2))}月${Number(END.slice(3))}日`;
const current = fiscalYear(today, END);
const previous = fiscalYear(today, END, true);
let count = 0;
const sale = (date, net, tax) => ["SA" + ++count, date, "", "A邸", "", "工事", net, tax, net + tax, "", "", ""];
const expense = (date, net, tax) => ["EX" + ++count, date, "", "A邸", "材料費", "品", "", net, tax, net + tax, "", "", "", ""];

async function start(t, sales = [], expenses = []) {
  const app = await startFlow(t, bot, { "04 売上": [[...SALES_HEADERS], ...sales], "05 経費": [[...EXPENSE_HEADERS], ...expenses] });
  const set = async (message, user = ADMIN) => { await app.say(user, message); return (await app.say(user, "税務設定を登録")).text; };
  return { ...app, set, settings: () => app.sheets["18 税務設定"]?.rows.slice(1) || [] };
}

test("settings are saved after confirmation, and the latest are used", async (t) => {
  const app = await start(t);
  assert.match((await app.say(ADMIN, "税金の期限")).text, /先に、決算日と納め方を登録/);
  assert.match((await app.say(ADMIN, "税務設定 決算日5月15日 本則課税 源泉年2回")).text, /決算日:5月15日\n消費税:本則課税\n源泉所得税:年2回/);
  assert.equal(app.settings().length, 0);
  assert.match((await app.say(ADMIN, "税務設定を登録")).text, /登録しました/);
  assert.equal(app.settings()[0][2], "05-15", "not turned into a date");
  assert.match((await app.say(ADMIN, "税金の期限")).text, /05-16〜\d{4}-05-15[\s\S]*決算日:5月15日[\s\S]*決算日が月末ではない[\s\S]*給与・退職金と、税理士などの報酬だけです。原稿料など他の報酬の分は、支払った翌月10日[\s\S]*税理士か税務署に確認/);
  await app.set("税務設定 決算日2月末 簡易 毎月");
  assert.doesNotMatch((await app.say(ADMIN, "申告期限")).text, /月末ではない/);
  assert.match((await app.say(ADMIN, "申告期限")).text, /決算日:2月末日\n消費税:簡易課税\n源泉所得税:毎月/);
  assert.match((await app.say(ADMIN, "消費税の試算")).text, /対応していません/);
  assert.equal(app.settings().length, 2);
});

test("every deadline fits in one LINE message with its conditions", async (t) => {
  const app = await start(t);
  // Every deadline is shown, within the length of one LINE message.
  for (const withholding of ["毎月", "年2回"]) {
    await app.set(`税務設定 決算日5月15日 本則 ${withholding}`);
    const { text } = await app.say(ADMIN, "税金の期限");
    assert.match(text, /給与支払報告書の提出\(市区町村\)[\s\S]*法定調書の提出\(税務署\)[\s\S]*退職日から1か月以内/);
    assert.match(text, /30万円以下の分は省略できるが、提出を求める市区町村もある/);
    assert.equal(/支払った給与・退職金と、税理士などの報酬の分[\s\S]*他の報酬の分は、支払った翌月10日/.test(text), withholding === "年2回");
    assert.match(text, /税額が0円でも、徴収高計算書/);
    assert.match(text, /税理士か税務署に確認してください。$/);
    assert.ok(text.length < 2500, String(text.length));
  }
});

test("the estimate covers the fiscal year by day and gives a range", async (t) => {
  const app = await start(t,
    [sale(current.start, 1000000, 100000), sale(previous.end, 500000, 50000), sale(today, 100, 0)],
    [expense(current.start, 300000, 30000), expense(previous.end, 700000, 70000), expense("不明", 1, 0)]);
  await app.set(`税務設定 決算日${spoken} 本則課税 源泉年2回`);
  const { text } = await app.say(ADMIN, "消費税の試算");
  assert.match(text, /売上の消費税:100,000円\n経費の消費税:30,000円[\s\S]*全部ある場合:70,000円\n・1件もない場合:最大100,000円/);
  assert.match(text, /入っていない行:1件[\s\S]*消費税0円の売上:1件/);
  assert.match(text, /確定した税額や申告書ではありません/);
  assert.match((await app.say(ADMIN, "前期の消費税の試算")).text, /前期の[\s\S]*全部ある場合:-20,000円\n[\s\S]*還付/);
});

test("only administrators can use it, also in the Apps Script", async (t) => {
  const app = await start(t);
  for (const user of [STAFF, UNLINKED]) {
    assert.match(await app.set("税務設定 決算日3月末 本則 年2回", user), /管理者だけ/);
    for (const message of ["税金の期限", "消費税の試算"]) assert.match((await app.say(user, message)).text, /管理者だけ/);
  }
  assert.equal(app.callScript({ action: "saveTaxSettings", row: ["TX-1", "", "03-31", "本則", "年2回", STAFF] }).ok, false);
  assert.equal(app.settings().length, 0);
});

test("unclear settings are refused, and a broken row is not skipped silently", async (t) => {
  const app = await start(t);
  assert.match((await app.say(ADMIN, "税務設定 決算日2月30日 本則")).text, /分かりませんでした:決算日、源泉所得税/);
  assert.match((await app.say(ADMIN, "税務設定を登録")).text, /登録待ちの税務設定はありません/);
  await app.set("税務設定 決算日3月末 本則 年2回");
  app.sheets["18 税務設定"].rows.push(["TX-9", "", "3月", "本則", "年2回", ""]);
  assert.match((await app.say(ADMIN, "税金の期限")).text, /確認できませんでした/);
});

test("a lost response can be retried, and ordinary questions are left to the AI chat", async (t) => {
  const app = await start(t);
  await app.say(ADMIN, "税務設定 決算日3月末 本則 年2回");
  app.loseNextResponse();
  assert.match((await app.say(ADMIN, "税務設定を登録")).text, /確認できませんでした/);
  assert.match((await app.say(ADMIN, "税務設定を登録")).text, /登録しました/);
  assert.equal(app.settings().length, 1);
  const source = { type: "user", userId: ADMIN };
  for (const message of ["消費税って何?", "税務署はどこ?", "申告期限を過ぎたら?"]) assert.equal(bot.handles(message, source), false, message);
});

test("the closing day is not taken from the start of a period", async (t) => {
  const app = await start(t);
  for (const text of ["決算日 期間4月1日から3月31日 本則 年2回", "4月1日〜3月31日 決算日3月31日 本則 年2回", "3月31日決算 4月1日から 本則 年二回"]) {
    assert.match((await app.say(ADMIN, "税務設定 " + text)).text, /決算日:3月31日\n[\s\S]*源泉所得税:年2回/, text);
  }
  assert.match((await app.say(ADMIN, "税務設定 4月1日と3月31日 本則 年2回")).text, /分かりませんでした:決算日/);
  assert.match((await app.say(ADMIN, "税務設定 決算日2月28日 本則 年2回")).text, /月末の場合は「2月末」/);
  assert.doesNotMatch((await app.say(ADMIN, "税務設定 決算日2月末 本則 年2回")).text, /月末の場合は/);
});

test("rows with a repeated ID or a wrong amount are held out of the estimate, and shown apart", async (t) => {
  const row = (id, item, net, tax, gross) => [id, current.start, "", "A邸", "", item, net, tax, gross, "", "", ""];
  const app = await start(t, [row("S1", "ア", 1000, 100, 1100), row("S1", "イ", 2000, 200, 2200), row("S2", "ウ", 3000, 300, 9999), row("S3", "エ", 4000, "", 4400)]);
  await app.set(`税務設定 決算日${spoken} 本則課税 源泉年2回`);
  const { text } = await app.say(ADMIN, "消費税の試算");
  assert.match(text, /保留の3件を除いた、途中の金額/);
  assert.match(text, /売上の消費税:400円/, "only the row without a written tax is counted");
  assert.match(text, /同じIDが2回以上ある行:2件\n[\s\S]*税込と違う行:1件\n[\s\S]*差から計算した行:1件\n[\s\S]*入れていない消費税:売上600円\(3件\)、経費0円\(0件\)[\s\S]*要確認の分:売上400円、経費0円/);
});

test("a sales sheet without a tax column can be read, and gets the column only by hand", async (t) => {
  const app = await start(t);
  const old = [SALES_HEADERS.filter((name) => name !== "消費税"), ["S1", current.start, "", "A邸", "B建設", "工事", 1000, 1100, "R1", "メモ", ""]];
  app.sheets["04 売上"].rows.splice(0, Infinity, ...old.map((row) => [...row]));
  await app.set(`税務設定 決算日${spoken} 本則課税 源泉年2回`);
  const before = (await app.say(ADMIN, "消費税の試算")).text;
  assert.match(before, /売上の消費税:100円[\s\S]*差から計算した行:1件/);
  const summary = () => app.callScript({ action: "monthlySummary", month: current.start.slice(0, 7), adminLineUserId: ADMIN }).sales;
  assert.deepEqual([summary().net, summary().gross], [1000, 1100]);
  assert.equal(app.callScript({ action: "appendFinancialRecord", sheetName: "04 売上", row: ["S2", "", "", "", "", "", 1, 0, 1, "", "", ""] }).ok, false);

  assert.match(app.runScript("previewSalesTaxColumn"), /ありません/);
  assert.deepEqual(app.sheets["04 売上"].rows, old, "looking changes nothing");
  app.runScript("addSalesTaxColumn");
  assert.deepEqual(app.sheets["04 売上"].rows, [[...SALES_HEADERS], ["S1", current.start, "", "A邸", "B建設", "工事", 1000, "", 1100, "R1", "メモ", ""]]);
  const copies = Object.keys(app.sheets).filter((name) => name.startsWith("売上の控え"));
  assert.equal(copies.length, 1);
  assert.deepEqual(app.sheets[copies[0]].rows, old);
  app.runScript("addSalesTaxColumn");
  assert.equal(app.sheets["04 売上"].rows[0].length, SALES_HEADERS.length, "only one column is added");
  assert.equal((await app.say(ADMIN, "消費税の試算")).text, before);
  assert.equal(app.callScript({ action: "addSalesTaxColumn" }).ok, false, "not callable from outside");

  // Stopped before the header was written: finished only while the sheet still equals the copy.
  const sheet = app.sheets["04 売上"];
  sheet.rows[0][7] = "";
  assert.match(app.runScript("previewSalesTaxColumn"), /途中で止まっています/);
  sheet.rows[1][6] = 1;
  for (let i = 0; i < 2; i++) assert.throws(() => app.runScript("addSalesTaxColumn"), /控えと違うため/, "running it again does not skip the check");
  sheet.rows[1][6] = 1000;
  sheet.rows[1][7] = 5;
  assert.throws(() => app.runScript("addSalesTaxColumn"), /控えと違うため/, "the new column must be empty");
  assert.equal(sheet.rows[0][7], "");
  sheet.rows[1][7] = "";
  app.runScript("addSalesTaxColumn");
  assert.deepEqual(sheet.rows[0], [...SALES_HEADERS]);

  // A formula would point elsewhere once a column is added.
  sheet.rows.splice(0, Infinity, ...old.map((row) => [...row]));
  sheet.formulas["2,8"] = "=G2*1.1";
  for (const name of ["previewSalesTaxColumn", "addSalesTaxColumn"]) assert.throws(() => app.runScript(name), /数式があるため/);
  assert.deepEqual(sheet.rows, old);
  delete sheet.formulas["2,8"];

  // A value that only looks the same as in the copy is noticed.
  const { getDataRange } = sheet;
  sheet.getDataRange = () => ({ ...getDataRange(), getValues: () => getDataRange().getValues().map((row) => row.map((value) => value === 1000 ? 1000.4 : value)) });
  assert.throws(() => app.runScript("addSalesTaxColumn"), /列を足していません/);
  assert.deepEqual(sheet.rows, old);
  sheet.getDataRange = getDataRange;

  // A copy that is not complete stops it before anything changes.
  sheet.rows.splice(0, Infinity, ...old.map((row) => [...row]));
  const { copyTo } = sheet;
  sheet.copyTo = (ss) => ({ setName: (name) => ss.insertSheet(name) });
  assert.throws(() => app.runScript("addSalesTaxColumn"), /列を足していません/);
  assert.deepEqual(sheet.rows, old);
  sheet.copyTo = copyTo;
  app.sheets["04 売上"].rows[0][3] = "別の見出し";
  assert.throws(() => app.runScript("addSalesTaxColumn"), /変更しません/);
});

test("the column is added to a sales sheet that has only its header", async (t) => {
  const app = await start(t);
  app.sheets["04 売上"].rows.splice(0, Infinity, SALES_HEADERS.filter((name) => name !== "消費税"));
  assert.match(app.runScript("addSalesTaxColumn"), /変更は不要/);
  assert.deepEqual(app.sheets["04 売上"].rows, [[...SALES_HEADERS]]);
});
