"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { readAllRows } = require("./sheet-rows");

// "limit" is the most rows one response may hold; an old script sends no total.
function script(count, { limit, old = false }) {
  const calls = [];
  const read = async ({ startRow, numRows }) => {
    calls.push(startRow);
    const last = Math.min(count, startRow - 1 + Math.min(limit, numRows));
    const rows = Array.from({ length: Math.max(0, last - startRow + 1) }, (_, i) => [startRow + i]);
    return old ? { rows } : { rows, total: count };
  };
  return { read, calls };
}

test("reads every row once from both new and old scripts", async () => {
  for (const [count, options, requests] of [
    [0, { limit: 2000 }, 1], [2000, { limit: 2000 }, 1], [4500, { limit: 2000 }, 3],
    [0, { limit: 100, old: true }, 1], [100, { limit: 100, old: true }, 2], [250, { limit: 100, old: true }, 3]
  ]) {
    const { read, calls } = script(count, options);
    assert.deepEqual((await readAllRows(read, "sheet")).flat(), Array.from({ length: count }, (_, i) => i + 1));
    assert.equal(calls.length, requests, JSON.stringify([count, options]));
  }
});

test("fails rather than returning part of a sheet", async () => {
  await assert.rejects(readAllRows(script(5000, { limit: 100, old: true }).read, "sheet"), { code: "SHEET_TOO_LARGE" });
  let total = 3000;
  await assert.rejects(readAllRows(async () => ({ rows: Array(2000).fill(["x"]), total: total++ }), "sheet"), { code: "SHEET_CHANGED" });
  await assert.rejects(readAllRows(async () => ({ rows: [], total: 5 }), "sheet"), { code: "SHEETS_INVALID_RESPONSE" });
  await assert.rejects(readAllRows(async () => ({ rows: "bad" }), "sheet"), { code: "SHEETS_INVALID_RESPONSE" });
});
