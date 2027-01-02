"use strict";

// Who may use the LINE bot when LINE_OWNER_USER_ID is set: the owner, and people who
// registered with a one-time code that the owner issued here. No AI is used.
const { callJarvis, wakeIfIdle, isConfigured } = require("./jarvis-client");

const DENIED_TTL_MS = 60 * 1000;
const MAX_CACHED = 1000;
const ISSUE = /^利用者を?(?:発行|追加)(?:[\s:：]+(.+))?$/;
const STOP = /^利用者を?停止(?:[\s:：]+(.+))?$/;
const LIST = /^利用者一覧$/;
const CODE = /利用登録[\s:：]*([A-Za-z0-9Ａ-Ｚａ-ｚ０-９]{5}[\s\-ー－]*[A-Za-z0-9Ａ-Ｚａ-ｚ０-９]{5})(?![A-Za-z0-9Ａ-Ｚａ-ｚ０-９])/;
// Only a message that is nothing but the command registers someone.
const REDEEM = new RegExp("^" + CODE.source + "$");
// Messages that may hold a code or a name. They never reach the AI, whatever the rest says.
const REGISTER = /^利用登録/;
const MANAGE = /^利用者(?:一覧|を?(?:発行|追加|停止))/;
// A code on its own, written as it was issued. Every issued code has a letter, so a number is not one.
const BARE_CODE = /(?<![A-Z0-9])(?=[2-9-]*[A-Z])[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}(?![A-Z0-9])/;
const UNCONFIRMED = "確認できませんでした。少し待ってから、もう一度送ってください。";

// Only refusals are remembered, so that a stopped person is refused at once.
const denied = new Map();
let stops = 0;
let stopping = 0;

const ownerId = () => (process.env.LINE_OWNER_USER_ID || "").trim();
const isOwnerMode = () => Boolean(ownerId());
const isOwner = (userId) => isOwnerMode() && userId === ownerId();
const isDirect = (source) => source?.type === "user" && Boolean(source.userId);

function rememberDenied(userId) {
  denied.delete(userId);
  if (denied.size >= MAX_CACHED) denied.delete(denied.keys().next().value);
  denied.set(userId, Date.now() + DENIED_TTL_MS);
}

// Resolves to "allowed", "denied" or "unknown" (JARVIS did not answer). Callers must
// refuse "unknown" as well.
async function checkSender(source) {
  const userId = source?.userId;
  if (isOwner(userId)) return "allowed";
  if (!/^U[0-9a-f]{32}$/i.test(userId || "")) return "denied";
  if (denied.get(userId) > Date.now()) return "denied";
  if (!isConfigured()) return "denied";
  // Nobody but the owner can be let in while JARVIS is asleep.
  wakeIfIdle();
  const before = stops;
  const { result } = await callJarvis("/v1/line-bot/access/check", { lineUserId: userId });
  if (typeof result?.allowed !== "boolean") return "unknown";
  if (!result.allowed) {
    rememberDenied(userId);
    return "denied";
  }
  // The answer may be from before someone was stopped.
  return isCurrent(before) ? "allowed" : "unknown";
}

// Whether nobody was stopped since "before", and nobody is being stopped now.
const isCurrent = (before) => stopping === 0 && before === stops;

const hasBareCode = (message) => BARE_CODE.test(message.normalize("NFKC").replace(/[ー－‐‑–−]/g, "-"));
const isReserved = (message) => isOwnerMode() &&
  (REGISTER.test(message) || CODE.test(message) || MANAGE.test(message) || hasBareCode(message));

// Answers a reserved message, or resolves to null when it is for handleCommand.
async function answerReserved(message, source) {
  if (!isReserved(message)) return null;
  if (!isDirect(source)) {
    return { text: "利用者の登録と管理は、このアカウントとの1対1のトークで送ってください。ここにコードを送った場合は、代表者に新しいコードを発行してもらってください。" };
  }
  if (REGISTER.test(message)) return redeem(message, source.userId);
  return MANAGE.test(message) ? null : { text: "この文では登録できません。登録する本人が「利用登録 コード」の1行だけを送ってください。" };
}

async function redeem(message, userId) {
  if (isOwner(userId)) return { text: "代表者は登録しなくても使えます。" };
  const code = REDEEM.exec(message)?.[1];
  if (!code) return { text: "代表者から受け取ったコードだけを付けて送ってください。\n例: 利用登録 ABCDE-FGHJK" };
  if (!isConfigured()) return { text: UNCONFIRMED };
  const before = stops;
  const { result } = await callJarvis("/v1/line-bot/access/redeem", { lineUserId: userId, code });
  if (result?.allowed === true) {
    if (!isCurrent(before)) return { text: UNCONFIRMED };
    denied.delete(userId);
    return { text: "登録しました。「使い方」と送ると、できることを表示します。" };
  }
  if (result?.allowed === false) {
    return { text: "このコードは使えません。間違い、期限切れ、使用済みのどれかです。代表者に、もう一度発行してもらってください。" };
  }
  return { text: UNCONFIRMED };
}

function handles(message, source) {
  return isOwnerMode() && isDirect(source) && MANAGE.test(message);
}

// One after another, in the order of arrival: an issue must not overtake a later stop.
let previous = Promise.resolve();
function handleCommand(message, userId) {
  const result = previous.then(() => runCommand(message, userId));
  previous = result.catch(() => {});
  return result;
}

async function runCommand(message, userId) {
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
  const stop = STOP.exec(message);
  if (!issue && !stop) return { text: "次のどれかを送ってください。\n・利用者を発行 名前\n・利用者一覧\n・利用者を停止 名前" };
  const name = (issue || stop)[1]?.trim();
  if (!name || name.length > 30) {
    return { text: `名前を30文字以内で付けて送ってください。\n例: 利用者を${issue ? "発行" : "停止"} 山田` };
  }
  if (issue) {
    const result = await call("issue", { name });
    if (result?.reason === "active") return { text: `「${name}」さんは、すでに利用中です。別の人なら、区別できる名前にしてください。` };
    if (!result?.code) return { text: "発行を確認できませんでした。少し待ってから、もう一度送ってください。前のコードは使えなくなります。" };
    return { text: `「${name}」さんのコードを発行しました。24時間以内に1回だけ使えます。\n\n本人だけに、次の1行を伝えてください。本人がこのアカウントに送ると登録されます。\n\n利用登録 ${result.code}` };
  }
  // An answer that arrives during the stop, or was asked for before its end, lets nobody in.
  stopping++;
  let result;
  try {
    result = await call("stop", { name });
  } finally {
    stopping--;
    stops++;
  }
  if (typeof result?.stopped !== "boolean") return { text: UNCONFIRMED };
  return { text: result.stopped ? `「${name}」さんの利用を停止しました。` : `「${name}」さんは見つかりませんでした。「利用者一覧」で名前を確認してください。` };
}

module.exports = { isOwnerMode, isOwner, checkSender, answerReserved, handles, handleCommand };
