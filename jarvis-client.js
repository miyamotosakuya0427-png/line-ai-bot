"use strict";
// Calls the JARVIS server on behalf of the LINE bot. With the spreadsheet settings on the bot,
// JARVIS runs inside the bot's own process. Otherwise the separate JARVIS server is called, which
// sleeps when idle and may refuse to be woken by the bot.
const crypto = require("node:crypto");
const { errorName } = require("./safe-log");

const TIMEOUT_MS = 40_000;
// The free server sleeps after 15 minutes without a request.
const IDLE_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000;
let lastContact = 0;
let inside = null;

// A 429 does not show that JARVIS is awake: none of its paths for the bot answer with it, and it was
// seen while JARVIS had not started. The next message after a minute wakes it again.
function noteAnswer(status) {
  lastContact = status === 429 ? Date.now() - IDLE_MS + RETRY_MS : Date.now();
}

function wakeUpText() {
  return `JARVISが起動待ちか、アクセスの制限がかかっている可能性があります(番号429)。原因は分かっていません。次の方法で直ることがあります。\n\n1. 下のリンクをブラウザで開く\n2. 1分ほど待ち、「running」と出るのを確認する\n3. 15分以内に、ここへ戻ってもう一度試す\n\n${new URL("/health", process.env.JARVIS_BASE_URL)}`;
}

function runsInside() {
  return Boolean(process.env.JARVIS_SHEETS_URL && process.env.JARVIS_SHEETS_TOKEN);
}

// Only this process can reach it: it listens on the loopback address, with a token made for this
// start. Everything that the LINE bot does not use stays switched off.
function startInside() {
  const settings = [process.env.JARVIS_SHEETS_URL, process.env.JARVIS_SHEETS_TOKEN];
  if (inside?.settings.every((value, index) => value === settings[index])) return inside.ready;
  const token = crypto.randomBytes(32).toString("hex");
  const ready = (async () => {
    const { createServer } = require("./jarvis/server");
    const server = createServer({
      token: "", ownerToken: "", lineBotToken: token, sheetsUrl: settings[0], sheetsToken: settings[1], lineLoginChannelId: "", liffId: ""
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    server.unref();
    return { baseUrl: "http://127.0.0.1:" + server.address().port, token };
  })();
  const started = { settings, ready };
  inside = started;
  ready.catch(() => { if (inside === started) inside = null; });
  return ready;
}

function connection() {
  return runsInside() ? startInside() : { baseUrl: process.env.JARVIS_BASE_URL, token: process.env.JARVIS_LINE_BOT_TOKEN };
}

function isConfigured() {
  return runsInside() || Boolean(process.env.JARVIS_BASE_URL && process.env.JARVIS_LINE_BOT_TOKEN);
}

// "result" is null unless JARVIS confirmed the request, so callers must treat
// null as "not confirmed" rather than "failed".
async function callJarvis(path, body) {
  let status = 0;
  try {
    const { baseUrl, token } = await connection();
    const response = await fetch(new URL(path, baseUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + token
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    status = response.status;
    noteAnswer(status);
    if (response.ok) return { status, result: await response.json() };
  } catch (error) {
    console.error("JARVIS request failed", { path, name: errorName(error) });
  }
  console.error("JARVIS request was not completed", { path, status });
  return { status, result: null };
}

// A free server sleeps when idle and needs about a minute to start, so it is
// started together with the bot. Nothing depends on the result.
async function wakeJarvis() {
  if (!isConfigured()) return;
  lastContact = Date.now();
  if (runsInside()) {
    await startInside().catch((error) => console.error("JARVIS did not start inside the bot", { name: errorName(error) }));
    return;
  }
  try {
    const { status } = await fetch(new URL("/health", process.env.JARVIS_BASE_URL), { signal: AbortSignal.timeout(90_000) });
    noteAnswer(status);
    if (status !== 200) console.error("JARVIS did not wake up", { status });
  } catch (error) {
    lastContact = 0;
    console.error("JARVIS did not wake up", { name: errorName(error) });
  }
}

// The answer when an entry was not confirmed. The entry keeps its ID, so trying again cannot
// save it twice. Status 400 means that the spreadsheet refused it, and only trying again
// does not help then: usually a sheet has other headers than expected.
function notConfirmed(name, status, choices, button = "登録") {
  if (status === 429) {
    return { text: `${name}を確認できませんでした。${wakeUpText()}\n\nその後に、もう一度${button}を押してください。二重には登録されません。`, choices };
  }
  return status === 400
    ? {
      text: `${name}を、スプレッドシートが受け付けませんでした。シートの見出しが違う可能性があります。\n\n管理者が「接続確認」と送ると、直す場所が分かります。直した後に、もう一度${button}を押してください。二重には登録されません。`,
      choices: ["接続確認", ...choices]
    }
    : { text: `${name}を確認できませんでした。少し待ってから、もう一度${button}を押してください。二重には登録されません。`, choices };
}

// The sheet already has this entry's ID with other contents, usually because the entry was
// saved and then corrected there. Trying again can never succeed, and a new entry would
// count it twice, so the sheet has to be looked at first.
function inConflict(name, sheet) {
  return { text: `${name}は行いませんでした。「${sheet}」に、同じIDで内容の違う行か、重複した行があります。\n\n前に送った分が、すでに登録されている可能性があります。登録し直す前に、管理者がシートを確認してください。` };
}

// Called for every message, so that JARVIS is awake by the time an entry is confirmed.
function wakeIfIdle() {
  if (Date.now() - lastContact >= IDLE_MS) void wakeJarvis();
}

module.exports = { callJarvis, notConfirmed, inConflict, wakeUpText, wakeJarvis, wakeIfIdle, isConfigured, runsInside };
