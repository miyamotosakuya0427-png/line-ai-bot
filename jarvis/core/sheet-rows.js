"use strict";
// Reads every row of a sheet, header included. An Apps Script that has not been
// updated returns at most 100 rows and no total, so its pages are followed too.
const PAGE_ROWS = 2000;
const OLD_SCRIPT_PAGE_ROWS = 100;
const MAX_PAGES = 20;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

// readRows({ sheetName, startRow, numRows }) resolves to the script's response.
async function readAllRows(readRows, sheetName) {
  const rows = [];
  let total = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await readRows({ sheetName, startRow: rows.length + 1, numRows: PAGE_ROWS });
    if (!Array.isArray(result?.rows)) throw fail("SHEETS_INVALID_RESPONSE", "Google Sheets returned invalid rows");
    if (result.rows.length > PAGE_ROWS) throw new Error("Google Sheets returned more rows than requested");
    rows.push(...result.rows);
    if (!Number.isInteger(result.total)) {
      if (result.rows.length < OLD_SCRIPT_PAGE_ROWS) return rows;
      continue;
    }
    // Rows added or removed between pages would be missed or counted twice.
    if (total !== null && total !== result.total) throw fail("SHEET_CHANGED", "The sheet changed while it was being read");
    total = result.total;
    if (rows.length >= total) return rows;
    if (!result.rows.length) throw fail("SHEETS_INVALID_RESPONSE", "Google Sheets returned an incomplete sheet");
  }
  // A partial total must never look like a complete one.
  throw fail("SHEET_TOO_LARGE", "The sheet has too many rows to read");
}

module.exports = { readAllRows, PAGE_ROWS };
