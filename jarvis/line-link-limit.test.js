"use strict";
// Employees and LINE links beyond the first 100 rows, with a script that has not
// been updated and therefore returns at most 100 rows per request.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("./server");

const BOT_TOKEN = "b".repeat(40);
const user = (n) => "U" + n.toString(16).padStart(32, "0");

async function start(t) {
  const sheets = {
    "01 従業員": [["従業員ID", "氏名", "", "", "", "", "", "", "", "状態"],
      ...Array.from({ length: 150 }, (_, i) => ["E" + i, "社員" + i, "", "", "", "", "", "", "", "有効"])],
    // Person 130 is an administrator, 140 is waiting for approval, 145 onwards have no link.
    "13 LINE連携": [["連携ID", "LINEユーザーID", "LINE表示名", "従業員ID", "氏名", "", "権限", "状態"],
      ...Array.from({ length: 145 }, (_, i) =>
        ["L" + i, user(i), "", "E" + i, "社員" + i, "", i === 130 ? "管理者" : "一般", i === 140 ? "確認待ち" : "有効"])]
  };
  const written = [];
  let signedIn = "";
  const server = createServer({
    token: "t".repeat(40), lineBotToken: BOT_TOKEN, lineLoginChannelId: "1234567890",
    sheetsUrl: "https://script.google.com/macros/s/test-id/exec", sheetsToken: "s".repeat(64),
    fetchImpl: async (url, options) => {
      if (String(url).includes("api.line.me")) {
        return Response.json({ iss: "https://access.line.me", sub: signedIn, aud: "1234567890", exp: Math.floor(Date.now() / 1000) + 600, name: "テスト" });
      }
      const body = JSON.parse(options.body);
      if (body.action === "listSheets") return Response.json({ ok: true, sheets: Object.keys(sheets) });
      if (body.action === "readRows") {
        const from = body.startRow - 1;
        return Response.json({ ok: true, rows: sheets[body.sheetName].slice(from, from + Math.min(100, body.numRows)) });
      }
      written.push(body);
      return Response.json({ ok: true, saved: true, appended: 1 });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const post = (path, body, token = BOT_TOKEN) => fetch("http://127.0.0.1:" + server.address().port + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body)
  });
  return { post, written, signIn: (n) => { signedIn = user(n); return "x".repeat(200); } };
}

test("a person linked after the first 100 rows can save reports and use administrator rights", async (t) => {
  const { post, written } = await start(t);
  const report = {
    workDate: "2026-12-31", siteName: "A邸", workDetails: "掘削", startTime: "08:00", endTime: "17:00", breakMinutes: 60, workerCount: 1
  };
  const uuid = "00000000-0000-0000-0000-000000000001";
  const send = (n) => post("/v1/line-bot/daily-report", { ...report, lineUserId: user(n), reportId: "DR-" + uuid });
  assert.equal((await send(120)).status, 201);
  assert.equal(written[0].report.employeeId, "E120");
  assert.equal((await send(140)).status, 403, "waiting for approval");
  const sale = {
    kind: "sales", recordId: "SA-" + uuid, date: "2026-12-31", siteName: "A邸", item: "工事", amountYen: 100, taxBasis: "included", taxRate: 10
  };
  assert.equal((await post("/v1/line-bot/finance", { ...sale, lineUserId: user(130) })).status, 201);
  assert.equal((await post("/v1/line-bot/finance", { ...sale, lineUserId: user(120) })).status, 403);
});

test("linking and approval see employees and requests after the first 100 rows", async (t) => {
  const { post, written, signIn } = await start(t);
  const { employees } = await (await post("/v1/line/employees", { idToken: signIn(200) })).json();
  assert.equal(employees.length, 150);
  const pending = await (await post("/v1/line/admin/pending", { idToken: signIn(130) })).json();
  assert.deepEqual(pending.requests.map((request) => request.employeeId), ["E140"]);
  // An employee or LINE account that is already linked cannot be linked again.
  assert.equal((await post("/v1/line/link", { idToken: signIn(200), employeeId: "E120" })).status, 409);
  assert.equal((await post("/v1/line/link", { idToken: signIn(120), employeeId: "E149" })).status, 409);
  assert.equal(written.length, 0);
  assert.equal((await post("/v1/line/link", { idToken: signIn(200), employeeId: "E149" })).status, 201);
  assert.equal(written[0].rows[0][3], "E149");
});
