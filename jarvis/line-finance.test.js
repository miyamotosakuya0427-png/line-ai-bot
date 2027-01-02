"use strict";
// Runs the LINE bot's expense and sales flow against the real JARVIS server.
// Only the AI and Google Sheets are stubbed.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createServer } = require("./server");
const { splitTax } = require("./core/line-finance-entry");
const { readFinancialSheets, SALES_HEADERS, EXPENSE_HEADERS } = require("./core/financial-sheet-reader");
const bot = require("../line-finance");

const TOKEN = "line-bot-token-".padEnd(40, "x");
const ADMIN = "U" + "a".repeat(32);
const STAFF = "U" + "b".repeat(32);
const PENDING_ADMIN = "U" + "c".repeat(32);
const BLANK = {
  date: "2026-12-30", siteName: null, item: null, partner: null, category: null, paymentMethod: null,
  notes: null, amountYen: null, taxBasis: null, taxRate: null
};
const EXPENSE = { ...BLANK, item: "ガソリン", amountYen: 6800, taxBasis: "included", taxRate: 10 };
const SALE = { ...BLANK, siteName: "A邸", item: "外壁工事", amountYen: 1200000, taxBasis: "excluded", taxRate: 10 };

async function start(t, { append } = {}) {
  const writes = [];
  const server = createServer({
    token: "t".repeat(40), lineBotToken: TOKEN,
    sheetsUrl: "https://script.google.com/macros/s/test-id/exec", sheetsToken: "s".repeat(64),
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      if (body.action === "readRows") return Response.json({ ok: true, rows: [
        ["連携ID", "LINEユーザーID", "LINE表示名", "従業員ID", "氏名", "", "権限", "状態"],
        ["L1", ADMIN, "", "EMP900", "管理者A", "", "管理者", "有効"],
        ["L2", STAFF, "", "EMP901", "社員B", "", "一般", "有効"],
        ["L3", PENDING_ADMIN, "", "EMP902", "申請中C", "", "管理者", "確認待ち"]
      ] });
      assert.equal(body.action, "appendFinancialRecord");
      writes.push(body);
      return append ? append(writes.length) : Response.json({ ok: true, saved: true });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  process.env.JARVIS_BASE_URL = base;
  process.env.JARVIS_LINE_BOT_TOKEN = TOKEN;
  t.mock.method(console, "error", () => {});
  t.after(async () => {
    delete process.env.JARVIS_BASE_URL;
    delete process.env.JARVIS_LINE_BOT_TOKEN;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const post = (body, token = TOKEN) => fetch(base + "/v1/line-bot/finance", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body)
  });
  return { writes, post };
}
const draft = (message, userId, fields) => bot.createDraft(message, userId, async () => JSON.stringify(fields));

test("confirmed entries fill the approved columns and are readable by the financial report", async (t) => {
  const { writes } = await start(t);
  const preview = await draft("経費 1", ADMIN, EXPENSE);
  assert.match(preview.text, /税込:6,800円\n税抜:6,182円 \/ 消費税10%:618円/);
  await draft("売上 1", ADMIN, SALE);
  assert.equal(writes.length, 0, "nothing is saved before confirmation");
  assert.match((await bot.handleCommand("経費を登録", ADMIN)).text, /登録しました/);
  assert.match((await bot.handleCommand("売上を登録", ADMIN)).text, /登録しました/);
  assert.match((await bot.handleCommand("売上を登録", ADMIN)).text, /登録待ちの売上はありません/);
  assert.deepEqual(writes.map((write) => write.sheetName), ["05 経費", "04 売上"]);
  const report = readFinancialSheets({ salesRows: [SALES_HEADERS, writes[1].row], expenseRows: [EXPENSE_HEADERS, writes[0].row] });
  assert.match(JSON.stringify(report), /1200000/);
  assert.match(JSON.stringify(report), /6182/);
});

test("staff cannot save sales, and administrators awaiting approval cannot save anything", async (t) => {
  const { writes } = await start(t);
  for (const user of [STAFF, PENDING_ADMIN]) {
    await draft("売上 1", user, SALE);
    assert.match((await bot.handleCommand("売上を登録", user)).text, /管理者だけ/);
  }
  await draft("経費 1", PENDING_ADMIN, EXPENSE);
  assert.match((await bot.handleCommand("経費を登録", PENDING_ADMIN)).text, /連携が必要/);
  assert.equal(writes.length, 0);
});

test("a failed save is retried with the same record ID", async (t) => {
  const { writes } = await start(t, {
    append: (n) => n === 1 ? new Response("", { status: 500 }) : Response.json({ ok: true, saved: true, duplicate: true })
  });
  await draft("経費 1", ADMIN, EXPENSE);
  assert.deepEqual((await bot.handleCommand("経費を登録", ADMIN)).choices, ["経費を登録", "経費をやめる"]);
  assert.match((await bot.handleCommand("経費を登録", ADMIN)).text, /登録しました/);
  assert.equal(writes[0].row[0], writes[1].row[0]);
});

test("an entry answered with 429 is not called unsaved, and is retried with the same record ID", async (t) => {
  const { writes } = await start(t);
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const sent = [];
  // The first answer is lost on the way, after JARVIS has already saved the entry.
  globalThis.fetch = async (url, options) => {
    const response = await realFetch(url, options);
    sent.push(JSON.parse(options.body));
    return sent.length === 1 ? new Response("", { status: 429 }) : response;
  };
  await draft("経費 1", ADMIN, EXPENSE);
  const first = await bot.handleCommand("経費を登録", ADMIN);
  assert.match(first.text, /確認できませんでした[\s\S]*二重には登録されません/);
  assert.doesNotMatch(first.text, /まだ行われて/);
  assert.deepEqual(first.choices, ["経費を登録", "経費をやめる"]);
  assert.match((await bot.handleCommand("経費を登録", ADMIN)).text, /登録しました/);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(writes[0].row[0], writes[1].row[0]);
});

test("amounts are never guessed, and assumptions are shown", async (t) => {
  await start(t);
  assert.match((await draft("経費 1", ADMIN, { ...EXPENSE, amountYen: null })).text, /金額/);
  assert.match((await draft("売上 1", ADMIN, { ...SALE, taxBasis: null })).text, /税込か税抜か/);
  const assumed = await draft("経費 1", ADMIN, { ...EXPENSE, date: null, taxBasis: null, taxRate: null });
  assert.match(assumed.text, /日付:.*記載がないため仮/);
  assert.match(assumed.text, /消費税10%.*記載がないため仮/);
  assert.match((await bot.handleCommand("経費をやめる", ADMIN)).text, /やめました/);
});

test("ordinary questions are left to the AI chat", async (t) => {
  await start(t);
  const user = { type: "user", userId: ADMIN };
  for (const message of ["経費", "経費 ガソリン 6,800円", "売上 A邸 120万円", "売上を登録"]) assert.equal(bot.handles(message, user), true, message);
  for (const message of ["売上を伸ばすには?", "経費って何?", "売上 どうすれば増える"]) assert.equal(bot.handles(message, user), false, message);
  assert.equal(bot.handles("経費 6800円", { type: "group", userId: ADMIN }), false);
});

test("bot preview and saved amounts always agree", () => {
  for (const amountYen of [1, 9, 11, 108, 110, 6800, 999999]) for (const taxRate of [0, 8, 10]) for (const taxBasis of ["included", "excluded"]) {
    const input = { amountYen, taxRate, taxBasis };
    const saved = splitTax(input);
    assert.deepEqual(bot.amounts(input), saved);
    assert.equal(saved.net + saved.tax, saved.gross);
  }
});

test("the endpoint rejects wrong tokens and invalid records", async (t) => {
  const { writes, post } = await start(t);
  const body = { kind: "expense", recordId: "EX-" + crypto.randomUUID(), lineUserId: ADMIN, date: "2026-12-31",
    item: "ガソリン", amountYen: 6800, taxBasis: "included", taxRate: 10 };
  assert.equal((await post(body, "t".repeat(40))).status, 401);
  for (const bad of [{ kind: "toString" }, { recordId: "SA-" + crypto.randomUUID() }, { amountYen: -1 }, { amountYen: 1.5 },
    { taxRate: 5 }, { date: "2026-02-30" }, { item: "" }, { lineUserId: "x" }, { notes: "x".repeat(501) }]) {
    assert.equal((await post({ ...body, ...bad })).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(writes.length, 0);
});
