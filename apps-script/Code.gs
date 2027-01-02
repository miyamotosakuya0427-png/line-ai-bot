"use strict";

const SPREADSHEET_ID = "1L4ChnqizuusFoPZKwsJL3bcMnYHc96QjC4EFYK_3COg";
const EMPLOYEE_SHEET = "01 従業員";
const LINE_SHEET = "13 LINE連携";
const AUDIT_SHEET = "14 管理者操作履歴";
const INITIAL_ADMIN_PROPERTY = "JARVIS_INITIAL_ADMIN_LINE_USER_ID";
const AUDIT_HEADERS = [
  "記録日時", "操作者LINEユーザーID", "操作", "対象連携ID",
  "対象従業員ID", "変更前状態", "変更後状態", "処理結果"
];

function setupOneJarvis() {
  const props = PropertiesService.getScriptProperties();
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  if (!ss.getSheets().length) throw new Error("スプレッドシートにシートがありません。");
  props.setProperty("SPREADSHEET_ID", SPREADSHEET_ID);
  if (!props.getProperty("JARVIS_SHEETS_TOKEN")) {
    const token = Array.from({ length: 4 }, () => Utilities.getUuid().replace(/-/g, "")).join("");
    props.setProperty("JARVIS_SHEETS_TOKEN", token);
  }
  Logger.log("ONE-JARVIS-SHEETS 設定確認完了");
}

function doGet() {
  return output({ ok: true, service: "ONE-JARVIS-SHEETS" });
}

function doPost(e) {
  try {
    const body = e && e.postData ? e.postData.contents : "";
    if (!body || body.length > 30000) return output({ ok: false, error: "Invalid request size" });
    const data = JSON.parse(body);
    const props = PropertiesService.getScriptProperties();
    const token = props.getProperty("JARVIS_SHEETS_TOKEN");
    if (!token || data.token !== token) return output({ ok: false, error: "Unauthorized" });

    const spreadsheetId = props.getProperty("SPREADSHEET_ID");
    if (!spreadsheetId) return output({ ok: false, error: "Spreadsheet is not configured" });
    const ss = SpreadsheetApp.openById(spreadsheetId);

    if (data.action === "ping") return output({ ok: true, title: ss.getName() });
    if (data.action === "listSheets") return output({ ok: true, sheets: ss.getSheets().map(s => s.getName()) });
    if (data.action === "bootstrapAdmin") return bootstrapAdmin(ss, data, props);
    if (data.action === "reviewLineLink") return reviewLineLink(ss, data);
    if (data.action === "appendDailyReport") return appendDailyReport(ss, data);
    if (data.action === "listDailyReports") return listDailyReports(ss, data);
    if (data.action === "changeDailyReport") return changeDailyReport(ss, data);
    if (data.action === "monthlySummary") return monthlySummary(ss, data);
    if (data.action === "appendFinancialRecord") return appendFinancialRecord(ss, data);
    if (data.action === "appendInvoice") return appendInvoice(ss, data);
    if (data.action === "recordPayment") return recordPayment(ss, data);
    if (data.action === "appendBudget") return appendBudget(ss, data);
    if (data.action === "saveTaxSettings") return saveTaxSettings(ss, data);
    if (data.action === "submitExpenseRequest") return submitExpenseRequest(ss, data);
    if (data.action === "listExpenseRequests") return listExpenseRequests(ss, data);
    if (data.action === "reviewExpenseRequest") return reviewExpenseRequest(ss, data);
    if (data.action === "checkLineAccess") return checkLineAccess(ss, data);
    if (data.action === "redeemLineAccess") return redeemLineAccess(ss, data);
    if (data.action === "listLineAccess") return listLineAccess(ss);
    if (data.action === "issueLineAccess") return issueLineAccess(ss, data);
    if (data.action === "stopLineAccess") return stopLineAccess(ss, data);

    const sheetName = String(data.sheetName || "");
    // 利用者の登録は、専用の操作だけで読み書きする。
    const sheet = sheetName === ACCESS_SHEET ? null : ss.getSheetByName(sheetName);
    if (!sheet) return output({ ok: false, error: "Sheet not found" });

    if (data.action === "readRows") {
      const start = Math.max(1, Number(data.startRow) || 1);
      const count = Math.min(2000, Math.max(1, Number(data.numRows) || 20));
      const last = sheet.getLastRow();
      const cols = Math.min(20, Math.max(1, sheet.getLastColumn()));
      if (start > last) return output({ ok: true, total: last, rows: [] });
      return output({
        ok: true,
        total: last,
        rows: sheet.getRange(start, 1, Math.min(count, last - start + 1), cols).getDisplayValues()
      });
    }

    if (data.action === "appendRows") {
      if (!Array.isArray(data.rows) || data.rows.length < 1 || data.rows.length > 50) {
        return output({ ok: false, error: "Invalid rows" });
      }
      if (!data.rows.every(row =>
        Array.isArray(row) && row.length >= 1 && row.length <= 20 &&
        row.every(value => ["string", "number", "boolean"].includes(typeof value) || value === null)
      )) return output({ ok: false, error: "Invalid row format" });

      const width = Math.max(...data.rows.map(row => row.length));
      const safeRows = data.rows.map(row =>
        row.concat(Array(width - row.length).fill("")).map(value =>
          typeof value === "string" && /^\s*=/.test(value) ? "'" + value : value
        )
      );
      const lock = LockService.getScriptLock();
      lock.waitLock(10000);
      try {
        addRows(sheet, safeRows);
      } finally {
        lock.releaseLock();
      }
      return output({ ok: true, appended: safeRows.length });
    }
    return output({ ok: false, error: "Unknown action" });
  } catch (err) {
    console.error(err);
    return output({ ok: false, error: "Internal error" });
  }
}

/**
 * 初回管理者登録。
 * LINE IDトークンの検証はJARVISサーバー側で実施済みであること。
 * さらに、スプレッドシート管理者がScript Propertiesへ登録した許可IDと一致する場合だけ許可する。
 */
function bootstrapAdmin(ss, data, props) {
  const lineUserId = String(data.lineUserId || "").trim();
  const employeeId = String(data.employeeId || "").trim();
  const allowedLineUserId = String(props.getProperty(INITIAL_ADMIN_PROPERTY) || "").trim();

  if (!/^U[0-9a-f]{32}$/i.test(lineUserId) ||
      !/^U[0-9a-f]{32}$/i.test(allowedLineUserId) ||
      lineUserId !== allowedLineUserId ||
      employeeId !== "EMP003") {
    return output({ ok: false, error: "Initial administrator is not authorized" });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = ss.getSheetByName(LINE_SHEET);
    if (!sheet) return output({ ok: false, error: "LINE sheet not found" });
    const values = sheet.getDataRange().getValues();
    if (values.length < 2) return output({ ok: false, error: "Pending application not found" });
    const headers = values[0].map(v => String(v).trim());
    const lineCol = headers.indexOf("LINEユーザーID");
    const employeeCol = headers.indexOf("従業員ID");
    const roleCol = headers.indexOf("権限");
    const statusCol = headers.indexOf("状態");
    const idCol = headers.indexOf("連携ID");
    if ([lineCol, employeeCol, roleCol, statusCol, idCol].some(v => v < 0)) {
      return output({ ok: false, error: "Invalid LINE sheet headers" });
    }
    if (values.slice(1).some(row => String(row[roleCol] || "").trim() === "管理者")) {
      return output({ ok: false, error: "Admin already exists" });
    }
    const matches = [];
    for (let i = 1; i < values.length; i++) {
      const row = values[i];
      if (String(row[lineCol] || "").trim() === lineUserId &&
          String(row[employeeCol] || "").trim() === employeeId &&
          String(row[statusCol] || "").trim() === "確認待ち") matches.push(i + 1);
    }
    if (matches.length !== 1) return output({ ok: false, error: "Pending application not found or duplicated" });

    const rowNumber = matches[0];
    const linkId = String(sheet.getRange(rowNumber, idCol + 1).getValue() || "");
    appendAuditEvent(ss, [new Date(), lineUserId, "初回管理者登録", linkId, employeeId, "確認待ち", "管理者/有効", "開始"]);
    sheet.getRange(rowNumber, roleCol + 1).setValue("管理者");
    sheet.getRange(rowNumber, statusCol + 1).setValue("有効");
    appendAuditEvent(ss, [new Date(), lineUserId, "初回管理者登録", linkId, employeeId, "確認待ち", "管理者/有効", "成功"]);
    return output({ ok: true, status: "有効", role: "管理者" });
  } catch (err) {
    try {
      appendAuditEvent(ss, [new Date(), lineUserId, "初回管理者登録", "", employeeId, "", "", "失敗"]);
    } catch (auditError) {
      console.error(auditError);
    }
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/**
 * 管理者によるLINE連携申請の審査。
 * adminLineUserIdはJARVISサーバーがLINE IDトークンを検証して得た値のみを受け取る。
 */
function reviewLineLink(ss, data) {
  const adminLineUserId = String(data.adminLineUserId || "").trim();
  const linkId = String(data.linkId || "").trim();
  const decision = String(data.decision || "").trim();
  if (!/^U[0-9a-f]{32}$/i.test(adminLineUserId) || !linkId || linkId.length > 100 ||
      !["approve", "reject"].includes(decision)) {
    return output({ ok: false, error: "Invalid review request" });
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = ss.getSheetByName(LINE_SHEET);
    if (!sheet) return output({ ok: false, error: "LINE sheet not found" });
    const values = sheet.getDataRange().getValues();
    if (values.length < 2) return output({ ok: false, error: "No LINE records" });
    const headers = values[0].map(v => String(v).trim());
    const idCol = headers.indexOf("連携ID");
    const lineCol = headers.indexOf("LINEユーザーID");
    const employeeCol = headers.indexOf("従業員ID");
    const roleCol = headers.indexOf("権限");
    const statusCol = headers.indexOf("状態");
    if ([idCol, lineCol, employeeCol, roleCol, statusCol].some(v => v < 0)) {
      return output({ ok: false, error: "Invalid LINE sheet headers" });
    }
    const isAdmin = values.slice(1).some(row =>
      String(row[lineCol] || "").trim() === adminLineUserId &&
      String(row[roleCol] || "").trim() === "管理者" &&
      String(row[statusCol] || "").trim() === "有効"
    );
    if (!isAdmin) return output({ ok: false, error: "Administrator authorization required" });

    const matches = [];
    for (let i = 1; i < values.length; i++) {
      if (String(values[i][idCol] || "").trim() === linkId) matches.push(i + 1);
    }
    if (matches.length !== 1) return output({ ok: false, error: "Link request not found or duplicated" });

    const rowNumber = matches[0];
    const currentStatus = String(sheet.getRange(rowNumber, statusCol + 1).getValue()).trim();
    if (currentStatus !== "確認待ち") return output({ ok: false, error: "Request is not pending" });
    const employeeId = String(sheet.getRange(rowNumber, employeeCol + 1).getValue() || "").trim();
    const newStatus = decision === "approve" ? "有効" : "却下";
    const action = decision === "approve" ? "LINE連携承認" : "LINE連携却下";

    appendAuditEvent(ss, [new Date(), adminLineUserId, action, linkId, employeeId, currentStatus, newStatus, "開始"]);
    try {
      sheet.getRange(rowNumber, statusCol + 1).setValue(newStatus);
      appendAuditEvent(ss, [new Date(), adminLineUserId, action, linkId, employeeId, currentStatus, newStatus, "成功"]);
    } catch (err) {
      try {
        appendAuditEvent(ss, [new Date(), adminLineUserId, action, linkId, employeeId, currentStatus, newStatus, "失敗"]);
      } catch (auditError) {
        console.error(auditError);
      }
      throw err;
    }
    return output({ ok: true, linkId: linkId, status: newStatus });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 監査ログは既存行を更新・削除せず、イベントごとに追記する。
 * シートへの閲覧・編集権限は必要最小限に制限すること。
 */
function appendAuditEvent(ss, row) {
  let sheet = ss.getSheetByName(AUDIT_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(AUDIT_SHEET);
    sheet.getRange(1, 1, 1, AUDIT_HEADERS.length).setValues([AUDIT_HEADERS]);
  } else {
    const headers = sheet.getRange(1, 1, 1, AUDIT_HEADERS.length).getDisplayValues()[0];
    if (JSON.stringify(headers) !== JSON.stringify(AUDIT_HEADERS)) {
      throw new Error("監査ログシートの見出しが想定と異なります");
    }
  }
  addRows(sheet, [row]);
}


const DAILY_REPORT_SHEET = "03 日報";
const DAILY_REPORT_HEADERS = [
  "日報ID", "記録日時", "作業日", "従業員ID", "氏名", "現場名", "作業内容",
  "開始時刻", "終了時刻", "休憩（分）", "作業人数", "使用機械・車両", "使用材料", "連絡事項"
];

function appendDailyReport(ss, data) {
  const report = data.report || {};
  const required = ["reportId","recordedAt","workDate","employeeId","employeeName","siteName","workDetails","startTime","endTime"];
  if (required.some(key => !String(report[key] || "").trim())) {
    return output({ ok: false, error: "Invalid daily report" });
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    let sheet = ss.getSheetByName(DAILY_REPORT_SHEET);
    if (!sheet) {
      sheet = ss.insertSheet(DAILY_REPORT_SHEET);
      sheet.getRange(1, 1, 1, DAILY_REPORT_HEADERS.length).setValues([DAILY_REPORT_HEADERS]);
    }
    const headers = sheet.getRange(1, 1, 1, DAILY_REPORT_HEADERS.length).getDisplayValues()[0];
    if (JSON.stringify(headers) !== JSON.stringify(DAILY_REPORT_HEADERS)) {
      return output({ ok: false, error: "Daily report sheet headers do not match" });
    }
    const lastRow = sheet.getLastRow();
    if (lastRow >= 2) {
      const existing = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues().flat();
      if (existing.includes(String(report.reportId))) return output({ ok: true, saved: true, duplicate: true });
    }
    const values = [
      report.reportId, report.recordedAt, report.workDate, report.employeeId, report.employeeName,
      report.siteName, report.workDetails, report.startTime, report.endTime,
      Number(report.breakMinutes), Number(report.workerCount), report.equipment || "",
      report.materials || "", report.notes || ""
    ].map(asCell);
    addRows(sheet, [values]);
    return output({ ok: true, saved: true });
  } finally {
    lock.releaseLock();
  }
}

const DAILY_REPORT_KEYS = [
  "reportId", "recordedAt", "workDate", "employeeId", "employeeName", "siteName", "workDetails",
  "startTime", "endTime", "breakMinutes", "workerCount", "equipment", "materials", "notes"
];
const DAILY_REPORT_HISTORY_SHEET = "16 日報変更履歴";
const DAILY_REPORT_HISTORY_HEADERS = ["変更ID", "変更日時", "操作者LINEユーザーID", "操作"].concat(DAILY_REPORT_HEADERS);

const DAILY_REPORT_PAGE = 5;

/**
 * 日報を作業日の新しい順に5件ずつ返す。employeeIdがあれば本人の分、なければ全員分(管理者のみ)。
 * reportId・期間・キーワード(氏名か現場名)で絞り込める。
 */
function listDailyReports(ss, data) {
  const employeeId = String(data.employeeId || "").trim();
  if (!employeeId && !isActiveAdmin(ss, String(data.adminLineUserId || ""))) {
    return output({ ok: false, error: "Administrator authorization required" });
  }
  const sheet = ss.getSheetByName(DAILY_REPORT_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return output({ ok: true, total: 0, reports: [] });
  if (!headersMatch(sheet, DAILY_REPORT_HEADERS)) return output({ ok: false, error: "Daily report sheet headers do not match" });
  const range = sheet.getDataRange();
  const values = range.getValues();
  const plain = text => String(text).normalize("NFKC").replace(/\s/g, "").toLowerCase();
  const keyword = plain(data.keyword || "");
  const found = range.getDisplayValues()
    .map((row, i) => ({ row: row.slice(0, DAILY_REPORT_HEADERS.length), position: i, date: isoDate(ss, values[i][2]) }))
    .filter(({ row, position, date }) => position > 0 && row.some(cell => cell.trim()) &&
      (!employeeId || row[3].trim() === employeeId) &&
      (!data.reportId || row[0] === String(data.reportId)) &&
      (!data.from || (date && date >= data.from && date <= data.to)) &&
      (!keyword || plain(row[4]).includes(keyword) || plain(row[5]).includes(keyword)))
    .sort((a, b) => a.date === b.date ? b.position - a.position : a.date < b.date ? 1 : -1);
  const offset = Math.max(0, Number(data.offset) || 0);
  return output({ ok: true, total: found.length, reports: found.slice(offset, offset + DAILY_REPORT_PAGE).map(({ row, date }) =>
    Object.assign(Object.fromEntries(DAILY_REPORT_KEYS.map((key, i) => [key, row[i]])), { workDate: date, version: rowVersion(row) })
  ) });
}

/** 表示中の内容が変わったかを見分けるための短い値。 */
function rowVersion(row) {
  const text = JSON.stringify(row);
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  return text.length + ":" + hash;
}

/**
 * 日報を訂正・取消する。employeeIdがあれば本人の日報だけ、なければ全員分(管理者のみ)。
 * 変更前の行を必ず履歴シートに残してから「03 日報」を変更する。
 * 同じ変更IDの再送では履歴を増やさない。versionが今の内容と違えば、別の人が変えたとみなして変更しない。
 */
function changeDailyReport(ss, data) {
  const changeId = String(data.changeId || "");
  const reportId = String(data.reportId || "");
  const employeeId = String(data.employeeId || "").trim();
  const lineUserId = String(data.lineUserId || "");
  const cancel = data.operation === "cancel";
  const changes = data.report || {};
  const isOwner = id => !employeeId || String(id).trim() === employeeId;
  if (!changeId || !reportId || !lineUserId || !["correct", "cancel"].includes(data.operation) ||
      (!cancel && ["workDate", "siteName", "workDetails", "startTime", "endTime"].some(key => !String(changes[key] || "").trim()))) {
    return output({ ok: false, error: "Invalid daily report change" });
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!employeeId && !isActiveAdmin(ss, lineUserId)) return output({ ok: false, error: "Administrator authorization required" });
    const sheet = ss.getSheetByName(DAILY_REPORT_SHEET);
    if (!sheet) return output({ ok: true, found: false });
    if (!headersMatch(sheet, DAILY_REPORT_HEADERS)) return output({ ok: false, error: "Daily report sheet headers do not match" });
    let history = ss.getSheetByName(DAILY_REPORT_HISTORY_SHEET);
    if (history && !headersMatch(history, DAILY_REPORT_HISTORY_HEADERS)) {
      return output({ ok: false, error: "Daily report history headers do not match" });
    }
    const past = history ? history.getDataRange().getValues().slice(1).filter(row => String(row[4]) === reportId) : [];
    const rows = sheet.getDataRange().getValues();
    const index = rows.findIndex((row, i) => i > 0 && String(row[0]) === reportId && isOwner(row[3]));
    if (index < 0) {
      const cancelled = past.some(row => String(row[3]) === "取消" && isOwner(row[7]));
      return output(cancelled ? { ok: true, found: true, changed: false, cancelled: true } : { ok: true, found: false });
    }
    // 後から別の変更が入っている場合、古い変更の再送で上書きしない。
    const position = past.findIndex(row => String(row[0]) === changeId);
    if (position >= 0 && position !== past.length - 1) return output({ ok: true, found: true, changed: false, cancelled: false });

    // 時刻などが別の表示に変わらないよう、見えているままの値を残す。
    const before = sheet.getRange(index + 1, 1, 1, DAILY_REPORT_HEADERS.length).getDisplayValues()[0];
    if (position < 0 && data.version !== rowVersion(before)) return output({ ok: true, found: true, changed: false, cancelled: false });

    if (!history) {
      history = ss.insertSheet(DAILY_REPORT_HISTORY_SHEET);
      history.getRange(1, 1, 1, DAILY_REPORT_HISTORY_HEADERS.length).setValues([DAILY_REPORT_HISTORY_HEADERS]);
    }
    appendRowOnce(history, [changeId, new Date(), lineUserId, cancel ? "取消" : "訂正"].concat(before));
    if (cancel) {
      sheet.deleteRow(index + 1);
    } else {
      const after = DAILY_REPORT_KEYS.slice(5).map(key =>
        key === "breakMinutes" || key === "workerCount" ? Number(changes[key]) : String(changes[key] || "")
      );
      sheet.getRange(index + 1, 3).setValue(changes.workDate);
      sheet.getRange(index + 1, 6, 1, after.length).setValues([after.map(asCell)]);
    }
    return output({ ok: true, found: true, changed: true, cancelled: cancel });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 入力された文字を、シートに勝手に変換されない形にする。
 * 「=…」は数式、「10-5」は日付、「090…」は数字に変わるため、先頭に ' を付けて文字のまま保存する。
 * 日付(2026-12-31)と時刻(08:00)は、シートで計算に使えるようそのまま渡す。
 */
function asCell(value) {
  if (typeof value !== "string" || /^(\d{4}-\d{2}-\d{2}|\d{2}:\d{2})$/.test(value)) return value;
  return /^\s*[=+\-@.(\d０-９¥￥$]/.test(value) ? "'" + value : value;
}

/** 最後の行の下に書き込む。シートの行が足りなければ増やす。 */
function addRows(sheet, rows) {
  const start = sheet.getLastRow() + 1;
  const missing = start + rows.length - 1 - sheet.getMaxRows();
  if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing);
  sheet.getRange(start, 1, rows.length, rows[0].length).setValues(rows);
}

const FINANCIAL_HEADERS = {
  "04 売上": ["売上ID", "日付", "現場ID", "現場名", "得意先", "内容", "税抜売上", "消費税", "税込売上", "請求ID", "備考", "登録日時"],
  "05 経費": ["経費ID", "日付", "現場ID", "現場名", "区分", "項目", "支払先", "税抜金額", "消費税", "税込金額", "支払方法", "領収書URL", "備考", "登録日時"]
};

// 「消費税」の列がない、以前の売上シート。読むことはできるが、登録はできない。
const OLD_SALES_HEADERS = FINANCIAL_HEADERS["04 売上"].filter(name => name !== "消費税");

function isFinancialRow(row, expected) {
  return Array.isArray(row) && row.length === expected.length && Boolean(String(row[0] || "").trim()) &&
    row.every(value => typeof value === "string" || Number.isFinite(value));
}

/** 同じIDがなければ1行追記する。追記したらtrue。呼び出し側でロックを取ること。 */
function appendRowOnce(sheet, row) {
  const lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    const existing = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues().flat();
    if (existing.some(id => id.trim() === String(row[0]).trim())) return false;
  }
  addRows(sheet, [row.map(asCell)]);
  return true;
}

// 登録した後で、人やほかの処理が書き足すことのある欄と、送るたびに変わる登録日時。再送の確認では比べない。
const CHANGING_COLUMNS = ["現場ID", "請求ID", "領収書URL", "備考", "登録日時", "入金済額", "未入金額", "状態"];
// 読めなければ、同じ内容とは判断しない欄。
const DATE_COLUMNS = ["日付", "発行日"];
const TOTAL_COLUMNS = ["税込売上", "税込金額", "請求金額", "予算（税抜）"];

/**
 * 同じIDの行を調べる。なければ"new"、1行だけで内容も同じなら"same"(再送)、
 * 内容が違うか、読めないか、2行以上あれば"conflict"。先頭の列をIDとし、前後の空白は区別しない。
 */
function findSent(ss, sheet, headers, row) {
  const rows = sheet.getDataRange().getValues().slice(1).filter(old => String(old[0]).trim() === String(row[0]).trim());
  if (!rows.length) return "new";
  return rows.length === 1 && headers.every((name, i) => i === 0 || isSameCell(ss, name, rows[0][i], row[i])) ? "same" : "conflict";
}

function isSameCell(ss, name, saved, sent) {
  if (DATE_COLUMNS.includes(name) && !isoDate(ss, saved)) return false;
  if (TOTAL_COLUMNS.includes(name) && !Number.isFinite(yenAmount(saved))) return false;
  if (CHANGING_COLUMNS.includes(name)) return true;
  if (typeof saved === "number" || typeof sent === "number") return yenAmount(saved) === yenAmount(sent);
  const text = value => isoDate(ss, value) || String(value).trim();
  return text(saved) === text(sent);
}

/** 1件だけ追記し、結果を返す。同じ内容の再送は登録済みとし、同じIDで内容が違えば何も書かない。 */
function saveOnce(ss, sheet, headers, row) {
  const sent = findSent(ss, sheet, headers, row);
  if (sent === "conflict") return { ok: true, saved: false, reason: "conflict" };
  if (sent === "same") return { ok: true, saved: true, duplicate: true };
  addRows(sheet, [row.map(asCell)]);
  return { ok: true, saved: true };
}

function headersMatch(sheet, expected) {
  return JSON.stringify(sheet.getRange(1, 1, 1, expected.length).getDisplayValues()[0]) === JSON.stringify(expected);
}

/** 売上・経費を1件追記する。同じIDの再送は追記しない。シートの新規作成や見出しの変更はしない。 */
function appendFinancialRecord(ss, data) {
  const sheetName = String(data.sheetName || "");
  const expected = Object.prototype.hasOwnProperty.call(FINANCIAL_HEADERS, sheetName) ? FINANCIAL_HEADERS[sheetName] : null;
  const row = data.row;
  if (!expected || !isFinancialRow(row, expected)) return output({ ok: false, error: "Invalid financial record" });
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const sheet = ss.getSheetByName(sheetName);
    if (!sheet) return output({ ok: false, error: "Financial sheet not found" });
    if (!headersMatch(sheet, expected)) return output({ ok: false, error: "Financial sheet headers do not match" });
    return output(saveOnce(ss, sheet, expected, row));
  } finally {
    lock.releaseLock();
  }
}

const INVOICE_SHEET = "09 請求";
const INVOICE_HEADERS = ["請求ID", "請求書番号", "発行日", "支払期限", "現場ID", "現場名", "得意先", "税抜金額", "消費税", "請求金額", "入金済額", "未入金額", "状態", "備考"];
const PAYMENT_SHEET = "10 入金";
const PAYMENT_HEADERS = ["入金ID", "入金日", "請求ID", "現場ID", "現場名", "得意先", "入金額", "入金方法", "口座", "備考"];
// 備考に残す、登録する前の入金済額。同じ入金がもう一度届いたときの確認に使う。
const PAYMENT_BEFORE = /^登録前の入金済額:(\d+)円$/;

/** シートがなければ見出し付きで作る。見出しが違うシートには書かず、エラーにする。 */
function openSheet(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  if (!headersMatch(sheet, headers)) throw new Error("シートの見出しが想定と異なります: " + name);
  return sheet;
}

/** 請求を1件追記する(管理者のみ)。同じIDの再送は追記せず、同じ請求書番号は登録しない。 */
function appendInvoice(ss, data) {
  const row = data.row;
  if (!isFinancialRow(row, INVOICE_HEADERS)) return output({ ok: false, error: "Invalid invoice" });
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!isActiveAdmin(ss, String(data.adminLineUserId || ""))) return output({ ok: false, error: "Administrator authorization required" });
    const sheet = openSheet(ss, INVOICE_SHEET, INVOICE_HEADERS);
    const rows = sheet.getDataRange().getDisplayValues().slice(1);
    if (row[1] && rows.some(old => old[0].trim() !== row[0].trim() && old[1].trim() === row[1])) return output({ ok: true, saved: false, reason: "duplicateNumber" });
    return output(saveOnce(ss, sheet, INVOICE_HEADERS, row));
  } finally {
    lock.releaseLock();
  }
}

/**
 * 入金を「10 入金」へ1回だけ追記し、「09 請求」の入金済額・未入金額・状態を更新する(管理者のみ)。
 * receivedYenは操作者が見た入金済額。今の値と違えば、別の入金が入ったとみなして登録しない。
 * 追記後に中断した場合は、同じ入金IDの再送で請求側の更新だけをやり直す。
 * 同じ入金IDで内容が違うものは、登録も更新もしない。
 */
function recordPayment(ss, data) {
  const adminLineUserId = String(data.adminLineUserId || "");
  const paymentId = String(data.paymentId || "").trim();
  const invoiceId = String(data.invoiceId || "").trim();
  const amount = data.amountYen;
  if (!paymentId || !invoiceId || !/^\d{4}-\d{2}-\d{2}$/.test(String(data.date || "")) ||
      !Number.isSafeInteger(amount) || amount < 1 || !Number.isSafeInteger(data.receivedYen)) {
    return output({ ok: false, error: "Invalid payment" });
  }
  const refuse = reason => output({ ok: true, saved: false, reason: reason });
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!isActiveAdmin(ss, adminLineUserId)) return output({ ok: false, error: "Administrator authorization required" });
    if (!ss.getSheetByName(INVOICE_SHEET)) return refuse("notFound");
    const invoices = openSheet(ss, INVOICE_SHEET, INVOICE_HEADERS);
    const payments = openSheet(ss, PAYMENT_SHEET, PAYMENT_HEADERS);
    const column = name => INVOICE_HEADERS.indexOf(name);
    const shown = invoices.getDataRange().getDisplayValues();
    const found = shown.map((row, i) => i).filter(i => i > 0 && shown[i][0].trim() === invoiceId);
    if (!found.length) return refuse("notFound");
    if (found.length > 1) return refuse("duplicateInvoice");
    const index = found[0];
    const text = name => shown[index][column(name)].trim();
    const received = text("入金済額") ? yenAmount(text("入金済額")) : 0;
    const outstanding = text("未入金額") ? yenAmount(text("未入金額")) : yenAmount(text("請求金額")) - received;

    const allPayments = payments.getDataRange().getDisplayValues().slice(1);
    const paid = allPayments.filter(row => row[2].trim() === invoiceId);
    // 会計側と同じく、前後の空白だけが違うIDは同じIDとして数える。
    const idCount = new Map();
    allPayments.forEach(row => idCount.set(row[0].trim(), (idCount.get(row[0].trim()) || 0) + 1));
    const sent = allPayments.filter(row => row[0].trim() === paymentId);
    if (sent.some(row => row[2].trim() !== invoiceId || yenAmount(row[6]) !== amount || isoDate(ss, row[1]) !== data.date ||
      String(row[7]).trim() !== String(data.method || "").trim())) return refuse("conflict");
    if (sent.length > 1) return refuse("duplicatePayment");
    if (sent.length) {
      // 登録前の入金済額は、送られてきた値ではなく、初回にシートへ残した値で確かめる。
      const before = PAYMENT_BEFORE.exec(sent[0][9].trim());
      if (!before) return refuse("unrepaired");
      if (Number(before[1]) !== data.receivedYen) return refuse("conflict");
    }
    // この入金より後に追記された入金。IDの重複や読めない金額があれば、何も書かずに止める。
    const later = sent.length ? paid.slice(paid.indexOf(sent[0]) + 1) : [];
    const isSound = row => row[0].trim() !== "" && idCount.get(row[0].trim()) === 1 &&
      Number.isSafeInteger(yenAmount(row[6])) && yenAmount(row[6]) > 0;
    if (!later.every(isSound) || (later.length && received === data.receivedYen)) return refuse("unrepaired");
    if (sent.length && received !== data.receivedYen) {
      const expected = data.receivedYen + amount + later.reduce((sum, row) => sum + yenAmount(row[6]), 0);
      completeInvoice(invoices, index + 1, { gross: yenAmount(text("請求金額")), received: received, expected: expected, outstanding: outstanding, status: text("状態") });
      const left = settledBalance(invoices, index + 1, value => value === expected);
      return left === null ? refuse("unrepaired") : output({ ok: true, saved: true, duplicate: true, outstandingYen: left });
    }
    const otherTotal = paid.filter(row => row[0].trim() !== paymentId).reduce((sum, row) => sum + yenAmount(row[6]), 0);
    if (![received, outstanding, otherTotal].every(Number.isFinite)) return refuse("unreadable");
    if (received !== data.receivedYen) return refuse("changed");
    if (otherTotal > received) return refuse("mismatch");
    if (received + outstanding !== yenAmount(text("請求金額"))) return refuse("unbalanced");
    if (amount > outstanding) return refuse("over");

    const audit = result => appendAuditEvent(ss, [
      new Date(), adminLineUserId, "入金登録", paymentId, "", text("状態"), amount === outstanding ? "入金済" : "一部入金", result
    ]);
    audit("開始");
    appendRowOnce(payments, [
      paymentId, String(data.date), invoiceId, text("現場ID"), text("現場名"), text("得意先"), amount, String(data.method || ""), "", "登録前の入金済額:" + received + "円"
    ]);
    const first = column("入金済額") + 1;
    const formulas = invoices.getRange(index + 1, first, 1, 3).getFormulas()[0];
    const values = [received + amount, outstanding - amount, amount === outstanding ? "入金済" : "一部入金"];
    if (formulas.some(Boolean)) {
      // 自動計算の式が入っている欄は、式を消さないよう書き換えない。
      values.forEach((value, i) => { if (!formulas[i]) invoices.getRange(index + 1, first + i).setValue(value); });
    } else {
      // 途中で中断して一部だけ変わらないよう、1回で書き込む。
      invoices.getRange(index + 1, first, 1, 3).setValues([values]);
    }
    // 数式の欄は書き換えていないので、今回の分だけ正しく増えたかを読み直して確かめる。
    const left = settledBalance(invoices, index + 1, value => value === received + amount);
    audit(left === null ? "要確認" : "成功");
    return left === null ? refuse("unrepaired") : output({ ok: true, saved: true, outstandingYen: left });
  } finally {
    lock.releaseLock();
  }
}

/** 請求の行を読み直し、金額と状態のつじつまが合えば未入金額を返す。合わなければnull。 */
function settledBalance(invoices, rowNumber, isExpectedReceived) {
  SpreadsheetApp.flush();
  const row = invoices.getRange(rowNumber, 1, 1, INVOICE_HEADERS.length).getDisplayValues()[0];
  const text = name => String(row[INVOICE_HEADERS.indexOf(name)]).trim();
  const received = yenAmount(text("入金済額"));
  const left = yenAmount(text("請求金額")) - received;
  const shown = text("未入金額") ? yenAmount(text("未入金額")) : left;
  return isExpectedReceived(received) && left >= 0 && shown === left && !isStaleStatus(text("状態"), left) ? left : null;
}

/** 状態が残高と合わないか。手で書いた別の言葉は、そのままでよい。 */
function isStaleStatus(status, left) {
  return ["", "未入金", "一部入金", "入金済"].includes(status) && status !== (left === 0 ? "入金済" : "一部入金");
}

/**
 * 入金済額が数式のシートで、入金の追記後に中断すると、未入金額と状態だけが古いまま残る。
 * 入金済額が、記録された入金から計算した額と一致するときだけ、残りの欄を合わせる。数式の欄は書き換えない。
 */
function completeInvoice(invoices, rowNumber, now) {
  const left = now.gross - now.received;
  if (!Number.isFinite(left) || left < 0 || now.received !== now.expected) return;
  const status = left === 0 ? "入金済" : "一部入金";
  if (now.outstanding === left && !isStaleStatus(now.status, left)) return;
  const first = INVOICE_HEADERS.indexOf("未入金額") + 1;
  const formulas = invoices.getRange(rowNumber, first, 1, 2).getFormulas()[0];
  [left, status].forEach((value, i) => { if (!formulas[i]) invoices.getRange(rowNumber, first + i).setValue(value); });
}

const BUDGET_SHEET = "17 現場予算";
const BUDGET_HEADERS = ["予算ID", "登録日時", "現場名", "予算（税抜）", "登録者LINEユーザーID"];

/** 現場の予算を1件追記する(管理者のみ)。変更も追記し、いちばん下の行を今の予算とする。0円は取消。 */
function appendBudget(ss, data) {
  const row = data.row;
  if (!isFinancialRow(row, BUDGET_HEADERS) || !String(row[2]).trim() || !Number.isSafeInteger(row[3]) || row[3] < 0) {
    return output({ ok: false, error: "Invalid budget" });
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!isActiveAdmin(ss, String(row[4]))) return output({ ok: false, error: "Administrator authorization required" });
    return output(saveOnce(ss, openSheet(ss, BUDGET_SHEET, BUDGET_HEADERS), BUDGET_HEADERS, row));
  } finally {
    lock.releaseLock();
  }
}

const TAX_SETTINGS_SHEET = "18 税務設定";
const TAX_SETTINGS_HEADERS = ["設定ID", "登録日時", "決算日", "消費税", "源泉所得税", "登録者LINEユーザーID"];

/** 税務設定を追記する(管理者のみ)。いちばん下の行を今の設定とし、前の設定は履歴として残す。 */
function saveTaxSettings(ss, data) {
  const row = data.row;
  if (!isFinancialRow(row, TAX_SETTINGS_HEADERS) || !/^\d{2}-\d{2}$/.test(String(row[2]))) return output({ ok: false, error: "Invalid tax settings" });
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!isActiveAdmin(ss, String(row[5]))) return output({ ok: false, error: "Administrator authorization required" });
    return output(saveOnce(ss, openSheet(ss, TAX_SETTINGS_SHEET, TAX_SETTINGS_HEADERS), TAX_SETTINGS_HEADERS, row));
  } finally {
    lock.releaseLock();
  }
}

const EXPENSE_SHEET_NAME = "05 経費";
const EXPENSE_REQUEST_SHEET = "15 経費申請";
const EXPENSE_REQUEST_HEADERS = FINANCIAL_HEADERS[EXPENSE_SHEET_NAME].concat(
  ["申請者LINEユーザーID", "申請者従業員ID", "申請者", "状態", "処理者LINEユーザーID", "処理日時"]
);

/** スタッフの経費を承認待ちとして記録する。「05 経費」には承認されるまで書かない。 */
function submitExpenseRequest(ss, data) {
  const lineUserId = String(data.lineUserId || "");
  if (!isFinancialRow(data.row, FINANCIAL_HEADERS[EXPENSE_SHEET_NAME]) || !/^U[0-9a-f]{32}$/i.test(lineUserId)) {
    return output({ ok: false, error: "Invalid expense request" });
  }
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    let sheet = ss.getSheetByName(EXPENSE_REQUEST_SHEET);
    if (!sheet) {
      sheet = ss.insertSheet(EXPENSE_REQUEST_SHEET);
      sheet.getRange(1, 1, 1, EXPENSE_REQUEST_HEADERS.length).setValues([EXPENSE_REQUEST_HEADERS]);
    }
    if (!headersMatch(sheet, EXPENSE_REQUEST_HEADERS)) return output({ ok: false, error: "Expense request headers do not match" });
    const request = data.row.concat([lineUserId, String(data.employeeId || ""), String(data.employeeName || ""), "確認待ち", "", ""]);
    // 申請した後で承認・却下されていても、同じ内容の再送として扱う。
    const compared = EXPENSE_REQUEST_HEADERS.slice(0, EXPENSE_REQUEST_HEADERS.indexOf("状態"));
    const saved = findSent(ss, sheet, compared, request);
    if (saved === "conflict") return output({ ok: true, saved: false, reason: "conflict" });
    if (saved === "new") addRows(sheet, [request.map(asCell)]);
    return output({ ok: true, saved: true, pending: true });
  } finally {
    lock.releaseLock();
  }
}

/** lineUserIdがあれば本人の新しい申請、なければ承認待ちの古い申請を返す。権限はJARVISが確認する。 */
function listExpenseRequests(ss, data) {
  const sheet = ss.getSheetByName(EXPENSE_REQUEST_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return output({ ok: true, total: 0, requests: [] });
  if (!headersMatch(sheet, EXPENSE_REQUEST_HEADERS)) return output({ ok: false, error: "Expense request headers do not match" });
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, EXPENSE_REQUEST_HEADERS.length).getDisplayValues();
  const get = (row, name) => row[EXPENSE_REQUEST_HEADERS.indexOf(name)];
  const own = String(data.lineUserId || "");
  const matches = own
    ? rows.filter(row => get(row, "申請者LINEユーザーID") === own).reverse()
    : rows.filter(row => get(row, "状態") === "確認待ち");
  return output({ ok: true, total: matches.length, requests: matches.slice(0, 5).map(row => ({
    recordId: get(row, "経費ID"), date: get(row, "日付"), siteName: get(row, "現場名"), item: get(row, "項目"),
    partner: get(row, "支払先"), gross: get(row, "税込金額"), applicant: get(row, "申請者"), status: get(row, "状態")
  })) });
}

/** 管理者が申請を承認・却下する。承認時だけ「05 経費」へ1回だけ転記する。 */
function reviewExpenseRequest(ss, data) {
  const adminLineUserId = String(data.adminLineUserId || "");
  const recordId = String(data.recordId || "");
  if (!recordId || !["approve", "reject"].includes(data.decision)) return output({ ok: false, error: "Invalid review request" });
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (!isActiveAdmin(ss, adminLineUserId)) return output({ ok: false, error: "Administrator authorization required" });
    const sheet = ss.getSheetByName(EXPENSE_REQUEST_SHEET);
    if (!sheet) return output({ ok: true, found: false });
    if (!headersMatch(sheet, EXPENSE_REQUEST_HEADERS)) return output({ ok: false, error: "Expense request headers do not match" });
    const rows = sheet.getDataRange().getValues();
    const index = rows.findIndex((row, i) => i > 0 && String(row[0]) === recordId);
    if (index < 0) return output({ ok: true, found: false });
    const column = name => EXPENSE_REQUEST_HEADERS.indexOf(name);
    const row = rows[index];
    const current = String(row[column("状態")]);
    if (current !== "確認待ち") return output({ ok: true, found: true, changed: false, status: current });

    const expected = FINANCIAL_HEADERS[EXPENSE_SHEET_NAME];
    const target = ss.getSheetByName(EXPENSE_SHEET_NAME);
    // 承認の転記後に中断した申請を却下すると、経費だけが残ってしまう。転記済みなら承認として完了させる。
    const sent = target ? findSent(ss, target, expected, row) : "new";
    // 同じIDの行が2件以上あるか、内容が申請と違うか読めないときは、何も書かずに確認待ちのままにする。
    if (sent === "conflict") return output({ ok: true, found: true, changed: false, status: "要確認" });
    const copied = sent === "same";
    const approve = data.decision === "approve" || copied;
    const status = approve ? "承認済み" : "却下";
    if (approve && (!target || !headersMatch(target, expected))) return output({ ok: false, error: "Financial sheet is unavailable" });
    const audit = result => appendAuditEvent(ss, [
      new Date(), adminLineUserId, approve ? "経費承認" : "経費却下", recordId,
      String(row[column("申請者従業員ID")]), current, status, result
    ]);
    audit("開始");
    // 転記後に中断しても状態は「確認待ち」のまま残り、やり直しても同じIDは二重に転記されない。
    if (approve && !copied) {
      // 日付データのまま写すと、シートの言語設定によって集計で読めない表示になる。
      const copy = row.slice(0, expected.length);
      const date = expected.indexOf("日付");
      copy[date] = isoDate(ss, copy[date]) || copy[date];
      appendRowOnce(target, copy);
    }
    sheet.getRange(index + 1, column("状態") + 1, 1, 3).setValues([[status, adminLineUserId, new Date()]]);
    audit("成功");
    return output({ ok: true, found: true, changed: approve === (data.decision === "approve"), status: status });
  } finally {
    lock.releaseLock();
  }
}

/**
 * 1か月分を全行から集計する。employeeIdがあれば本人の日報だけ、なければ会社全体(管理者のみ)。
 * 日付や金額を読めない行は集計に入れず、件数をskippedで返す。シートを読めない項目はnullになる。
 */
function monthlySummary(ss, data) {
  const month = String(data.month || "");
  const employeeId = String(data.employeeId || "").trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return output({ ok: false, error: "Invalid month" });
  if (employeeId) return output({ ok: true, reports: summarizeReports(ss, month, employeeId) });
  if (!isActiveAdmin(ss, String(data.adminLineUserId || ""))) return output({ ok: false, error: "Administrator authorization required" });

  const sites = {};
  const sales = summarizeMoney(ss, month, "04 売上", "税抜売上", "税込売上", (name, net) => { siteTotal(sites, name).salesNet += net; });
  const expenses = summarizeMoney(ss, month, EXPENSE_SHEET_NAME, "税抜金額", "税込金額", (name, net) => { siteTotal(sites, name).expenseNet += net; });
  const siteList = Object.keys(sites).map(name => Object.assign({ name: name }, sites[name]))
    .sort((a, b) => b.salesNet - a.salesNet || b.expenseNet - a.expenseNet);
  return output({
    ok: true, sales: sales, expenses: expenses, pending: summarizePending(ss, month),
    reports: summarizeReports(ss, month, ""), siteCount: siteList.length, sites: siteList.slice(0, 5)
  });
}

function siteTotal(sites, name) {
  if (!Object.prototype.hasOwnProperty.call(sites, name)) sites[name] = { salesNet: 0, expenseNet: 0 };
  return sites[name];
}

/** 見出しが一致するシートの全行を返す。空行は除く。読めなければnull。 */
function readRecords(ss, sheetName, headers) {
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet || !headersMatch(sheet, headers)) return null;
  const range = sheet.getDataRange();
  const values = range.getValues();
  const shown = range.getDisplayValues();
  return values.map((row, i) => ({
    value: name => row[headers.indexOf(name)],
    text: name => String(shown[i][headers.indexOf(name)] || "").trim()
  })).filter((_, i) => i > 0 && shown[i].some(cell => String(cell).trim() !== ""));
}

/** シートの日付表示の形式に左右されないよう、日付の値はそのまま読む。読めなければ空文字。 */
function isoDate(ss, value) {
  if (Object.prototype.toString.call(value) === "[object Date]") {
    return isNaN(value.getTime()) ? "" : Utilities.formatDate(value, ss.getSpreadsheetTimeZone(), "yyyy-MM-dd");
  }
  const match = /^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})$/.exec(String(value).trim());
  return match ? match[1] + "-" + match[2].padStart(2, "0") + "-" + match[3].padStart(2, "0") : "";
}

function yenAmount(value) {
  if (typeof value === "number") return value;
  const text = String(value).trim().replace(/[¥￥,円\s]/g, "");
  return /^-?\d+(\.\d+)?$/.test(text) ? Number(text) : NaN;
}

function summarizeMoney(ss, month, sheetName, netHeader, grossHeader, addSite) {
  const records = readRecords(ss, sheetName, FINANCIAL_HEADERS[sheetName]) ||
    (sheetName === "04 売上" ? readRecords(ss, sheetName, OLD_SALES_HEADERS) : null);
  if (!records) return null;
  const total = { count: 0, net: 0, gross: 0, skipped: 0 };
  records.forEach(record => {
    const date = isoDate(ss, record.value("日付"));
    if (date && date.slice(0, 7) !== month) return;
    const net = yenAmount(record.value(netHeader));
    const gross = yenAmount(record.value(grossHeader));
    if (!date || !Number.isFinite(net) || !Number.isFinite(gross)) { total.skipped++; return; }
    total.count++;
    total.net += net;
    total.gross += gross;
    addSite(record.text("現場名") || record.text("現場ID") || "現場名なし", net);
  });
  return total;
}

function summarizePending(ss, month) {
  if (!ss.getSheetByName(EXPENSE_REQUEST_SHEET)) return { count: 0, gross: 0 };
  const records = readRecords(ss, EXPENSE_REQUEST_SHEET, EXPENSE_REQUEST_HEADERS);
  if (!records) return null;
  const waiting = records.filter(record => record.text("状態") === "確認待ち" &&
    isoDate(ss, record.value("日付")).slice(0, 7) === month);
  return { count: waiting.length, gross: waiting.reduce((sum, record) => sum + (yenAmount(record.value("税込金額")) || 0), 0) };
}

/** minutesは日報1件ごとの「終了－開始－休憩」の合計。日をまたぐ作業も数える。 */
function summarizeReports(ss, month, employeeId) {
  const total = { count: 0, people: 0, days: 0, workers: 0, minutes: 0, overlaps: 0, skipped: 0 };
  if (!ss.getSheetByName(DAILY_REPORT_SHEET)) return total;
  const records = readRecords(ss, DAILY_REPORT_SHEET, DAILY_REPORT_HEADERS);
  if (!records) return null;
  const people = {}, days = {}, places = {};
  const clock = text => {
    const match = /^(\d{1,2}):(\d{2})(:\d{2})?$/.exec(text);
    return match ? Number(match[1]) * 60 + Number(match[2]) : NaN;
  };
  records.forEach(record => {
    const id = record.text(DAILY_REPORT_HEADERS[3]);
    if (employeeId && id !== employeeId) return;
    const date = isoDate(ss, record.value(DAILY_REPORT_HEADERS[2]));
    if (date && date.slice(0, 7) !== month) return;
    const start = clock(record.text(DAILY_REPORT_HEADERS[7]));
    const end = clock(record.text(DAILY_REPORT_HEADERS[8]));
    const rest = Number(record.text(DAILY_REPORT_HEADERS[9]) || NaN);
    const workers = Number(record.text(DAILY_REPORT_HEADERS[10]) || NaN);
    if (!date || ![start, end, rest, workers].every(Number.isFinite)) { total.skipped++; return; }
    const place = date + "\n" + record.text(DAILY_REPORT_HEADERS[5]);
    if (places[place]) total.overlaps++;
    places[place] = people[id] = days[date] = true;
    total.count++;
    total.workers += workers;
    total.minutes += Math.max(0, (end < start ? end + 1440 : end) - start - rest);
  });
  total.people = Object.keys(people).length;
  total.days = Object.keys(days).length;
  return total;
}

function isActiveAdmin(ss, lineUserId) {
  const sheet = ss.getSheetByName(LINE_SHEET);
  if (!sheet || !/^U[0-9a-f]{32}$/i.test(lineUserId)) return false;
  const values = sheet.getDataRange().getValues();
  const headers = (values[0] || []).map(v => String(v).trim());
  const [line, role, status] = ["LINEユーザーID", "権限", "状態"].map(name => headers.indexOf(name));
  if ([line, role, status].some(v => v < 0)) return false;
  return values.slice(1).some(row => String(row[line]).trim() === lineUserId &&
    String(row[role]).trim() === "管理者" && String(row[status]).trim() === "有効");
}

const ACCESS_SHEET = "19 LINE利用者";
const ACCESS_HEADERS = ["利用者名", "状態", "コード照合値", "有効期限", "LINEユーザーID", "発行日時", "登録日時", "停止日時"];

/**
 * LINE Botを使える人の一覧。代表者の確認はJARVISサーバーで済ませている。
 * 状態は「発行済み」→「利用中」→「停止」。コードそのものは保存しない。
 */
function accessRows(ss) {
  const sheet = ss.getSheetByName(ACCESS_SHEET);
  if (!sheet) return { sheet: null, rows: [] };
  if (!headersMatch(sheet, ACCESS_HEADERS)) throw new Error("LINE利用者シートの見出しが想定と異なります");
  const rows = sheet.getDataRange().getDisplayValues().slice(1).map((cells, i) => ({
    number: i + 2, cells: ACCESS_HEADERS.map((name, c) => String(cells[c] || "").trim())
  }));
  return { sheet: sheet, rows: rows };
}

function saveAccessRow(sheet, row) {
  sheet.getRange(row.number, 1, 1, ACCESS_HEADERS.length).setValues([row.cells.map(asCell)]);
}

function withAccessLock(work) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const result = work();
    SpreadsheetApp.flush();
    return output(result);
  } finally {
    lock.releaseLock();
  }
}

const plainAccessName = name => String(name || "").normalize("NFKC").replace(/\s/g, "").toLowerCase();
const isActiveAccess = (rows, lineUserId) => rows.some(({ cells }) => cells[1] === "利用中" && cells[4] === lineUserId);

function checkLineAccess(ss, data) {
  const lineUserId = String(data.lineUserId || "");
  if (!/^U[0-9a-f]{32}$/i.test(lineUserId)) return output({ ok: false, error: "Invalid LINE user ID" });
  return output({ ok: true, allowed: isActiveAccess(accessRows(ss).rows, lineUserId) });
}

function redeemLineAccess(ss, data) {
  const lineUserId = String(data.lineUserId || "");
  const codeHash = String(data.codeHash || "");
  if (!/^U[0-9a-f]{32}$/i.test(lineUserId) || !/^[0-9a-f]{64}$/.test(codeHash)) return output({ ok: false, error: "Invalid code" });
  return withAccessLock(() => {
    const { sheet, rows } = accessRows(ss);
    // 返事が届かず送り直した場合も、登録済みとして返す。
    if (isActiveAccess(rows, lineUserId)) return { ok: true, allowed: true };
    const row = rows.find(({ cells }) => cells[1] === "発行済み" && cells[2] === codeHash);
    if (!row || !(Date.parse(row.cells[3]) > Date.now())) return { ok: true, allowed: false };
    row.cells[1] = "利用中";
    row.cells[2] = "";
    row.cells[4] = lineUserId;
    row.cells[6] = new Date().toISOString();
    saveAccessRow(sheet, row);
    return { ok: true, allowed: true };
  });
}

function listLineAccess(ss) {
  return output({ ok: true, users: accessRows(ss).rows.filter(({ cells }) => cells[0] && cells[1] !== "停止").map(({ cells }) => ({
    name: cells[0],
    status: cells[1] === "発行済み" && !(Date.parse(cells[3]) > Date.now()) ? "期限切れ" : cells[1]
  })) });
}

function issueLineAccess(ss, data) {
  const name = String(data.name || "").trim();
  if (!name || name.length > 30 || !/^[0-9a-f]{64}$/.test(String(data.codeHash || "")) || !(Date.parse(data.expiresAt) > Date.now())) {
    return output({ ok: false, error: "Invalid issue request" });
  }
  return withAccessLock(() => {
    let { sheet, rows } = accessRows(ss);
    const same = rows.filter(({ cells }) => cells[1] !== "停止" && plainAccessName(cells[0]) === plainAccessName(name));
    if (same.some(({ cells }) => cells[1] === "利用中")) return { ok: true, issued: false, reason: "active" };
    if (!sheet) {
      sheet = ss.insertSheet(ACCESS_SHEET);
      sheet.getRange(1, 1, 1, ACCESS_HEADERS.length).setValues([ACCESS_HEADERS]);
    }
    const cells = [name, "発行済み", data.codeHash, data.expiresAt, "", new Date().toISOString(), "", ""];
    // まだ使われていない同じ名前のコードは、新しいコードに置き換える。
    if (same.length) saveAccessRow(sheet, { number: same[0].number, cells: cells });
    else addRows(sheet, [cells.map(asCell)]);
    return { ok: true, issued: true };
  });
}

function stopLineAccess(ss, data) {
  const name = plainAccessName(data.name);
  if (!name) return output({ ok: false, error: "Invalid name" });
  return withAccessLock(() => {
    const { sheet, rows } = accessRows(ss);
    const found = rows.filter(({ cells }) => cells[1] !== "停止" && plainAccessName(cells[0]) === name);
    for (const row of found) {
      row.cells[1] = "停止";
      row.cells[2] = "";
      row.cells[7] = new Date().toISOString();
      saveAccessRow(sheet, row);
    }
    return { ok: true, stopped: found.length > 0 };
  });
}

function output(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

function registerOneEmployees() {
  const ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sheet = ss.getSheetByName(EMPLOYEE_SHEET);
  if (!sheet) throw new Error("01 従業員シートがありません");
  const expectedHeaders = ["従業員ID", "氏名", "LINE表示名", "職種", "役職", "単価", "電話番号", "入社日", "登録日", "状態", "備考"];
  const headers = sheet.getRange(1, 1, 1, 11).getDisplayValues()[0];
  if (JSON.stringify(headers) !== JSON.stringify(expectedHeaders)) {
    throw new Error("列見出しが想定と異なるため登録を中止しました");
  }
  // 氏名は公開リポジトリに置かず、Script Properties の ONE_EMPLOYEES_JSON から読む。
  // 形式: [["EMP001","氏名","社員"],["EXT001","氏名","外注"]]
  const people = JSON.parse(
    PropertiesService.getScriptProperties().getProperty("ONE_EMPLOYEES_JSON") || "[]"
  );
  if (!Array.isArray(people) || !people.length || !people.every(p =>
    Array.isArray(p) && p.length === 3 && p.every(v => typeof v === "string" && v.trim())
  )) throw new Error("ONE_EMPLOYEES_JSON を設定してください");
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const lastRow = sheet.getLastRow();
    const existing = lastRow >= 2 ? sheet.getRange(2, 1, lastRow - 1, 11).getValues() : [];
    const idMap = new Map();
    const nameMap = new Map();
    existing.forEach(row => {
      const id = String(row[0] || "").trim();
      const name = String(row[1] || "").trim();
      if (id && idMap.has(id)) throw new Error("既存の従業員IDが重複しています");
      if (name && nameMap.has(name)) throw new Error("既存の氏名が重複しています");
      if (id) idMap.set(id, name);
      if (name) nameMap.set(name, id);
    });
    const rows = [];
    people.forEach(([id, name, category]) => {
      const existingName = idMap.get(id);
      const existingId = nameMap.get(name);
      if (existingName !== undefined || existingId !== undefined) {
        if (existingName === name && existingId === id) return;
        throw new Error("IDまたは氏名が既存データと一致しません: " + id);
      }
      rows.push([id, name, "", "", "", "", "", "", new Date(), "有効", "区分:" + category]);
    });
    if (rows.length) addRows(sheet, rows);
    Logger.log("新規登録：" + rows.length + "名");
    Logger.log("登録済み：" + (people.length - rows.length) + "名");
  } finally {
    lock.releaseLock();
  }
}

/*
 * 「消費税」の列がない売上シートに、列を足す。Apps Scriptの画面から手動で実行する。外部からは呼び出せない。
 * 先にシートの控えを作り、今ある値は変えない。消費税は空欄のままにするので、人が確認して記入する。
 */

/** 列を足す必要があるかを確認する。シートは変更しない。 */
function previewSalesTaxColumn() {
  const ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID"));
  const text = { done: "「消費税」の列はあります。変更は不要です。", add: "「消費税」の列がありません。addSalesTaxColumn で追加できます。",
    finish: "前回の追加が途中で止まっています。addSalesTaxColumn で見出しを入れて完了できます。" }[planSalesTaxColumn(ss)];
  Logger.log(text);
  return text;
}

/** 控えを作ってから、「税抜売上」の右に「消費税」の列を足す。何度実行しても、列は1つだけになる。 */
function addSalesTaxColumn() {
  const ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID"));
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const plan = planSalesTaxColumn(ss);
    if (plan !== "done") {
      const failed = "「04 売上」の内容が控えと違うため、完了にしません。もう一度実行せず、「売上の控え」シートと比べてください。";
      const sheet = ss.getSheetByName("04 売上");
      const column = FINANCIAL_HEADERS["04 売上"].indexOf("消費税") + 1;
      if (plan === "add") {
        sheet.copyTo(ss).setName(SALES_BACKUP + Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), "yyyyMMdd-HHmmss"));
        SpreadsheetApp.flush();
        if (!matchesSalesBackup(ss, sheet, 0)) throw new Error("控えを正しく作れなかったため、列を足していません。");
        sheet.insertColumnAfter(column - 1);
        SpreadsheetApp.flush();
      }
      // 前回途中で止まった場合も、控えと同じ内容でなければ見出しを入れない。
      if (!matchesSalesBackup(ss, sheet, column)) throw new Error(failed);
      sheet.getRange(1, column).setValue("消費税");
    }
    return previewSalesTaxColumn();
  } finally {
    lock.releaseLock();
  }
}

const SALES_BACKUP = "売上の控え ";

/** いちばん新しい控えと同じ内容か。addedColumnは足した列の番号で、その列は空でなければならない。0なら列を足す前。 */
function matchesSalesBackup(ss, sheet, addedColumn) {
  const backup = ss.getSheets().filter(item => item.getName().startsWith(SALES_BACKUP)).sort((a, b) => a.getName() < b.getName() ? 1 : -1)[0];
  if (!backup) return false;
  // 表示だけでなく、表示されない端数なども含めた実際の値も比べる。
  return ["getDisplayValues", "getValues"].every(read => {
    const rows = sheet.getDataRange()[read]();
    if (addedColumn && rows.some(row => row[addedColumn - 1] !== "")) return false;
    const original = rows.map(row => row.filter((_, i) => i !== addedColumn - 1));
    return JSON.stringify(original) === JSON.stringify(backup.getDataRange()[read]());
  });
}

function planSalesTaxColumn(ss) {
  const sheet = ss.getSheetByName("04 売上");
  if (!sheet) throw new Error("「04 売上」シートがありません。");
  const expected = FINANCIAL_HEADERS["04 売上"];
  if (headersMatch(sheet, expected)) return "done";
  // 列を足すと数式の参照先が変わり、控えと同じかを確かめられない。
  if (sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getFormulas().some(row => row.some(Boolean))) {
    throw new Error("「04 売上」に数式があるため、変更しません。");
  }
  if (headersMatch(sheet, OLD_SALES_HEADERS)) return "add";
  if (headersMatch(sheet, expected.map(name => name === "消費税" ? "" : name))) return "finish";
  throw new Error("「04 売上」の見出しが想定と異なるため、変更しません。");
}

/*
 * 旧16列の日報を「03 日報」へ写す。Apps Scriptの画面から手動で実行する。外部からは呼び出せない。
 * 旧シートは名前ではなく見出しで探し、読むだけで変更しない。
 * 結果には件数と行番号だけを出し、氏名や現場名は出さない。
 */
const OLD_REPORT_HEADERS = [
  "日報ID", "日付", "従業員ID", "従業員名", "現場ID", "現場名", "作業内容", "開始時刻",
  "終了時刻", "休憩", "実働時間", "人工", "残業", "交通費", "備考", "登録日時"
];

/** 写す件数を確認する。シートは変更しない。 */
function previewOldDailyReports() {
  const props = PropertiesService.getScriptProperties();
  return logMigration("確認だけ（変更なし）", planOldDailyReports(SpreadsheetApp.openById(props.getProperty("SPREADSHEET_ID"))));
}

/** 実際に写す。何度実行しても、同じ日報は1件だけになる。 */
function copyOldDailyReports() {
  const ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID"));
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const plan = planOldDailyReports(ss);
    if (plan.rows.length) {
      const audit = result => appendAuditEvent(ss, [new Date(), "", "旧日報の移行", "", "", "", plan.rows.length + "件", result]);
      audit("開始");
      addRows(ss.getSheetByName(DAILY_REPORT_SHEET), plan.rows.map(row => row.map(asCell)));
      audit("成功");
    }
    return logMigration("移行しました", plan);
  } finally {
    lock.releaseLock();
  }
}

function logMigration(title, plan) {
  const list = rows => rows.length + "件" + (rows.length ? "（旧シートの行: " + rows.slice(0, 50).join(", ") + (rows.length > 50 ? " ほか" : "") + "）" : "");
  const dates = plan.rows.map(row => row[2]).sort();
  const text = [
    title, "旧シート: " + plan.sheetName, "旧シートの日報: " + plan.total + "件",
    "写す日報: " + plan.rows.length + "件" + (dates.length ? "（" + dates[0] + "〜" + dates[dates.length - 1] + "）" : ""),
    "写し終わっているか、写したあとに取り消された日報: " + list(plan.done),
    "同じ人・日・現場・開始時刻の日報が別のIDであるため、写さない: " + list(plan.same),
    "旧シートの中で日報IDが重なっているため、写さない: " + list(plan.repeated),
    "必要な項目が空か読めないため、写さない: " + list(plan.unreadable),
    "写すが、旧シートの実働時間と時刻からの計算が違う: " + list(plan.different)
  ].join("\n");
  Logger.log(text);
  return text;
}

function planOldDailyReports(ss) {
  const plain = value => String(value).normalize("NFKC").replace(/\s/g, "");
  const wanted = OLD_REPORT_HEADERS.map(plain);
  const found = ss.getSheets().filter(sheet => {
    if (sheet.getName() === DAILY_REPORT_SHEET || sheet.getLastRow() < 1) return false;
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getDisplayValues()[0].map(plain);
    return wanted.every(name => headers.filter(header => header === name).length === 1);
  });
  // バックアップが複数あるときに、違うシートを写さない。
  if (found.length !== 1) throw new Error("旧16列の日報シートが" + found.length + "枚見つかりました。1枚のときだけ実行できます。");
  const target = ss.getSheetByName(DAILY_REPORT_SHEET);
  if (!target || !headersMatch(target, DAILY_REPORT_HEADERS)) throw new Error("「03 日報」の見出しを確認してください。");
  const history = ss.getSheetByName(DAILY_REPORT_HISTORY_SHEET);
  if (history && !headersMatch(history, DAILY_REPORT_HISTORY_HEADERS)) throw new Error("日報変更履歴の見出しを確認してください。");

  const read = sheet => {
    const range = sheet.getDataRange();
    return { values: range.getValues(), shown: range.getDisplayValues().map(row => row.map(cell => cell.trim())) };
  };
  const pad = text => String(text).padStart(2, "0");
  const time = (value, shown) => {
    const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(shown);
    if (match && Number(match[1]) < 24 && Number(match[2]) < 60) return pad(match[1]) + ":" + match[2];
    return Object.prototype.toString.call(value) === "[object Date]" && !isNaN(value.getTime())
      ? Utilities.formatDate(value, ss.getSpreadsheetTimeZone(), "HH:mm") : "";
  };
  const key = (id, date, site, start) => JSON.stringify([id, date, plain(site), start]);
  const minutes = text => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));

  const current = read(target);
  const ids = new Set(current.shown.slice(1).map(row => row[0]));
  // 写したあとに訂正や取消をした日報を、もう一度写さない。
  if (history) read(history).shown.slice(1).forEach(row => ids.add(row[4]));
  const same = new Set(current.shown.slice(1).map((row, i) =>
    key(row[3], isoDate(ss, current.values[i + 1][2]), row[5], time(current.values[i + 1][7], row[7]))));

  const old = read(found[0]);
  const headers = old.shown[0].map(plain);
  const plan = { sheetName: found[0].getName(), total: 0, rows: [], done: [], same: [], repeated: [], unreadable: [], different: [] };
  const count = {};
  const idColumn = headers.indexOf("日報ID");
  old.shown.slice(1).forEach(row => { count["#" + row[idColumn]] = (count["#" + row[idColumn]] || 0) + 1; });
  old.shown.forEach((row, i) => {
    if (i === 0 || row.every(cell => !cell)) return;
    plan.total++;
    const text = name => row[headers.indexOf(plain(name))];
    const value = name => old.values[i][headers.indexOf(plain(name))];
    // LINEで訂正・取消できるのは「DR-」で始まるIDだけ。元のIDは後ろに残す。
    const oldId = text("日報ID");
    const id = /^DR-[\w-]{1,60}$/.test(oldId) ? oldId : /^[\w-]{1,50}$/.test(oldId) ? "DR-OLD-" + oldId : "";
    const date = isoDate(ss, value("日付"));
    const start = time(value("開始時刻"), text("開始時刻"));
    const end = time(value("終了時刻"), text("終了時刻"));
    // 旧シートの休憩は、数字なら分、「1:00」なら長さ。
    const rest = time(value("休憩"), text("休憩"));
    const breakMinutes = rest ? minutes(rest) : Number(text("休憩") || 0);
    if (!id || !date || !text("従業員ID") || !text("従業員名") || !text("現場名") || !start || !end || !(breakMinutes >= 0)) return plan.unreadable.push(i + 1);
    if (count["#" + oldId] > 1) return plan.repeated.push(i + 1);
    if (ids.has(id)) return plan.done.push(i + 1);
    if (same.has(key(text("従業員ID"), date, text("現場名"), start))) return plan.same.push(i + 1);
    const worked = (minutes(end) - minutes(start) + 1440) % 1440 - breakMinutes;
    if (text("実働時間") && !(Math.abs(Number(text("実働時間")) - Math.max(0, worked) / 60) < 0.02)) plan.different.push(i + 1);
    plan.rows.push([
      id, text("登録日時"), date, text("従業員ID"), text("従業員名"), text("現場名"), text("作業内容") || "記載なし",
      start, end, breakMinutes, 1, "", "", text("備考")
    ]);
  });
  return plan;
}
