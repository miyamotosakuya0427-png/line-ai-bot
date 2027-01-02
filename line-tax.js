"use strict";

// Tax settings, deadlines and a rough consumption tax figure in LINE, for
// administrators. No AI is used, and nothing is filed or paid.
const crypto = require("node:crypto");
const { callJarvis, notConfirmed, inConflict, isConfigured } = require("./jarvis-client");
const { yen } = require("./line-summary");

const DRAFT_TTL_MS = 30 * 60 * 1000;
const MAX_DRAFTS = 1000;
const drafts = new Map();

const SAVE = "税務設定を登録";
const CANCEL = "税務設定をやめる";
const DEADLINES = /^(税金|税務|申告|納付)の?期限$/;
const ESTIMATE = /^(前期の?)?消費税の?試算$/;
const ENTRY = /^税務設定[\s:、]+\S/;
const CHOICES = ["税金の期限", "消費税の試算", "前期の消費税の試算"];
const NOTE = "試算・整理用です。確定した税額や申告書ではありません。税理士の確認が必要です。";
const ADMIN_ONLY = { text: "税務の機能を使えるのは、LINE連携が承認された管理者だけです。" };
const SETUP = `先に、決算日と納め方を登録してください。

例)
税務設定 決算日3月末 本則課税 源泉年2回

・決算日:「3月末」「3月20日」など
・消費税:本則課税、簡易課税、免税
・源泉所得税:毎月、年2回`;

const normalize = (message) => message.normalize("NFKC");

function handles(message, source) {
  const text = normalize(message);
  return isConfigured() && source?.type === "user" && Boolean(source.userId) &&
    (["税務", "税務設定", SAVE, CANCEL].includes(text) || DEADLINES.test(text) || ESTIMATE.test(text) || ENTRY.test(text));
}

// 02-29 means the last day of February.
function parseFiscalEnd(text) {
  const day = String.raw`(\d{1,2})月(?:(\d{1,2})日|末)`;
  const all = [...text.matchAll(new RegExp(day, "g"))];
  // With several dates, only one that is said to be the closing day or the end of a period counts.
  const match = new RegExp(String.raw`決算日[はが:\s]*(?:\d{4}年)?${day}`).exec(text) || new RegExp(day + "の?決算").exec(text) ||
    new RegExp(String.raw`(?:から|[~〜～-])\s*(?:\d{4}年)?${day}`).exec(text) || (all.length === 1 ? all[0] : null);
  const month = Number(match?.[1]);
  if (!match || month < 1 || month > 12) return null;
  const last = new Date(Date.UTC(2028, month, 0)).getUTCDate();
  const date = match[2] ? Number(match[2]) : last;
  return date >= 1 && date <= last ? `${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}` : null;
}

const isMonthEnd = (value) => Number(value.slice(3)) === new Date(Date.UTC(2028, Number(value.slice(0, 2)), 0)).getUTCDate();

function showFiscalEnd(value) {
  const [month, day] = value.split("-").map(Number);
  return month === 2 && day === 29 ? "2月末日" : `${month}月${day}日`;
}

const showSettings = ({ fiscalEnd, consumption, withholding }) =>
  `決算日:${showFiscalEnd(fiscalEnd)}\n消費税:${consumption === "免税" ? "免税" : consumption + "課税"}\n源泉所得税:${withholding}`;

async function handleCommand(message, userId) {
  const text = normalize(message);
  if (text === "税務") {
    return { text: `税務でできること(管理者だけ)\n\n・税金の期限 … 申告と納付の期限\n・消費税の試算 … 今期の途中までの目安\n・前期の消費税の試算\n・税務設定 … 決算日などの登録\n\n${NOTE}`, choices: [...CHOICES, "税務設定"] };
  }
  if (text === "税務設定") return { text: SETUP };
  if (DEADLINES.test(text)) return showDeadlines(userId);
  const estimate = ESTIMATE.exec(text);
  if (estimate) return showEstimate(Boolean(estimate[1]), userId);
  if (text === CANCEL) return { text: drafts.delete(userId) ? "税務設定の登録をやめました。" : "登録待ちの税務設定はありません。" };
  if (text === SAVE) {
    const draft = drafts.get(userId);
    if (draft && draft.expiresAt > Date.now()) return save(draft, userId);
    drafts.delete(userId);
    return { text: "登録待ちの税務設定はありません。もう一度、内容を送ってください。" };
  }
  drafts.delete(userId);
  const fiscalEnd = parseFiscalEnd(text);
  const consumption = /本則|簡易|免税/.exec(text)?.[0];
  const withholding = /毎月|年2回/.exec(text.replace("年二回", "年2回"))?.[0];
  const missing = [!fiscalEnd && "決算日", !consumption && "消費税", !withholding && "源泉所得税"].filter(Boolean);
  if (missing.length) return { text: `次の項目が分かりませんでした:${missing.join("、")}\n\n${SETUP}` };
  for (const [key, old] of drafts) if (old.expiresAt <= Date.now()) drafts.delete(key);
  if (drafts.size >= MAX_DRAFTS) drafts.delete(drafts.keys().next().value);
  const entry = { settingId: "TX-" + crypto.randomUUID(), fiscalEnd, consumption, withholding };
  drafts.set(userId, { entry, expiresAt: Date.now() + DRAFT_TTL_MS });
  return {
    text: `この内容で登録しますか?\n\n${showSettings(entry)}\n\n決算日は、定款か前回の申告書で確かめてください。${fiscalEnd === "02-28" ? "\n月末の場合は「2月末」と送り直してください。うるう年の計算が変わります。" : ""}`,
    choices: [SAVE, CANCEL]
  };
}

async function save(draft, userId) {
  const { status, result } = await callJarvis("/v1/line-bot/tax/settings", { ...draft.entry, lineUserId: userId });
  if (status === 403) return ADMIN_ONLY;
  if (result?.reason === "conflict") {
    if (drafts.get(userId) === draft) drafts.delete(userId);
    return inConflict("税務設定の登録", "18 税務設定");
  }
  if (!result?.saved) {
    // The setting ID stays the same, so trying again cannot save it twice.
    return notConfirmed("税務設定の登録", status, [SAVE, CANCEL]);
  }
  if (drafts.get(userId) === draft) drafts.delete(userId);
  return { text: `税務設定を登録しました。\n\n${showSettings(draft.entry)}`, choices: CHOICES };
}

async function showDeadlines(userId) {
  const { status, result } = await callJarvis("/v1/line-bot/tax/deadlines", { lineUserId: userId });
  if (status === 403) return ADMIN_ONLY;
  if (!result) return { text: "期限を確認できませんでした。「18 税務設定」シートを確認するか、少し待ってから送り直してください。" };
  if (!result.settings) return { text: SETUP };
  const lines = result.deadlines.map(({ date, name, detail }) => {
    const weekday = "日月火水木金土"[new Date(date + "T00:00:00Z").getUTCDay()];
    return `・${date}(${weekday}) ${name}\n ${detail}`;
  });
  return {
    text: ["これから1年の税金の期限", "", ...lines, "", showSettings(result.settings), "",
      ...(isMonthEnd(result.settings.fiscalEnd) ? [] : ["・決算日が月末ではないため、法人税と消費税の期限は、2か月後の同じ日で計算しています。特に確認してください"]),
      "・土日に当たる期限は、次の月曜日にしています。祝日や年末年始の分は直していません",
      ...(result.settings.withholding === "年2回" ? ["・源泉所得税を年2回にできるのは、給与・退職金と、税理士などの報酬だけです。原稿料など他の報酬の分は、支払った翌月10日が期限です"] : []),
      "・中間申告と中間納付は、前期の税額で決まるため入っていません。税務署の通知を確認してください",
      "・法人住民税、事業税、固定資産税などの地方税は入っていません",
      "・申告期限の延長を届け出ている場合は変わります", "", "目安です。税理士か税務署に確認してください。"].join("\n"),
    choices: CHOICES
  };
}

async function showEstimate(previous, userId) {
  const { status, result } = await callJarvis("/v1/line-bot/tax/consumption", { lineUserId: userId, previous });
  if (status === 403) return ADMIN_ONLY;
  if (!result) return { text: "消費税を試算できませんでした。シートを確認するか、少し待ってから送り直してください。" };
  if (!result.settings) return { text: SETUP };
  if (result.settings.consumption === "免税") return { text: "消費税が「免税」の設定のため、試算はありません。変わった場合は「税務設定」から登録し直してください。" };
  if (result.settings.consumption === "簡易") return { text: "簡易課税の試算には、まだ対応していません。" };
  // A JARVIS that has not been updated yet sends no review.
  const { start, end, to, salesTaxYen, expenseTaxYen, review = {}, held = {} } = result;
  const lowest = salesTaxYen - expenseTaxYen;
  const warnings = [
    ...(result.unreadableCount ? [`・日付か金額を読めず、入っていない行:${result.unreadableCount}件`] : []),
    ...(result.unknownRateCount ? [`・税率が分からない行:${result.unknownRateCount}件`] : []),
    ...(result.duplicateCount ? [`・重複の可能性がある行:${result.duplicateCount}件`] : []),
    ...(result.duplicateIdCount ? [`・同じIDが2回以上ある行:${result.duplicateIdCount}件`] : []),
    ...(result.mismatchCount ? [`・税抜と消費税の合計が税込と違う行:${result.mismatchCount}件`] : []),
    ...(result.taxMissingCount ? [`・消費税が空欄で、税込と税抜の差から計算した行:${result.taxMissingCount}件`] : []),
    ...(held.salesCount || held.expenseCount ? [`・IDの重複か金額の不一致で保留にし、上の計算に入れていない消費税:売上${yen(held.salesTaxYen)}(${held.salesCount}件)、経費${yen(held.expenseTaxYen)}(${held.expenseCount}件)。シートを直すと計算に入ります`] : []),
    ...(review.salesCount || review.expenseCount ? [`・上の消費税のうち要確認の分:売上${yen(review.salesTaxYen)}、経費${yen(review.expenseTaxYen)}`] : []),
    ...(result.zeroRateSalesCount ? [`・消費税0円の売上:${result.zeroRateSalesCount}件。非課税の売上が多いと、引ける経費の消費税が減ります`] : []),
    ...(result.overFullCreditLimit ? ["・課税売上が5億円を超えているため、経費の消費税を全額は引けない可能性があります"] : [])
  ];
  return {
    text: [
      `${previous ? "前期" : "今期"}の消費税の試算(本則課税)`, `期間:${start}〜${to}${to < end ? `(決算日${end}までの途中)` : ""}`, "",
      `売上の消費税:${yen(salesTaxYen)}`, `経費の消費税:${yen(expenseTaxYen)}`, "",
      ...(held.salesCount || held.expenseCount ? [`⚠ 保留の${held.salesCount + held.expenseCount}件を除いた、途中の金額です。`, ""] : []),
      "差し引きの目安", `・経費のインボイスが全部ある場合:${yen(lowest)}`, `・1件もない場合:最大${yen(salesTaxYen)}`,
      ...(lowest < 0 ? ["マイナスは、還付になる可能性がある金額です。"] : []),
      ...(warnings.length ? ["", "⚠ 確認してください", ...warnings] : []),
      "", "シートに登録した売上と経費だけの計算です。すでに納めた中間納付は引いていません。", NOTE
    ].join("\n"),
    choices: CHOICES
  };
}

module.exports = { handles, handleCommand };
