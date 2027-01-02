"use strict";
const { initGlitchTip } = require("./core/glitchtip");
// Only the separate server reports errors. The LINE bot loads this file too, without those packages.
const monitoring = require.main===module ? initGlitchTip() : {enabled:false,captureException(){}};
const http = require("node:http");
const crypto = require("node:crypto");
const { createJobStore } = require("./core/job-store");
const { createApprovalStore } = require("./core/approval-store");
const { createWorker } = require("./core/worker");
const { createOpenAIHandler } = require("./core/openai-handler");
const { dashboardPage } = require("./dashboard");
const { commandCenterDashboardPage } = require("./command-center-dashboard");
const { EMPLOYEE_SHEET, DAILY_REPORT_SHEET, readEmployees, readDailyReports, countUnreadableReports, buildCompanyOverview, filterDailyReports } = require("./core/company-reader");
const { buildDailyReportAnalytics } = require("./core/company-analytics");
const { SALES_SHEET, EXPENSE_SHEET, INVOICE_SHEET, PAYMENT_SHEET, readFinancialSheets, readReceivablesSheets } = require("./core/financial-sheet-reader");
const { readAllRows } = require("./core/sheet-rows");
const { readMonthlyAttendance, listMissingReports } = require("./core/attendance");
const { readSiteProfit } = require("./core/site-profit");
const { listFinance } = require("./core/finance-list");
const { readMonthlyReview, readMonthlyFile } = require("./core/monthly-review");
const { saveTaxSettings, readDeadlines, estimateConsumptionTax } = require("./core/tax");
const { checkConnection } = require("./core/connection-check");
const { saveBudget, listBudgets } = require("./core/site-budget");
const { saveInvoice, listUnpaidInvoices, savePayment } = require("./core/receivables-entry");
const { saveReport, listReports, changeReport } = require("./core/daily-report-entry");
const { saveLineFinanceEntry, listLineExpenseRequests, reviewLineExpenseRequest, summarizeMonth } = require("./core/line-finance-entry");
const { DEPARTMENTS, APPROVAL } = require("./core/department-agents");
const { SUBSIDY_SOURCES, PRIORITY_TOPICS, REPORT_FIELDS } = require("./core/subsidy-monitor");
const { getVideoWorkflow } = require("./core/video-workflow");
const { createDepartmentHandlers } = require("./core/department-agent-handlers");
const { createDepartmentContextLoader, SUPPORTED_CONTEXT_DEPARTMENTS } = require("./core/department-context-loader");
const { startDailyContentPlanner } = require("./core/video-scheduler");
const { startDailySubsidyMonitor } = require("./core/subsidy-scheduler");
const { createVideoBatchStore } = require("./core/video-batch-store");
const { createVideoBatchContentHandler } = require("./core/video-batch-runner");
const { createScriptMetrics } = require("./core/script-metrics");
const { createPaperTradingStore } = require("./core/paper-trading-store");
const { createInfluenceEventStore } = require("./core/influence-event-store");
const { createCommandCenter } = require("./core/command-center");
const { createCommandPlanner } = require("./core/command-center-planner");
const { createTaskRegistryApi } = require("./core/task-registry-api");
const { createTaskEventOutbox } = require("./core/task-event-outbox");
const PORT = Number(process.env.PORT || 3000);
const MAX_BODY_BYTES = 24 * 1024;
const TOKEN = process.env.JARVIS_API_TOKEN || "";
const SHEETS_URL = process.env.JARVIS_SHEETS_URL || "";
const SHEETS_TOKEN = process.env.JARVIS_SHEETS_TOKEN || "";
const LINE_LOGIN_CHANNEL_ID = process.env.LINE_LOGIN_CHANNEL_ID || "";
const LIFF_ID = process.env.LIFF_ID || "";
const JOB_STORE_PATH = process.env.JARVIS_JOB_STORE_PATH || "";
const APPROVAL_STORE_PATH = process.env.JARVIS_APPROVAL_STORE_PATH || (JOB_STORE_PATH ? JOB_STORE_PATH + ".approvals" : "");

function json(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",...extraHeaders});
  res.end(JSON.stringify(payload));
}
// Answers of these jobs are made from employee, daily report or financial data.
const holdsCompanyData=job=>job.type==="assistant.company_question"||Boolean(job.payload?.companyContext)||
  (job.type.startsWith("department.")&&SUPPORTED_CONTEXT_DEPARTMENTS.has(job.type.slice("department.".length)));
// Another kind of job could have been given the key of a video plan.
async function findPlanJob(jobStore,videoId) {
  const job=await jobStore.getByIdempotencyKey("video-batch-plan-"+videoId);
  return job&&job.type==="department.content"?job:null;
}
// The store returns an earlier job that used the same key, whoever made it and whatever it was for.
async function createJob(jobStore,input,isOwner) {
  const result=await jobStore.create(input);
  if (!result.created && (result.job.type!==input.type || (!isOwner && holdsCompanyData(result.job)))) {
    throw Object.assign(new Error("The idempotency key is already used by another request"),{statusCode:409});
  }
  return result;
}
function isAuthorized(req, token = TOKEN) {
  if (!token || Buffer.byteLength(token,"utf8") < 32) return false;
  const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(req.headers.authorization || "");
  if (!match) return false;
  const supplied = Buffer.from(match[1],"utf8"), expected = Buffer.from(token,"utf8");
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied,expected);
}
async function readJson(req) {
  const chunks=[]; let size=0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) { const e=new Error("Request body too large"); e.statusCode=413; throw e; }
    chunks.push(chunk);
  }
  if (!size) return {};
  try { const v=JSON.parse(Buffer.concat(chunks).toString("utf8")); if (!v || typeof v!=="object" || Array.isArray(v)) throw Error(); return v; }
  catch { const e=new Error("Invalid JSON"); e.statusCode=400; throw e; }
}
// Numbered sheets hold pay, invoices, permissions and reports, and are written only by their own checked operations.
function isManagedSheet(name) { return /^\s*\d{2}/.test(String(name).normalize("NFKC")); }
function validSheetName(v) { return typeof v==="string" && v.length>0 && v.length<=100; }

async function verifyLineIdToken(idToken, channelId, fetchImpl=fetch) {
  if (typeof idToken!=="string" || idToken.length<20 || idToken.length>10000 || !channelId) {
    const e=new Error("LINE identity verification is not configured or token is invalid"); e.statusCode=400; throw e;
  }
  const body=new URLSearchParams({id_token:idToken,client_id:channelId});
  const response=await fetchImpl("https://api.line.me/oauth2/v2.1/verify",{
    method:"POST",
    headers:{"Content-Type":"application/x-www-form-urlencoded"},
    body:body.toString(),
    signal:AbortSignal.timeout(10000)
  });
  if (!response.ok) { const e=new Error("LINE identity verification failed"); e.statusCode=401; throw e; }
  const profile=await response.json();
  if (profile.aud!==channelId || profile.iss!=="https://access.line.me" ||
      !/^U[0-9a-f]{32}$/i.test(profile.sub||"") ||
      !Number.isFinite(profile.exp) || profile.exp<=Math.floor(Date.now()/1000)) {
    const e=new Error("LINE identity token is invalid"); e.statusCode=401; throw e;
  }
  return {lineUserId:profile.sub,displayName:typeof profile.name==="string"?profile.name.slice(0,100):""};
}

function lineLinkPage(liffId) {
  const safeLiffId=JSON.stringify(liffId||"");
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>株式会社One LINE連携</title><style>body{font-family:system-ui,sans-serif;background:#f5f6f8;color:#17202a;margin:0;padding:24px}main{max-width:440px;margin:8vh auto;background:#fff;padding:24px;border-radius:16px;box-shadow:0 4px 24px #0001}h1{font-size:22px}p{line-height:1.7}.muted{color:#667085;font-size:14px}select,button{width:100%;padding:14px;margin-top:12px;border-radius:9px;border:1px solid #ccd2da;font-size:16px}button{background:#182b49;color:white;border:0}button:disabled{opacity:.45}#msg{white-space:pre-wrap;margin-top:16px}</style><script src="https://static.line-scdn.net/liff/edge/2/sdk.js"></script></head><body><main><h1>株式会社One LINE連携</h1><p>自分の氏名を選んで連携申請してください。申請後、管理者が本人確認して有効化します。</p><label for="employee">従業員名</label><select id="employee" disabled><option>読み込み中…</option></select><button id="send" disabled>連携を申請</button><button id="bootstrap-admin" disabled style="background:#344054">EMP003 初回管理者登録</button><p class="muted">初回管理者登録はEMP003本人のみ実行できます。LINE公式のIDトークンをサーバーで検証します。</p><section style="margin-top:24px;border-top:1px solid #e4e7ec;padding-top:16px"><h2 style="font-size:18px">日報入力</h2><p class="muted">連携済みの本人情報を使って記録します。</p><form id="daily-report-form"><label>作業日</label><input name="workDate" type="date" required><label>現場名</label><input name="siteName" maxlength="100" required placeholder="例：岡山市○○現場"><label>作業内容</label><textarea name="workDetails" maxlength="2000" required placeholder="今日行った作業"></textarea><label>開始時刻</label><input name="startTime" type="time" required><label>終了時刻</label><input name="endTime" type="time" required><label>休憩（分）</label><input name="breakMinutes" type="number" min="0" max="600" value="60" required><label>作業人数</label><input name="workerCount" type="number" min="1" max="100" value="1" required><label>使用機械・車両</label><input name="equipment" maxlength="300" placeholder="例：バックホウ、ダンプ"><label>使用材料</label><input name="materials" maxlength="500" placeholder="例：RC30、生コン"><label>連絡事項</label><textarea name="notes" maxlength="1000"></textarea><button id="daily-report-submit" type="submit">日報を保存</button></form><p id="daily-report-message" role="status"></p></section>
<section style="margin-top:24px;border-top:1px solid #e4e7ec;padding-top:16px"><h2 style="font-size:18px">管理者メニュー</h2><button id="refresh-pending" disabled>連携申請を確認</button><div id="pending-list" aria-live="polite"></div></section><p class="muted">LINEアカウント情報はLINE公式のIDトークンをサーバーで検証して取得します。</p><div id="msg" role="status"></div></main><script>
const LIFF_ID=${safeLiffId};
const msg=document.getElementById("msg"),select=document.getElementById("employee"),button=document.getElementById("send");
const adminButton=document.getElementById("bootstrap-admin");
const refreshPendingButton=document.getElementById("refresh-pending"),pendingList=document.getElementById("pending-list");
let idToken="";
async function api(path,body){const r=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});const d=await r.json();if(!r.ok)throw new Error(d.error||"通信に失敗しました");return d;}
(async()=>{try{if(!LIFF_ID){msg.textContent="LIFF_IDがまだ設定されていません。";return;}await liff.init({liffId:LIFF_ID});if(!liff.isLoggedIn()){liff.login();return;}idToken=liff.getIDToken();if(!idToken)throw new Error("LINEの本人確認情報を取得できません。LIFFのopenid設定を確認してください。");const d=await api("/v1/line/employees",{idToken});select.innerHTML='<option value="">氏名を選択してください</option>';for(const e of d.employees){const o=document.createElement("option");o.value=e.employeeId;o.textContent=e.name;select.appendChild(o);}select.disabled=false;button.disabled=false;adminButton.disabled=false;refreshPendingButton.disabled=false;}catch(e){msg.textContent=e.message;}})();
select.addEventListener("change",()=>{adminButton.disabled=!idToken||select.value!=="EMP003";});
button.addEventListener("click",async()=>{button.disabled=true;try{await api("/v1/line/link",{idToken,employeeId:select.value});msg.textContent="連携申請を受け付けました。管理者の本人確認後に利用できます。";}catch(e){msg.textContent=e.message;button.disabled=false;}});
adminButton.addEventListener("click",async()=>{if(select.value!=="EMP003"){msg.textContent="EMP003を選択してください。";return;}if(!window.confirm("LINEで本人確認を行い、EMP003を株式会社Oneの初回管理者として登録します。続行しますか？"))return;adminButton.disabled=true;try{const result=await api("/v1/line/admin/bootstrap",{idToken});msg.textContent="管理者登録が完了しました。権限："+result.role+"／状態："+result.status;}catch(e){msg.textContent=e.message;adminButton.disabled=false;}});
async function loadPending(){refreshPendingButton.disabled=true;pendingList.textContent="申請を確認しています…";try{const result=await api("/v1/line/admin/pending",{idToken});pendingList.replaceChildren();if(!result.requests.length){pendingList.textContent="承認待ちの申請はありません。";return;}for(const item of result.requests){const card=document.createElement("div");card.style.cssText="border:1px solid #d0d5dd;border-radius:10px;padding:12px;margin-top:10px";const info=document.createElement("p");info.textContent=(item.employeeName||item.employeeId)+"（"+item.employeeId+"）／LINE表示名："+(item.displayName||"未設定")+"／申請："+(item.createdAt||"日時不明");card.appendChild(info);for(const decision of ["approve","reject"]){const action=document.createElement("button");action.textContent=decision==="approve"?"承認する":"却下する";action.style.background=decision==="approve"?"#175cd3":"#b42318";action.addEventListener("click",async()=>{const label=decision==="approve"?"承認":"却下";if(!window.confirm((item.employeeName||item.employeeId)+"さんのLINE連携申請を"+label+"しますか？"))return;action.disabled=true;try{const outcome=await api("/v1/line/admin/review",{idToken,linkId:item.linkId,decision});msg.textContent="申請を"+(outcome.status==="有効"?"承認":"却下")+"しました。";await loadPending();}catch(e){msg.textContent=e.message;action.disabled=false;}});card.appendChild(action);}pendingList.appendChild(card);}}catch(e){pendingList.textContent=e.message;}finally{refreshPendingButton.disabled=false;}}
refreshPendingButton.addEventListener("click",loadPending);
const dailyForm=document.getElementById("daily-report-form"),dailySubmit=document.getElementById("daily-report-submit"),dailyMessage=document.getElementById("daily-report-message");
dailyForm.querySelector('[name="workDate"]').value=new Date().toLocaleDateString("sv-SE");
dailyForm.addEventListener("submit",async(event)=>{event.preventDefault();if(!idToken){dailyMessage.textContent="LINEの本人確認ができていません。画面を再読み込みしてください。";return;}dailySubmit.disabled=true;dailyMessage.textContent="保存しています…";const values=Object.fromEntries(new FormData(dailyForm).entries());try{const result=await api("/v1/daily-report",{idToken,...values});dailyMessage.textContent="日報を保存しました。"+result.employeeName+"さん／"+result.workDate;dailyForm.reset();dailyForm.querySelector('[name="workDate"]').value=new Date().toLocaleDateString("sv-SE");dailyForm.querySelector('[name="breakMinutes"]').value="60";dailyForm.querySelector('[name="workerCount"]').value="1";}catch(e){dailyMessage.textContent=e.message;}finally{dailySubmit.disabled=false;}});
</script></body></html>`;
}

function createServer({token=TOKEN,ownerToken=process.env.JARVIS_OWNER_TOKEN||"",lineBotToken=process.env.JARVIS_LINE_BOT_TOKEN||"",sheetsUrl=SHEETS_URL,sheetsToken=SHEETS_TOKEN,lineLoginChannelId=LINE_LOGIN_CHANNEL_ID,liffId=LIFF_ID,fetchImpl=fetch,jobStore=null,approvalStore=null,videoBatchStore=null,paperTradingStore=null,influenceEventStore=null,worker=null,departmentHandlers=null,departmentContextLoader=null,commandPlanner=null,taskRegistry=null,authorizeTaskRegistry=null,taskRegistryRateLimiter=null,executionKernel=null,taskEventOutbox=null,taskRegistryRevocationStore=null,taskDispatcher=null,schedulingRuntime=null,now=()=>new Date()}={}) {
  const taskRegistryApi=createTaskRegistryApi({registry:taskRegistry,authorize:authorizeTaskRegistry,json,readJson,rateLimiter:taskRegistryRateLimiter||undefined,dispatcher:taskDispatcher});
  let schedulingRuntimeInit=null;
  let activeSseConnections=0;
  const sseConnectionsByAgent=new Map();
  async function ensureSchedulingRuntime(){
    if(!schedulingRuntime||!schedulingRuntime.agent||typeof schedulingRuntime.init!=="function")throw Object.assign(new Error("Scheduling runtime is not configured"),{statusCode:503});
    if(!schedulingRuntimeInit)schedulingRuntimeInit=Promise.resolve().then(()=>schedulingRuntime.init()).catch(error=>{schedulingRuntimeInit=null;throw error;});
    await schedulingRuntimeInit;
  }
  async function callSheets(action, fields={}) {
    if (!sheetsUrl || !sheetsToken) { const e=new Error("Google Sheets integration is not configured"); e.statusCode=503; throw e; }
    const u=new URL(sheetsUrl);
    if (u.protocol!=="https:" || u.hostname!=="script.google.com" || !u.pathname.startsWith("/macros/s/") || !u.pathname.endsWith("/exec")) {
      const e=new Error("Google Sheets endpoint configuration is invalid"); e.statusCode=503; throw e;
    }
    const response=await fetchImpl(sheetsUrl,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({token:sheetsToken,action,...fields}),signal:AbortSignal.timeout(12000)});
    if (!response.ok) { const e=new Error("Google Sheets service request failed"); e.statusCode=502; throw e; }
    const result=await response.json();
    if (!result || result.ok!==true) { const e=new Error("Google Sheets service rejected the request"); e.statusCode=result?.error==="Unauthorized"?502:400; throw e; }
    return result;
  }

  // Resolves to every row of the sheet, header included.
  async function readSheet(sheetName) {
    return {rows:await readAllRows(range=>callSheets("readRows",range),sheetName)};
  }

  // A problem in the invoice or payment sheet must not hide sales and expenses.
  async function readReceivables(sheetNames) {
    if (!sheetNames.includes(INVOICE_SHEET) || !sheetNames.includes(PAYMENT_SHEET)) {
      return {status:"請求・入金シートが見つからないため、未収金集計は未接続です。"};
    }
    try {
      const [invoices,payments]=await Promise.all([readSheet(INVOICE_SHEET),readSheet(PAYMENT_SHEET)]);
      const asOfDate=now().toLocaleDateString("sv-SE",{timeZone:"Asia/Tokyo"});
      return {summary:readReceivablesSheets({invoiceRows:invoices.rows,paymentRows:payments.rows,asOfDate})};
    } catch {
      return {status:"請求・入金シートに読めない行があるか、読み取りに失敗したため、未収金は集計していません。"};
    }
  }

  async function saveDailyReport(res,d,lineUserId,reportId) {
    return json(res,201,await saveReport({input:d,lineUserId,reportId,callSheets,now}));
  }

  let lastPublicSheetsCheck = 0;
  return http.createServer(async(req,res)=>{
    try {
      const url=new URL(req.url,"http://localhost");
      if (url.pathname.startsWith("/v1/reservations/")) {
        if (!isAuthorized(req,ownerToken)) return json(res,ownerToken?401:503,{ok:false,error:ownerToken?"Unauthorized":"Owner authentication is not configured"},ownerToken?{"WWW-Authenticate":"Bearer"}:{});
        if (req.method!=="POST") return json(res,405,{ok:false,error:"Method Not Allowed"},{Allow:"POST"});
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const d=await readJson(req);
        const operation=url.pathname.slice("/v1/reservations/".length);
        try {
          await ensureSchedulingRuntime();
          if(operation==="propose"){
            const result=await schedulingRuntime.agent.propose(d);
            return json(res,201,{ok:true,...result});
          }
          if(operation==="confirm"){
            if(typeof d.id!=="string"||!d.id.trim()||!d.approval||typeof d.approval!=="object"||Array.isArray(d.approval))return json(res,400,{ok:false,error:"A reservation ID and explicit approval are required"});
            const result=await schedulingRuntime.agent.confirmReservation({id:d.id,approval:d.approval});
            return json(res,200,{ok:true,...result});
          }
          if(operation==="reconcile"){
            if(typeof d.id!=="string"||!d.id.trim())return json(res,400,{ok:false,error:"A reservation ID is required"});
            const result=await schedulingRuntime.agent.reconcileReservation({id:d.id});
            return json(res,200,{ok:true,...result});
          }
          return json(res,404,{ok:false,error:"Not Found"});
        } catch(error) {
          const rejected=Number.isInteger(error?.statusCode)&&error.statusCode>=400&&error.statusCode<500;
          return json(res,rejected?error.statusCode:503,{ok:false,error:rejected?"Reservation operation rejected":"Reservation service unavailable"});
        }
      }
      if(req.method==="POST"&&url.pathname.startsWith("/v1/admin/task-registry-agents/")&&url.pathname.endsWith("/revoke")){
        if(!isAuthorized(req,ownerToken))return json(res,ownerToken?401:503,{ok:false,error:ownerToken?"Unauthorized":"Owner authentication is not configured"},ownerToken?{"WWW-Authenticate":"Bearer"}:{});
        if(!taskRegistryRevocationStore)return json(res,503,{ok:false,error:"Shared token revocation is not configured"});
        if(!req.headers["content-type"]?.toLowerCase().startsWith("application/json"))return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const parts=url.pathname.split("/"),agentId=parts[4],body=await readJson(req);
        if(parts.length!==6||!/^[A-Za-z0-9._:-]{1,128}$/.test(agentId))return json(res,400,{ok:false,error:"Invalid Agent ID"});
        if(body.ownerApproval!==true)return json(res,403,{ok:false,error:"Explicit Owner approval is required"});
        try{const result=await taskRegistryRevocationStore.revoke({agentId,revokedBy:"owner-token"});return json(res,result.revoked?201:200,{ok:true,...result});}
        catch{return json(res,503,{ok:false,error:"Agent token revocation failed"});}
      }
      if(req.method==="GET"&&url.pathname==="/v1/admin/worker-scope-grants"){
        if(!isAuthorized(req,ownerToken))return json(res,ownerToken?401:503,{ok:false,error:ownerToken?"Unauthorized":"Owner authentication is not configured"},ownerToken?{"WWW-Authenticate":"Bearer"}:{});
        if(!executionKernel||typeof executionKernel.listWorkerScopeGrants!=="function")return json(res,503,{ok:false,error:"Worker scope grant listing is unavailable"});
        const limit=Number(url.searchParams.get("limit")||200);
        if(!Number.isInteger(limit)||limit<1||limit>500)return json(res,400,{ok:false,error:"Invalid grant list limit"});
        try{
          const rows=await executionKernel.listWorkerScopeGrants({limit});
          const grants=rows.map(row=>({
            grantId:row.grant_id,workerId:row.worker_id,agentId:row.agent_id,departmentId:row.department_id,
            projectId:row.project_id,conversationId:row.conversation_id,grantedBy:row.granted_by,grantedAt:row.granted_at,
            revokedBy:row.revoked_by||null,revokedAt:row.revoked_at||null,grantVersion:Number(row.grant_version||0),
            workerStatus:row.worker_status,currentTaskId:row.current_task_id||null,heartbeatAt:row.heartbeat_at||null,
            leaseExpiresAt:row.lease_expires_at||null
          }));
          return json(res,200,{ok:true,grants});
        }catch{return json(res,503,{ok:false,error:"Worker scope grant listing failed"});}
      }
      if(req.method==="POST"&&url.pathname.startsWith("/v1/admin/workers/")&&url.pathname.endsWith("/scope-grants")){
        if(!isAuthorized(req,ownerToken))return json(res,ownerToken?401:503,{ok:false,error:ownerToken?"Unauthorized":"Owner authentication is not configured"},ownerToken?{"WWW-Authenticate":"Bearer"}:{});
        if(!executionKernel||typeof executionKernel.grantWorkerScope!=="function")return json(res,503,{ok:false,error:"Worker scope grants are unavailable"});
        if(!req.headers["content-type"]?.toLowerCase().startsWith("application/json"))return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const parts=url.pathname.split("/"),workerId=parts[4],body=await readJson(req);
        if(parts.length!==6||!/^[A-Za-z0-9._:-]{1,160}$/.test(workerId))return json(res,400,{ok:false,error:"Invalid Worker ID"});
        if(body.ownerApproval!==true)return json(res,403,{ok:false,error:"Explicit Owner approval is required"});
        try{const result=await executionKernel.grantWorkerScope({workerId,projectId:body.projectId,conversationId:body.conversationId,grantedBy:"owner-token"});return json(res,result.created?201:200,{ok:true,...result});}
        catch{return json(res,400,{ok:false,error:"Worker scope grant rejected"});}
      }
      if(req.method==="POST"&&url.pathname.startsWith("/v1/admin/worker-scope-grants/")&&url.pathname.endsWith("/revoke")){
        if(!isAuthorized(req,ownerToken))return json(res,ownerToken?401:503,{ok:false,error:ownerToken?"Unauthorized":"Owner authentication is not configured"},ownerToken?{"WWW-Authenticate":"Bearer"}:{});
        if(!executionKernel||typeof executionKernel.revokeWorkerScope!=="function")return json(res,503,{ok:false,error:"Worker scope grants are unavailable"});
        if(!req.headers["content-type"]?.toLowerCase().startsWith("application/json"))return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const parts=url.pathname.split("/"),grantId=parts[4],body=await readJson(req);
        if(parts.length!==6||!/^[0-9a-f-]{36}$/i.test(grantId))return json(res,400,{ok:false,error:"Invalid grant ID"});
        if(body.ownerApproval!==true)return json(res,403,{ok:false,error:"Explicit Owner approval is required"});
        try{const result=await executionKernel.revokeWorkerScope({grantId,revokedBy:"owner-token"});return json(res,result.revoked?200:404,{ok:result.revoked,...result});}
        catch{return json(res,400,{ok:false,error:"Worker scope revocation rejected"});}
      }
      if(req.method==="GET"&&url.pathname==="/v1/command-center/events"){
        if(!isAuthorized(req,token))return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if(!taskRegistry||typeof authorizeTaskRegistry!=="function"||!taskRegistryRateLimiter||!taskEventOutbox||!taskRegistryRevocationStore||typeof taskEventOutbox.replay!=="function"||typeof taskEventOutbox.listen!=="function")return json(res,503,{ok:false,error:"Secure event streaming is not configured; use authenticated polling"});
        const registryHeader=req.headers["x-task-registry-authorization"];
        if(typeof registryHeader!=="string"||registryHeader.length>600)return json(res,401,{ok:false,error:"Task Registry credential is required"},{"WWW-Authenticate":"Bearer"});
        const registryReq={...req,headers:{...req.headers,authorization:registryHeader}};
        let principal;
        try{principal=await authorizeTaskRegistry(registryReq,{action:"list"});}catch{return json(res,503,{ok:false,error:"Task Registry authorization unavailable"});}
        if(!principal)return json(res,401,{ok:false,error:"Task Registry unauthorized"},{"WWW-Authenticate":"Bearer"});
        const projectIds=principal.projectIds===undefined?["one-jarvis"]:principal.projectIds;
        const conversationId=principal.conversationId||"agent:"+principal.agentId;
        const projectId=url.searchParams.get("projectId")|| (Array.isArray(projectIds)&&projectIds.length===1?projectIds[0]:"");
        const requestedConversation=url.searchParams.get("conversationId")||conversationId;
        if(typeof principal.agentId!=="string"||!Array.isArray(principal.scopes)||!principal.scopes.includes("tasks:read")||
           !Array.isArray(projectIds)||!projectIds.includes(projectId)||requestedConversation!==conversationId||
           !/^[A-Za-z0-9._:-]{1,128}$/.test(projectId)||!/^[A-Za-z0-9._:-]{1,128}$/.test(conversationId))return json(res,403,{ok:false,error:"Event stream scope is not authorized"});
        const rawCursor=req.headers["last-event-id"]||url.searchParams.get("after")||"0";
        if(typeof rawCursor!=="string"||!/^(0|[1-9][0-9]{0,15})$/.test(rawCursor)||!Number.isSafeInteger(Number(rawCursor)))return json(res,400,{ok:false,error:"Invalid Last-Event-ID cursor"});
        const cursorStart=Number(rawCursor);
        const agentKey=principal.agentId;
        if(activeSseConnections>=3||(sseConnectionsByAgent.get(agentKey)||0)>=1)return json(res,429,{ok:false,error:"Event stream connection limit reached"},{"Retry-After":"15"});
        let quota;
        try{quota=await taskRegistryRateLimiter.consume(principal.agentId,{projectIds:[projectId],conversationId,workerId:principal.workerId||principal.agentId,operation:"telemetry:sse"});}
        catch{return json(res,503,{ok:false,error:"Event stream rate limiter unavailable"});}
        if(!quota||quota.allowed!==true)return json(res,429,{ok:false,error:"Event stream rate limit exceeded"},{"Retry-After":String(Math.max(1,Number(quota?.retryAfter)||60))});
        activeSseConnections++;sseConnectionsByAgent.set(agentKey,(sseConnectionsByAgent.get(agentKey)||0)+1);
        let counted=true,initial;
        try{initial=await taskEventOutbox.replay({projectId,conversationId,afterCursor:cursorStart,limit:100});}
        catch{
          activeSseConnections--;const n=(sseConnectionsByAgent.get(agentKey)||1)-1;if(n>0)sseConnectionsByAgent.set(agentKey,n);else sseConnectionsByAgent.delete(agentKey);
          return json(res,503,{ok:false,error:"Durable event replay unavailable; use authenticated polling"});
        }
        let closeListener;
        let closed=false,wakeResolve=null,wakePending=false,lastHeartbeatAt=Date.now(),cursor=cursorStart,reauthTimer=null,reauthBusy=false;
        // A wake-up can arrive while the loop is replaying or writing rather than
        // waiting. Remember it, or a disconnect/notification is ignored for 5 seconds
        // and the PostgreSQL listener outlives its connection.
        const wake=()=>{wakePending=true;if(wakeResolve){const resolve=wakeResolve;wakeResolve=null;resolve();}};
        const waitForWake=()=>closed||wakePending?Promise.resolve():new Promise(resolve=>{const timer=setTimeout(()=>{wakeResolve=null;resolve();},5000);wakeResolve=()=>{clearTimeout(timer);wakeResolve=null;resolve();};});
        const waitForDrain=()=>new Promise(resolve=>{
          let settled=false;
          const finish=()=>{if(settled)return;settled=true;clearTimeout(timer);res.removeListener("drain",finish);res.removeListener("close",finish);resolve(!closed&&!res.destroyed);};
          const timer=setTimeout(()=>{closed=true;finish();},10000);
          res.once("drain",finish);res.once("close",finish);
        });
        const revalidate=async()=>{
          if(!isAuthorized(req,token))return false;
          let refreshed;
          try{refreshed=await authorizeTaskRegistry(registryReq,{action:"list"});}catch{return false;}
          return !!refreshed&&refreshed.agentId===principal.agentId&&
            (refreshed.conversationId||"agent:"+refreshed.agentId)===conversationId&&
            Array.isArray(refreshed.scopes)&&refreshed.scopes.includes("tasks:read")&&
            (refreshed.projectIds===undefined?["one-jarvis"]:refreshed.projectIds).includes(projectId);
        };
        // Reauthorization runs on its own timer so a quiet stream or a slow
        // notification loop cannot postpone the 15-second credential check.
        reauthTimer=setInterval(async()=>{
          if(closed||reauthBusy)return;
          reauthBusy=true;
          try{if(!(await revalidate())){closed=true;wake();}}
          finally{reauthBusy=false;}
        },15000);
        reauthTimer.unref?.();
        try{
          closeListener=await taskEventOutbox.listen(wake);
          res.writeHead(200,{"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-store, no-transform","Connection":"keep-alive","X-Accel-Buffering":"no","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"});
          res.write("retry: 5000\n: connected\n\n");
          res.on("close",()=>{closed=true;wake();});
          const send=async(event)=>{
            if(event.cursor<=cursor)return true;
            const p=event.payload||{};
            const safePayload={};
            for(const key of ["status","state","ownerAgent","departmentId","leaseOwner","projectId","ownerConversation","fromAgentId","toAgentId","fromDepartmentId","toDepartmentId","workerId","handoffAt"])if(typeof p[key]==="string"||typeof p[key]==="number")safePayload[key]=String(p[key]).slice(0,240);
            const frame="id: "+event.cursor+"\nevent: task\ndata: "+JSON.stringify({eventId:event.eventId,taskId:event.taskId,version:event.version,eventType:event.eventType,createdAt:event.createdAt,payload:safePayload})+"\n\n";
            if(!res.write(frame)&&!(await waitForDrain()))return false;
            cursor=event.cursor;return true;
          };
          const streamBatch=async(batch)=>{
            for(const event of batch)if(!(await send(event)))return false;
            return true;
          };
          if(!(await revalidate()))closed=true;
          else{if(!(await streamBatch(initial)))closed=true;}
          while(!closed&&!res.destroyed){
            if(Date.now()-lastHeartbeatAt>=15000){if(!res.write(": heartbeat\n\n")&&!(await waitForDrain())){closed=true;break;}lastHeartbeatAt=Date.now();}
            let batch;
            wakePending=false;
            try{batch=await taskEventOutbox.replay({projectId,conversationId,afterCursor:cursor,limit:100});}
            catch{closed=true;break;}
            if(batch.length){if(!(await streamBatch(batch))){closed=true;break;}continue;}
            await waitForWake();
          }
        }catch(error){if(!res.headersSent)return json(res,503,{ok:false,error:"Secure event stream unavailable; use authenticated polling"});closed=true;}
        finally{
          closed=true;wake();
          if(reauthTimer)clearInterval(reauthTimer);
          if(closeListener)await closeListener().catch(()=>{});
          if(counted){
            counted=false;activeSseConnections--;
            const remaining=(sseConnectionsByAgent.get(agentKey)||1)-1;
            if(remaining>0)sseConnectionsByAgent.set(agentKey,remaining);else sseConnectionsByAgent.delete(agentKey);
          }
          if(!res.destroyed)res.end();
        }
        return;
      }
      if(req.method==="GET"&&url.pathname==="/v1/command-center/telemetry"){
        if(!isAuthorized(req,token))return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if(!taskRegistry||typeof authorizeTaskRegistry!=="function"||!taskRegistryRateLimiter||!executionKernel)return json(res,503,{ok:false,error:"Scoped PostgreSQL telemetry is not configured"});
        const registryHeader=req.headers["x-task-registry-authorization"];
        if(typeof registryHeader!=="string"||registryHeader.length>600)return json(res,401,{ok:false,error:"Task Registry credential is required"},{"WWW-Authenticate":"Bearer"});
        const registryReq={...req,headers:{...req.headers,authorization:registryHeader}};
        let principal;
        try{principal=await authorizeTaskRegistry(registryReq,{action:"list"});}catch{return json(res,503,{ok:false,error:"Task Registry authorization unavailable"});}
        if(!principal)return json(res,401,{ok:false,error:"Task Registry unauthorized"},{"WWW-Authenticate":"Bearer"});
        if(typeof principal.agentId!=="string"||!/^[A-Za-z0-9._:-]{1,128}$/.test(principal.agentId))return json(res,403,{ok:false,error:"Invalid Task Registry identity"});
        if(!Array.isArray(principal.scopes)||!principal.scopes.includes("tasks:read"))return json(res,403,{ok:false,error:"Task Registry read scope required"});
        const projectIds=principal.projectIds===undefined?["one-jarvis"]:principal.projectIds;
        if(!Array.isArray(projectIds)||projectIds.length<1||projectIds.length>50||projectIds.some(x=>typeof x!=="string"||!/^[A-Za-z0-9._:-]{1,128}$/.test(x))||new Set(projectIds).size!==projectIds.length)return json(res,403,{ok:false,error:"Invalid project scope"});
        const conversationId=principal.conversationId||"agent:"+principal.agentId;
        const tasks=[];
        for(const projectId of projectIds){
          let quota;
          try{quota=await taskRegistryRateLimiter.consume(principal.agentId,{projectIds:[projectId],conversationId,workerId:principal.workerId||principal.agentId,operation:"telemetry:list"});}catch{return json(res,503,{ok:false,error:"Shared telemetry rate limiter unavailable"});}
          if(!quota||quota.allowed!==true)return json(res,429,{ok:false,error:"Telemetry rate limit exceeded"},{"Retry-After":String(Math.max(1,Number(quota?.retryAfter)||60))});
          const page=await taskRegistry.listTasks({limit:200,offset:0,projectId,ownerAgent:principal.agentId,ownerConversation:conversationId});
          if(Array.isArray(page))tasks.push(...page);else if(Array.isArray(page?.tasks))tasks.push(...page.tasks);
        }
        const scopedTaskIds=[...new Set(tasks.map(row=>row.task?.taskId).filter(x=>typeof x==="string"&&x.length<=200))].slice(0,200);
        let eventRows=[];
        if(typeof taskRegistry.listTaskEvents==="function"&&scopedTaskIds.length){
          try{eventRows=await taskRegistry.listTaskEvents({taskIds:scopedTaskIds,limit:1000});}catch{return json(res,503,{ok:false,error:"Scoped Task event history unavailable"});}
        }
        const events=eventRows.slice(0,1000).map(row=>({eventId:Number(row.eventId),taskId:row.taskId,version:Number(row.version),eventType:String(row.eventType||"unknown").slice(0,100),createdAt:row.createdAt||null,status:typeof row.payload?.status==="string"?row.payload.status:null,agentId:typeof row.payload?.ownerAgent==="string"?row.payload.ownerAgent:null,workerId:typeof row.payload?.leaseOwner==="string"?row.payload.leaseOwner:null,departmentId:typeof row.payload?.departmentId==="string"?row.payload.departmentId:null}));
        const handoffs=eventRows.filter(row=>["agent_handoff","department_handoff","task_handoff"].includes(row.eventType)&&typeof row.payload?.fromAgentId==="string"&&typeof row.payload?.toAgentId==="string").map(row=>({eventId:Number(row.eventId),taskId:row.taskId,fromAgentId:row.payload.fromAgentId.slice(0,128),toAgentId:row.payload.toAgentId.slice(0,128),fromDepartmentId:typeof row.payload.fromDepartmentId==="string"?row.payload.fromDepartmentId.slice(0,128):null,toDepartmentId:typeof row.payload.toDepartmentId==="string"?row.payload.toDepartmentId.slice(0,128):null,createdAt:row.createdAt||null}));
        if(typeof executionKernel.listWorkersForScope!=="function")return json(res,503,{ok:false,error:"Scoped Worker Registry listing is unavailable"});
        let scopedWorkers=[];
        try{for(const projectId of projectIds)scopedWorkers.push(...await executionKernel.listWorkersForScope({projectId,conversationId}));}catch{return json(res,503,{ok:false,error:"Scoped Worker Registry query failed"});}
        const uniqueWorkers=[...new Map(scopedWorkers.map(worker=>[worker.worker_id,worker])).values()];
        const workers=uniqueWorkers.slice(0,500).map(worker=>({workerId:worker.worker_id,agentId:worker.agent_id,departmentId:worker.department_id,status:worker.status||"unknown",currentTaskId:worker.current_task_id||null,heartbeatAt:worker.heartbeat_at||null,leaseExpiresAt:worker.lease_expires_at||null,fencingToken:worker.fencing_token===null?null:Number(worker.fencing_token),version:Number(worker.version||0),scopeGrantId:worker.grant_id,scopeGrantedAt:worker.grant_created_at||null}));
        const safeTasks=tasks.slice(0,500).map(row=>{
          const task=row.task||{};
          return {version:Number(row.version||0),task:{
            taskId:task.taskId||null,projectId:task.projectId||null,title:typeof task.title==="string"?task.title.slice(0,240):"",
            departmentId:task.departmentId||null,status:task.status||null,state:task.state||null,priority:task.priority||null,
            ownerAgent:task.ownerAgent||null,ownerConversation:task.ownerConversation||null,leaseOwner:task.leaseOwner||null,
            leaseExpiresAt:task.leaseExpiresAt||null,fencingToken:Number.isSafeInteger(task.fencingToken)?task.fencingToken:null,
            createdAt:task.createdAt||null,updatedAt:task.updatedAt||null,startedAt:task.startedAt||null,completedAt:task.completedAt||null,
            blockerIds:Array.isArray(task.blockerIds)?task.blockerIds.slice(0,20):[],nextAction:typeof task.nextAction==="string"?task.nextAction.slice(0,240):null,
            outcomeUnknownReason:typeof task.outcomeUnknownReason==="string"?task.outcomeUnknownReason.slice(0,240):null
          }};
        });
        return json(res,200,{ok:true,scope:{agentId:principal.agentId,conversationId,projectIds},tasks:safeTasks,workers,events,handoffs,workerCoverage:"active Worker Scope Grants for the first authorized Project and Conversation",eventCoverage:typeof taskRegistry.listTaskEvents==="function"?"persisted events for scoped Tasks":"event history unavailable",generatedAt:now().toISOString()});
      }
      if (await taskRegistryApi(req,res,url)) return;
      if (req.method==="GET" && (url.pathname==="/" || url.pathname==="/command-center-ui")) {
        res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Content-Security-Policy":"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'","X-Frame-Options":"DENY"});
        return res.end(commandCenterDashboardPage());
      }
      if (req.method==="GET" && url.pathname==="/legacy") {
        res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Content-Security-Policy":"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'","X-Frame-Options":"DENY"});
        return res.end(dashboardPage());
      }
      if (req.method==="GET" && url.pathname==="/health") return json(res,200,{ok:true,service:"ONE JARVIS",status:"running"});
      if (req.method==="GET" && url.pathname==="/health/sheets/metadata") {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        const now=Date.now();
        if (now-lastPublicSheetsCheck<30000) return json(res,429,{ok:false,error:"check rate limited"});
        lastPublicSheetsCheck=now;
        try {
          const listed=await callSheets("listSheets");
          if (!Array.isArray(listed.sheets)) return json(res,502,{ok:false,error:"invalid sheet list"});
          const dailyName=listed.sheets.find(name=>name==="日報");
          const numberedDailyName=listed.sheets.find(name=>name==="03 日報");
          const employeeName=listed.sheets.find(name=>name==="01 従業員");
          const lineLinkName=listed.sheets.find(name=>name==="13 LINE連携");
          let dailyReportHeaders=null;
          let numberedDailyReportHeaders=null;
          let employeeHeaders=null;
          let lineLinkHeaders=null;
          if (dailyName) {
            const read=await callSheets("readRows",{sheetName:dailyName,startRow:1,numRows:1});
            dailyReportHeaders=Array.isArray(read.rows)&&Array.isArray(read.rows[0])?read.rows[0]:[];
          }
          if (numberedDailyName) {
            const read=await callSheets("readRows",{sheetName:numberedDailyName,startRow:1,numRows:1});
            numberedDailyReportHeaders=Array.isArray(read.rows)&&Array.isArray(read.rows[0])?read.rows[0]:[];
          }
          if (employeeName) {
            const read=await callSheets("readRows",{sheetName:employeeName,startRow:1,numRows:1});
            employeeHeaders=Array.isArray(read.rows)&&Array.isArray(read.rows[0])?read.rows[0]:[];
          }
          if (lineLinkName) {
            const read=await callSheets("readRows",{sheetName:lineLinkName,startRow:1,numRows:1});
            lineLinkHeaders=Array.isArray(read.rows)&&Array.isArray(read.rows[0])?read.rows[0]:[];
          }
          return json(res,200,{ok:true,sheets:listed.sheets,dailyReportSheetFound:Boolean(dailyName),dailyReportHeaders,numberedDailyReportSheetFound:Boolean(numberedDailyName),numberedDailyReportHeaders,employeeSheetFound:Boolean(employeeName),employeeHeaders,lineLinkSheetFound:Boolean(lineLinkName),lineLinkHeaders});
        } catch {
          return json(res,503,{ok:false,error:"metadata check failed"});
        }
      }
      if (req.method==="GET" && url.pathname==="/health/sheets/record-counts") {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        const now=Date.now();
        if (now-lastPublicSheetsCheck<30000) return json(res,429,{ok:false,error:"check rate limited"});
        lastPublicSheetsCheck=now;
        try {
          const listed=await callSheets("listSheets");
          const targets=[
            {key:"employee",name:"01 従業員"},
            {key:"dailyReport",name:"03 日報"}
          ];
          const counts={};
          for (const target of targets) {
            const sheetName=Array.isArray(listed.sheets)?listed.sheets.find(name=>name===target.name):null;
            if (!sheetName) {
              counts[target.key]={sheetFound:false};
              continue;
            }
            const read=await callSheets("readRows",{sheetName,startRow:2,numRows:100});
            const rows=Array.isArray(read.rows)?read.rows:[];
            const populated=rows.filter(row=>Array.isArray(row)&&row.some(value=>value!==null&&value!==undefined&&String(value).trim()!==""));
            counts[target.key]={sheetFound:true,sampledRows:rows.length,populatedRows:populated.length,sampleLimit:100,limitedToFirst100:true};
          }
          return json(res,200,{ok:true,...counts});
        } catch {
          return json(res,503,{ok:false,error:"record count check failed"});
        }
      }
      if (req.method==="GET" && url.pathname==="/health/sheets/link-status") {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        const now=Date.now();
        if (now-lastPublicSheetsCheck<30000) return json(res,429,{ok:false,error:"check rate limited"});
        lastPublicSheetsCheck=now;
        try {
          const listed=await callSheets("listSheets");
          const sheetName=Array.isArray(listed.sheets)?listed.sheets.find(name=>name==="13 LINE連携"):null;
          if (!sheetName) return json(res,200,{ok:true,sheetFound:false});
          const read=await callSheets("readRows",{sheetName,startRow:2,numRows:100});
          const rows=Array.isArray(read.rows)?read.rows:[];
          const nonEmpty=value=>value!==null&&value!==undefined&&String(value).trim()!=="";
          const withLineUserId=rows.filter(row=>Array.isArray(row)&&nonEmpty(row[1]));
          const withEmployeeId=rows.filter(row=>Array.isArray(row)&&nonEmpty(row[3]));
          const linked=rows.filter(row=>Array.isArray(row)&&nonEmpty(row[1])&&nonEmpty(row[3]));
          return json(res,200,{ok:true,sheetFound:true,sampleLimit:100,sampledRows:rows.length,rowsWithLineUserId:withLineUserId.length,rowsWithEmployeeId:withEmployeeId.length,linkedRows:linked.length,missingEmployeeId:withLineUserId.length-linked.length,limitedToFirst100:true});
        } catch {
          return json(res,503,{ok:false,error:"link status check failed"});
        }
      }
      if (req.method==="GET" && url.pathname==="/health/sheets") {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        const now=Date.now();
        if (now-lastPublicSheetsCheck<30000) return json(res,429,{ok:false,googleSheets:"check rate limited"});
        lastPublicSheetsCheck=now;
        try {
          const listed=await callSheets("listSheets");
          if (!Array.isArray(listed.sheets) || listed.sheets.length===0) {
            return json(res,200,{ok:true,googleSheets:"connected",sheetCount:0,readTest:"no sheets found"});
          }
          const targetSheet=listed.sheets[0];
          const read=await callSheets("readRows",{sheetName:targetSheet,startRow:1,numRows:1});
          const firstRow=Array.isArray(read.rows)&&Array.isArray(read.rows[0])?read.rows[0]:[];
          return json(res,200,{ok:true,googleSheets:"connected",sheetCount:listed.sheets.length,readTest:"success",rowsRead:Array.isArray(read.rows)?read.rows.length:0,columnsRead:firstRow.length});
        } catch {
          return json(res,503,{ok:false,googleSheets:"not connected",readTest:"failed"});
        }
      }
      if (req.method==="GET" && url.pathname==="/line-link") {
        return res.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Content-Security-Policy":"default-src 'self'; script-src 'self' https://static.line-scdn.net 'unsafe-inline'; connect-src 'self' https://api.line.me; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'self' https://liff.line.me"}).end(lineLinkPage(liffId));
      }
      if (req.method==="POST" && (url.pathname==="/v1/line/employees" || url.pathname==="/v1/line/link")) {
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        if (!lineLoginChannelId) return json(res,503,{ok:false,error:"LINE Login channel is not configured"});
        const d=await readJson(req);
        const identity=await verifyLineIdToken(d.idToken,lineLoginChannelId,fetchImpl);
        if (url.pathname==="/v1/line/employees") {
          const listed=await callSheets("listSheets");
          if (!Array.isArray(listed.sheets)||!listed.sheets.includes("01 従業員")) return json(res,503,{ok:false,error:"Employee sheet is unavailable"});
          const result=await readSheet("01 従業員");
          const employees=(Array.isArray(result.rows)?result.rows.slice(1):[])
            .filter(row=>Array.isArray(row)&&String(row[0]||"").trim()&&String(row[1]||"").trim()&&String(row[9]||"有効").trim()!=="無効")
            .map(row=>({employeeId:String(row[0]).trim(),name:String(row[1]).trim()}));
          return json(res,200,{ok:true,employees});
        }
        const employeeId=typeof d.employeeId==="string"?d.employeeId.trim():"";
        if (!employeeId || employeeId.length>20) return json(res,400,{ok:false,error:"Invalid employee ID"});
        const listed=await callSheets("listSheets");
        if (!Array.isArray(listed.sheets)||!listed.sheets.includes("01 従業員")||!listed.sheets.includes("13 LINE連携")) return json(res,503,{ok:false,error:"Required sheets are unavailable"});
        const employees=await readSheet("01 従業員");
        const employeeRows=Array.isArray(employees.rows)?employees.rows:[];
        const employee=employeeRows.slice(1).find(row=>Array.isArray(row)&&String(row[0]||"").trim()===employeeId);
        if (!employee) return json(res,404,{ok:false,error:"Employee ID not found"});
        const links=await readSheet("13 LINE連携");
        const linkRows=Array.isArray(links.rows)?links.rows:[];
        const byLine=linkRows.slice(1).find(row=>Array.isArray(row)&&String(row[1]||"").trim()===identity.lineUserId);
        if (byLine) {
          if (String(byLine[3]||"").trim()===employeeId) return json(res,200,{ok:true,submitted:true,alreadySubmitted:true,status:String(byLine[7]||"確認待ち")});
          return json(res,409,{ok:false,error:"このLINEアカウントは別の従業員に登録済みです"});
        }
        const byEmployee=linkRows.slice(1).find(row=>Array.isArray(row)&&String(row[3]||"").trim()===employeeId);
        if (byEmployee) return json(res,409,{ok:false,error:"この従業員はすでに別のLINEアカウントで申請または登録されています。管理者に確認してください"});
        const row=["PENDING-"+crypto.randomUUID(),identity.lineUserId,identity.displayName,employeeId,String(employee[1]||"").trim(),"","一般","確認待ち",new Date().toISOString(),new Date().toISOString()];
        const appended=await callSheets("appendRows",{sheetName:"13 LINE連携",rows:[row]});
        return json(res,201,{ok:true,submitted:true,alreadySubmitted:false,status:"確認待ち",appended:appended.appended||1});
      }
      // 日報保存: LINE本人確認に加え、13 LINE連携で有効な本人の従業員IDを照合する。
      if (req.method==="POST" && url.pathname==="/v1/daily-report") {
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        if (!lineLoginChannelId) return json(res,503,{ok:false,error:"LINE Login channel is not configured"});
        const d=await readJson(req);
        const identity=await verifyLineIdToken(d.idToken,lineLoginChannelId,fetchImpl);
        return await saveDailyReport(res,d,identity.lineUserId,"DR-"+crypto.randomUUID());
      }
      // LINE Botからの日報保存: BotはLINE署名を検証済みのユーザーIDを、専用トークンで送る。
      if (req.method==="POST" && url.pathname==="/v1/line-bot/daily-report") {
        if (!isAuthorized(req,lineBotToken)) return json(res,lineBotToken?401:503,{ok:false,error:lineBotToken?"Unauthorized":"LINE Bot integration is not configured"});
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const d=await readJson(req);
        if (!/^U[0-9a-f]{32}$/i.test(d.lineUserId||"")||!/^DR-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(d.reportId||"")) return json(res,400,{ok:false,error:"Invalid LINE Bot request"});
        return await saveDailyReport(res,d,d.lineUserId,d.reportId);
      }
      // LINE Botからの日報の一覧・訂正・取消: 管理者は全員分、ほかの従業員は本人の日報だけが対象。
      if (req.method==="POST" && (url.pathname==="/v1/line-bot/daily-reports" || url.pathname==="/v1/line-bot/daily-reports/change")) {
        if (!isAuthorized(req,lineBotToken)) return json(res,lineBotToken?401:503,{ok:false,error:lineBotToken?"Unauthorized":"LINE Bot integration is not configured"});
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const input=await readJson(req);
        return json(res,200,await (url.pathname.endsWith("/change")?changeReport:listReports)({input,callSheets}));
      }
      // LINE Botからの経費・売上: 管理者は直接保存・承認、ほかの従業員は経費の申請だけができる。
      if (req.method==="POST" && ["/v1/line-bot/check","/v1/line-bot/finance","/v1/line-bot/finance/list","/v1/line-bot/expense-requests","/v1/line-bot/expense-requests/review","/v1/line-bot/monthly-summary","/v1/line-bot/attendance","/v1/line-bot/missing-reports","/v1/line-bot/site-profit","/v1/line-bot/invoices","/v1/line-bot/invoices/unpaid","/v1/line-bot/payments","/v1/line-bot/budgets","/v1/line-bot/budgets/list","/v1/line-bot/tax/settings","/v1/line-bot/tax/deadlines","/v1/line-bot/tax/consumption"].includes(url.pathname)) {
        if (!isAuthorized(req,lineBotToken)) return json(res,lineBotToken?401:503,{ok:false,error:lineBotToken?"Unauthorized":"LINE Bot integration is not configured"});
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const input=await readJson(req);
        if (url.pathname==="/v1/line-bot/finance") return json(res,201,await saveLineFinanceEntry({input,callSheets,now}));
        if (url.pathname==="/v1/line-bot/finance/list") return json(res,200,await listFinance({input,callSheets}));
        if (url.pathname==="/v1/line-bot/attendance") return json(res,200,await readMonthlyAttendance({input,callSheets}));
        if (url.pathname==="/v1/line-bot/invoices") return json(res,201,await saveInvoice({input,callSheets}));
        if (url.pathname==="/v1/line-bot/invoices/unpaid") return json(res,200,await listUnpaidInvoices({input,callSheets,now}));
        if (url.pathname==="/v1/line-bot/payments") return json(res,201,await savePayment({input,callSheets}));
        if (url.pathname==="/v1/line-bot/check") return json(res,200,await checkConnection({input,callSheets}));
        if (url.pathname==="/v1/line-bot/tax/settings") return json(res,201,await saveTaxSettings({input,callSheets,now}));
        if (url.pathname==="/v1/line-bot/tax/deadlines") return json(res,200,await readDeadlines({input,callSheets,now}));
        if (url.pathname==="/v1/line-bot/tax/consumption") return json(res,200,await estimateConsumptionTax({input,callSheets,now}));
        if (url.pathname==="/v1/line-bot/budgets") return json(res,201,await saveBudget({input,callSheets,now}));
        if (url.pathname==="/v1/line-bot/budgets/list") return json(res,200,await listBudgets({input,callSheets}));
        if (url.pathname==="/v1/line-bot/site-profit") return json(res,200,await readSiteProfit({input,callSheets}));
        if (url.pathname==="/v1/line-bot/missing-reports") return json(res,200,await listMissingReports({input,callSheets}));
        if (url.pathname==="/v1/line-bot/monthly-summary") return json(res,200,await summarizeMonth({input,callSheets}));
        return json(res,200,await (url.pathname.endsWith("/review")?reviewLineExpenseRequest:listLineExpenseRequests)({input,callSheets}));
      }
      // 初回管理者登録: LINE公式IDトークンで本人確認し、EMP003の本人の申請だけを対象にする。
      if (req.method==="POST" && url.pathname==="/v1/line/admin/bootstrap") {
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        if (!lineLoginChannelId) return json(res,503,{ok:false,error:"LINE Login channel is not configured"});
        const d=await readJson(req);
        const identity=await verifyLineIdToken(d.idToken,lineLoginChannelId,fetchImpl);
        const result=await callSheets("bootstrapAdmin",{lineUserId:identity.lineUserId,employeeId:"EMP003"});
        return json(res,200,{ok:true,status:result.status,role:result.role});
      }
      // 管理者本人をLINE IDトークンで検証し、13 LINE連携の承認待ち一覧だけを返す。
      if (req.method==="POST" && url.pathname==="/v1/line/admin/pending") {
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        if (!lineLoginChannelId) return json(res,503,{ok:false,error:"LINE Login channel is not configured"});
        const d=await readJson(req);
        const identity=await verifyLineIdToken(d.idToken,lineLoginChannelId,fetchImpl);
        const listed=await callSheets("listSheets");
        if (!Array.isArray(listed.sheets)||!listed.sheets.includes("13 LINE連携")) return json(res,503,{ok:false,error:"LINE link sheet is unavailable"});
        const read=await readSheet("13 LINE連携");
        const rows=Array.isArray(read.rows)?read.rows:[];
        const isAdmin=rows.slice(1).some(row=>Array.isArray(row)&&String(row[1]||"").trim()===identity.lineUserId&&String(row[6]||"").trim()==="管理者"&&String(row[7]||"").trim()==="有効");
        if (!isAdmin) return json(res,403,{ok:false,error:"管理者権限が必要です"});
        const requests=rows.slice(1).filter(row=>Array.isArray(row)&&String(row[7]||"").trim()==="確認待ち"&&String(row[0]||"").trim()).map(row=>({linkId:String(row[0]).trim(),displayName:String(row[2]||"").trim(),employeeId:String(row[3]||"").trim(),employeeName:String(row[4]||"").trim(),createdAt:String(row[8]||"").trim()}));
        return json(res,200,{ok:true,requests});
      }
      // 審査: 管理者のLINE公式IDトークンを検証し、検証済みsubだけをApps Scriptへ渡す。
      if (req.method==="POST" && url.pathname==="/v1/line/admin/review") {
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        if (!lineLoginChannelId) return json(res,503,{ok:false,error:"LINE Login channel is not configured"});
        const d=await readJson(req);
        const identity=await verifyLineIdToken(d.idToken,lineLoginChannelId,fetchImpl);
        const linkId=typeof d.linkId==="string"?d.linkId.trim():"";
        const decision=typeof d.decision==="string"?d.decision.trim():"";
        if (!linkId || linkId.length>100 || !["approve","reject"].includes(decision)) return json(res,400,{ok:false,error:"Invalid review request"});
        const result=await callSheets("reviewLineLink",{adminLineUserId:identity.lineUserId,linkId,decision});
        return json(res,200,{ok:true,linkId:result.linkId,status:result.status});
      }
      // Labour cost can reveal a person's pay, so the general API token is not enough.
      if (url.pathname==="/v1/company/monthly" || url.pathname==="/v1/company/monthly/file") {
        if (req.method!=="GET") return json(res,405,{ok:false,error:"Method Not Allowed"},{Allow:"GET"});
        if (!isAuthorized(req,ownerToken)) return json(res,ownerToken?401:503,{ok:false,error:ownerToken?"Owner authentication required":"Owner authentication is not configured"},ownerToken?{"WWW-Authenticate":"Bearer"}:{});
        try {
          const period={month:url.searchParams.get("month"),to:url.searchParams.get("to")};
          if (url.pathname==="/v1/company/monthly") return json(res,200,await readMonthlyReview({...period,callSheets,now}));
          const file=await readMonthlyFile({type:url.searchParams.get("type"),...period,callSheets,now});
          res.writeHead(200,{"Content-Type":"text/csv; charset=utf-8","Content-Disposition":`attachment; filename="${file.name}"`,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff"});
          return res.end(file.csv);
        }
        catch(error) { return json(res,error.statusCode||503,{ok:false,error:error.statusCode?error.message:"Company data is temporarily unavailable"}); }
      }
      const ownerApprovalRoute=url.pathname==="/v1/approvals" || /^\/v1\/approvals\/[0-9a-f-]{36}\/decision$/.test(url.pathname);
      const ownerContentApprovalRoute =
        (req.method==="GET" && url.pathname==="/v1/content/approvals") ||
        (req.method==="POST" && url.pathname.startsWith("/v1/content/videos/") && (url.pathname.endsWith("/review") || url.pathname.endsWith("/action-approval")));
      const ownerSheetRoute=url.pathname==="/v1/sheets/read" || url.pathname==="/v1/sheets/append";
      const isOwner=isAuthorized(req,ownerToken);
      const departmentRoute=/^\/v1\/departments\/([a-z]+)\/tasks$/.exec(url.pathname);
      // Company data needs the owner token, wherever it is read or asked about.
      const ownerDataRoute=ownerSheetRoute || url.pathname.startsWith("/v1/company/") || Boolean(departmentRoute&&SUPPORTED_CONTEXT_DEPARTMENTS.has(departmentRoute[1]));
      if (ownerDataRoute && !isOwner) {
        if (isAuthorized(req,token)) return json(res,403,{ok:false,error:"Owner authentication required"});
        return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
      }
      const commandRoute=["/v1/command-center","/v1/command-center/dispatch","/v1/command-center/plan"].includes(url.pathname);
      const jobRoute=url.pathname.startsWith("/v1/jobs") || Boolean(departmentRoute) || commandRoute;
      if (!ownerApprovalRoute && !ownerContentApprovalRoute && !ownerDataRoute && !(jobRoute&&isOwner) && !isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
      if (req.method==="POST" && url.pathname==="/v1/company/ask") {
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        if (!jobStore) return json(res,503,{ok:false,error:"Persistent job storage is not configured"});
        const d=await readJson(req);
        if (typeof d.request!=="string" || !d.request.trim() || d.request.length>4000 ||
            (d.idempotencyKey!==undefined && (typeof d.idempotencyKey!=="string" || d.idempotencyKey.length>128))) {
          return json(res,400,{ok:false,error:"Invalid company question"});
        }
        const listed=await callSheets("listSheets");
        if (!Array.isArray(listed.sheets) || !listed.sheets.includes(DAILY_REPORT_SHEET)) return json(res,503,{ok:false,error:"Daily report sheet is not available"});
        const daily=await readSheet(DAILY_REPORT_SHEET);
        const reports=readDailyReports(daily.rows);
        const companyContext={dailyReportAnalytics:buildDailyReportAnalytics(reports,{skippedRows:countUnreadableReports(daily.rows)}),source:"Google Sheets / 03 日報"};
        if (listed.sheets.includes(SALES_SHEET) && listed.sheets.includes(EXPENSE_SHEET)) {
          const [sales,expenses]=await Promise.all([
            readSheet(SALES_SHEET),
            readSheet(EXPENSE_SHEET)
          ]);
          companyContext.financialSummary=readFinancialSheets({salesRows:sales.rows,expenseRows:expenses.rows});
          const receivables=await readReceivables(listed.sheets);
          if (receivables.summary) companyContext.receivablesSummary=receivables.summary;
          else companyContext.receivablesStatus=receivables.status;
        } else {
          companyContext.financialDataStatus="売上・経費シートが見つからないため、財務数値は回答対象外です。";
        }
        const created=await createJob(jobStore,{type:"assistant.company_question",payload:{request:d.request.trim(),companyContext},idempotencyKey:d.idempotencyKey||""},isOwner);
        return json(res,created.created?201:200,{ok:true,created:created.created,job:created.job});
      }
      if (url.pathname==="/v1/company/overview" || url.pathname==="/v1/company/daily-reports" || url.pathname==="/v1/company/employees" || url.pathname==="/v1/company/analytics" || url.pathname==="/v1/company/financials") {
        if (req.method!=="GET") return json(res,405,{ok:false,error:"Method Not Allowed"},{Allow:"GET"});
        try {
          const listed=await callSheets("listSheets");
          if (!Array.isArray(listed.sheets)) return json(res,502,{ok:false,error:"Invalid sheet list"});
          if (url.pathname==="/v1/company/employees") {
            if (!listed.sheets.includes(EMPLOYEE_SHEET)) return json(res,404,{ok:false,error:"Employee sheet not found"});
            const read=await readSheet(EMPLOYEE_SHEET);
            return json(res,200,{ok:true,employees:readEmployees(read.rows)});
          }
          if (url.pathname==="/v1/company/financials") {
            if (!listed.sheets.includes(SALES_SHEET) || !listed.sheets.includes(EXPENSE_SHEET)) return json(res,404,{ok:false,error:"売上・経費シートが見つかりません",availableSheets:listed.sheets});
            const [sales,expenses]=await Promise.all([
              readSheet(SALES_SHEET),
              readSheet(EXPENSE_SHEET)
            ]);
            const financials=readFinancialSheets({salesRows:sales.rows,expenseRows:expenses.rows,includeSiteNames:true});
            const receivables=await readReceivables(listed.sheets);
            if (receivables.summary) financials.receivables=receivables.summary;
            else financials.receivablesStatus=receivables.status;
            return json(res,200,{ok:true,financials});
          }
          if (!listed.sheets.includes(DAILY_REPORT_SHEET)) return json(res,404,{ok:false,error:"Daily report sheet not found"});
          const daily=await readSheet(DAILY_REPORT_SHEET);
          const reports=readDailyReports(daily.rows);
          if (url.pathname==="/v1/company/analytics") return json(res,200,{ok:true,analytics:buildDailyReportAnalytics(reports,{skippedRows:countUnreadableReports(daily.rows)})});
          if (url.pathname==="/v1/company/daily-reports") {
            const rawLimit=url.searchParams.get("limit");
            const limit=rawLimit===null?20:Number(rawLimit);
            const from=url.searchParams.get("from")||undefined;
            const to=url.searchParams.get("to")||undefined;
            const filtered=filterDailyReports(reports,{from,to,limit});
            return json(res,200,{ok:true,reports:filtered,returned:filtered.length});
          }
          if (!listed.sheets.includes(EMPLOYEE_SHEET)) return json(res,404,{ok:false,error:"Employee sheet not found"});
          const employees=await readSheet(EMPLOYEE_SHEET);
          return json(res,200,{ok:true,...buildCompanyOverview({employeeRows:employees.rows,dailyReportRows:daily.rows})});
        } catch(error) {
          if (error.code==="INVALID_QUERY") return json(res,400,{ok:false,error:error.message});
          if (error.code==="SHEET_SCHEMA_MISMATCH" || error.code==="SHEET_DATA_UNAVAILABLE") return json(res,503,{ok:false,error:"Company sheet schema or data is not ready"});
          if (error.code==="SHEET_TOO_LARGE") return json(res,503,{ok:false,error:"行数が多いため全件を集計できません。Apps Scriptを最新版に更新してください。"});
          return json(res,503,{ok:false,error:"Company data is temporarily unavailable"});
        }
      }
      const departmentTaskMatch=departmentRoute;
      if ((departmentTaskMatch && req.method==="POST") || (url.pathname==="/v1/content/tasks" && req.method==="POST")) {
        if (!isOwner && !isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if (!jobStore) return json(res,503,{ok:false,error:"Persistent job storage is not configured"});
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const d=await readJson(req), departmentId=url.pathname==="/v1/content/tasks"?"content":departmentTaskMatch[1];
        if (!DEPARTMENTS.some(item=>item.id===departmentId) || typeof d.request!=="string" || !d.request.trim() || d.request.length>4000 || (d.idempotencyKey!==undefined && (typeof d.idempotencyKey!=="string" || d.idempotencyKey.length>128))) return json(res,400,{ok:false,error:"Invalid department task"});
        let companyContext=null;
        if (departmentId==="construction" && /日報|現場|作業|稼働|人数|機械|重機/.test(d.request)) {
          try {
            const listed=await callSheets("listSheets");
            if (!Array.isArray(listed.sheets) || !listed.sheets.includes(DAILY_REPORT_SHEET)) {
              companyContext={dailyReportDataStatus:"日報シートが未接続。現場実績を推測しないでください。"};
            } else {
              const daily=await readSheet(DAILY_REPORT_SHEET);
              const reports=readDailyReports(daily.rows);
              companyContext={dailyReportAnalytics:buildDailyReportAnalytics(reports,{skippedRows:countUnreadableReports(daily.rows)})};
            }
          } catch(error) {
            companyContext={dailyReportDataStatus:"日報の読み取りまたは見出し検証に失敗。実績値を推測しないでください。",schemaErrorCode:error.code||"UNAVAILABLE"};
          }
        }
        if ((departmentId==="tax"||departmentId==="management") && /売上|経費|請求|入金|利益|会計|税務|資金繰り/.test(d.request)) {
          try {
            const listed=await callSheets("listSheets");
            if (!Array.isArray(listed.sheets) || !listed.sheets.includes(SALES_SHEET) || !listed.sheets.includes(EXPENSE_SHEET)) {
              companyContext={financialDataStatus:"売上・経費シートが未接続。数値を推測せず、必要なデータを明示してください。"};
            } else {
              const sales=await readSheet(SALES_SHEET);
              const expenses=await readSheet(EXPENSE_SHEET);
              const financials=readFinancialSheets({salesRows:sales.rows,expenseRows:expenses.rows});
              companyContext={financials};
              const receivables=await readReceivables(listed.sheets);
              if (receivables.summary) companyContext.receivables=receivables.summary;
              else companyContext.receivablesStatus=receivables.status;
            }
          } catch(error) {
            companyContext={financialDataStatus:"財務シートの読み取りまたは見出し検証に失敗。数値を推測せず、管理者確認が必要です。",schemaErrorCode:error.code||"UNAVAILABLE"};
          }
        }
        const payload={request:d.request.trim(),departmentId};
        if(companyContext)payload.companyContext=companyContext;
        const result=await createJob(jobStore,{type:"department."+departmentId,payload,idempotencyKey:d.idempotencyKey||""},isOwner);
        return json(res,result.created?201:200,{ok:true,created:result.created,departmentId,job:result.job});
      }
      if (url.pathname==="/v1/approvals" || new RegExp("^/v1/approvals/[0-9a-f-]{36}/decision$").test(url.pathname)) {
        if (!approvalStore) return json(res,503,{ok:false,error:"Persistent approval storage is not configured"});
        if (req.method==="GET" && url.pathname==="/v1/approvals") {
          if (!isAuthorized(req,ownerToken)) return json(res,ownerToken?401:503,{ok:false,error:ownerToken?"Owner authentication required":"Owner authentication is not configured"},ownerToken?{"WWW-Authenticate":"Bearer"}:{});
          const status=url.searchParams.get("status")||undefined;
          const limit=Number(url.searchParams.get("limit")||50);
          if ((status&& !["pending","approved","rejected"].includes(status))||!Number.isInteger(limit)||limit<1||limit>200) return json(res,400,{ok:false,error:"Invalid approval list parameters"});
          const approvals=await approvalStore.list({status,limit});
          return json(res,200,{ok:true,approvals,executionEnabled:false});
        }
        if (req.method==="POST" && url.pathname==="/v1/approvals") {
          if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req);
          if (typeof d.departmentId!=="string"||!DEPARTMENTS.some(item=>item.id===d.departmentId)||typeof d.actionClass!=="string"||
              typeof d.summary!=="string"||!d.summary.trim()||d.summary.length>300||
              (d.details!==undefined&&(typeof d.details!=="string"||d.details.length>8000))||
              (d.idempotencyKey!==undefined&&(typeof d.idempotencyKey!=="string"||d.idempotencyKey.length>128))) return json(res,400,{ok:false,error:"Invalid approval request"});
          if (!["external_submit","financial","contract","publish","delete","permission_change","unknown"].includes(d.actionClass)) return json(res,400,{ok:false,error:"This action class does not require owner approval"});
          const hasExecutionBinding=d.resourceId!==undefined||d.operationPayload!==undefined||d.expiresAt!==undefined;
          if(hasExecutionBinding&&(typeof d.resourceId!=="string"||!d.resourceId.trim()||d.resourceId.length>256||!d.operationPayload||typeof d.operationPayload!=="object"||Array.isArray(d.operationPayload)||Buffer.byteLength(JSON.stringify(d.operationPayload),"utf8")>16*1024||typeof d.expiresAt!=="string"||!Number.isFinite(Date.parse(d.expiresAt))||Date.parse(d.expiresAt)<=now().getTime()))return json(res,400,{ok:false,error:"Approval execution binding requires a resource ID, JSON payload under 16 KB, and future expiry"});
          const result=await approvalStore.create({departmentId:d.departmentId,actionClass:d.actionClass,summary:d.summary,details:d.details||"",idempotencyKey:d.idempotencyKey||"",resourceId:hasExecutionBinding?d.resourceId:"",operationPayload:hasExecutionBinding?d.operationPayload:null,expiresAt:hasExecutionBinding?d.expiresAt:null});
          return json(res,result.created?201:200,{ok:true,created:result.created,approval:result.approval,executionEnabled:false,message:"承認記録のみを保存しました。外部送信・公開・支払い等は実行していません。"});
        }
        const match=new RegExp("^/v1/approvals/([0-9a-f-]{36})/decision$").exec(url.pathname);
        if (req.method==="POST"&&match) {
          if (!isAuthorized(req,ownerToken)) return json(res,ownerToken?401:503,{ok:false,error:ownerToken?"Owner authentication required":"Owner authentication is not configured"},ownerToken?{"WWW-Authenticate":"Bearer"}:{});
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req);
          if (!["approved","rejected"].includes(d.decision)||(d.reason!==undefined&&(typeof d.reason!=="string"||d.reason.length>1000))) return json(res,400,{ok:false,error:"Invalid approval decision"});
          const approval=await approvalStore.decide(match[1],d.decision,{reason:d.reason||"",actor:"owner-api"});
          if (!approval) return json(res,404,{ok:false,error:"Approval not found"});
          return json(res,200,{ok:true,approval,executionEnabled:false,message:d.decision==="approved"?"承認を記録しました。外部処理は別途接続・実行が必要です。":"却下を記録しました。外部処理は実行していません。"});
        }
        return json(res,404,{ok:false,error:"Not Found"});
      }
      if (url.pathname.startsWith("/v1/jobs")) {
        if (!isOwner && !isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if (!jobStore) return json(res,503,{ok:false,error:"Persistent job storage is not configured"});
        if (req.method==="GET" && url.pathname==="/v1/jobs") {
          const status=url.searchParams.get("status")||undefined;
          const limit=Number(url.searchParams.get("limit")||50);
          if ((status && !["queued","running","succeeded","failed","cancelled"].includes(status)) || !Number.isInteger(limit) || limit<1 || limit>200) {
            return json(res,400,{ok:false,error:"Invalid job list parameters"});
          }
          const jobs=await jobStore.list({status,limit});
          const shown=isOwner?jobs:jobs.filter(job=>!holdsCompanyData(job));
          return json(res,200,{ok:true,jobs:shown,ownerOnlyCount:jobs.length-shown.length});
        }
        if (req.method==="POST" && url.pathname==="/v1/jobs") {
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req);
          if (d.type!=="assistant.request" || !d.payload || typeof d.payload!=="object" || Array.isArray(d.payload) ||
              typeof d.payload.request!=="string" || !d.payload.request.trim() || d.payload.request.length>4000 ||
              (d.idempotencyKey!==undefined && (typeof d.idempotencyKey!=="string" || d.idempotencyKey.length>128))) {
            return json(res,400,{ok:false,error:"Invalid job request"});
          }
          const result=await createJob(jobStore,{type:d.type,payload:{request:d.payload.request.trim()},idempotencyKey:d.idempotencyKey||""},isOwner);
          return json(res,result.created?201:200,{ok:true,created:result.created,job:result.job});
        }
        const match=/^\/v1\/jobs\/([0-9a-f-]{36})(?:\/(cancel|retry))?$/.exec(url.pathname);
        if (match && req.method==="GET" && !match[2]) {
          const job=await jobStore.get(match[1]);
          if (job && !isOwner && holdsCompanyData(job)) return json(res,403,{ok:false,error:"Owner authentication required"});
          return job?json(res,200,{ok:true,job}):json(res,404,{ok:false,error:"Job not found"});
        }
        if (match && req.method==="POST" && match[2]) {
          const job=await jobStore.get(match[1]);
          if (!job) return json(res,404,{ok:false,error:"Job not found"});
          if (!isOwner && holdsCompanyData(job)) return json(res,403,{ok:false,error:"Owner authentication required"});
          if (match[2]==="cancel" && ["queued","failed"].includes(job.status)) {
            const updated=await jobStore.transition(job.id,"cancelled");
            return json(res,200,{ok:true,job:updated});
          }
          if (match[2]==="retry" && job.status==="failed") {
            const updated=await jobStore.transition(job.id,"queued");
            return json(res,200,{ok:true,job:updated});
          }
          return json(res,409,{ok:false,error:"Job cannot be changed from its current state"});
        }
        return json(res,404,{ok:false,error:"Not Found"});
      }
      if (url.pathname.startsWith("/v1/signals/influence")) {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if (!influenceEventStore) return json(res,503,{ok:false,error:"Persistent influence event storage is not configured"});
        if (req.method==="GET" && url.pathname==="/v1/signals/influence/events") {
          const limit=Number(url.searchParams.get("limit")||100),platform=url.searchParams.get("platform")||undefined,actor=url.searchParams.get("actor")||undefined,since=url.searchParams.get("since")||undefined;
          if (!Number.isInteger(limit)||limit<1||limit>500) return json(res,400,{ok:false,error:"Invalid event limit"});
          return json(res,200,{ok:true,mode:"archive-only",realMoneyTradingEnabled:false,events:await influenceEventStore.list({limit,platform,actor,since})});
        }
        if (req.method==="POST" && url.pathname==="/v1/signals/influence/events") {
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req);
          const result=await influenceEventStore.add({...d,verification:"unverified"});
          return json(res,result.created?201:200,{ok:true,created:result.created,event:result.event,analysisQueued:false,realMoneyTradingEnabled:false});
        }
        return json(res,404,{ok:false,error:"Not Found"});
      }
      if (url.pathname.startsWith("/v1/trading/")) {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if (!paperTradingStore) return json(res,503,{ok:false,error:"Persistent paper-trading storage is not configured"});
        if (req.method==="GET" && url.pathname==="/v1/trading/status") return json(res,200,{ok:true,mode:"paper-only",realMoneyTradingEnabled:false,brokerConnected:false,report:await paperTradingStore.analyze(),risk:await paperTradingStore.riskState()});
        if (req.method==="GET" && url.pathname==="/v1/trading/report") return json(res,200,{ok:true,report:await paperTradingStore.analyze()});
        if (req.method==="GET" && url.pathname==="/v1/trading/trades") {
          const status=url.searchParams.get("status")||undefined,limit=Number(url.searchParams.get("limit")||100);
          if ((status&&!["open","closed"].includes(status))||!Number.isInteger(limit)||limit<1||limit>1000) return json(res,400,{ok:false,error:"Invalid trade list parameters"});
          return json(res,200,{ok:true,trades:await paperTradingStore.listTrades({status,limit})});
        }
        if (req.method==="GET" && url.pathname==="/v1/trading/snapshots") {
          const symbol=url.searchParams.get("symbol")||undefined,limit=Number(url.searchParams.get("limit")||100);
          if (!Number.isInteger(limit)||limit<1||limit>1000) return json(res,400,{ok:false,error:"Invalid snapshot limit"});
          return json(res,200,{ok:true,snapshots:await paperTradingStore.listSnapshots({symbol,limit})});
        }
        if (req.method==="POST" && ["/v1/trading/snapshots","/v1/trading/trades","/v1/trading/lessons"].includes(url.pathname)) {
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req);
          if (url.pathname==="/v1/trading/snapshots") return json(res,201,{ok:true,snapshot:await paperTradingStore.recordSnapshot(d)});
          if (url.pathname==="/v1/trading/trades") return json(res,201,{ok:true,trade:await paperTradingStore.openPaperTrade(d)});
          return json(res,201,{ok:true,lesson:await paperTradingStore.recordLesson(d)});
        }
        const closeMatch=/^\/v1\/trading\/trades\/([A-Za-z0-9._:-]{1,100})\/close$/.exec(url.pathname);
        if (req.method==="POST"&&closeMatch) {
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req);
          return json(res,200,{ok:true,report:await paperTradingStore.closePaperTrade({...d,id:closeMatch[1]})});
        }
        return json(res,404,{ok:false,error:"Not Found"});
      }
      const videoDraftMatch=new RegExp("^/v1/content/videos/(V[0-9]{2,8})/draft$").exec(url.pathname);
      if(req.method==="POST"&&videoDraftMatch){
        if(!isAuthorized(req,token))return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if(!videoBatchStore||!jobStore)return json(res,503,{ok:false,error:"Persistent video and job storage are required"});
        if(!req.headers["content-type"]?.toLowerCase().startsWith("application/json"))return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const d=await readJson(req);
        if(typeof d.jobId!=="string"||d.jobId.length>200)return json(res,400,{ok:false,error:"A valid draft job ID is required"});
        const job=await jobStore.get(d.jobId);
        if(!job||job.type!=="department.content"||job.payload?.videoId!==videoDraftMatch[1]||job.payload?.taskKind!=="video-batch-plan")return json(res,404,{ok:false,error:"Matching ONE CONTENT draft job not found"});
        if(job.status!=="succeeded"||typeof job.result?.answer!=="string")return json(res,409,{ok:false,error:"Draft job must succeed before its result can be saved"});
        const result=await videoBatchStore.saveDraft(videoDraftMatch[1],{script:job.result.answer,jobId:job.id});
        if(!result)return json(res,404,{ok:false,error:"Video not found"});
        return json(res,result.created?201:200,{ok:true,created:result.created,video:result.video,sourceVerificationStatus:"needs_source_review",externalActionsEnabled:false});
      }
      const videoPlanMatch=/^\/v1\/content\/videos\/(V[0-9]{2,8})\/plan$/.exec(url.pathname);
      if (videoPlanMatch && req.method==="GET") {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if (!videoBatchStore || !jobStore) return json(res,503,{ok:false,error:"Persistent video and job storage are required"});
        const video=await videoBatchStore.get(videoPlanMatch[1]);
        if (!video) return json(res,404,{ok:false,error:"Video not found"});
        const job=await jobStore.getByIdempotencyKey("video-batch-plan-"+video.id);
        return json(res,200,{ok:true,videoId:video.id,job:job&&job.type==="department.content"?job:null});
      }
      if (req.method==="POST" && videoPlanMatch) {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if (!videoBatchStore || !jobStore) return json(res,503,{ok:false,error:"Persistent video and job storage are required"});
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const d=await readJson(req);
        const video=await videoBatchStore.get(videoPlanMatch[1]);
        if (!video) return json(res,404,{ok:false,error:"Video not found"});
        if (video.stage!=="research" || video.status!=="planned") return json(res,409,{ok:false,error:"Only a planned video at the research stage can be sent to the content agent"});
        const request=[
          "ONE CONTENT 動画企画・台本下書きタスクです。",
          "動画ID："+video.id,
          "チャンネル："+(video.channelId==="history"?"時をかける日本史":"金融・投資解説（公開先未設定・公開禁止）"),
          "タイトル案："+video.title,
          "テーマ："+video.topic,
          "形式："+video.format,
          "目標尺：日本史チャンネルは8〜12分。内容に応じて構成と想定文字数を示す。",
          video.script?"既存台本案：\n"+video.script:"既存台本はありません。構成とナレーション原稿の初稿を作成してください。",
          "必須成果物：企画意図・視聴者像・冒頭フック・章立て・ナレーション原稿・字幕用テキスト・難読漢字/固有名詞の読み一覧・出典候補一覧（実在を確認できるURLのみ）・映像素材案・編集指示・タイトル/説明文案・未解決事項。",
          "重要：この実行環境で一次資料の本文を実際に閲覧していない場合、史実・年号・人物・金額を『検証済み』と書かない。各主張に『要一次資料確認』を付け、出典URLを捏造しない。既知の出典候補と確認済み事実を明確に分ける。",
          "YouTube収益化方針：各動画に固有の調査・論点・ナラティブ・独自解説・教育的価値を持たせる。題材名だけを差し替えたテンプレ大量生産や、他サイトの文章を読むだけの動画にしない。公式方針：https://support.google.com/youtube/answer/1311392?hl=ja",
          "AI開示方針：AIによる台本・構成・タイトル・サムネイル補助だけなら通常開示不要。一方、実在人物を偽装する、実在の場所や出来事に見える写実的なAI映像を生成・改変する、主題となるAI生成音楽を使う場合は投稿時の開示要否を確認する。再現映像を実際の記録映像として示さない。公式方針：https://support.google.com/youtube/answer/14328491?hl=ja",
          "禁止：有料音声/動画生成、外部アップロード、予約投稿、YouTube公開、購入、契約。台本・企画の下書きだけを作成し、外部操作は行わない。"
        ].join("\n");
        const result=await createJob(jobStore,{type:"department.content",payload:{request,departmentId:"content",videoId:video.id,taskKind:"video-batch-plan"},idempotencyKey:"video-batch-plan-"+video.id},isOwner);
        return json(res,result.created?201:200,{ok:true,created:result.created,videoId:video.id,job:result.job,workerEnabled:Boolean(worker),externalActionsEnabled:false});
      }
      const scriptMetricsMatch=/^\/v1\/content\/videos\/(V[0-9]{2,8})\/script-metrics$/.exec(url.pathname);
      if(req.method==="GET"&&scriptMetricsMatch){
        if(!isAuthorized(req,token))return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if(!videoBatchStore)return json(res,503,{ok:false,error:"Persistent video batch storage is not configured"});
        const video=await videoBatchStore.get(scriptMetricsMatch[1]);
        if(!video)return json(res,404,{ok:false,error:"Video not found"});
        return json(res,200,{ok:true,videoId:video.id,scriptMetrics:createScriptMetrics(video.script||"")});
      }
      if (url.pathname.startsWith("/v1/content/batches") || url.pathname.startsWith("/v1/content/approvals") || url.pathname.startsWith("/v1/content/videos/")) {
        if (!ownerContentApprovalRoute && !isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if (ownerContentApprovalRoute && !isAuthorized(req,ownerToken)) return json(res,ownerToken?401:503,{ok:false,error:ownerToken?"Owner authentication required":"Owner authentication is not configured"},ownerToken?{"WWW-Authenticate":"Bearer"}:{});
        if (!videoBatchStore) return json(res,503,{ok:false,error:"Persistent video batch storage is not configured"});
        if (req.method==="GET" && url.pathname==="/v1/content/batches") {
          const limit=Number(url.searchParams.get("limit")||200),channelId=url.searchParams.get("channelId")||undefined,status=url.searchParams.get("status")||undefined;
          if (!Number.isInteger(limit)||limit<1||limit>200) return json(res,400,{ok:false,error:"Invalid video list limit"});
          const [videos,summary]=await Promise.all([videoBatchStore.list({limit,channelId,status}),videoBatchStore.summary()]);
          const withJobs=await Promise.all(videos.map(async video=>({...video,planJob:jobStore?await findPlanJob(jobStore,video.id):null,scriptMetrics:createScriptMetrics(video.script||"")})));
          return json(res,200,{ok:true,videos:withJobs,summary});
        }
        if (req.method==="POST" && url.pathname==="/v1/content/batches") {
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req);
          const result=await videoBatchStore.createBatch({items:d.items,idempotencyKey:d.idempotencyKey||""});
          return json(res,result.created?201:200,{ok:true,...result});
        }
        if (req.method==="GET" && url.pathname==="/v1/content/approvals") {
          const videos=await videoBatchStore.list({limit:200});
          const pending=videos.filter(p=>["awaiting_owner_review","on_hold"].includes(p.status));
          return json(res,200,{ok:true,pending,reviews:await videoBatchStore.listReviews(),actionApprovals:await videoBatchStore.listActionApprovals()});
        }
        const stageMatch=new RegExp("^/v1/content/videos/(V[0-9]{2,8})/stage$").exec(url.pathname);
        if (req.method==="POST" && stageMatch) {
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req),updated=await videoBatchStore.updateStage(stageMatch[1],d.stage,{notes:d.notes||"",evidence:d.evidence||{}});
          return updated?json(res,200,{ok:true,video:updated}):json(res,404,{ok:false,error:"Video not found"});
        }
        const reviewMatch=new RegExp("^/v1/content/videos/(V[0-9]{2,8})/review$").exec(url.pathname);
        if (req.method==="POST" && reviewMatch) {
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req),updated=await videoBatchStore.decideReview(reviewMatch[1],{decision:d.decision,note:d.note||"",actor:"owner-api"});
          return updated?json(res,200,{ok:true,video:updated}):json(res,404,{ok:false,error:"Video not found"});
        }
        const actionMatch=new RegExp("^/v1/content/videos/(V[0-9]{2,8})/action-approval$").exec(url.pathname);
        if (req.method==="POST" && actionMatch) {
          if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req),approval=await videoBatchStore.approveAction(actionMatch[1],{action:d.action,provider:d.provider,costEstimate:d.costEstimate,destination:d.destination,actor:"owner-api"});
          return approval?json(res,201,{ok:true,approval}):json(res,404,{ok:false,error:"Video not found"});
        }
        return json(res,404,{ok:false,error:"Not Found"});
      }
      if (req.method==="GET" && url.pathname==="/v1/content/workflow") {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        return json(res,200,{ok:true,workflow:getVideoWorkflow({autoplanEnabled:Boolean(worker&&process.env.JARVIS_CONTENT_AUTOPLAN_ENABLED==="true")})});
      }
      if (req.method==="GET" && (url.pathname==="/v1/departments" || url.pathname==="/v1/subsidy/sources")) {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if (url.pathname==="/v1/departments") return json(res,200,{ok:true,departments:DEPARTMENTS,approvalPolicy:APPROVAL});
        return json(res,200,{ok:true,sources:SUBSIDY_SOURCES,priorityTopics:PRIORITY_TOPICS,reportFields:REPORT_FIELDS,monitoringEnabled:Boolean(worker&&process.env.JARVIS_SUBSIDY_AUTOMONITOR_ENABLED==="true"),monitoringSchedule:"08:30 Asia/Tokyo",monitoringNote:worker&&process.env.JARVIS_SUBSIDY_AUTOMONITOR_ENABLED==="true"?"毎日公式サイトを取得し、担当AIが確認できる状態です。":"定期調査はJARVIS_WORKER_ENABLED=trueとJARVIS_SUBSIDY_AUTOMONITOR_ENABLED=trueの設定後に有効化されます。"});
      }
      if (url.pathname==="/v1/command-center" || url.pathname==="/v1/command-center/dispatch" || url.pathname==="/v1/command-center/plan") {
        if (!isOwner && !isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        const commandCenter=createCommandCenter({companyDataAllowed:isOwner,jobStore:jobStore&&{...jobStore,create:input=>createJob(jobStore,input,isOwner)},approvalStore,worker,departmentHandlers,departmentContextLoader,clock:()=>now().toISOString()});
        if(req.method==="GET"&&url.pathname==="/v1/command-center"){
          return json(res,200,{ok:true,...await commandCenter.snapshot()});
        }
        if(req.method==="POST"&&(url.pathname==="/v1/command-center/dispatch"||url.pathname==="/v1/command-center/plan")){
          if(!req.headers["content-type"]?.toLowerCase().startsWith("application/json"))return json(res,415,{ok:false,error:"Content-Type must be application/json"});
          const d=await readJson(req);
          if(typeof d.request!=="string"||!d.request.trim()||d.request.length>4000||(d.idempotencyKey!==undefined&&(typeof d.idempotencyKey!=="string"||d.idempotencyKey.length>100)))return json(res,400,{ok:false,error:"Invalid command-center request"});
          try{
            if(url.pathname==="/v1/command-center/plan"){
              if(!commandPlanner)return json(res,503,{ok:false,error:"AI command planner is not configured"});
              const plan=await commandPlanner.plan({request:d.request});
              const result=await commandCenter.dispatch({request:d.request,departmentIds:plan.departmentIds,actionClass:plan.actionClass,idempotencyKey:d.idempotencyKey||""});
              return json(res,200,{...result,plan:{departmentIds:plan.departmentIds,actionClass:plan.actionClass,rationale:plan.rationale,model:plan.model||null}});
            }
            if(!Array.isArray(d.departmentIds)||(d.actionClass!==undefined&&typeof d.actionClass!=="string"))return json(res,400,{ok:false,error:"Invalid command-center dispatch request"});
            const result=await commandCenter.dispatch(d);
            return json(res,200,result);
          }catch(error){const status=Number.isInteger(error.statusCode)?error.statusCode:(url.pathname==="/v1/command-center/plan"?502:400);return json(res,status,{ok:false,error:error.message});}
        }
        return json(res,405,{ok:false,error:"Method Not Allowed"},{Allow:"GET, POST"});
      }
      if (req.method==="GET" && url.pathname==="/v1/status") {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        return json(res,200,{ok:true,system:"ONE JARVIS",version:"1.3.0",mode:"read-only",googleSheetsConfigured:Boolean(sheetsUrl&&sheetsToken),jobQueueConfigured:Boolean(jobStore),workerEnabled:Boolean(worker),contentAutoplanEnabled:Boolean(worker&&process.env.JARVIS_CONTENT_AUTOPLAN_ENABLED==="true"),subsidyAutomonitorEnabled:Boolean(worker&&process.env.JARVIS_SUBSIDY_AUTOMONITOR_ENABLED==="true"),approvalsConfigured:Boolean(approvalStore)});
      }
      if (req.method==="GET" && url.pathname==="/v1/sheets/list") {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        const r=await callSheets("listSheets"); return json(res,200,{ok:true,sheets:r.sheets});
      }
      if (req.method==="GET" && url.pathname==="/v1/sheets/read") {
        const sheetName=url.searchParams.get("sheetName")||"", startRow=Number(url.searchParams.get("startRow")||1), numRows=Number(url.searchParams.get("numRows")||20);
        if (!validSheetName(sheetName) || !Number.isInteger(startRow) || startRow<1 || !Number.isInteger(numRows) || numRows<1 || numRows>100) return json(res,400,{ok:false,error:"Invalid read parameters"});
        const r=await callSheets("readRows",{sheetName,startRow,numRows}); return json(res,200,{ok:true,rows:r.rows});
      }
      if (req.method==="POST" && url.pathname==="/v1/sheets/append") {
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const d=await readJson(req);
        if (!validSheetName(d.sheetName)||!Array.isArray(d.rows)||d.rows.length<1||d.rows.length>50||!d.rows.every(row=>Array.isArray(row)&&row.length>=1&&row.length<=20&&row.every(v=>["string","number","boolean"].includes(typeof v)||v===null))) return json(res,400,{ok:false,error:"Invalid append payload"});
        if (isManagedSheet(d.sheetName)) return json(res,403,{ok:false,error:"This sheet can only be changed by its own operation"});
        const r=await callSheets("appendRows",{sheetName:d.sheetName,rows:d.rows}); return json(res,200,{ok:true,appended:r.appended});
      }
      if (req.method==="POST" && url.pathname==="/v1/command") {
        if (!isAuthorized(req,token)) return json(res,token?401:503,{ok:false,error:token?"Unauthorized":"Authentication is not configured"},token?{"WWW-Authenticate":"Bearer"}:{});
        if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) return json(res,415,{ok:false,error:"Content-Type must be application/json"});
        const d=await readJson(req), command=typeof d.command==="string"?d.command.trim().toLowerCase():"";
        if (command==="help") return json(res,200,{ok:true,message:"利用できるコマンド: help, status"});
        if (command==="status") return json(res,200,{ok:true,message:"ONE JARVIS is running.",mode:"read-only"});
        return json(res,400,{ok:false,message:"このコマンドはまだ利用できません。"});
      }
      if (req.method!=="GET"&&req.method!=="POST") return json(res,405,{ok:false,error:"Method Not Allowed"},{Allow:"GET, POST"});
      return json(res,404,{ok:false,error:"Not Found"});
    } catch(error) {
      if (Number.isInteger(error.statusCode) ? error.statusCode >= 500 : true) {
        try { monitoring.captureException(error); } catch (monitoringError) { console.error("GlitchTip capture failed."); }
      }
      if (res.headersSent) return res.destroy();
      const status=Number.isInteger(error.statusCode)?error.statusCode:500;
      return json(res,status,{ok:false,error:status===500?"Internal Server Error":error.message});
    }
  });
}
if (require.main===module) {
  (async()=>{
    if (!TOKEN||Buffer.byteLength(TOKEN,"utf8")<32) throw new Error("JARVIS_API_TOKEN must be configured with at least 32 bytes.");
    // The same value would give everyone with the general or bot token the owner's rights.
    if (process.env.JARVIS_OWNER_TOKEN&&[TOKEN,process.env.JARVIS_LINE_BOT_TOKEN].includes(process.env.JARVIS_OWNER_TOKEN)) throw new Error("JARVIS_OWNER_TOKEN must differ from the other tokens.");
    let postgresPool=null;
    let jobStore=null,approvalStore=null;
    if(process.env.JARVIS_STORAGE_MODE==="postgres"){
      if(!process.env.DATABASE_URL)throw new Error("PostgreSQL storage mode requires DATABASE_URL.");
      const {createNeonPool,createPostgresEventStore}=require("./core/postgres-event-store");
      const {createPostgresOperationalStores}=require("./core/postgres-operational-stores");
      postgresPool=createNeonPool({connectionString:process.env.DATABASE_URL});
      const eventStore=createPostgresEventStore({pool:postgresPool});
      await eventStore.assertSchema();
      const operational=createPostgresOperationalStores({pool:postgresPool});
      await operational.assertSchema();
      jobStore=operational.jobs;approvalStore=operational.approvals;
      await jobStore.init();await approvalStore.init();
    }else{
      jobStore=JOB_STORE_PATH?createJobStore({filePath:JOB_STORE_PATH}):null;
      approvalStore=APPROVAL_STORE_PATH?createApprovalStore({filePath:APPROVAL_STORE_PATH}):null;
    }
    let taskRegistry=null,authorizeTaskRegistry=null,taskRegistryRateLimiter=null,executionKernel=null,taskEventOutbox=null,taskRegistryRevocationStore=null,taskDispatcher=null,executionRecoveryScheduler=null;
    if(process.env.JARVIS_TASK_REGISTRY_API_ENABLED==="true"){
      if(!postgresPool)throw new Error("Task Registry API requires JARVIS_STORAGE_MODE=postgres.");
      const {createTaskRegistry}=require("./core/task-registry-store");
      const {createTaskRegistryAuthorizer}=require("./core/task-registry-auth");
      const {createPostgresTaskRegistryRevocationStore}=require("./core/postgres-task-registry-revocation-store");
      const revocationStore=createPostgresTaskRegistryRevocationStore({pool:postgresPool});
      try{await revocationStore.init();taskRegistryRevocationStore=revocationStore;}catch{taskRegistryRevocationStore=null;}
      taskRegistry=createTaskRegistry({pool:postgresPool,requireAgentRevocation:!!taskRegistryRevocationStore});
      await taskRegistry.init(); // Read-only schema check; no migration is applied here.
      // Missing revocation schema keeps polling auth available, but SSE fails closed until migration 0010 exists.
      authorizeTaskRegistry=createTaskRegistryAuthorizer({revocationStore:taskRegistryRevocationStore});
      const {createPostgresTaskRegistryRateLimiter}=require("./core/postgres-task-registry-rate-limiter");
      const {createPostgresExecutionKernel}=require("./core/postgres-execution-kernel");
      const {createTaskEventOutbox}=require("./core/task-event-outbox");
      const {createExecutionRecoveryScheduler}=require("./core/execution-recovery-scheduler");
      executionKernel=createPostgresExecutionKernel({pool:postgresPool,allowedOperationScopes:["task.result.persist"]});
      taskEventOutbox=createTaskEventOutbox({pool:postgresPool});
      await executionKernel.init(); // Read-only migration 0007/schema check; never applies a migration.
      taskRegistryRateLimiter=createPostgresTaskRegistryRateLimiter({pool:postgresPool});
      if(process.env.JARVIS_EXECUTION_RECOVERY_ENABLED==="true")executionRecoveryScheduler=createExecutionRecoveryScheduler({executionKernel});
    }
    const videoBatchStore=JOB_STORE_PATH?createVideoBatchStore({filePath:JOB_STORE_PATH+".video-batches.jsonl"}):null;
    const paperTradingStore=JOB_STORE_PATH?createPaperTradingStore({filePath:JOB_STORE_PATH+".paper-trading.jsonl"}):null;
    if(paperTradingStore)await paperTradingStore.init();
    const influenceEventStore=JOB_STORE_PATH?createInfluenceEventStore({filePath:JOB_STORE_PATH+".influence-events.jsonl"}):null;
    if(influenceEventStore)await influenceEventStore.init();
    if(videoBatchStore)await videoBatchStore.init();
    if(process.env.JARVIS_STORAGE_MODE!=="postgres"&&approvalStore)await approvalStore.init();
    const workerEnabled=process.env.JARVIS_WORKER_ENABLED==="true";
    if (workerEnabled && (!jobStore || !process.env.OPENAI_API_KEY)) throw new Error("Worker requires JARVIS_JOB_STORE_PATH and OPENAI_API_KEY.");
    const departmentContextLoader=createDepartmentContextLoader({sheetsUrl:SHEETS_URL,sheetsToken:SHEETS_TOKEN});
    const departmentHandlers=createDepartmentHandlers({store:jobStore,contextLoader:departmentContextLoader});
    if(videoBatchStore&&departmentHandlers["department.content"]) departmentHandlers["department.content"]=createVideoBatchContentHandler({contentHandler:departmentHandlers["department.content"],videoBatchStore});
    if(taskRegistry&&executionKernel&&taskRegistryRevocationStore&&taskRegistryRateLimiter){
      const {createPostgresTaskDispatchRuntime}=require("./core/postgres-task-dispatch-runtime");
      taskDispatcher=createPostgresTaskDispatchRuntime({registry:taskRegistry,executionKernel,authorizeAgent:authorizeTaskRegistry.authorizeAgent,handlers:departmentHandlers,rateLimiter:taskRegistryRateLimiter});
    }
    const worker=workerEnabled?createWorker({store:jobStore,handlers:{"assistant.request":createOpenAIHandler(),"assistant.company_question":createOpenAIHandler(),...departmentHandlers}}):null;
    if (worker) { await worker.start(); worker.startPolling({intervalMs:Number(process.env.JARVIS_WORKER_POLL_MS||1500)}); }
    const contentScheduler=worker&&process.env.JARVIS_CONTENT_AUTOPLAN_ENABLED==="true"?startDailyContentPlanner({store:jobStore}):null;
    const subsidyScheduler=worker&&process.env.JARVIS_SUBSIDY_AUTOMONITOR_ENABLED==="true"?startDailySubsidyMonitor({store:jobStore}):null;
    const commandPlanner=createCommandPlanner();
    const server=createServer({jobStore,approvalStore,videoBatchStore,paperTradingStore,influenceEventStore,worker,departmentHandlers,departmentContextLoader,commandPlanner,taskRegistry,authorizeTaskRegistry,taskRegistryRateLimiter,executionKernel,taskEventOutbox,taskRegistryRevocationStore,taskDispatcher}); server.requestTimeout=15000; server.headersTimeout=10000; server.keepAliveTimeout=5000;
    const shutdown=signal=>{ console.log(`Received ${signal}; shutting down.`); if(subsidyScheduler)subsidyScheduler.stop(); if(contentScheduler)contentScheduler.stop(); if(executionRecoveryScheduler)executionRecoveryScheduler.stop(); if(worker)worker.stop(); server.close(async error=>{if(error){console.error("Graceful shutdown failed.");process.exit(1);}if(postgresPool){try{await postgresPool.end();}catch{console.error("Database pool shutdown failed.");}}process.exit(0);}); setTimeout(()=>process.exit(1),10000).unref(); };
    process.on("SIGTERM",()=>shutdown("SIGTERM")); process.on("SIGINT",()=>shutdown("SIGINT"));
    server.listen(PORT,"0.0.0.0",()=>{if(executionRecoveryScheduler)executionRecoveryScheduler.start();console.log(`ONE JARVIS running on port ${PORT}`);});
  })().catch(error=>{console.error(process.env.JARVIS_STORAGE_MODE==="postgres"?"ONE JARVIS startup failed; check PostgreSQL configuration and connectivity.":error.message);process.exit(1);});
}
module.exports={createServer,isAuthorized,readJson};
