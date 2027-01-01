"use strict";
const { summarizeFinancialRecords } = require("./financial-analytics");

const SALES_SHEET = "04 売上";
const EXPENSE_SHEET = "05 経費";
const INVOICE_SHEET = "09 請求";
const PAYMENT_SHEET = "10 入金";
const SALES_HEADERS = ["売上ID","日付","現場ID","現場名","得意先","内容","税抜売上","消費税","税込売上","請求ID","備考","登録日時"];
const EXPENSE_HEADERS = ["経費ID","日付","現場ID","現場名","区分","項目","支払先","税抜金額","消費税","税込金額","支払方法","領収書URL","備考","登録日時"];
const INVOICE_HEADERS = ["請求ID","請求書番号","発行日","支払期限","現場ID","現場名","得意先","税抜金額","消費税","請求金額","入金済額","未入金額","状態","備考"];
const PAYMENT_HEADERS = ["入金ID","入金日","請求ID","現場ID","現場名","得意先","入金額","入金方法","口座","備考"];

// Sales sheets made before the tax column was added. Their rows get an empty tax cell,
// so every reader sees the same columns and an unknown tax is never taken for 0.
const TAX_COLUMN = SALES_HEADERS.indexOf("消費税");
const OLD_SALES_HEADERS = SALES_HEADERS.filter((name) => name !== "消費税");
function withTaxColumn(rows) {
  const header = Array.isArray(rows?.[0]) ? rows[0].map((value) => String(value).trim()) : [];
  while (header.length && !header.at(-1)) header.pop();
  if (JSON.stringify(header) !== JSON.stringify(OLD_SALES_HEADERS)) return rows;
  return [SALES_HEADERS, ...rows.slice(1).map((row) => [...row.slice(0, TAX_COLUMN), "", ...row.slice(TAX_COLUMN, OLD_SALES_HEADERS.length)])];
}

function parseDate(value) {
  const raw=String(value||"").trim();
  let match=/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(raw);
  if (!match) return null;
  const date=match[1]+"-"+match[2].padStart(2,"0")+"-"+match[3].padStart(2,"0");
  const [y,m,d]=date.split("-").map(Number);
  const parsed=new Date(Date.UTC(y,m-1,d));
  return parsed.getUTCFullYear()===y&&parsed.getUTCMonth()===m-1&&parsed.getUTCDate()===d?date:null;
}
function parseYen(value) {
  const raw=String(value??"").trim().replace(/[¥￥,\s]/g,"");
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
  const number=Number(raw);
  return Number.isSafeInteger(number)&&number>=0?number:null;
}
// Corrections and refunds may be negative. The rules match the LINE summary.
function parseSignedYen(value) {
  const raw=String(value??"").trim().replace(/[¥￥,円\s]/g,"");
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) return null;
  const number=Math.round(Number(raw));
  return Number.isSafeInteger(number)?number:null;
}
// The limits are months (YYYY-MM) or days (YYYY-MM-DD). An empty one means the whole period.
function inPeriod(date,month,to=month) {
  return !month||(date.slice(0,month.length)>=month&&date.slice(0,to.length)<=to);
}
function indexHeaders(row, expected, sheetName) {
  if (!Array.isArray(row) || JSON.stringify(row.map(v=>String(v).trim()))!==JSON.stringify(expected)) {
    const error=new Error("財務シートの列見出しが想定と一致しません: "+sheetName);
    error.code="INVALID_FINANCIAL_SCHEMA";
    throw error;
  }
  return new Map(expected.map((name,index)=>[name,index]));
}
function cell(row, map, key) { return row[map.get(key)]??""; }
// Expenses that may already contain the labour cost calculated from daily reports.
const LABOR=/外注|人工(?!芝|木|石|大理石)|労務|人件費|給与|給料|賃金|日当(?!た)/;
// Names that differ only in width, spaces or case are the same site.
function plainSiteName(name) { return name.normalize("NFKC").replace(/\s/g,"").toLowerCase(); }
// Rows entered in LINE have a site name but no site ID. They join the site whose ID
// other rows give for the same name; a name with no ID, or with several, is its own site.
// Labels leave out site names unless asked, because the totals are also sent to the AI.
function createSiteLabeler(rows,includeSiteNames) {
  const plain=plainSiteName;
  const idsByName=new Map(), nameById=new Map(), labels=new Map(), used=new Set();
  for (const {id,name} of rows) {
    if (!id||!plain(name)) continue;
    if (!idsByName.has(plain(name))) idsByName.set(plain(name),new Set());
    idsByName.get(plain(name)).add(id);
    if (!nameById.has(id)) nameById.set(id,name);
  }
  // Amounts are grouped by label, so two sites never get the same one, even when their
  // names are cut to the same text or one is written like another's label.
  const labelFor=(key,text)=>{
    if (!labels.has(key)) {
      let unique=text;
      for (let number=2;used.has(unique);number++) unique=text+"〔"+number+"〕";
      used.add(unique);
      labels.set(key,unique);
    }
    return labels.get(key);
  };
  let withoutId=0;
  const label=({id,name})=>{
    const ids=idsByName.get(plain(name));
    const siteId=id||(ids?.size===1?[...ids][0]:"");
    if (siteId) return labelFor("id:"+siteId,includeSiteNames&&nameById.has(siteId)?nameById.get(siteId).slice(0,60)+"（"+siteId+"）":siteId);
    if (!plain(name)) return labelFor("none","現場の記載なし");
    const key="name:"+plain(name);
    return labels.get(key)||labelFor(key,includeSiteNames?name.slice(0,60):"現場ID未設定-"+ ++withoutId);
  };
  // Costs under several IDs cannot be matched to the name alone.
  label.isAmbiguous=name=>idsByName.get(plain(name))?.size>1;
  return label;
}
const ENTRY_COLUMNS={
  sales:{sheet:SALES_SHEET,headers:SALES_HEADERS,id:"売上ID",net:"税抜売上",gross:"税込売上",item:"内容",partner:"得意先"},
  expense:{sheet:EXPENSE_SHEET,headers:EXPENSE_HEADERS,id:"経費ID",net:"税抜金額",gross:"税込金額",item:"項目",partner:"支払先"}
};
// Every filled row with its row number in the sheet and whether it counts in the totals.
// As in the tax check, a repeated ID or amounts that do not add up are "held". Only the
// first few rows with the same ID are named, so that a much repeated ID stays cheap.
const MAX_SAME_ID_ROWS=5;
function readFinancialRows(rawRows,kind) {
  const {sheet,headers,id,net,gross,item,partner}=ENTRY_COLUMNS[kind];
  const rows=kind==="sales"?withTaxColumn(rawRows):rawRows;
  if (!Array.isArray(rows)) throw new Error("Financial sheet rows are required");
  const map=indexHeaders(rows[0],headers,sheet);
  const text=(row,name)=>String(cell(row,map,name)).trim();
  const rowsById=new Map();
  rows.forEach((row,index)=>{
    const value=index?text(row,id):"";
    if (!value) return;
    if (!rowsById.has(value)) rowsById.set(value,{count:0,first:[]});
    const same=rowsById.get(value);
    same.count++;
    if (same.first.length<=MAX_SAME_ID_ROWS) same.first.push(index+1);
  });
  return rows.map((row,index)=>({row,rowNumber:index+1})).slice(1).filter(({row})=>row.some(value=>String(value??"").trim())).map(({row,rowNumber})=>{
    const date=parseDate(cell(row,map,"日付"));
    const amountYen=parseSignedYen(cell(row,map,net)), taxYen=parseSignedYen(cell(row,map,"消費税")), grossYen=parseSignedYen(cell(row,map,gross));
    const same=rowsById.get(text(row,id)), sameIdCount=same?same.count-1:0;
    const sameIdRows=sameIdCount?same.first.filter(number=>number!==rowNumber).slice(0,MAX_SAME_ID_ROWS):[];
    const amountMismatch=amountYen!==null&&taxYen!==null&&grossYen!==null&&amountYen+taxYen!==grossYen;
    const status=!date||amountYen===null||grossYen===null?"unreadable":sameIdCount||amountMismatch?"held":"ok";
    return {row,rowNumber,date,amountYen,taxYen,grossYen,siteId:text(row,"現場ID"),siteName:text(row,"現場名"),item:text(row,item),partner:text(row,partner),sameIdRows,sameIdCount,amountMismatch,status};
  });
}
// Individual sales and expenses, and the function that names the site of a row.
function readFinancialRecords({salesRows:rawSalesRows,expenseRows,includeSiteNames=false}) {
  const salesRows=withTaxColumn(rawSalesRows);
  if (!Array.isArray(salesRows)||!Array.isArray(expenseRows)) throw new Error("Financial sheet rows are required");
  const salesMap=indexHeaders(salesRows[0],SALES_HEADERS,SALES_SHEET);
  const expenseMap=indexHeaders(expenseRows[0],EXPENSE_HEADERS,EXPENSE_SHEET);
  const records=[], held=[];
  const siteOf=(row,map)=>({id:String(cell(row,map,"現場ID")).trim(),name:String(cell(row,map,"現場名")).trim()});
  const siteLabel=createSiteLabeler([
    ...salesRows.slice(1).map(row=>siteOf(row,salesMap)),...expenseRows.slice(1).map(row=>siteOf(row,expenseMap))
  ],includeSiteNames);
  // One unreadable row must not hide the whole total, so it is counted instead.
  const readKind=(rows,map,{kind,entry,category})=>{
    const all=readFinancialRows(rows,entry);
    for (const {status,date,amountYen,row} of all) {
      if (status==="unreadable") continue;
      (status==="held"?held:records).push({kind,date,project:siteLabel(siteOf(row,map)),category:category(row),amountYen,isLabor:kind==="expense"&&LABOR.test(category(row)+" "+cell(row,map,"項目"))});
    }
    const count=name=>all.filter(({status})=>status===name).length;
    return {count:count("ok"),held:count("held"),skipped:count("unreadable")};
  };
  const sales=readKind(salesRows,salesMap,{kind:"revenue",entry:"sales",category:()=>"工事売上"});
  const expenses=readKind(expenseRows,expenseMap,{kind:"expense",entry:"expense",category:row=>String(cell(row,expenseMap,"区分")).trim()||"経費"});
  return {records,held,sales,expenses,siteLabel};
}
function readFinancialSheets(input) {
  const {records,sales,expenses}=readFinancialRecords(input);
  const skippedRows=sales.skipped+expenses.skipped, heldRows=sales.held+expenses.held;
  return {...summarizeFinancialRecords(records),salesRecordCount:sales.count,expenseRecordCount:expenses.count,
    skippedSalesRows:sales.skipped,skippedExpenseRows:expenses.skipped,heldSalesRows:sales.held,heldExpenseRows:expenses.held,
    sourceSheets:[SALES_SHEET,EXPENSE_SHEET],
    basis:"税抜売上－税抜経費の登録済みデータ。外注費・材料費など別タブとの二重計上を避けるため、ここでは売上・経費タブのみを集計。",
    completeness:"各シートの全件を集計。"+(skippedRows?`日付または金額を読めない${skippedRows}行（売上${sales.skipped}行、経費${expenses.skipped}行）は含みません。`:"")+(heldRows?`IDの重複か金額の不一致がある${heldRows}行（売上${sales.held}行、経費${expenses.held}行）は、確認が必要なため含みません。`:"")+"請求・入金・未収金、未登録原価、税務上の利益とは異なります。"};
}
function isSoundInvoice({amountYen,receivedYen,outstandingYen},rowsWithId) {
  return rowsWithId===1&&outstandingYen>=0&&receivedYen+outstandingYen===amountYen;
}
function readReceivablesSheets({invoiceRows,paymentRows,asOfDate}) {
  if (!Array.isArray(invoiceRows)||!Array.isArray(paymentRows)) throw new Error("Receivables sheet rows are required");
  if (!parseDate(asOfDate)) throw new Error("Invalid receivables as-of date");
  const invoiceMap=indexHeaders(invoiceRows[0],INVOICE_HEADERS,INVOICE_SHEET);
  const paymentMap=indexHeaders(paymentRows[0],PAYMENT_HEADERS,PAYMENT_SHEET);
  const invoices=[];
  const invoiceIdOf=row=>String(cell(row,invoiceMap,"請求ID")).trim();
  const idCount=new Map();
  for(const row of invoiceRows.slice(1))idCount.set(invoiceIdOf(row),(idCount.get(invoiceIdOf(row))||0)+1);
  // As in the LINE list: a repeated ID or a balance that does not add up stays out of every total.
  const heldIds=new Set();
  let heldInvoiceCount=0;
  for(const row of invoiceRows.slice(1)){
    if(!row.some(value=>String(value??"").trim()))continue;
    const invoiceId=invoiceIdOf(row);
    const amountYen=parseYen(cell(row,invoiceMap,"請求金額"));
    const receivedRaw=cell(row,invoiceMap,"入金済額");
    const outstandingRaw=cell(row,invoiceMap,"未入金額");
    const receivedYen=String(receivedRaw??"").trim()===""?0:parseYen(receivedRaw);
    const dueDate=String(cell(row,invoiceMap,"支払期限")).trim()===""?null:parseDate(cell(row,invoiceMap,"支払期限"));
    if(!invoiceId||amountYen===null||receivedYen===null||(String(cell(row,invoiceMap,"支払期限")).trim()!==""&&!dueDate)) throw new Error("請求シートに不正データがあります");
    const outstandingYen=String(outstandingRaw??"").trim()===""?amountYen-receivedYen:parseYen(outstandingRaw);
    if(outstandingYen===null)throw new Error("請求シートの入金・未入金額が不正です");
    if(!isSoundInvoice({amountYen,receivedYen,outstandingYen},idCount.get(invoiceId))){heldIds.add(invoiceId);heldInvoiceCount++;continue;}
    invoices.push({invoiceId,dueDate,project:String(cell(row,invoiceMap,"現場ID")).trim()||"現場ID未設定",amountYen,receivedYen,outstandingYen});
  }
  let paymentTotalYen=0, orphanPaymentCount=0, duplicatePaymentIdCount=0, blankPaymentIdCount=0;
  const paymentIds=new Set();
  for(const row of paymentRows.slice(1)){
    if(!row.some(value=>String(value??"").trim()))continue;
    const date=parseDate(cell(row,paymentMap,"入金日"));
    const invoiceId=String(cell(row,paymentMap,"請求ID")).trim();
    const amountYen=parseYen(cell(row,paymentMap,"入金額"));
    if(!date||!invoiceId||amountYen===null)throw new Error("入金シートに不正データがあります");
    const paymentId=String(cell(row,paymentMap,"入金ID")).trim();
    if(!paymentId)blankPaymentIdCount++;
    if(paymentId&&paymentIds.has(paymentId))duplicatePaymentIdCount++;
    paymentIds.add(paymentId);
    if(!idCount.has(invoiceId))orphanPaymentCount++;
    if(!heldIds.has(invoiceId))paymentTotalYen+=amountYen;
  }
  const billedYen=invoices.reduce((sum,row)=>sum+row.amountYen,0);
  const invoiceReceivedYen=invoices.reduce((sum,row)=>sum+row.receivedYen,0);
  const outstandingYen=invoices.reduce((sum,row)=>sum+row.outstandingYen,0);
  const overdue=invoices.filter(row=>row.outstandingYen>0&&row.dueDate&&row.dueDate<asOfDate);
  const byProject=new Map();
  for(const row of invoices){
    const item=byProject.get(row.project)||{project:row.project,billedYen:0,receivedYen:0,outstandingYen:0};
    item.billedYen+=row.amountYen;item.receivedYen+=row.receivedYen;item.outstandingYen+=row.outstandingYen;
    byProject.set(row.project,item);
  }
  return {
    invoiceCount:invoices.length,paymentCount:paymentRows.slice(1).filter(row=>row.some(v=>String(v??"").trim())).length,
    billedYen,receivedYen:invoiceReceivedYen,outstandingYen,paymentRecordsTotalYen:paymentTotalYen,
    paymentReconciliationDifferenceYen:paymentTotalYen-invoiceReceivedYen,
    overdueInvoiceCount:overdue.length,overdueYen:overdue.reduce((sum,row)=>sum+row.outstandingYen,0),
    byProject:[...byProject.values()].sort((a,b)=>b.outstandingYen-a.outstandingYen).slice(0,10),
    heldInvoiceCount,orphanPaymentCount,duplicatePaymentIdCount,blankPaymentIdCount,
    asOfDate,sourceSheets:[INVOICE_SHEET,PAYMENT_SHEET],
    note:"請求シートの入金済額・未入金額を請求残高の基準として集計。入金タブの合計との差額は照合用であり、自動補正しません。"+(heldInvoiceCount?`請求IDの重複か残高の不一致がある${heldInvoiceCount}件は、合計に入れていません。`:"")+
      (duplicatePaymentIdCount?`同じ入金IDの行が${duplicatePaymentIdCount}件重なっています。`:"")+(blankPaymentIdCount?`入金IDが空欄の行が${blankPaymentIdCount}件あり、重複を確かめられません。`:"")+(orphanPaymentCount?`請求が見つからない入金が${orphanPaymentCount}件あります。`:"")
  };
}

module.exports={createSiteLabeler,plainSiteName,readFinancialRows,isSoundInvoice,SALES_SHEET,EXPENSE_SHEET,INVOICE_SHEET,PAYMENT_SHEET,SALES_HEADERS,EXPENSE_HEADERS,INVOICE_HEADERS,PAYMENT_HEADERS,readFinancialRecords,readFinancialSheets,readReceivablesSheets,parseDate,parseYen,parseSignedYen,inPeriod,withTaxColumn};
