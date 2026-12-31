"use strict";

// Shows administrators the saved sales and expenses of a month, and the rows that
// the totals leave out. Nothing is changed and no AI is used.
const { callJarvis, isConfigured } = require("./jarvis-client");
const { PERIOD, toMonth, yen } = require("./line-summary");

const PAGE_SIZE = 10;
const PAGE = "(?:\\s*(\\d{1,4})ページ)?";
const LIST = new RegExp(`^(?:${PERIOD})?(売上|経費)の?一覧${PAGE}$`);
const HELD = new RegExp(`^保留の?(?:売上|経費)?の?一覧${PAGE}$`);
const NAMES = { sales: "売上", expense: "経費" };
const SHEETS = { sales: "04 売上", expense: "05 経費" };

function parse(message) {
  const text = message.normalize("NFKC").trim();
  const held = HELD.exec(text);
  if (held) return { kind: "held", page: Number(held[1] || 1) };
  const list = LIST.exec(text);
  return list && { kind: list[4] === "売上" ? "sales" : "expense", period: list.slice(1, 4), page: Number(list[5] || 1) };
}

function handles(message, source) {
  return isConfigured() && source?.type === "user" && Boolean(source.userId) && Boolean(parse(message));
}

const amount = (value) => value === null ? "読めません" : yen(value);

function reasons(entry) {
  if (entry.status === "unreadable") {
    const unread = [["日付", entry.date], ["税抜", entry.amountYen], ["税込", entry.grossYen]].filter(([, value]) => value === null).map(([name]) => name);
    return [`${unread.join("と")}を読めません`];
  }
  const more = entry.sameIdCount - entry.sameIdRows.length;
  return [
    ...(entry.sameIdCount ? [`IDが${entry.sameIdRows.join("、")}行目${more > 0 ? `ほか${more}行` : ""}と同じです`] : []),
    ...(entry.amountMismatch ? [`税抜${yen(entry.amountYen)} + 消費税${yen(entry.taxYen)}が、税込${yen(entry.grossYen)}と合いません`] : [])
  ];
}

function describeEntry(entry, showSheet) {
  const date = entry.date ? entry.date.slice(5).split("-").map(Number).join("/") : "日付不明";
  const year = showSheet && entry.date ? entry.date.slice(0, 4) + "/" : "";
  const details = [entry.siteName, entry.item, entry.partner].filter(Boolean).join(" / ");
  return [
    `・${year}${date} ${amount(entry.amountYen)}(税込${amount(entry.grossYen)})`,
    ...(details ? [` ${details}`] : []),
    ...(showSheet ? [` 場所:「${SHEETS[entry.kind]}」の${entry.rowNumber}行目`] : []),
    ...(entry.status === "ok" ? [] : reasons(entry).map((reason) => ` ⚠ ${showSheet ? "" : "保留:"}${reason}`))
  ].join("\n");
}

async function handleCommand(message, userId, now = Date.now()) {
  const { kind, period, page } = parse(message);
  const isHeld = kind === "held";
  const month = isHeld ? "" : toMonth(period, now);
  if (month === null) return { text: "月は1〜12で送ってください。例)12月の経費一覧" };
  if (page < 1) return { text: "ページは1から送ってください。" };
  const { status, result } = await callJarvis("/v1/line-bot/finance/list", { lineUserId: userId, kind, month, offset: (page - 1) * PAGE_SIZE });
  if (status === 403) return { text: "売上・経費・保留の一覧を確認できるのは管理者だけです。" };
  if (!Array.isArray(result?.entries)) return { text: "一覧を確認できませんでした。少し待ってから送り直してください。", choices: ["接続確認"] };
  const { entries, total, countedCount, countedYen, wrongCount } = result;
  const [year, number] = month.split("-").map(Number);
  const command = isHeld ? "保留一覧" : `${year}年${number}月の${NAMES[kind]}一覧`;
  const title = isHeld ? `集計に入れていない売上・経費:${total}件`
    : `${year}年${number}月の${NAMES[kind]}(税抜)\n集計に入る分:${countedCount}件 ${yen(countedYen)}${total > countedCount ? `\n保留:${total - countedCount}件` : ""}`;
  const none = page > 1 ? "このページにはありません。" : isHeld ? "直す必要のある行はありません。" : "登録はありません。";
  return {
    text: [
      title, "", entries.length ? entries.map((entry) => describeEntry(entry, isHeld)).join("\n\n") : none,
      ...(isHeld && entries.length ? ["", "スプレッドシートの行を直すと、集計に入ります。二重に登録した行は、残すほうを決めてから、もう一方を消してください。"] : []),
      ...(!isHeld && wrongCount ? ["", `⚠ 全期間で、直す必要のある行があります。「保留一覧」と送ると確認できます。`] : [])
    ].join("\n"),
    choices: [
      ...(page * PAGE_SIZE < total ? [{ label: "次の10件", text: `${command} ${page + 1}ページ` }] : []),
      ...(page > 1 ? [{ label: "前の10件", text: `${command} ${page - 1}ページ` }] : []),
      ...(isHeld ? ["経費一覧", "売上一覧"] : [...(wrongCount ? ["保留一覧"] : []), kind === "sales" ? "経費一覧" : "売上一覧", "今月の収支"])
    ]
  };
}

module.exports = { handles, handleCommand };
