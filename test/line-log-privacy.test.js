const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");

const SECRET = "test-channel-secret";
const FALLBACK = "申し訳ありません。AIの回答処理中にエラーが発生しました。";

const freePort = () => new Promise(resolve => {
  const s = net.createServer().listen(0, () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

async function waitFor(check, what) {
  for (let i = 0; i < 200; i += 1) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`timeout: ${what}`);
}

async function run(mode, { rawBody, badSignature, done }) {
  const port = await freePort();
  const child = spawn(process.execPath,
    ["-r", path.join(__dirname, "fetch-mock.js"), path.join(__dirname, "..", "server.js")],
    {
      env: {
        PATH: process.env.PATH, PORT: String(port), MOCK_MODE: mode,
        OPENAI_API_KEY: "SECRET-KEY", LINE_CHANNEL_SECRET: SECRET, LINE_CHANNEL_ACCESS_TOKEN: "SECRET-TOKEN"
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
  let logs = "";
  const calls = [];
  child.stdout.on("data", d => { logs += d; });
  child.stderr.on("data", d => { logs += d; });
  child.on("message", m => calls.push(m));
  try {
    await waitFor(() => logs.includes("Server running"), "start");
    const body = rawBody || JSON.stringify({
      destination: "SECRET-DEST",
      events: [{
        type: "message", replyToken: "SECRET-RTOKEN",
        source: { type: "user", userId: "SECRET-USER" },
        message: { type: "text", text: "SECRET-MESSAGE" }
      }]
    });
    const signature = badSignature ? "bad"
      : crypto.createHmac("sha256", SECRET).update(body).digest("base64");
    const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: "POST", headers: { "x-line-signature": signature }, body
    });
    await waitFor(() => logs.includes(done), done);
    return { status: response.status, logs, calls };
  } finally {
    child.kill();
  }
}

const lineTexts = calls => calls.filter(c => c.target === "line").map(c => c.body.messages[0].text);

test("正常時: 返信は従来どおりで、本文やIDはログに残らない", async () => {
  const r = await run("ok", { done: "LINEへの返信成功" });
  assert.equal(r.status, 200);
  assert.equal(r.calls[0].body.input[0].content[0].text, "SECRET-MESSAGE");
  assert.equal(r.calls[1].body.replyToken, "SECRET-RTOKEN");
  assert.deepEqual(lineTexts(r.calls), ["SECRET-REPLY"]);
  assert.doesNotMatch(r.logs, /SECRET/);
});

for (const [mode, expected] of [
  ["openai-error", /status 429, code rate_limit_exceeded/],
  ["no-text", /incomplete/],
  ["network", /ECONNRESET/]
]) {
  test(`異常時(${mode}): 定型文を返信し、原因コードだけ残す`, async () => {
    const r = await run(mode, { done: "LINE STATUS:" });
    assert.deepEqual(lineTexts(r.calls), [FALLBACK]);
    assert.match(r.logs, expected);
    assert.doesNotMatch(r.logs, /SECRET/);
  });
}

test("LINE API失敗時: 応答本文を残さない", async () => {
  const r = await run("line-error", { done: "LINE ERROR:" });
  assert.match(r.logs, /LINE API error: status 400/);
  assert.doesNotMatch(r.logs, /SECRET/);
});

test("壊れたJSON: 本文の断片を残さない", async () => {
  const r = await run("ok", { rawBody: "SECRET-BROKEN", done: "SERVER ERROR:" });
  assert.doesNotMatch(r.logs, /SECRET/);
});

test("署名不正: 401で外部APIを呼ばない", async () => {
  const r = await run("ok", { badSignature: true, done: "signature verification failed" });
  assert.equal(r.status, 401);
  assert.equal(r.calls.length, 0);
});
