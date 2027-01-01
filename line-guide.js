"use strict";

// Lists what can be done in LINE. Shown only where those features are available.
const { isConfigured } = require("./jarvis-client");
const { isOwner } = require("./line-access");

const COMMAND = /^(使い方|ヘルプ|メニュー|できること|何ができる)[??]?$/;

const GUIDE = `LINEでできること

【日報】
・日報 … 書き方の説明
・日報一覧 … 登録した日報の確認・訂正・取消

【お金】
・経費 … 書き方の説明(スタッフは申請になります)
・経費状況 … 申請した経費の状況

【集計】
・今月の勤怠 … 出勤日数と作業時間
・今月の集計 … 日報の件数と時間

【管理者だけ】
・売上 … 書き方の説明
・請求 … 書き方の説明
・未入金 … 入金の登録と、期限切れの確認
・予算 … 現場の予算の登録と、使いすぎの確認
・経費承認 … 申請の承認・却下
・今月の収支 … 人件費を入れた現場別の収支
・税務 … 税金の期限と、消費税の試算
・経費一覧、売上一覧 … 登録した内容の確認
・保留一覧 … 集計に入れず、直す必要のある行
・今日の未提出 … 日報が届いていない人
・集計と勤怠は、会社全体が表示されます

【うまく動かないとき】
・接続確認 … どこが止まっているかを調べる

「今月」は「先月」「12月」にも変えられます。
それ以外の文章には、AIが答えます。`;

const OWNER_GUIDE = `

【代表者だけ】
・利用者を発行 名前 … このBotを使うためのコードを作る
・利用者一覧 … 使える人の確認
・利用者を停止 名前 … 使えないようにする`;

// LINE shows at most 13 buttons and refuses a message with more.
const CHOICES = ["日報", "日報一覧", "経費", "今月の勤怠", "今月の集計", "売上", "請求", "未入金", "予算", "経費承認", "今月の収支", "税務", "今日の未提出"];

function handles(message, source) {
  return isConfigured() && source?.type === "user" && Boolean(source.userId) && COMMAND.test(message);
}

async function handleCommand(message, userId) {
  return { text: GUIDE + (isOwner(userId) ? OWNER_GUIDE : ""), choices: CHOICES };
}

module.exports = { handles, handleCommand, CHOICES };
