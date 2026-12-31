"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {readFinancialSheets,SALES_HEADERS,EXPENSE_HEADERS,parseDate,parseYen}=require("./financial-sheet-reader");
const sales=[SALES_HEADERS,["S-1","2026/11/01","P1","岡山現場","得意先A","工事","1,000,000","100,000","1,100,000","I-1","",""]];
const expenses=[EXPENSE_HEADERS,["E-1","2026/11/02","P1","岡山現場","工事原価","外注費","業者A","400,000","40,000","440,000","振込","","",""]];
test("reads only exact approved financial headers and aggregates tax-exclusive yen",()=>{
 const result=readFinancialSheets({salesRows:sales,expenseRows:expenses});
 assert.equal(result.revenueYen,1000000);assert.equal(result.expenseYen,400000);assert.equal(result.profitYen,600000);
 assert.equal(result.profitMargin,60);assert.equal(result.byProject[0].name,"P1");
 assert.deepEqual(result.sourceSheets,["04 売上","05 経費"]);
});
test("fails closed on unknown headers",()=>{
 assert.throws(()=>readFinancialSheets({salesRows:[["売上ID","別の日付"]],expenseRows:expenses}),/見出し/);
});
test("counts unreadable rows instead of hiding them, and includes negative corrections",()=>{
 let n=1;const row=(date,net,gross=net)=>["S-"+ ++n,date,"P1","現場","","",net,"",gross,"","",""];
 const result=readFinancialSheets({salesRows:[...sales,row("2026/02/30","100"),row("2026/11/01","未定"),row("2026/11/01","100",""),row("2026/11/03","-100,000"),Array(12).fill("")],expenseRows:expenses});
 assert.equal(result.revenueYen,900000);assert.equal(result.salesRecordCount,2);assert.equal(result.skippedSalesRows,3);
 assert.match(result.completeness,/全件[\s\S]*読めない3行/);
 assert.doesNotMatch(readFinancialSheets({salesRows:sales,expenseRows:expenses}).completeness,/含みません/);
 const twice=readFinancialSheets({salesRows:[...sales,sales[1]],expenseRows:expenses});
 assert.deepEqual([twice.revenueYen,twice.salesRecordCount,twice.heldSalesRows,twice.skippedSalesRows],[0,0,2,0]);
 assert.match(twice.completeness,/不一致がある2行（売上2行、経費0行）/);
});
test("does not expose customers, payees, invoice ids, receipts or notes",()=>{
 const result=readFinancialSheets({salesRows:sales,expenseRows:expenses});
 const serialized=JSON.stringify(result);
 for(const privateValue of ["得意先A","業者A","I-1","領収書URL","岡山現場"]) assert.equal(serialized.includes(privateValue),false);
});
test("validates Japanese date and yen formats",()=>{
 assert.equal(parseDate("2026/9/3"),"2026-09-03");assert.equal(parseDate("2026-02-30"),null);
 assert.equal(parseYen("￥1,234"),1234);assert.equal(parseYen("-1"),null);assert.equal(parseYen("1.5"),null);
});


test("summarizes invoices, collections, outstanding and overdue balances without customer or bank data",()=>{
 const {readReceivablesSheets,INVOICE_HEADERS,PAYMENT_HEADERS}=require("./financial-sheet-reader");
 const result=readReceivablesSheets({
  asOfDate:"2026-11-16",
  invoiceRows:[INVOICE_HEADERS,
   ["I-1","INV-001","2026/10/01","2026/10/31","P1","岡山現場","顧客秘密","500000","50000","550000","200000","350000","一部入金","備考秘密"],
   ["I-2","INV-002","2026/11/01","2026/11/30","P2","倉敷現場","顧客B","100000","10000","110000","0","110000","未入金",""]
  ],
  paymentRows:[PAYMENT_HEADERS,
   ["P-1","2026/11/05","I-1","P1","岡山現場","顧客秘密","200000","振込","口座秘密",""]
  ]
 });
 assert.equal(result.billedYen,660000);assert.equal(result.receivedYen,200000);assert.equal(result.outstandingYen,460000);
 assert.equal(result.overdueInvoiceCount,1);assert.equal(result.overdueYen,350000);
 assert.equal(result.paymentReconciliationDifferenceYen,0);
 const text=JSON.stringify(result);
 for(const secret of ["顧客秘密","口座秘密","備考秘密","INV-001","岡山現場","倉敷現場"])assert.equal(text.includes(secret),false);
});

test("fails closed on duplicate invoice ids and invalid due dates",()=>{
 const {readReceivablesSheets,INVOICE_HEADERS,PAYMENT_HEADERS}=require("./financial-sheet-reader");
 const invoice=["I-1","INV","2026/10/01","2026/02/30","P1","現場","","100","0","100","0","100","",""];
 const payments=PAYMENT_HEADERS;
 assert.throws(()=>readReceivablesSheets({asOfDate:"2026-11-16",invoiceRows:[INVOICE_HEADERS,invoice],paymentRows:[payments]}),/不正データ/);
});

test("rows without a site ID are grouped by site name, and join a known site ID",()=>{
 let n=0;
 const sale=(id,name,net)=>["S"+ ++n,"2026/11/01",id,name,"","",net,"0",net,"","",""];
 const cost=(id,name,net)=>["E"+ ++n,"2026/11/01",id,name,"","","",net,"0",net,"","","",""];
 const input={
  salesRows:[SALES_HEADERS,sale("P1","A邸","1000"),sale("","Ａ 邸","200"),sale("","B邸","300"),sale("P2","C邸","1"),sale("P3","C邸","2"),sale("","C邸","50")],
  expenseRows:[EXPENSE_HEADERS,cost("","A邸","40"),cost("","B邸","30"),cost("","","5")]
 };
 const summary=result=>Object.fromEntries(result.byProject.map(x=>[x.name,[x.revenueYen,x.expenseYen]]));
 const shown=readFinancialSheets({...input,includeSiteNames:true});
 assert.deepEqual(summary(shown),{"A邸（P1）":[1200,40],"B邸":[300,30],"C邸":[50,0],"現場の記載なし":[0,5],"C邸（P3）":[2,0],"C邸（P2）":[1,0]});
 assert.equal(shown.projectCount,6);
 const forAi=readFinancialSheets(input);
 assert.deepEqual(summary(forAi),{P1:[1200,40],"現場ID未設定-1":[300,30],"現場ID未設定-2":[50,0],"現場の記載なし":[0,5],P3:[2,0],P2:[1,0]});
 assert.doesNotMatch(JSON.stringify(forAi),/邸/);
});
