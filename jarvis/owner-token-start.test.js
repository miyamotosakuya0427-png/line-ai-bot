"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");

test("JARVIS does not start when the owner token is shared with another token", () => {
  const [general, bot] = ["a".repeat(40), "b".repeat(40)];
  for (const owner of [general, bot]) {
    const { status, stderr } = spawnSync(process.execPath, ["server.js"], {
      cwd: __dirname, encoding: "utf8", timeout: 10_000,
      env: { PATH: process.env.PATH, PORT: "0", JARVIS_API_TOKEN: general, JARVIS_LINE_BOT_TOKEN: bot, JARVIS_OWNER_TOKEN: owner }
    });
    assert.notEqual(status, 0);
    assert.match(stderr, /JARVIS_OWNER_TOKEN must differ/);
    assert.doesNotMatch(stderr, /aaaa|bbbb/, "no token is shown");
  }
});
