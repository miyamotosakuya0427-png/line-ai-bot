"use strict";

// Finds out where the connection from LINE to the spreadsheet stops. It also
// answers when nothing is connected yet, because that is when it is needed.
const { callJarvis, isConfigured, wakeUpText, runsInside } = require("./jarvis-client");

const COMMAND = /^(接続|連携)の?(確認|チェック|テスト)[??]?$/;
const AGAIN = ["接続確認"];

function handles(message, source) {
  return source?.type === "user" && Boolean(source.userId) && COMMAND.test(message);
}

function describeFailure(status) {
  if (runsInside()) {
    return `スプレッドシートとの通信に失敗しました(番号${status})。1分後にもう一度試してください。続く場合は、LINE Botの環境変数(JARVIS_SHEETS_URL、JARVIS_SHEETS_TOKEN)、Apps Scriptのデプロイ、「13 LINE連携」シートの見出しを確認してください。`;
  }
  // An older JARVIS refuses a path it does not know in the same way as a wrong token.
  if (status === 401 || status === 404) {
    return "JARVISには届きましたが、断られました。次のどちらかです。\n\n・JARVISが古い版のまま → 最新のmainに更新してください\n・LINE BotとJARVISの JARVIS_LINE_BOT_TOKEN の値が違う → 同じ値にして、両方を反映してください";
  }
  if (status === 429) return wakeUpText();
  if (status === 0) return "JARVISから返事がありません。止まっていた場合は起動に1分ほどかかります。1分後にもう一度試してください。続く場合は、JARVIS_BASE_URL とJARVISの状態を確認してください。";
  return `JARVISには届きましたが、処理に失敗しました(番号${status})。1分後にもう一度試してください。続く場合は、JARVISの環境変数(JARVIS_LINE_BOT_TOKEN、JARVIS_SHEETS_URL、JARVIS_SHEETS_TOKEN)、Apps Scriptのデプロイ、「13 LINE連携」シートの見出しを確認してください。`;
}

function describeSheet({ name, state, rows, unreadableDates, column, expected }) {
  if (state === "missing") return `❌ ${name}:シートがありません`;
  if (state === "created-later") return `○ ${name}:まだありません(最初の登録で作られます)`;
  if (state === "headers") return `❌ ${name}:${column}列目の見出しが「${expected}」ではありません`;
  if (state !== "ok") return `❌ ${name}:読めませんでした`;
  return unreadableDates
    ? `⚠ ${name}:${rows}件のうち${unreadableDates}件の日付を読めず、集計に入りません。2026/12/31 の形に直してください`
    : `✅ ${name}:${rows}件`;
}

async function handleCommand(_message, userId) {
  if (!isConfigured()) {
    return { text: "❌ LINE BotとJARVISが、まだつながっていません。\n\nLINE Botの環境変数 JARVIS_BASE_URL と JARVIS_LINE_BOT_TOKEN を設定してください。" };
  }
  const { status, result } = await callJarvis("/v1/line-bot/check", { lineUserId: userId });
  if (!result) return { text: `❌ つながりませんでした。\n\n${describeFailure(status)}`, choices: AGAIN };
  const connected = "✅ LINE Bot → JARVIS → スプレッドシート\nすべてつながっています。";
  if (result.role === "none") return { text: `${connected}\n\n⚠ あなたのLINEは、まだ従業員と連携されていません。管理者に確認してください。` };
  if (result.role === "staff") return { text: `${connected}\n\n✅ あなたのLINE連携:スタッフ`, choices: ["使い方"] };
  return { text: [connected, "", "✅ あなたのLINE連携:管理者", "", ...result.sheets.map(describeSheet)].join("\n"), choices: ["使い方", ...AGAIN] };
}

module.exports = { handles, handleCommand };
