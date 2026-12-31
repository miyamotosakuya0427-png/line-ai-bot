"use strict";

// Shared by the forms the AI fills in from chat messages.
const japanDate = (now) => new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

// Without this rule, "12月31日" sent on 1 January could become the end of the new year.
const YEAR_RULE = "年が書かれていない日付は、今日以前でいちばん近い日としてください。";

// The sender sees this before saving. "date" is YYYY-MM-DD.
const futureMark = (date, now) => date > japanDate(now) ? " ⚠未来の日付です" : "";

module.exports = { japanDate, YEAR_RULE, futureMark };
