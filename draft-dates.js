"use strict";

// Dates and amounts shared by the forms that read chat messages.
const japanDate = (now) => new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

// Without this rule, "12月31日" sent on 1 January could become the end of the new year.
const YEAR_RULE = "年が書かれていない日付は、今日以前でいちばん近い日としてください。";

// The sender sees this before saving. "date" is YYYY-MM-DD.
const futureMark = (date, now) => date > japanDate(now) ? " ⚠未来の日付です" : "";

// Reads 今日, 昨日, 12月31日, 12/31 and 2026年12月31日. Without a year it is the latest
// such day up to today. Returns null for anything else.
function parseDay(word, now) {
  if (word === "今日") return japanDate(now);
  if (word === "昨日") return japanDate(now - 24 * 60 * 60 * 1000);
  const match = /^(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})日?$/.exec(word);
  if (!match) return null;
  const rest = `${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  const today = japanDate(now);
  const date = `${match[1] || Number(today.slice(0, 4)) - (rest > today.slice(5) ? 1 : 0)}-${rest}`;
  const parsed = new Date(date + "T00:00:00Z");
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

// "50万円", "1,234円" and "120万5,000円". Returns null for anything else.
function parseAmount(word) {
  const match = /^(?:([\d,]+(?:\.\d+)?)万)?([\d,]+)?円?$/.exec(word);
  if (!match || (!match[1] && !match[2])) return null;
  const number = (text) => Number((text || "0").replace(/,/g, ""));
  const value = Math.round(number(match[1]) * 10000) + number(match[2]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

module.exports = { japanDate, YEAR_RULE, futureMark, parseDay, parseAmount };
