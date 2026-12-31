"use strict";

// Working days, working hours and missing daily reports in LINE. JARVIS decides
// what the sender may see. No AI is used.
const { callJarvis, isConfigured } = require("./jarvis-client");
const { PERIOD, toMonth, hours } = require("./line-summary");

const ATTENDANCE = new RegExp(`^(?:${PERIOD})?勤怠(?:の?集計)?$`);
const MISSING = /^(?:日報の?)?(?:(今日|昨日|(\d{1,2})月(\d{1,2})日)の?)?(?:日報の?)?未提出(?:者|の人)?$/;
const MAX_PEOPLE = 100;

const normalize = (message) => message.normalize("NFKC");

function handles(message, source) {
  const text = normalize(message);
  return isConfigured() && source?.type === "user" && Boolean(source.userId) && (ATTENDANCE.test(text) || MISSING.test(text));
}

// Returns YYYY-MM-DD in Japan time, or null for a date that does not exist.
// A date without a year means the latest one that is not in the future.
function selectDate([, day, month, date], now) {
  const today = new Date(now + 9 * 60 * 60 * 1000);
  if (!month) return new Date(today - (day === "昨日" ? 24 * 60 * 60 * 1000 : 0)).toISOString().slice(0, 10);
  const rest = `${month.padStart(2, "0")}-${date.padStart(2, "0")}`;
  const year = today.getUTCFullYear() - (rest > today.toISOString().slice(5, 10) ? 1 : 0);
  const parsed = new Date(`${year}-${rest}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(5, 10) === rest ? `${year}-${rest}` : null;
}

const NOTE = "日報からの集計です。残業は1日8時間を超えた分、人工は残業を1.25倍にして8時間で割った目安です。給与計算の確定した数字ではありません。";

function describeOwn({ person }) {
  if (!person) return ["日報はありません。"];
  return [
    `出勤:${person.days.length}日`,
    `作業時間:${hours(person.minutes)}(休憩を除く)`,
    // The bot can be deployed before JARVIS, which then does not send these yet.
    ...(person.manDays === undefined ? [] : [`残業:${hours(person.overtimeMinutes)}`, `人工:${person.manDays}`]),
    "",
    ...person.days.map((day) => `${Number(day.date.slice(8))}日 ${hours(day.minutes)}${day.overlapping ? " ※" : ""}`),
    ...(person.days.some((day) => day.overlapping) ? ["", "※同じ時間帯の日報が重なり、二重に数えています。「日報一覧」で確認してください。"] : [])
  ];
}

function describeCompany({ people, sites }) {
  if (!people.length) return ["日報はありません。"];
  const shown = people.slice(0, MAX_PEOPLE);
  const topSites = sites.slice(0, 5);
  return [
    ...shown.map((person) => `・${person.name} ${person.dayCount}日 ${hours(person.minutes)}${person.overtimeMinutes ? `(残業${hours(person.overtimeMinutes)})` : ""}${person.manDays === undefined ? "" : ` ${person.manDays}人工`}${person.overlappingDays ? ` ※${person.overlappingDays}日` : ""}`),
    ...(people.length > shown.length ? [`ほか${people.length - shown.length}人`] : []),
    ...(people.some((person) => person.overlappingDays) ? ["※同じ時間帯の日報が重なり、二重に数えている日数"] : []),
    "", "現場別の延べ人数(日報に書かれた人数)",
    ...topSites.map((site) => `・${site.name} ${site.workers}人${site.overlaps ? "(重複の可能性あり)" : ""}`),
    ...(sites.length > topSites.length ? [`ほか${sites.length - topSites.length}現場`] : [])
  ];
}

async function showAttendance(month, userId) {
  const { status, result } = await callJarvis("/v1/line-bot/attendance", { lineUserId: userId, month });
  if (status === 403) return { text: "LINE連携が承認された従業員だけが確認できます。" };
  if (!result) return { text: "勤怠を確認できませんでした。少し待ってから送り直してください。" };
  const [year, number] = result.month.split("-").map(Number);
  const isCompany = result.scope === "company";
  return {
    text: [
      `${year}年${number}月の${isCompany ? "勤怠" : "あなたの勤怠"}`, "",
      ...(isCompany ? describeCompany(result) : describeOwn(result)),
      ...(result.skipped ? ["", `⚠ 日付や時刻などを読めず、集計に入っていない日報:${result.skipped}件`] : []),
      "", NOTE
    ].join("\n"),
    choices: ["今月の勤怠", "先月の勤怠", ...(isCompany ? ["今日の未提出"] : [])]
  };
}

async function showMissing(date, userId) {
  const { status, result } = await callJarvis("/v1/line-bot/missing-reports", { lineUserId: userId, date });
  if (status === 403) return { text: "日報の未提出を確認できるのは管理者だけです。" };
  if (!result) return { text: "未提出を確認できませんでした。少し待ってから送り直してください。" };
  const [, month, day] = date.split("-").map(Number);
  const { missing, expected } = result;
  const shown = missing.slice(0, MAX_PEOPLE);
  const list = !expected ? "LINE連携済みのスタッフがいません。"
    : !missing.length ? `全員(${expected}人)から届いています。`
      : [`${expected}人中${missing.length}人`, ...shown.map((name) => `・${name}`),
        ...(missing.length > shown.length ? [`ほか${missing.length - shown.length}人`] : [])].join("\n");
  return {
    text: `${month}月${day}日の日報が届いていない人\n\n${list}\n\nLINE連携済みのスタッフが対象です(管理者は除く)。休みの人も含まれます。`,
    choices: ["今日の未提出", "昨日の未提出"]
  };
}

async function handleCommand(message, userId, now = Date.now()) {
  const text = normalize(message);
  const attendance = ATTENDANCE.exec(text);
  if (attendance) {
    const month = toMonth(attendance.slice(1, 4), now);
    return month ? showAttendance(month, userId) : { text: "月は1〜12で送ってください。例)12月の勤怠" };
  }
  const date = selectDate(MISSING.exec(text), now);
  return date ? showMissing(date, userId) : { text: "日付を確認してください。例)12月20日の未提出" };
}

module.exports = { handles, handleCommand };
