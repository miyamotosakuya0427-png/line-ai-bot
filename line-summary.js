"use strict";

// Shows one month's sales, expenses and daily reports in LINE. JARVIS decides
// what the sender may see: administrators the company, others their own reports.
const { callJarvis, isConfigured } = require("./jarvis-client");

const PERIOD = "(今月|先月|(?:(\\d{4})年)?(\\d{1,2})月)の?";
const TOPIC = "(?:売上|経費|日報)";
const COMMAND = new RegExp(`^(?:(?:${PERIOD})?(?:${TOPIC}の?)?集計|${PERIOD}${TOPIC})$`);

const parse = (message) => COMMAND.exec(message.normalize("NFKC"));

function handles(message, source) {
  return isConfigured() && source?.type === "user" && Boolean(source.userId) && Boolean(parse(message));
}

// Returns YYYY-MM in Japan time, or null for a month that does not exist.
// A month without a year means the latest one that has started.
function toMonth([period, year, month], now) {
  const today = new Date(now + 9 * 60 * 60 * 1000);
  let y = today.getUTCFullYear();
  let m = today.getUTCMonth() + 1;
  if (period === "先月") {
    m -= 1;
  } else if (month) {
    const wanted = Number(month);
    if (wanted < 1 || wanted > 12) return null;
    y = year ? Number(year) : wanted > m ? y - 1 : y;
    m = wanted;
  }
  return new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 7);
}

const yen = (value) => Math.round(value).toLocaleString("ja-JP") + "円";

function hours(minutes) {
  return `${Math.floor(minutes / 60)}時間${minutes % 60 ? `${minutes % 60}分` : ""}`;
}

function reportLines(reports, isCompany) {
  if (!reports) return ["日報:シートを確認できません"];
  if (!isCompany) {
    return [`日報:${reports.count}件(${reports.days}日分)`, `作業時間の合計:${hours(reports.minutes)}(休憩を除く)`];
  }
  return [
    `日報:${reports.count}件(提出者${reports.people}人)`,
    `延べ人数:${reports.workers}人(日報に書かれた人数の合計)`,
    ...(reports.overlaps ? [`※同じ日・同じ現場の日報が重なっています(${reports.overlaps}件)。延べ人数は実際より多い可能性があります。`] : [])
  ];
}

function moneyLines(name, total) {
  return [total ? `${name}:${yen(total.net)}(税込${yen(total.gross)}、${total.count}件)` : `${name}:シートを確認できません`];
}

function describe({ month, scope, sales, expenses, pending, reports, sites = [], siteCount = 0, unchecked }) {
  const [year, number] = month.split("-").map(Number);
  const isCompany = scope === "company";
  const skipped = [["売上", sales], ["経費", expenses], ["日報", reports]]
    .filter(([, total]) => total?.skipped).map(([name, total]) => `${name}${total.skipped}行`);
  const lines = [`${year}年${number}月の${isCompany ? "集計" : "あなたの日報"}`, ""];
  if (isCompany) {
    if (unchecked) lines.push("⚠ 売上・経費・差額は暫定です。シートをすべては確認できず、IDの重複や金額の不一致がある行も入っている可能性があります。", "");
    lines.push(...moneyLines("売上", sales), ...moneyLines("経費", expenses));
    if (sales && expenses) lines.push(`差額:${yen(sales.net - expenses.net)}`);
    if (!pending) lines.push("承認待ちの経費:シートを確認できません");
    else if (pending.count) lines.push(`承認待ちの経費:${pending.count}件 税込${yen(pending.gross)}(上の経費には含まず)`);
    lines.push("");
  }
  lines.push(...reportLines(reports, isCompany));
  if (sites.length) {
    lines.push("", "現場別(税抜)", ...sites.map((site) => `・${site.name}\n 売上${yen(site.salesNet)} / 経費${yen(site.expenseNet)}`));
    if (siteCount > sites.length) lines.push(`ほか${siteCount - sites.length}現場`);
  }
  if (skipped.length) lines.push("", `⚠ 日付や数字を読めず、集計に入っていない行があります:${skipped.join("、")}`);
  const held = [["売上", sales], ["経費", expenses]].filter(([, total]) => total?.held).map(([name, total]) => `${name}${total.held}件`);
  if (held.length) lines.push("", `⚠ IDの重複か金額の不一致で保留にし、入れていないもの:${held.join("、")}。「保留一覧」で確認できます`);
  if (isCompany) lines.push("", "金額は税抜で、売上・経費シートに登録済みの分だけです。差額は会社の利益とは異なります。");
  return lines.join("\n");
}

function selectMonth(message, now) {
  const match = parse(message);
  return toMonth(match[1] ? match.slice(1, 4) : match.slice(4, 7), now);
}

async function handleCommand(message, userId, now = Date.now()) {
  const month = selectMonth(message, now);
  if (!month) return { text: "月は1〜12で送ってください。例)12月の集計" };
  const { status, result } = await callJarvis("/v1/line-bot/monthly-summary", { lineUserId: userId, month });
  if (status === 403) return { text: "LINE連携が承認された従業員だけが確認できます。" };
  if (!result) return { text: "集計を確認できませんでした。少し待ってから送り直してください。" };
  return {
    text: describe(result),
    choices: [month === selectMonth("今月の集計", now) ? "先月の集計" : "今月の集計",
      ...(result.pending?.count ? ["経費承認"] : []), ...(result.sales?.held || result.expenses?.held ? ["保留一覧"] : []), ...(result.unchecked ? ["接続確認"] : [])]
  };
}

module.exports = { handles, handleCommand, PERIOD, toMonth, hours, yen };
