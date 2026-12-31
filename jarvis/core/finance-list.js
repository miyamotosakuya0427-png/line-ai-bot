"use strict";
// The rows of "04 売上" and "05 経費" for administrators: one month of a sheet, or every
// row that the totals leave out, with its row number so that it can be corrected.
const { readAllRows } = require("./sheet-rows");
const { SALES_SHEET, EXPENSE_SHEET, readFinancialRows, inPeriod } = require("./financial-sheet-reader");
const { requireLink, requireAdmin } = require("./line-finance-entry");

const PAGE_SIZE = 10;
const MAX_SAME_ID_ROWS = 5;

const short = (value) => String(value).trim().replace(/\s+/g, " ").slice(0, 40);

async function listFinance({ input, callSheets }) {
  const { kind, month = "", offset = 0, lineUserId } = input || {};
  if (!["sales", "expense", "held"].includes(kind) || !Number.isSafeInteger(offset) || offset < 0 ||
      (kind !== "held" && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month))) throw Object.assign(new Error("Invalid finance search"), { statusCode: 400 });
  requireAdmin(await requireLink(lineUserId, callSheets));
  const kinds = kind === "held" ? ["sales", "expense"] : [kind];
  const rows = (await Promise.all(kinds.map(async (name) => {
    const sheet = name === "sales" ? SALES_SHEET : EXPENSE_SHEET;
    return readFinancialRows(await readAllRows((range) => callSheets("readRows", range), sheet), name).map((row) => ({ ...row, kind: name }));
  }))).flat();
  const isWrong = (row) => row.status !== "ok";
  const found = kind === "held" ? rows.filter(isWrong)
    : rows.filter((row) => row.status !== "unreadable" && inPeriod(row.date, month))
      .sort((a, b) => b.date.localeCompare(a.date) || b.rowNumber - a.rowNumber);
  const counted = found.filter((row) => row.status === "ok");
  return {
    ok: true, kind, month, total: found.length, wrongCount: rows.filter(isWrong).length,
    countedCount: counted.length, countedYen: counted.reduce((sum, row) => sum + row.amountYen, 0),
    entries: found.slice(offset, offset + PAGE_SIZE).map((row) => ({
      kind: row.kind, rowNumber: row.rowNumber, status: row.status, date: row.date, amountYen: row.amountYen, taxYen: row.taxYen, grossYen: row.grossYen,
      siteName: short(row.siteName), item: short(row.item), partner: short(row.partner),
      amountMismatch: row.amountMismatch, sameIdRows: row.sameIdRows.slice(0, MAX_SAME_ID_ROWS), sameIdCount: row.sameIdRows.length
    }))
  };
}

module.exports = { listFinance };
