"use strict";
// With the spreadsheet settings on the LINE bot, the bot runs JARVIS in its own process, so
// nothing depends on the separate JARVIS server, which may be asleep.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const client = require("../jarvis-client");
const finance = require("../line-finance");
const check = require("../line-check");

const ADMIN = "U" + "a".repeat(32);
const STAFF = "U" + "b".repeat(32);
const SHEETS = "https://script.google.com/macros/s/test-id/exec";
const SALE = {
  date: "2026-12-30", siteName: "A邸", item: "外壁工事", partner: null, category: null, paymentMethod: null,
  notes: null, amountYen: 1200000, taxBasis: "excluded", taxRate: 10
};

function setUp(t, env) {
  for (const name of ["JARVIS_BASE_URL", "JARVIS_LINE_BOT_TOKEN", "JARVIS_SHEETS_URL", "JARVIS_SHEETS_TOKEN"]) delete process.env[name];
  Object.assign(process.env, env);
  t.after(() => { for (const name of Object.keys(env)) delete process.env[name]; });
  t.mock.method(console, "error", () => {});
  const realFetch = globalThis.fetch;
  const app = { writes: [], asleep: 0, outside: [], inside: [], sheets: () => Response.json({ ok: true, saved: true }) };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { hostname, href } = new URL(url);
    if (hostname === "127.0.0.1") { app.inside.push(new URL(url).origin); return realFetch(url, options); }
    app.outside.push(href);
    // The separate server is asleep and refuses to be woken.
    if (hostname !== "script.google.com") { app.asleep++; return new Response("", { status: 429 }); }
    const body = JSON.parse(options.body);
    if (body.token !== "s".repeat(64)) return Response.json({ ok: false, error: "Unauthorized" });
    if (body.action === "readRows") return Response.json({ ok: true, rows: [
      ["連携ID", "LINEユーザーID", "LINE表示名", "従業員ID", "氏名", "", "権限", "状態"],
      ["L1", ADMIN, "", "EMP900", "管理者A", "", "管理者", "有効"],
      ["L2", STAFF, "", "EMP901", "社員B", "", "一般", "有効"]
    ] });
    app.writes.push(body);
    return app.sheets(app.writes.length);
  });
  return app;
}
const draft = (user) => finance.createDraft("売上 1", user, async () => JSON.stringify(SALE));

test("entries are saved while the separate JARVIS is asleep", async (t) => {
  const app = setUp(t, {
    JARVIS_BASE_URL: "https://jarvis.test", JARVIS_LINE_BOT_TOKEN: "x".repeat(40),
    JARVIS_SHEETS_URL: SHEETS, JARVIS_SHEETS_TOKEN: "s".repeat(64)
  });
  app.sheets = (n) => n === 1 ? new Response("", { status: 500 }) : Response.json({ ok: true, saved: true, duplicate: true });
  await client.wakeJarvis();
  client.wakeIfIdle();
  await draft(ADMIN);
  assert.match((await finance.handleCommand("売上を登録", ADMIN)).text, /確認できませんでした/);
  assert.match((await finance.handleCommand("売上を登録", ADMIN)).text, /登録しました/);
  assert.equal(app.writes.length, 2);
  assert.equal(app.writes[0].row[0], app.writes[1].row[0], "the same record ID");
  assert.equal(app.asleep, 0, "the separate server is not called");
  assert.deepEqual([...new Set(app.outside)], [SHEETS]);
  assert.equal(new Set(app.inside).size, 1, "started once");
});

test("permissions are still checked, and only the bot can use the server inside it", async (t) => {
  const app = setUp(t, { JARVIS_SHEETS_URL: SHEETS, JARVIS_SHEETS_TOKEN: "s".repeat(64) });
  await draft(STAFF);
  assert.match((await finance.handleCommand("売上を登録", STAFF)).text, /管理者だけ/);
  assert.equal(app.writes.length, 0);
  for (const [path, token] of [["/v1/line-bot/check", ""], ["/v1/line-bot/check", "x".repeat(40)], ["/v1/jobs", "x".repeat(40)]]) {
    const response = await fetch(app.inside[0] + path, { method: "POST", headers: { Authorization: "Bearer " + token }, body: "{}" });
    assert.ok([401, 403, 503].includes(response.status), path + " " + response.status);
  }
});

test("the connection check names the bot's own settings", async (t) => {
  setUp(t, { JARVIS_SHEETS_URL: SHEETS, JARVIS_SHEETS_TOKEN: "s".repeat(64) });
  process.env.JARVIS_SHEETS_TOKEN = "wrong";
  const { text } = await check.handleCommand("接続確認", ADMIN);
  assert.match(text, /つながりませんでした[\s\S]*LINE Botの環境変数[\s\S]*JARVIS_SHEETS_URL/);
  assert.doesNotMatch(text, /JARVIS_BASE_URL|wrong/);
});

test("with only one of the two settings, the separate server is used as before", async (t) => {
  const app = setUp(t, { JARVIS_BASE_URL: "https://jarvis.test", JARVIS_LINE_BOT_TOKEN: "x".repeat(40), JARVIS_SHEETS_URL: SHEETS });
  assert.equal((await client.callJarvis("/v1/line-bot/check", {})).status, 429);
  assert.deepEqual([app.asleep, app.inside.length], [1, 0]);
  delete process.env.JARVIS_BASE_URL;
  assert.equal(client.isConfigured(), false);
});

test("monitoring settings on the bot neither stop JARVIS inside it nor start monitoring", () => {
  for (const name of ["GLITCHTIP_DSN", "SENTRY_DSN"]) {
    const run = (code) => spawnSync(process.execPath, ["-e", `
      const Module = require("node:module");
      const load = Module._load;
      Module._load = function (request, ...rest) {
        if (request === "@sentry/node") throw new Error("monitoring was loaded");
        return load.call(this, request, ...rest);
      };
      ${code}`], { cwd: path.join(__dirname, ".."), encoding: "utf8", env: { PATH: process.env.PATH, [name]: "https://key@monitoring.invalid/1" } });
    const inside = run('require("./jarvis/server"); console.log("loaded");');
    assert.equal(inside.stdout.trim(), "loaded", inside.stderr);
    // The separate server still starts monitoring when it is run as a program.
    const separate = run('process.argv[1] = require("node:path").resolve("jarvis/server.js"); Module.runMain();');
    assert.match(separate.stderr, /monitoring was loaded/);
  }
});
