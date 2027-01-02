"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  createServer,
  verifySignature,
  readRequestBody,
  extractOutputText,
  claimEvent,
  consumeDailyQuota
} = require("./server");

test("LINE signature is verified against the raw body", () => {
  const body = Buffer.from('{"events":[]}');
  const secret = "test-channel-secret";
  const signature = crypto.createHmac("sha256", secret).update(body).digest("base64");
  assert.equal(verifySignature(body, signature, secret), true);
  assert.equal(verifySignature(body, signature + "x", secret), false);
  assert.equal(verifySignature(body, signature, ""), false);
});

test("request body reader enforces the byte limit", async () => {
  async function* request() {
    yield Buffer.from("1234");
    yield Buffer.from("5678");
  }
  await assert.rejects(readRequestBody(request(), 6), { statusCode: 413 });
});

test("Responses API output text is extracted", () => {
  assert.equal(extractOutputText({ output_text: " hello " }), "hello");
  assert.equal(extractOutputText({
    output: [{ type: "message", content: [{ type: "output_text", text: " world " }] }]
  }), "world");
  assert.equal(extractOutputText({ output: [] }), "");
});

test("duplicate webhook event IDs are claimed once", () => {
  const id = "line-test-" + crypto.randomUUID();
  assert.equal(claimEvent(id, 100), true);
  assert.equal(claimEvent(id, 101), false);
});

test("health endpoint responds without calling external services", async (t) => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/health");
  assert.equal(response.status, 200);
  assert.match(await response.text(), /LINE AI Bot is running/);
});

const SECRET = "test-channel-secret";
const realFetch = globalThis.fetch;

// Starts the real server with OpenAI and LINE replaced by local stubs.
async function startBot(t, { env = {}, openai, jarvis, health = () => Response.json({ ok: true }) } = {}) {
  const settings = {
    LINE_CHANNEL_SECRET: SECRET,
    LINE_CHANNEL_ACCESS_TOKEN: "test-access-token",
    OPENAI_API_KEY: "test-openai-key",
    LINE_ALLOWED_USER_IDS: "",
    LINE_DAILY_LIMIT: "",
    LINE_DAILY_TOTAL_LIMIT: "",
    JARVIS_BASE_URL: "",
    JARVIS_LINE_BOT_TOKEN: "",
    ...env
  };
  const previous = Object.fromEntries(Object.keys(settings).map((k) => [k, process.env[k]]));
  Object.assign(process.env, settings);
  const asked = [];
  const replies = [];
  const waiters = [];
  let wakes = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url) === "https://jarvis.test/health") { wakes++; return health(); }
    const body = JSON.parse(options.body);
    if (String(url).startsWith("https://jarvis.test/")) return jarvis(body, options.headers);
    if (url.startsWith("https://api.openai.com/")) {
      const question = typeof body.input === "string" ? body.input : body.input[0].content[0].text;
      asked.push(question);
      if (openai) return openai(question, body);
      return Response.json({ output_text: "answer:" + question });
    }
    assert.equal(url, "https://api.line.me/v2/bot/message/reply");
    const { text, quickReply } = body.messages[0];
    replies.push({
      token: body.replyToken,
      text,
      ...(quickReply && { choices: quickReply.items.map((item) => item.action.text) })
    });
    for (const waiter of waiters.splice(0)) waiter();
    return Response.json({});
  };
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = "http://127.0.0.1:" + server.address().port + "/webhook";
  const post = (body, signature) => realFetch(url, {
    method: "POST",
    headers: {
      "x-line-signature": signature ??
        crypto.createHmac("sha256", SECRET).update(body).digest("base64")
    },
    body
  });
  return {
    asked,
    replies,
    wakes: () => wakes,
    post,
    send: (...events) => post(JSON.stringify({ events })),
    async waitForReplies(count) {
      while (replies.length < count) await new Promise((resolve) => waiters.push(resolve));
    }
  };
}

function textEvent(userId, text, extra = {}) {
  return {
    type: "message",
    webhookEventId: crypto.randomUUID(),
    replyToken: "reply-" + text,
    source: { type: "user", userId },
    message: { type: "text", text },
    ...extra
  };
}

test("a signed message is answered, and a redelivery is not answered twice", async (t) => {
  const bot = await startBot(t);
  const event = textEvent("U-basic", "hello");
  assert.equal((await bot.send(event)).status, 200);
  await bot.waitForReplies(1);
  assert.deepEqual(bot.replies, [{ token: "reply-hello", text: "answer:hello" }]);
  await bot.send(event, textEvent("U-basic", "next"));
  await bot.waitForReplies(2);
  assert.deepEqual(bot.asked, ["hello", "next"]);
});

test("unsigned, malformed and oversized webhooks are rejected without using the AI", async (t) => {
  const bot = await startBot(t);
  assert.equal((await bot.post('{"events":[]}', "invalid")).status, 401);
  assert.equal((await bot.post("not json")).status, 400);
  assert.equal((await bot.post("{}")).status, 400);
  assert.equal((await bot.post("x".repeat(1024 * 1024 + 1))).status, 413);
  assert.deepEqual(bot.asked, []);
});

test("only allowlisted users reach the AI when an allowlist is set", async (t) => {
  const bot = await startBot(t, { env: { LINE_ALLOWED_USER_IDS: "U-owner, U-staff" } });
  await bot.send(textEvent("U-staff", "ok"));
  await bot.waitForReplies(1);
  await bot.send(textEvent("U-stranger", "direct"));
  await bot.waitForReplies(2);
  await bot.send(textEvent("U-stranger", "group", {
    source: { type: "group", groupId: "G1", userId: "U-stranger" }
  }));
  await bot.waitForReplies(3);
  assert.deepEqual(bot.asked, ["ok"]);
  assert.match(bot.replies[1].text, /未登録[\s\S]*U-stranger/);
  assert.match(bot.replies[2].text, /未登録/);
  assert.doesNotMatch(bot.replies[2].text, /U-stranger/);
});

test("the daily limit stops AI calls and tells the user", async (t) => {
  const bot = await startBot(t, { env: { LINE_DAILY_LIMIT: "1" } });
  await bot.send(textEvent("U-limit", "first"));
  await bot.waitForReplies(1);
  await bot.send(textEvent("U-limit", "second"));
  await bot.waitForReplies(2);
  assert.deepEqual(bot.asked, ["first"]);
  assert.match(bot.replies[1].text, /利用上限/);
});

test("quota is per sender with a shared cap and resets at midnight in Japan", (t) => {
  process.env.LINE_DAILY_LIMIT = "2";
  process.env.LINE_DAILY_TOTAL_LIMIT = "3";
  t.after(() => {
    delete process.env.LINE_DAILY_LIMIT;
    delete process.env.LINE_DAILY_TOTAL_LIMIT;
  });
  const beforeMidnight = Date.parse("2030-01-01T23:59:00+09:00");
  const use = (userId, now = beforeMidnight) => consumeDailyQuota({ userId }, now);
  assert.deepEqual([use("a"), use("a"), use("a")], [true, true, false]);
  assert.deepEqual([use("b"), use("c")], [true, false]);
  assert.equal(use("a", Date.parse("2030-01-02T00:00:00+09:00")), true);
});

test("a slow answer does not delay another sender", async (t) => {
  let finishSlow;
  const bot = await startBot(t, {
    openai: (question) => question === "slow"
      ? new Promise((resolve) => { finishSlow = () => resolve(Response.json({ output_text: "late" })); })
      : Response.json({ output_text: "quick" })
  });
  await bot.send(textEvent("U-slow", "slow"), textEvent("U-fast", "fast"));
  await bot.waitForReplies(1);
  assert.equal(bot.replies[0].text, "quick");
  finishSlow();
  await bot.waitForReplies(2);
  assert.equal(bot.replies[1].text, "late");
});

test("an AI failure sends an apology and keeps message text out of the logs", async (t) => {
  const logged = [];
  for (const level of ["info", "warn", "error", "log"]) {
    t.mock.method(console, level, (...args) => logged.push(JSON.stringify(args)));
  }
  const bot = await startBot(t, {
    openai: () => Response.json({ error: { message: "upstream-detail" } }, { status: 500 })
  });
  await bot.send(textEvent("U-private", "private-message"));
  await bot.waitForReplies(1);
  assert.match(bot.replies[0].text, /エラーが発生しました/);
  assert.ok(logged.length > 0);
  assert.doesNotMatch(logged.join("\n"), /private-message|upstream-detail|U-private/);
});

const REPORT_ENV = { JARVIS_BASE_URL: "https://jarvis.test", JARVIS_LINE_BOT_TOKEN: "b".repeat(40) };
const REPORT = {
  workDate: "2026-12-31", siteName: "A邸", workDetails: "配管", startTime: "08:00", endTime: "17:00",
  equipment: null, materials: null, notes: null, breakMinutes: 60, workerCount: 2
};

test("a daily report is drafted, confirmed and sent to JARVIS as the signed-in sender", async (t) => {
  const sent = [];
  const bot = await startBot(t, {
    env: { ...REPORT_ENV, LINE_DAILY_LIMIT: "1" },
    openai: () => Response.json({ output_text: JSON.stringify(REPORT) }),
    jarvis: (body, headers) => {
      sent.push({ body, headers });
      return Response.json({ ok: true, saved: true }, { status: 201 });
    }
  });
  await bot.send(textEvent("U-worker", "日報"));
  await bot.waitForReplies(1);
  assert.match(bot.replies[0].text, /例\)/);
  await bot.send(textEvent("U-worker", "日報 今日 A邸 8時〜17時 2人 配管"));
  await bot.waitForReplies(2);
  assert.deepEqual(bot.replies[1].choices, ["日報を登録", "日報をやめる"]);
  assert.equal(sent.length, 0);
  // Confirming needs no AI, so it works even with the daily limit used up.
  await bot.send(textEvent("U-worker", "日報を登録"));
  await bot.waitForReplies(3);
  assert.match(bot.replies[2].text, /登録しました/);
  assert.equal(sent[0].body.lineUserId, "U-worker");
  assert.equal(sent[0].headers.Authorization, "Bearer " + REPORT_ENV.JARVIS_LINE_BOT_TOKEN);
  assert.equal(bot.asked.length, 1);
});

const FINANCE = {
  date: "2026-12-31", siteName: null, item: "燃料", partner: null, category: null, paymentMethod: null,
  notes: null, amountYen: 6800, taxBasis: "included", taxRate: 10
};

// The AI holds its answer to any message containing "遅い" until finishSlow() is called.
async function startSlowBot(t, answer) {
  const state = { saves: 0 };
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  state.bot = await startBot(t, {
    env: REPORT_ENV,
    openai: (question) => {
      const reply = () => Response.json({ output_text: JSON.stringify(answer(question)) });
      if (!question.includes("遅い")) return reply();
      return new Promise((resolve) => {
        state.finishSlow = () => resolve(reply());
        markStarted();
      });
    },
    jarvis: () => {
      state.saves += 1;
      return Response.json({ ok: true, saved: true }, { status: 201 });
    }
  });
  state.started = started;
  return state;
}

for (const { name, slow, next, answer, reply } of [
  {
    name: "日報", slow: "日報 遅い A邸", next: "日報 現場名なし", reply: /現場名/,
    answer: (question) => question.includes("遅い") ? REPORT : { ...REPORT, siteName: null }
  },
  { name: "日報", slow: "日報 遅い A邸", next: "日報をやめる", reply: /やめました/, answer: () => REPORT },
  {
    name: "経費", slow: "経費 遅い 燃料 6800円", next: "経費 燃料 1", reply: /金額/,
    answer: (question) => question.includes("遅い") ? FINANCE : { ...FINANCE, amountYen: null }
  },
  { name: "経費", slow: "経費 遅い 燃料 6800円", next: "経費をやめる", reply: /やめました/, answer: () => FINANCE }
]) {
  test(`「${next}」 is answered at once and a slower earlier ${name} is not kept`, async (t) => {
    const state = await startSlowBot(t, answer);
    const user = "U-order-" + crypto.randomUUID();
    await state.bot.send(textEvent(user, slow));
    await state.started;
    // The reply must not wait for the slow message: LINE reply tokens expire.
    await state.bot.send(textEvent(user, next));
    await state.bot.waitForReplies(1);
    assert.match(state.bot.replies[0].text, reply);
    state.finishSlow();
    await state.bot.waitForReplies(2);
    assert.match(state.bot.replies[1].text, /この内容は使いませんでした/);
    await state.bot.send(textEvent(user, name + "を登録"));
    await state.bot.waitForReplies(3);
    assert.match(state.bot.replies[2].text, /登録待ちの.*ありません/);
    assert.equal(state.saves, 0);
  });
}

test("report messages are ordinary questions in groups and when JARVIS is not configured", async (t) => {
  const bot = await startBot(t, { env: REPORT_ENV });
  await bot.send(textEvent("U-worker", "日報 group", {
    source: { type: "group", groupId: "G1", userId: "U-worker" }
  }));
  await bot.waitForReplies(1);
  assert.equal(bot.replies[0].text, "answer:日報 group");
  process.env.JARVIS_BASE_URL = "";
  await bot.send(textEvent("U-worker", "日報 off"));
  await bot.waitForReplies(2);
  assert.equal(bot.replies[1].text, "answer:日報 off");
});

test("an expense goes through the signed webhook, confirmation and JARVIS", async (t) => {
  const sent = [];
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: () => Response.json({ output_text: JSON.stringify({
      date: "2026-12-31", siteName: null, item: "ガソリン", partner: null, category: null, paymentMethod: null,
      notes: null, amountYen: 6800, taxBasis: "included", taxRate: 10
    }) }),
    jarvis: (body) => {
      sent.push(body);
      return Response.json({ ok: true, saved: true }, { status: 201 });
    }
  });
  await bot.send(textEvent("U-admin", "経費 ガソリン 6,800円"));
  await bot.waitForReplies(1);
  assert.deepEqual(bot.replies[0].choices, ["経費を登録", "経費をやめる"]);
  assert.equal(sent.length, 0);
  await bot.send(textEvent("U-admin", "経費を登録"));
  await bot.waitForReplies(2);
  assert.equal(sent[0].amountYen, 6800);
  assert.equal(sent[0].lineUserId, "U-admin");
});

test("text from outside never reaches the logs through error fields", async (t) => {
  const logged = [];
  for (const level of ["info", "warn", "error", "log"]) {
    t.mock.method(console, level, (...args) => logged.push(JSON.stringify(args)));
  }
  const failures = {
    code: () => Response.json({ error: { code: "FAKE-SECRET-code", type: "FAKE-SECRET-type" } }, { status: 400 }),
    name: () => { throw Object.assign(new Error("FAKE-SECRET-message"), { name: "FAKE-SECRET-name", cause: { code: "FAKE-SECRET-cause" } }); },
    html: () => new Response("FAKE-SECRET-body", { status: 502 }),
    quota: () => Response.json({ error: { code: "insufficient_quota" } }, { status: 429 }),
    timeout: () => { throw new DOMException("FAKE-SECRET-timeout", "TimeoutError"); }
  };
  const bot = await startBot(t, { openai: (question) => failures[question]() });
  for (const [index, kind] of Object.keys(failures).entries()) {
    await bot.send(textEvent("FAKE-SECRET-user", kind));
    await bot.waitForReplies(index + 1);
  }
  const output = logged.join("\n");
  assert.doesNotMatch(output, /FAKE-SECRET/);
  assert.match(output, /insufficient_quota/);
  assert.match(output, /TimeoutError/);
});

test("a choice can show a short label and send a different text", async (t) => {
  const bot = await startBot(t, {
    env: REPORT_ENV,
    jarvis: () => Response.json({ ok: true, total: 1, requests: [
      { recordId: "EX-1", date: "2026-12-31", item: "ガソリン", gross: "6800", applicant: "社員B" }
    ] })
  });
  await bot.send(textEvent("U-admin", "経費承認"));
  await bot.waitForReplies(1);
  assert.deepEqual(bot.replies[0].choices, ["経費承認 EX-1", "経費却下 EX-1"]);
  assert.deepEqual(bot.asked, []);
});

test("the guide lists only commands that work without the AI, and needs JARVIS", async (t) => {
  const bot = await startBot(t, { env: REPORT_ENV, jarvis: () => new Response("", { status: 403 }) });
  await bot.send(textEvent("U-guide", "使い方"));
  await bot.waitForReplies(1);
  const { text, choices } = bot.replies[0];
  assert.match(text, /LINEでできること/);
  assert.ok(choices.length <= 13, "LINE refuses more than 13 buttons");
  for (const [index, choice] of choices.entries()) {
    assert.ok(text.includes("・" + choice), choice);
    await bot.send(textEvent("U-guide", choice));
    await bot.waitForReplies(index + 2);
  }
  assert.deepEqual(bot.asked, []);
});

test("asking how to use the bot is an ordinary question when JARVIS is not configured", async (t) => {
  const bot = await startBot(t);
  await bot.send(textEvent("U-guide", "使い方"));
  await bot.waitForReplies(1);
  assert.deepEqual(bot.asked, ["使い方"]);
});

test("JARVIS is woken without a token or any data, and a failure does no harm", async (t) => {
  const { wakeJarvis } = require("./jarvis-client");
  const saved = { fetch: global.fetch, url: process.env.JARVIS_BASE_URL, token: process.env.JARVIS_LINE_BOT_TOKEN };
  t.after(() => {
    global.fetch = saved.fetch;
    for (const [name, value] of [["JARVIS_BASE_URL", saved.url], ["JARVIS_LINE_BOT_TOKEN", saved.token]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
  const calls = [];
  global.fetch = async (url, options) => { calls.push([String(url), options]); throw new Error("asleep"); };
  delete process.env.JARVIS_BASE_URL;
  await wakeJarvis();
  assert.equal(calls.length, 0);
  process.env.JARVIS_BASE_URL = "https://jarvis.example.com";
  process.env.JARVIS_LINE_BOT_TOKEN = "secret";
  await wakeJarvis();
  assert.equal(calls[0][0], "https://jarvis.example.com/health");
  assert.equal(calls[0][1].headers, undefined);
  assert.equal(calls[0][1].body, undefined);
});

test("a message wakes an idle JARVIS once, before it is needed, but not for refused senders", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 3600_000 }); // long after any earlier test
  const env = { JARVIS_BASE_URL: "https://jarvis.test", JARVIS_LINE_BOT_TOKEN: "x", LINE_ALLOWED_USER_IDS: "U-staff" };
  const bot = await startBot(t, { env, jarvis: () => Response.json({ ok: true, role: "staff" }) });
  let count = 0;
  const send = async (user, text) => { await bot.send(textEvent(user, text)); await bot.waitForReplies(++count); };
  await send("U-other", "hello");
  assert.equal(bot.wakes(), 0);
  await send("U-staff", "hello");
  await send("U-staff", "again");
  assert.equal(bot.wakes(), 1);
  t.mock.timers.setTime(Date.now() + 9 * 60_000);
  await send("U-staff", "接続確認"); // an answer shows that it is awake
  t.mock.timers.setTime(Date.now() + 9 * 60_000);
  await send("U-staff", "more");
  assert.equal(bot.wakes(), 1);
  t.mock.timers.setTime(Date.now() + 11 * 60_000);
  await send("U-staff", "later");
  assert.equal(bot.wakes(), 2);
});

test("with an owner set, only the owner and registered people reach the AI", async (t) => {
  const [owner, member, stranger, offline] = ["a", "b", "c", "d"].map((letter) => "U" + letter.repeat(32));
  const env = {
    LINE_OWNER_USER_ID: owner, LINE_ALLOWED_USER_IDS: stranger,
    JARVIS_BASE_URL: "https://jarvis.test", JARVIS_LINE_BOT_TOKEN: "x"
  };
  t.mock.method(console, "error", () => {});
  const registered = new Set([member]);
  const bot = await startBot(t, { env, jarvis: (body) => {
    if (body.lineUserId === offline) return new Response("", { status: 503 });
    if (body.code === "ABCDE-FGHJK") registered.add(body.lineUserId);
    return Response.json({ ok: true, allowed: body.code ? body.code === "ABCDE-FGHJK" : registered.has(body.lineUserId) });
  } });
  let count = 0;
  const send = async (user, text, extra) => {
    await bot.send(textEvent(user, text, extra));
    await bot.waitForReplies(++count);
    return bot.replies.at(-1).text;
  };
  assert.equal(await send(owner, "hello"), "answer:hello");
  assert.equal(await send(member, "hi"), "answer:hi");
  assert.match(await send(stranger, "secret"), /未登録[\s\S]*利用登録/);
  assert.match(await send(offline, "secret"), /確認ができませんでした/);
  const group = { source: { type: "group", groupId: "G1", userId: stranger } };
  const refused = await send(stranger, "hello all", group);
  assert.match(refused, /未登録/);
  assert.doesNotMatch(refused, /Uccc/);
  // Codes and names never reach the AI, also from people who may use it.
  const forwarded = "「山田」さんのコードを発行しました。\n\n利用登録 ABCDE-FGHJK";
  for (const user of [owner, member, stranger]) {
    for (const text of ["利用登録 ABCDE-FGHJK", "利用登録のコードは ABCDE です", forwarded, "利用者を発行 山田", "利用者を停止　山田"]) {
      assert.match(await send(user, text, { source: { ...group.source, userId: user } }), /1対1のトーク/, text);
    }
  }
  for (const text of ["ABCDE-FGHJK", "このコードは ABCDE-FGHJK です", "ＡＢＣＤＥ－ＦＧＨＪＫ"]) {
    assert.match(await send(member, text), /この文では/, text);
    assert.match(await send(member, text, { source: { ...group.source, userId: member } }), /1対1のトーク/, text);
  }
  assert.equal(await send(owner, "電話は22222-33333、after-sales"), "answer:電話は22222-33333、after-sales");
  assert.match(await send(owner, forwarded), /この文では/);
  assert.match(await send(owner, "利用登録 ABCDE-FGHJK"), /代表者は登録しなくても/);
  assert.match(await send(owner, "利用者を発行してください 山田"), /次のどれか/);
  assert.match(await send(member, "利用登録のコードは ABCDE です"), /コードだけを付けて/);
  assert.match(await send(stranger, "利用登録 ZZZZZ-ZZZZZ"), /使えません/);
  assert.match(await send(stranger, "利用登録 ABCDE-FGHJK"), /登録しました/);
  assert.equal(await send(stranger, "now"), "answer:now");
  assert.match(await send(owner, "使い方"), /利用者を発行/);
  assert.doesNotMatch(await send(member, "使い方"), /利用者を発行/);
  assert.deepEqual(bot.asked, ["hello", "hi", "電話は22222-33333、after-sales", "now"]);
});

test("an answer of 429 does not count as JARVIS being awake, and the bot says how to start it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 48 * 3600_000 });
  const env = { JARVIS_BASE_URL: "https://jarvis.test", JARVIS_LINE_BOT_TOKEN: "x" };
  const asleep = () => new Response("", { status: 429 });
  const bot = await startBot(t, { env, jarvis: asleep, health: asleep });
  let count = 0;
  const send = async (text) => { await bot.send(textEvent("U-owner", text)); await bot.waitForReplies(++count); return bot.replies.at(-1).text; };
  const text = await send("接続確認");
  assert.match(text, /429[\s\S]*https:\/\/jarvis\.test\/health/);
  assert.doesNotMatch(text, /環境変数/);
  assert.match(text, /起動待ちか、アクセスの制限[\s\S]*原因は分かっていません/);
  assert.equal(bot.wakes(), 1);
  await send("hello");
  assert.equal(bot.wakes(), 1); // not for every message
  t.mock.timers.setTime(Date.now() + 61_000);
  await send("hello again");
  assert.equal(bot.wakes(), 2);
  const { notConfirmed } = require("./jarvis-client");
  const entry = notConfirmed("売上の登録", 429, ["登録"]);
  assert.match(entry.text, /^売上の登録を確認できませんでした。[\s\S]*\/health[\s\S]*もう一度登録を押して/);
  assert.deepEqual(entry.choices, ["登録"]);
});

test("a registered person's message wakes JARVIS when it cannot say who may use the bot", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 96 * 3600_000 });
  t.mock.method(console, "error", () => {});
  const member = "U" + "e".repeat(32);
  const env = { LINE_OWNER_USER_ID: "U" + "a".repeat(32), JARVIS_BASE_URL: "https://jarvis.test", JARVIS_LINE_BOT_TOKEN: "x" };
  let awake = false;
  const bot = await startBot(t, {
    env, health: () => new Response("", { status: 200 }),
    jarvis: () => awake ? Response.json({ ok: true, allowed: true }) : new Response("", { status: 429 })
  });
  let count = 0;
  const send = async (text) => { await bot.send(textEvent(member, text)); await bot.waitForReplies(++count); return bot.replies.at(-1).text; };
  assert.match(await send("one"), /確認ができませんでした/);
  assert.equal(bot.wakes(), 1);
  t.mock.timers.setTime(Date.now() + 61_000);
  assert.match(await send("two"), /確認ができませんでした/);
  assert.equal(bot.wakes(), 2);
  awake = true;
  assert.equal(await send("three"), "answer:three");
  assert.deepEqual(bot.asked, ["three"]);
});

test("a daily report that starts with its date is drafted instead of being answered as a question", async (t) => {
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: (question, body) => Response.json({ output_text: body.text ? JSON.stringify(REPORT) : "chat" })
  });
  const texts = ["今日の日報 A邸 8時〜17時 配管", "12月31日の日報\nA邸 8時〜17時 配管", "本日の日報"];
  for (const [index, text] of texts.entries()) {
    await bot.send(textEvent("U-dated", text));
    await bot.waitForReplies(index + 1);
  }
  assert.deepEqual(bot.replies[0].choices, ["日報を登録", "日報をやめる"]);
  assert.deepEqual(bot.replies[1].choices, ["日報を登録", "日報をやめる"]);
  assert.match(bot.replies[2].text, /例\)/);
  assert.deepEqual(bot.asked, texts.slice(0, 2), "the date in front reaches the AI");
  await bot.send(textEvent("U-dated", "昨日の日報はどこで見られる?"));
  await bot.waitForReplies(4);
  assert.equal(bot.replies[3].text, "chat");
});

test("the chat AI is told that it cannot save anything", async (t) => {
  const given = [];
  const openai = (question, body) => { given.push(body.instructions); return Response.json({ output_text: "ok" }); };
  const bot = await startBot(t, { env: REPORT_ENV, openai });
  await bot.send(textEvent("U-chat", "A邸の作業を記録して"));
  await bot.waitForReplies(1);
  assert.match(given[0], /登録・保存・訂正・取消はできません/);
  assert.match(given[0], /「日報」「経費」「売上」/);
  process.env.JARVIS_BASE_URL = "";
  await bot.send(textEvent("U-chat", "B邸の作業を記録して"));
  await bot.waitForReplies(2);
  assert.match(given[1], /登録・保存・訂正・取消はできません/);
  assert.doesNotMatch(given[1], /「日報」/, "commands that are switched off are not suggested");
});

test("a late redelivery cannot confirm or replace a newer draft", async (t) => {
  const saved = [];
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: (question, body) => Response.json({ output_text: body.text ? JSON.stringify({ ...REPORT, siteName: question.split(" ")[0] }) : "chat" }),
    jarvis: (body) => { saved.push(body); return Response.json({ ok: true, saved: true }, { status: 201 }); }
  });
  const start = Date.now();
  const at = (text, timestamp, isRedelivery = false) => textEvent("U-late", text, { timestamp: start + timestamp, deliveryContext: { isRedelivery } });
  // Nothing newer has arrived yet, so the first message after waking up is used.
  await bot.send(at("日報 A邸 8時", 1000, true));
  await bot.waitForReplies(1);
  assert.match(bot.replies[0].text, /A邸/);
  await bot.send(at("日報 B邸 8時", 5000));
  await bot.waitForReplies(2);
  await bot.send(at("日報を登録", 2000, true));
  await bot.waitForReplies(3);
  await bot.send(at("日報 C邸 8時", 3000, true));
  await bot.waitForReplies(4);
  assert.equal(saved.length, 0);
  for (const { text } of bot.replies.slice(2)) assert.match(text, /遅れて届いた/);
  await bot.send(at("質問", 4000, true));
  await bot.waitForReplies(5);
  assert.equal(bot.replies[4].text, "chat", "a late question is still answered");
  await bot.send(at("日報を登録", 6000));
  await bot.waitForReplies(6);
  assert.deepEqual(saved.map(({ siteName }) => siteName), ["B邸"]);
});

test("a report that arrives after midnight keeps its day and can be saved for 30 minutes after it is shown", async (t) => {
  const given = [];
  const saved = [];
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: (question, body) => {
      given.push(body.instructions);
      return Response.json({ output_text: JSON.stringify(question.includes("A邸") ? { ...REPORT, workDate: "2029-12-31" }
        : { item: "軽油", partner: null, siteName: null, category: null, amountYen: 5000, taxBasis: "included", taxRate: 10, date: null, paymentMethod: null, notes: null }) });
    },
    jarvis: (body) => { saved.push(body); return Response.json({ ok: true, saved: true }, { status: 201 }); }
  });
  const minute = 60_000;
  const sent = Date.parse("2029-12-31T23:59:00+09:00");
  const shown = sent + 120 * minute;
  t.mock.timers.enable({ apis: ["Date"], now: shown });
  let count = 0;
  const say = async (text, timestamp) => {
    await bot.send(textEvent("U-midnight", text, { timestamp }));
    await bot.waitForReplies(++count);
    return bot.replies[count - 1].text;
  };
  await say("今日の日報 A邸 8時〜17時 配管", sent);
  assert.match(given[0], /今日は2029-12-31\(月曜日\)/);
  assert.match(await say("日報を登録", sent + minute), /表示する前/, "pressed before this report was shown");
  assert.equal(saved.length, 0);
  t.mock.timers.setTime(shown + 29 * minute);
  assert.match(await say("日報を登録", shown + 29 * minute), /登録しました/);
  assert.equal(saved[0].workDate, "2029-12-31");

  t.mock.timers.setTime(shown + 40 * minute);
  assert.match(await say("経費 軽油 5000円 税込", shown + 40 * minute), /日付:2030-01-01/);
  t.mock.timers.setTime(shown + 71 * minute);
  assert.match(await say("経費を登録", shown + 71 * minute), /登録待ちの経費はありません/);
  assert.equal(saved.length, 1);
});

test("a late expense also uses the day it was sent and stays open after it is shown", async (t) => {
  const saved = [];
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: () => Response.json({ output_text: JSON.stringify({ item: "軽油", partner: null, siteName: null, category: null, amountYen: 5000, taxBasis: "included", taxRate: 10, date: null, paymentMethod: null, notes: null }) }),
    jarvis: (body) => { saved.push(body); return Response.json({ ok: true, saved: true }, { status: 201 }); }
  });
  const sent = Date.parse("2029-12-31T23:59:00+09:00");
  const shown = sent + 2 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ["Date"], now: shown });
  await bot.send(textEvent("U-expense", "経費 軽油 5000円 税込", { timestamp: sent }));
  await bot.waitForReplies(1);
  assert.match(bot.replies[0].text, /日付:2029-12-31/);
  t.mock.timers.setTime(shown + 60_000);
  await bot.send(textEvent("U-expense", "経費を登録", { timestamp: shown + 60_000 }));
  await bot.waitForReplies(2);
  assert.equal(saved.length, 1);
});

test("a draft whose preview could not be shown is not saved by an earlier button", async (t) => {
  t.mock.method(console, "error", () => {});
  const saved = [];
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: (question) => Response.json({ output_text: JSON.stringify({ ...REPORT, siteName: question.split(" ")[0] }) }),
    jarvis: (body) => { saved.push(body); return Response.json({ ok: true, saved: true }, { status: 201 }); }
  });
  await bot.send(textEvent("U-unseen", "日報 A邸 8時", { timestamp: Date.now() }));
  await bot.waitForReplies(1);
  const stub = globalThis.fetch;
  let refuse = true;
  globalThis.fetch = (url, options) => {
    if (refuse && String(url).startsWith("https://api.line.me/")) { refuse = false; return Response.json({}, { status: 400 }); }
    return stub(url, options);
  };
  await bot.send(textEvent("U-unseen", "日報 B邸 8時", { timestamp: Date.now() }));
  await bot.waitForReplies(2);
  await bot.send(textEvent("U-unseen", "日報を登録", { timestamp: Date.now() + 1000 }));
  await bot.waitForReplies(3);
  assert.match(bot.replies[2].text, /表示する前/);
  assert.equal(saved.length, 0);
});

test("an older save that arrives out of order is ignored even when it is not marked as redelivered", async (t) => {
  const saved = [];
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: () => Response.json({ output_text: JSON.stringify(REPORT) }),
    jarvis: (body) => { saved.push(body); return Response.json({ ok: true, saved: true }, { status: 201 }); }
  });
  await bot.send(textEvent("U-order", "日報 A邸 8時", { timestamp: 5000 }));
  await bot.waitForReplies(1);
  await bot.send(textEvent("U-order", "日報を登録", { timestamp: 4000 }));
  await bot.waitForReplies(2);
  assert.match(bot.replies[1].text, /遅れて届いた/);
  assert.equal(saved.length, 0);
});

test("a redelivered access command changes nothing, also after a restart", async (t) => {
  const owner = "U" + "a".repeat(32);
  const asked = [];
  const bot = await startBot(t, {
    env: { LINE_OWNER_USER_ID: owner, JARVIS_BASE_URL: "https://jarvis.test", JARVIS_LINE_BOT_TOKEN: "x" },
    jarvis: (body) => { asked.push(body.name); return Response.json({ ok: true, stopped: true, code: "ABCDE-FGHJK" }); }
  });
  let count = 0;
  const send = async (text, isRedelivery, age = 0) => {
    await bot.send(textEvent(owner, text, { timestamp: Date.now() - age, deliveryContext: { isRedelivery } }));
    await bot.waitForReplies(++count);
    return bot.replies.at(-1).text;
  };
  // No earlier message is known, as after a restart.
  assert.match(await send("利用者を停止 山田", true), /処理しませんでした[\s\S]*利用者一覧/);
  assert.match(await send("利用者を発行 山田", false, 120_000), /処理しませんでした/); // late, without the mark
  assert.match(await send("利用者を発行 山田", true, 90_000), /処理しませんでした/);
  assert.deepEqual(asked, []);
  assert.match(await send("利用者を停止 山田", false), /停止しました/);
  assert.match(await send("利用者を発行 山田", false), /利用登録 ABCDE-FGHJK/);
  assert.deepEqual(asked, ["山田", "山田"]);
});

test("a save whose answer was lost can be retried with the same report ID", async (t) => {
  t.mock.method(console, "error", () => {});
  const saved = [];
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: () => Response.json({ output_text: JSON.stringify(REPORT) }),
    jarvis: (body) => {
      saved.push(body.reportId);
      return saved.length === 1 ? Response.json({}, { status: 502 }) : Response.json({ ok: true, saved: true }, { status: 201 });
    }
  });
  const start = Date.now();
  await bot.send(textEvent("U-retry", "日報 A邸 8時", { timestamp: start }));
  await bot.waitForReplies(1);
  const stub = globalThis.fetch;
  let refuse = true;
  globalThis.fetch = (url, options) => {
    if (refuse && String(url).startsWith("https://api.line.me/")) { refuse = false; return Response.json({}, { status: 500 }); }
    return stub(url, options);
  };
  await bot.send(textEvent("U-retry", "日報を登録", { timestamp: start + 1000 }));
  await bot.waitForReplies(2);
  await bot.send(textEvent("U-retry", "日報を登録", { timestamp: start + 2000 }));
  await bot.waitForReplies(3);
  assert.match(bot.replies[2].text, /登録しました/);
  assert.equal(saved.length, 2);
  assert.equal(saved[0], saved[1]);
});

// Lets a test decide what LINE answers to each reply that the bot sends.
function interceptReplies(answer) {
  const stub = globalThis.fetch;
  let count = 0;
  globalThis.fetch = async (url, options) => {
    if (!String(url).startsWith("https://api.line.me/")) return stub(url, options);
    const response = await answer(++count);
    return response || stub(url, options);
  };
}

for (const delivered of [true, false]) {
  test(`an earlier button cannot save contents whose preview is still being sent (${delivered ? "delivered" : "failed"})`, async (t) => {
    t.mock.method(console, "error", () => {});
    const saved = [];
    const bot = await startBot(t, {
      env: REPORT_ENV,
      openai: (question) => Response.json({ output_text: JSON.stringify({ ...REPORT, siteName: question.split(" ")[0] }) }),
      jarvis: (body) => { saved.push(body.siteName); return Response.json({ ok: true, saved: true }, { status: 201 }); }
    });
    const user = "U-pending-" + delivered;
    let release;
    let sending;
    const isSending = new Promise((resolve) => { sending = resolve; });
    interceptReplies((count) => {
      if (count !== 2) return null;
      sending();
      return new Promise((resolve) => { release = () => resolve(delivered ? null : Response.json({}, { status: 400 })); });
    });
    await bot.send(textEvent(user, "日報 A邸 8時"));
    await bot.waitForReplies(1);
    await bot.send(textEvent(user, "日報 B邸 8時"));
    await isSending;
    await bot.send(textEvent(user, "日報を登録"));
    await bot.waitForReplies(2);
    assert.match(bot.replies[1].text, /表示する前/);
    assert.deepEqual(saved, []);
    release();
    await bot.waitForReplies(3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await bot.send(textEvent(user, "日報を登録"));
    await bot.waitForReplies(4);
    assert.match(bot.replies[3].text, delivered ? /登録しました[\s\S]*B邸/ : /表示する前/);
    assert.deepEqual(saved, delivered ? ["B邸"] : []);
  });
}

test("pressing save again after only its answer was lost shows that it was saved", async (t) => {
  t.mock.method(console, "error", () => {});
  const saved = [];
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: () => Response.json({ output_text: JSON.stringify(REPORT) }),
    jarvis: (body) => { saved.push(body.reportId); return Response.json({ ok: true, saved: true }, { status: 201 }); }
  });
  interceptReplies((count) => count === 2 ? Response.json({}, { status: 500 }) : null);
  const say = async (text, count) => {
    await bot.send(textEvent("U-lost", text));
    await bot.waitForReplies(count);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return bot.replies[count - 1].text;
  };
  await say("日報 A邸 8時", 1);
  await say("日報を登録", 2);
  assert.match(await say("日報を登録", 3), /登録しました/);
  assert.match(await say("日報を登録", 4), /登録待ちの日報はありません/);
  assert.equal(saved.length, 1);
});

test("an answer from the chat AI offers the entry forms in a one-to-one chat", async (t) => {
  const logged = [];
  t.mock.method(console, "info", (...args) => logged.push(JSON.stringify(args)));
  const bot = await startBot(t, { env: REPORT_ENV, openai: () => Response.json({ output_text: "ok" }) });
  await bot.send(textEvent("U-lead", "A邸で掘削した"));
  await bot.waitForReplies(1);
  assert.deepEqual(bot.replies[0].choices, ["日報", "経費", "使い方"]);
  await bot.send(textEvent("U-lead", "こんにちは", { source: { type: "group", groupId: "G1", userId: "U-lead" } }));
  await bot.waitForReplies(2);
  assert.equal(bot.replies[1].choices, undefined);
  await bot.send(textEvent("U-lead", "日報"));
  await bot.waitForReplies(3);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(logged.join("\n"), /"handled":"chat"[\s\S]*"handled":"form"/);
  assert.doesNotMatch(logged.join("\n"), /掘削|U-lead/);
});

test("a late answer for an older preview or save does not change the state of a newer preview", async (t) => {
  t.mock.method(console, "error", () => {});
  const saved = [];
  const bot = await startBot(t, {
    env: REPORT_ENV,
    openai: (question) => Response.json({ output_text: JSON.stringify({ ...REPORT, siteName: question.split(" ")[0] }) }),
    jarvis: (body) => { saved.push(body.siteName); return Response.json({ ok: true, saved: true }, { status: 201 }); }
  });
  const held = new Map();
  const reached = new Map();
  const hold = (...counts) => counts.forEach((count) => {
    let arrive;
    const arrived = new Promise((resolve) => { arrive = resolve; });
    reached.set(count, { arrived, arrive });
  });
  interceptReplies((count) => {
    if (!reached.has(count)) return null;
    reached.get(count).arrive();
    return new Promise((resolve) => held.set(count, (ok) => resolve(ok ? null : Response.json({}, { status: 400 }))));
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const send = (text) => bot.send(textEvent("U-generations", text));
  const last = () => bot.replies.at(-1).text;
  // Replies are counted in order: A, B, a refusal, then the answer to saving B.
  hold(1, 2, 4);

  await send("日報 A邸 8時");
  await reached.get(1).arrived;
  await send("日報 B邸 8時");
  await reached.get(2).arrived;
  held.get(1)(true);
  await bot.waitForReplies(1);
  await settle();
  await send("日報を登録");
  await bot.waitForReplies(2);
  assert.match(last(), /表示する前/, "the finished reply for A does not release B");
  assert.deepEqual(saved, []);
  held.get(2)(true);
  await bot.waitForReplies(3);
  await settle();

  // B is saved, but its answer fails only after C has been shown.
  await send("日報を登録");
  await reached.get(4).arrived;
  await send("日報 C邸 8時");
  await bot.waitForReplies(4);
  await settle();
  held.get(4)(false);
  await settle();
  await send("日報を登録");
  await settle();
  assert.match(last(), /登録しました[\s\S]*C邸/, "the lost answer for B does not stand in for saving C");
  assert.deepEqual(saved, ["B邸", "C邸"]);
});
