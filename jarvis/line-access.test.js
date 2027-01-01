"use strict";
// Who may use the LINE bot: the owner, and people registered with a code from the owner.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN: OWNER, STAFF, OTHER } = require("./line-flow-fixture");
const access = require("../line-access");

const SHEET = "19 LINE利用者";
const direct = (userId) => ({ type: "user", userId });

async function start(t) {
  process.env.LINE_OWNER_USER_ID = OWNER;
  t.after(() => { delete process.env.LINE_OWNER_USER_ID; access.forgetAll(); });
  access.forgetAll();
  const app = await startFlow(t, access);
  const issue = async (name) => /利用登録 ([A-Z2-9]{5}-[A-Z2-9]{5})$/.exec((await app.say(OWNER, "利用者を発行 " + name)).text)?.[1];
  const redeem = async (user, code) => (await access.redeem("利用登録 " + code, user)).text;
  // Asks JARVIS again instead of using the remembered answer.
  const check = (user) => { access.forgetAll(); return access.checkSender(direct(user)); };
  return { ...app, issue, redeem, check };
}

test("a code from the owner registers one person, once, and the owner can stop them", async (t) => {
  const app = await start(t);
  assert.equal(await app.check(OWNER), "allowed");
  assert.equal(await app.check(STAFF), "denied");
  const code = await app.issue("山田");
  assert.ok(code);
  assert.equal(JSON.stringify(app.sheets[SHEET].rows).includes(code.replace("-", "")), false);
  assert.equal(JSON.stringify(app.sheets[SHEET].rows).includes(code), false);

  assert.match(await app.redeem(STAFF, code.toLowerCase().replace("-", " ")), /登録しました/);
  assert.equal(await app.check(STAFF), "allowed");
  assert.match(await app.redeem(OTHER, code), /使えません/);
  assert.equal(await app.check(OTHER), "denied");

  assert.match((await app.say(OWNER, "利用者一覧")).text, /山田: 利用中/);
  assert.match((await app.say(OWNER, "利用者を発行 山 田")).text, /すでに利用中/);
  assert.equal(await access.checkSender(direct(STAFF)), "allowed"); // now remembered
  assert.match((await app.say(OWNER, "利用者を停止 山田")).text, /停止しました/);
  assert.equal(await access.checkSender(direct(STAFF)), "denied");
  assert.match(await app.redeem(STAFF, code), /使えません/);
  assert.match((await app.say(OWNER, "利用者を停止 山田")).text, /見つかりません/);

  assert.match(await app.redeem(STAFF, await app.issue("山田")), /登録しました/);
  assert.equal(app.sheets[SHEET].rows.length, 3); // the stopped row is kept
});

test("only the owner can issue, list or stop, also when JARVIS is called directly", async (t) => {
  const app = await start(t);
  for (const command of ["利用者を発行 友人", "利用者一覧", "利用者を停止 友人"]) {
    assert.match((await app.say(STAFF, command)).text, /代表者だけ/, command);
  }
  for (const action of ["issue", "list", "stop"]) {
    const call = (lineUserId, token) => fetch(process.env.JARVIS_BASE_URL + "/v1/line-bot/access/" + action, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ lineUserId, name: "友人" })
    });
    assert.equal((await call(STAFF, process.env.JARVIS_LINE_BOT_TOKEN)).status, 403, action);
    assert.equal((await call(OWNER, "t".repeat(40))).status, 401, action);
  }
  assert.equal(app.sheets[SHEET], undefined);
});

test("expired, replaced, stopped and wrong codes do not register anyone", async (t) => {
  const app = await start(t);
  const first = await app.issue("佐藤");
  const second = await app.issue("佐藤");
  assert.equal(app.sheets[SHEET].rows.length, 2);
  assert.match(await app.redeem(STAFF, first), /使えません/);
  app.sheets[SHEET].rows[1][3] = new Date(Date.now() - 1000).toISOString();
  assert.match(await app.redeem(STAFF, second), /使えません/);
  assert.match((await app.say(OWNER, "利用者一覧")).text, /佐藤: 期限切れ/);
  const third = await app.issue("佐藤");
  await app.say(OWNER, "利用者を停止 佐藤");
  assert.match(await app.redeem(STAFF, third), /使えません/);
  assert.match(await app.redeem(STAFF, "ABCDE"), /使えません/);
  assert.match(await app.redeem(STAFF, "ABCDE-FGHJK"), /使えません/);
  assert.equal(await app.check(STAFF), "denied");
});

test("a lost answer can be sent again, and two people cannot share one code", async (t) => {
  const app = await start(t);
  const code = await app.issue("鈴木");
  app.loseNextResponse();
  assert.match(await app.redeem(STAFF, code), /確認できませんでした/);
  assert.match(await app.redeem(STAFF, code), /登録しました/);
  const shared = await app.issue("田中");
  await app.redeem(STAFF, shared); // already registered, so the code is not used up
  assert.match(await app.redeem(OTHER, shared), /登録しました/);
});

test("a changed sheet is refused instead of being read wrongly", async (t) => {
  const app = await start(t);
  await app.redeem(STAFF, await app.issue("高橋"));
  app.sheets[SHEET].rows[0][1] = "別の見出し";
  assert.equal(await app.check(STAFF), "unknown");
  assert.match((await app.say(OWNER, "利用者を発行 別の人")).text, /確認できませんでした/);
  assert.equal(app.sheets[SHEET].rows.length, 2);
});
