"use strict";

// Budgets for each site in LINE, for administrators. No AI is used.
const crypto = require("node:crypto");
const { callJarvis, notConfirmed, inConflict, isConfigured } = require("./jarvis-client");
const { parseAmount } = require("./draft-dates");
const { yen } = require("./line-summary");

const DRAFT_TTL_MS = 30 * 60 * 1000;
const MAX_DRAFTS = 1000;
const PAGE_SIZE = 10;
const WARNING_PERCENT = 80;
const drafts = new Map();

const HELP = `現場の予算は、「予算」に続けて送ってください(税抜)。

例)
予算 ○○邸 300万円

・もう一度送ると、新しい金額に変わります
・「予算 ○○邸 なし」で取り消します
・使った金額は「予算一覧」で確認できます`;
const LIST = /^予算一覧(?: (\d{1,4})ページ)?$/;
const ENTRY = /^予算[\s:、]+(\S[\s\S]*?)[\s:、]+(\S+)$/;
const ADMIN_ONLY = { text: "予算を使えるのは、LINE連携が承認された管理者だけです。" };

// Returns { siteName, amountYen }, or null when the message is not a budget.
function parseEntry(message) {
  const match = ENTRY.exec(message.normalize("NFKC"));
  if (!match) return null;
  const amountYen = match[2] === "なし" ? 0 : parseAmount(match[2]);
  return amountYen === null ? null : { siteName: match[1], amountYen };
}

function handles(message, source) {
  return isConfigured() && source?.type === "user" && Boolean(source.userId) &&
    (["予算", "予算を登録", "予算をやめる"].includes(message) || LIST.test(message.normalize("NFKC")) || Boolean(parseEntry(message)));
}

async function handleCommand(message, userId) {
  if (message === "予算") return { text: HELP, choices: ["予算一覧"] };
  const list = LIST.exec(message.normalize("NFKC"));
  if (list) return listBudgets(Math.max(1, Number(list[1] || 1)), userId);
  if (message === "予算をやめる") return { text: drafts.delete(userId) ? "予算の登録をやめました。" : "登録待ちの予算はありません。" };
  if (message === "予算を登録") {
    const draft = drafts.get(userId);
    if (draft && draft.expiresAt > Date.now()) return save(draft, userId);
    drafts.delete(userId);
    return { text: "登録待ちの予算はありません。もう一度、現場名と金額を送ってください。" };
  }
  const { siteName, amountYen } = parseEntry(message);
  drafts.delete(userId);
  if (siteName.length > 100 || amountYen > 10_000_000_000) return { text: "現場名が長すぎるか、金額が大きすぎます。確認して送り直してください。" };
  for (const [key, old] of drafts) if (old.expiresAt <= Date.now()) drafts.delete(key);
  if (drafts.size >= MAX_DRAFTS) drafts.delete(drafts.keys().next().value);
  drafts.set(userId, { entry: { budgetId: "BU-" + crypto.randomUUID(), siteName, amountYen }, expiresAt: Date.now() + DRAFT_TTL_MS });
  return {
    text: `${amountYen ? "この予算を登録しますか?" : "この現場の予算を取り消しますか?"}\n\n現場名:${siteName}\n` +
      `${amountYen ? `予算(税抜):${yen(amountYen)}\n` : ""}\n現場名は、日報や経費と同じ書き方にしてください。違うと、使った金額が集計されません。`,
    choices: ["予算を登録", "予算をやめる"]
  };
}

async function save(draft, userId) {
  const { status, result } = await callJarvis("/v1/line-bot/budgets", { ...draft.entry, lineUserId: userId });
  if (status === 403) return ADMIN_ONLY;
  if (result?.reason === "conflict") {
    if (drafts.get(userId) === draft) drafts.delete(userId);
    return inConflict("予算の登録", "17 現場予算");
  }
  if (!result?.saved) {
    // The budget ID stays the same, so trying again cannot save it twice.
    return notConfirmed("予算の登録", status, ["予算を登録", "予算をやめる"]);
  }
  if (drafts.get(userId) === draft) drafts.delete(userId);
  const { siteName, amountYen } = draft.entry;
  return { text: amountYen ? `予算を登録しました。\n${siteName} ${yen(amountYen)}` : `予算を取り消しました。\n${siteName}`, choices: ["予算一覧"] };
}

async function listBudgets(page, userId) {
  const { status, result } = await callJarvis("/v1/line-bot/budgets/list", { lineUserId: userId, offset: (page - 1) * PAGE_SIZE });
  if (status === 403) return ADMIN_ONLY;
  if (!Array.isArray(result?.sites)) return { text: "予算を確認できませんでした。少し待ってから送り直してください。" };
  const { sites, total, overCount, unknownCount, skipped, daysWithoutRate, peopleWithoutReport, heldExpenses } = result;
  if (!sites.length) return { text: page > 1 ? "このページに予算はありません。" : `登録済みの予算はありません。\n\n${HELP}` };
  const lines = sites.map((site) => {
    const left = site.budgetYen - site.usedYen;
    const held = site.heldExpense;
    if (site.ambiguous || held) {
      const isOver = left - (held?.refundYen || 0) < 0;
      return [
        `・${site.name}${isOver ? " ⚠予算超過" : " ⚠算定保留"}`, ` 予算${yen(site.budgetYen)}`, ` 分かっている分:経費${yen(site.expenseYen)} + 人件費${yen(site.laborYen)}`,
        isOver ? ` 分かっている分だけで${yen(-left)}の超過` : " 残りと割合は計算できません",
        ...(site.ambiguous ? [" ⚠ 同じ名前の現場IDが複数あり、IDの付いた経費は入っていません"] : []),
        ...(held ? [` ⚠ 保留の経費${held.count}件 ${yen(held.yen)}が入っていません(IDの重複か金額の不一致)`] : [])
      ].join("\n");
    }
    // Rounded down, so that 100% is not shown before the budget is used up.
    const percent = Math.floor(site.usedYen / site.budgetYen * 100);
    const mark = left < 0 ? " ⚠予算超過" : percent >= WARNING_PERCENT ? " ⚠残りわずか" : "";
    return [
      `・${site.name}${mark}`, ` 予算${yen(site.budgetYen)}のうち${yen(site.usedYen)}(${percent}%)`,
      ` 経費${yen(site.expenseYen)} + 人件費${yen(site.laborYen)}`, left < 0 ? ` ${yen(-left)}の超過` : ` 残り${yen(left)}`
    ].join("\n");
  });
  const skippedText = [["予算", skipped.budgets], ["経費", skipped.expenses], ["日報", skipped.reports]]
    .filter(([, count]) => count).map(([name, count]) => `${name}${count}件`).join("、");
  const warnings = [
    ...(heldExpenses?.count ? [`・IDの重複か金額の不一致で保留にし、使った額に入れていない経費:${heldExpenses.count}件 ${yen(heldExpenses.yen)}。「保留一覧」で確認できます`] : []),
    ...(daysWithoutRate ? [`・単価が空欄の人:${daysWithoutRate}日分が人件費に入っていません`] : []),
    ...(peopleWithoutReport ? [`・日報の人数に書かれ、本人の日報がない人:延べ${peopleWithoutReport}人が人件費に入っていません`] : []),
    ...(skippedText ? [`・日付や数字を読めず、入っていないもの:${skippedText}`] : [])
  ];
  return {
    text: [`現場の予算(税抜):${total}件${overCount ? `、うち超過${overCount}件` : ""}${unknownCount ? `、算定保留${unknownCount}件` : ""}`, "", lines.join("\n\n"),
      ...(warnings.length ? ["", "⚠ 会社全体で確認してください", ...warnings] : []),
      "", "これまでの経費と人件費の合計です。未払いや未登録の費用は入っていません。"].join("\n"),
    choices: [
      ...(page * PAGE_SIZE < total ? [{ label: "次の10件", text: `予算一覧 ${page + 1}ページ` }] : []),
      ...(page > 1 ? [{ label: "前の10件", text: `予算一覧 ${page - 1}ページ` }] : []), "予算"
    ]
  };
}

module.exports = { handles, handleCommand };
