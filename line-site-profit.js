"use strict";

// Shows administrators each site's sales, expenses and labour for a month. No AI is used.
const { callJarvis, isConfigured } = require("./jarvis-client");
const { PERIOD, toMonth, yen } = require("./line-summary");

const COMMAND = new RegExp(`^(?:${PERIOD})?(?:現場別の?)?収支$`);
const parse = (message) => COMMAND.exec(message.normalize("NFKC"));

function handles(message, source) {
  return isConfigured() && source?.type === "user" && Boolean(source.userId) && Boolean(parse(message));
}

const amounts = (item) => `売上${yen(item.salesYen)} − 経費${yen(item.expenseYen)} − 人件費${yen(item.laborYen)}`;

function describe(result) {
  const [year, number] = result.month.split("-").map(Number);
  const { total, sites, siteCount, skipped } = result;
  const skippedText = [["売上", skipped.sales], ["経費", skipped.expenses], ["日報", skipped.reports]]
    .filter(([, count]) => count).map(([name, count]) => `${name}${count}件`).join("、");
  // A JARVIS that has not been updated yet sends no held entries.
  const heldText = [["売上", result.held?.sales], ["経費", result.held?.expenses]]
    .filter(([, held]) => held?.count).map(([name, held]) => `${name}${held.count}件 ${yen(held.yen)}`).join("、");
  const warnings = [
    ...(heldText ? [`・IDの重複か金額の不一致で保留にし、入れていないもの:${heldText}。「保留一覧」で確認できます`] : []),
    ...(result.daysWithoutRate ? [`・単価が空欄の人:${result.daysWithoutRate}日分が人件費に入っていません`] : []),
    ...(result.peopleWithoutReport ? [`・日報の人数に書かれ、本人の日報がない人:延べ${result.peopleWithoutReport}人が人件費に入っていません`] : []),
    ...(result.possibleDoubleYen ? [`・経費に外注費や給与が${yen(result.possibleDoubleYen)}あります。人件費と二重の可能性があります`] : []),
    ...(skippedText ? [`・日付や数字を読めず、入っていないもの:${skippedText}`] : [])
  ];
  return [
    `${year}年${number}月の収支(税抜)`, "",
    `差引:${yen(total.profitYen)}`, amounts(total),
    ...(sites.length ? ["", "現場別", ...sites.map((site) => `・${site.name}\n 差引${yen(site.profitYen)}\n ${amounts(site)}`)] : []),
    ...(siteCount > sites.length ? [`ほか${siteCount - sites.length}現場`] : []),
    ...(warnings.length ? ["", "⚠ 確認してください", ...warnings] : []),
    "", "人件費は「単価 × 日報が出た日数」です。残業や半日の調整、会社全体の経費の割り振りはしていません。"
  ].join("\n");
}

async function handleCommand(message, userId, now = Date.now()) {
  const month = toMonth(parse(message).slice(1, 4), now);
  if (!month) return { text: "月は1〜12で送ってください。例)12月の収支" };
  const { status, result } = await callJarvis("/v1/line-bot/site-profit", { lineUserId: userId, month });
  if (status === 403) return { text: "収支を確認できるのは管理者だけです。" };
  if (!result) return { text: "収支を確認できませんでした。少し待ってから送り直してください。" };
  return { text: describe(result), choices: ["今月の収支", "先月の収支", "今月の集計", "今月の勤怠"] };
}

module.exports = { handles, handleCommand };
