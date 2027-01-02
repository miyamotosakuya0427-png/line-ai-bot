"use strict";
// Who may use the LINE bot: the owner, and people registered with a code from the owner.
const test = require("node:test");
const assert = require("node:assert/strict");
const { startFlow, ADMIN: OWNER, STAFF, OTHER } = require("./line-flow-fixture");
const access = require("../line-access");
const { newCode } = require("./core/line-access");

const SHEET = "19 LINE利用者";
let clock = Date.now();
const direct = (userId) => ({ type: "user", userId });

async function start(t) {
  process.env.LINE_OWNER_USER_ID = OWNER;
  t.after(() => { delete process.env.LINE_OWNER_USER_ID; });
  t.mock.timers.enable({ apis: ["Date"], now: (clock += 3600_000) }); // refusals from other tests are over
  const app = await startFlow(t, access);
  const issue = async (name) => /利用登録 ([A-Z2-9]{5}-[A-Z2-9]{5})$/.exec((await app.say(OWNER, "利用者を発行 " + name)).text)?.[1];
  const redeem = async (user, code) => (await access.answerReserved("利用登録 " + code, direct(user))).text;
  const check = (user) => access.checkSender(direct(user));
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
  assert.match((await app.say(OWNER, "利用者を停止 山田")).text, /停止しました/);
  assert.equal(await app.check(STAFF), "denied");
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
  app.sheets[SHEET].rows[1][3] = "2020-01-01T00:00:00.000Z";
  assert.match(await app.redeem(STAFF, second), /使えません/);
  assert.match((await app.say(OWNER, "利用者一覧")).text, /佐藤: 期限切れ/);
  const third = await app.issue("佐藤");
  await app.say(OWNER, "利用者を停止 佐藤");
  assert.match(await app.redeem(STAFF, third), /使えません/);
  assert.match(await app.redeem(STAFF, "ABCDE"), /コードだけを付けて/);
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

test("a stop works at once, also when its answer is lost or other answers arrive late", async (t) => {
  const app = await start(t);
  await app.redeem(STAFF, await app.issue("伊藤"));
  assert.equal(await app.check(STAFF), "allowed");
  app.loseNextResponse();
  assert.match((await app.say(OWNER, "利用者を停止 伊藤")).text, /確認できませんでした/);
  assert.equal(await app.check(STAFF), "denied");

  // Holds back the answer to one request until the stop is finished.
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  for (const [action, start] of [
    ["check", () => app.check(OTHER)],
    ["redeem", (code) => app.redeem(OTHER, code)]
  ]) {
    const code = await app.issue("渡辺");
    if (action === "check") await app.redeem(OTHER, code);
    let release, arrived;
    const held = new Promise((resolve) => { release = resolve; });
    const answered = new Promise((resolve) => { arrived = resolve; });
    globalThis.fetch = async (url, options) => {
      const response = await realFetch(url, options);
      if (String(url).endsWith("/access/" + action)) { arrived(); await held; }
      return response;
    };
    const late = start(code);
    await answered;
    assert.match((await app.say(OWNER, "利用者を停止 渡辺")).text, /停止しました/);
    release();
    if (action === "check") assert.equal(await late, "unknown");
    else assert.match(await late, /確認できませんでした/);
    globalThis.fetch = realFetch;
    assert.equal(await app.check(OTHER), "denied", action);
    t.mock.timers.setTime((clock += 3600_000));
  }
});

test("nobody is let in while a stop is being carried out", async (t) => {
  const app = await start(t);
  await app.redeem(STAFF, await app.issue("小林"));
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const releases = [];
  globalThis.fetch = async (url, options) => {
    // The stop has not reached the sheet yet.
    if (String(url).endsWith("/access/stop")) await new Promise((resolve) => releases.push(resolve));
    return realFetch(url, options);
  };
  const first = app.say(OWNER, "利用者を停止 別の人");
  const second = app.say(OWNER, "利用者を停止 小林");
  assert.equal(await app.check(STAFF), "unknown");
  assert.equal(releases.length, 1, "the second waits for the first");
  releases[0]();
  await first;
  while (releases.length < 2) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await app.check(STAFF), "unknown"); // the other stop is still running
  releases[1]();
  await second;
  assert.equal(await app.check(STAFF), "denied");
});

test("the access sheet cannot be read or written as an ordinary sheet", async (t) => {
  const app = await start(t);
  await app.issue("中村");
  assert.equal(app.callScript({ action: "readRows", sheetName: SHEET }).ok, false);
  assert.equal(app.callScript({ action: "appendRows", sheetName: SHEET, rows: [["x", "利用中", "", "", STAFF]] }).ok, false);
  assert.equal(app.sheets[SHEET].rows.length, 2);
});

test("a code is never only digits, and a sentence that quotes a code registers nobody", async (t) => {
  const draws = [Buffer.alloc(10, 31), Buffer.concat([Buffer.alloc(9, 31), Buffer.alloc(1, 0)])];
  assert.equal(newCode(() => draws.shift()), "999999999A");

  const app = await start(t);
  const code = await app.issue("加藤");
  for (const text of [`このメッセージは利用登録 ${code} との説明です`, `利用登録 ${code} と送ってください`]) {
    const { text: answer } = await access.answerReserved(text, direct(STAFF));
    assert.match(answer, /この文では|コードだけを付けて/, text);
  }
  assert.equal(await app.check(STAFF), "denied");
  assert.match(await app.redeem(OTHER, code), /登録しました/);
});

// The bot runs JARVIS inside itself and gives it a new token at every start.
test("a code issued before the bot restarts still works afterwards", async (t) => {
  process.env.LINE_OWNER_USER_ID = OWNER;
  const settings = { JARVIS_SHEETS_URL: "https://script.google.com/macros/s/test-id/exec", JARVIS_SHEETS_TOKEN: "s".repeat(64) };
  const app = await startFlow(t, access);
  Object.assign(process.env, settings);
  t.after(() => { for (const name of ["LINE_OWNER_USER_ID", ...Object.keys(settings)]) delete process.env[name]; });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (new URL(url).hostname === "127.0.0.1") return realFetch(url, options);
    const { token, ...fields } = JSON.parse(options.body);
    assert.equal(token, settings.JARVIS_SHEETS_TOKEN);
    return Response.json(app.callScript(fields));
  });
  // Loads the bot's modules again, as a restart does.
  const restart = () => {
    for (const name of ["../line-access", "../jarvis-client"]) delete require.cache[require.resolve(name)];
    return require("../line-access");
  };
  const staff = direct("U" + "9".repeat(32));
  const { text } = await restart().handleCommand("利用者を発行 再起動", OWNER);
  const command = /利用登録 [A-Z2-9-]{11}$/.exec(text)[0];
  const restarted = restart();
  assert.equal(await restarted.checkSender(staff), "denied");
  assert.match((await restarted.answerReserved(command, staff)).text, /登録しました/);
  assert.equal(await restart().checkSender(staff), "allowed");
});

test("a stop sent right after an issue is carried out after it", async (t) => {
  const app = await start(t);
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/access/issue")) await new Promise((resolve) => setTimeout(resolve, 50));
    return realFetch(url, options);
  };
  const issued = app.issue("清水");
  const stopped = app.say(OWNER, "利用者を停止 清水");
  const code = await issued;
  assert.match((await stopped).text, /停止しました/);
  assert.match(await app.redeem(STAFF, code), /使えません/);
});
