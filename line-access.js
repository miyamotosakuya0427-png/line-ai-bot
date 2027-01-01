"use strict";

// Who may use the LINE bot when LINE_OWNER_USER_ID is set: the owner, and people who
// registered with a one-time code that the owner issued here. No AI is used.
const { callJarvis, isConfigured } = require("./jarvis-client");

const ALLOWED_TTL_MS = 10 * 60 * 1000;
const DENIED_TTL_MS = 60 * 1000;
const MAX_CACHED = 1000;
const ISSUE = /^利用者を?(?:発行|追加)(?:[\s:：]+(.+))?$/;
const STOP = /^利用者を?停止(?:[\s:：]+(.+))?$/;
const LIST = /^利用者一覧$/;
const REDEEM = /^利用登録(?:[\s:：]*([A-Za-z0-9Ａ-Ｚａ-ｚ０-９ー－\-\s]{1,30}))?$/;
const UNCONFIRMED = "確認できませんでした。少し待ってから、もう一度送ってください。";

const cache = new Map();
let generation = 0;

const ownerId = () => (process.env.LINE_OWNER_USER_ID || "").trim();
const isOwnerMode = () => Boolean(ownerId());
const isOwner = (userId) => isOwnerMode() && userId === ownerId();
const isDirect = (source) => source?.type === "user" && Boolean(source.userId);

function remember(userId, allowed) {
  cache.delete(userId);
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value);
  cache.set(userId, { allowed, until: Date.now() + (allowed ? ALLOWED_TTL_MS : DENIED_TTL_MS) });
}

function forgetAll() {
  generation++;
  cache.clear();
}

// Resolves to "allowed", "denied" or "unknown" (JARVIS did not answer). Callers must
// refuse "unknown" as well.
async function checkSender(source) {
  const userId = source?.userId;
  if (isOwner(userId)) return "allowed";
  if (!/^U[0-9a-f]{32}$/i.test(userId || "")) return "denied";
  const known = cache.get(userId);
  if (known && known.until > Date.now()) return known.allowed ? "allowed" : "denied";
  if (!isConfigured()) return "denied";
  const asked = generation;
  const { result } = await callJarvis("/v1/line-bot/access/check", { lineUserId: userId });
  if (typeof result?.allowed !== "boolean") return "unknown";
  // An answer from before someone was stopped or registered is used once but not kept.
  if (asked === generation) remember(userId, result.allowed);
  return result.allowed ? "allowed" : "denied";
}

function isRedeem(message, source) {
  return isOwnerMode() && isDirect(source) && REDEEM.test(message);
}

async function redeem(message, userId) {
  if (isOwner(userId)) return { text: "代表者は登録しなくても使えます。" };
  const code = REDEEM.exec(message)[1]?.trim();
  if (!code) return { text: "代表者から受け取ったコードを付けて送ってください。\n例: 利用登録 ABCDE-FGHJK" };
  if (!isConfigured()) return { text: UNCONFIRMED };
  const { result } = await callJarvis("/v1/line-bot/access/redeem", { lineUserId: userId, code });
  if (result?.allowed === true) {
    generation++;
    remember(userId, true);
    return { text: "登録しました。「使い方」と送ると、できることを表示します。" };
  }
  if (result?.allowed === false) {
    return { text: "このコードは使えません。間違い、期限切れ、使用済みのどれかです。代表者に、もう一度発行してもらってください。" };
  }
  return { text: UNCONFIRMED };
}

function handles(message, source) {
  return isOwnerMode() && isDirect(source) && [ISSUE, STOP, LIST].some((command) => command.test(message));
}

async function handleCommand(message, userId) {
  if (!isOwner(userId)) return { text: "利用者の発行・確認・停止は、代表者だけができます。" };
  if (!isConfigured()) return { text: "JARVISとの接続が設定されていないため、利用者を管理できません。" };
  const call = async (action, fields) =>
    (await callJarvis("/v1/line-bot/access/" + action, { lineUserId: userId, ...fields })).result;

  if (LIST.test(message)) {
    const result = await call("list");
    if (!Array.isArray(result?.users)) return { text: UNCONFIRMED };
    if (!result.users.length) return { text: "発行した利用者はいません。\n「利用者を発行 名前」で追加できます。" };
    const shown = result.users.slice(0, 50).map(({ name, status }) => `・${name}: ${status}`);
    const rest = result.users.length - shown.length;
    return { text: `利用者一覧\n\n${shown.join("\n")}${rest ? `\nほか${rest}人` : ""}\n\n止めるときは「利用者を停止 名前」` };
  }

  const issue = ISSUE.exec(message);
  const name = (issue || STOP.exec(message))[1]?.trim();
  if (!name || name.length > 30) {
    return { text: `名前を30文字以内で付けて送ってください。\n例: 利用者を${issue ? "発行" : "停止"} 山田` };
  }
  if (issue) {
    const result = await call("issue", { name });
    if (result?.reason === "active") return { text: `「${name}」さんは、すでに利用中です。別の人なら、区別できる名前にしてください。` };
    if (!result?.code) return { text: "発行を確認できませんでした。少し待ってから、もう一度送ってください。前のコードは使えなくなります。" };
    return { text: `「${name}」さんのコードを発行しました。24時間以内に1回だけ使えます。\n\n本人だけに、次の1行を伝えてください。本人がこのアカウントに送ると登録されます。\n\n利用登録 ${result.code}` };
  }
  const result = await call("stop", { name });
  if (typeof result?.stopped !== "boolean") return { text: UNCONFIRMED };
  forgetAll();
  return { text: result.stopped ? `「${name}」さんの利用を停止しました。` : `「${name}」さんは見つかりませんでした。「利用者一覧」で名前を確認してください。` };
}

module.exports = { isOwnerMode, isOwner, checkSender, isRedeem, redeem, handles, handleCommand, forgetAll };
