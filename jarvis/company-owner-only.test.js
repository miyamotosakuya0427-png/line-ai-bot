"use strict";
// The general API token must not reach employee, daily report or financial data by any route.
const test=require("node:test");
const assert=require("node:assert/strict");
const {createServer}=require("./server");
const {SALES_HEADERS,EXPENSE_HEADERS}=require("./core/financial-sheet-reader");

const TOKEN="t".repeat(40), OWNER="o".repeat(40), SECRET=987654;
const id=n=>`00000000-0000-4000-8000-00000000000${n}`;

async function start(t,{ownerToken=OWNER}={}) {
  const jobs=[
    {id:id(1),type:"assistant.request",status:"failed",payload:{request:"天気"}},
    {id:id(2),type:"assistant.company_question",status:"failed",payload:{request:"売上",companyContext:{revenueYen:SECRET}}},
    {id:id(3),type:"department.tax",status:"failed",payload:{request:"集計"},result:{answer:"売上は"+SECRET}},
    {id:id(4),type:"department.content",status:"failed",payload:{request:"動画"}}
  ];
  const changed=[], sheetCalls=[];
  const jobStore={
    list:async()=>jobs, get:async wanted=>jobs.find(job=>job.id===wanted)||null,
    transition:async(wanted,status)=>{changed.push(wanted);return {id:wanted,status};},
    create:async value=>({created:true,job:{id:id(9),status:"queued",...value}})
  };
  const app=createServer({token:TOKEN,ownerToken,jobStore,sheetsUrl:"https://script.google.com/macros/s/x/exec",sheetsToken:"s".repeat(64),
    fetchImpl:async(url,options)=>{
      const body=JSON.parse(options.body);sheetCalls.push(body);
      if(body.action==="listSheets")return Response.json({ok:true,sheets:["04 売上","05 経費"]});
      return Response.json({ok:true,rows:body.sheetName==="04 売上"?[SALES_HEADERS,["S1","2026-12-01","","A邸","","工事",SECRET,0,SECRET,"","",""]]:[EXPENSE_HEADERS]});
    }});
  await new Promise(resolve=>app.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>app.close(resolve)));
  const call=async(token,path,body)=>{
    const response=await fetch(`http://127.0.0.1:${app.address().port}${path}`,{method:body?"POST":"GET",
      headers:{...(token?{Authorization:"Bearer "+token}:{}),"Content-Type":"application/json"},...(body?{body:JSON.stringify(body)}:{})});
    return {status:response.status,text:await response.text()};
  };
  return {call,changed,sheetCalls};
}

test("the general token is refused on every company route before any sheet is read",async t=>{
  const {call,sheetCalls}=await start(t);
  const paths=["overview","employees","daily-reports","analytics","financials"].map(name=>["/v1/company/"+name]);
  paths.push(["/v1/company/ask",{request:"売上は?"}],...["hr","construction","jarvis","management","tax"].map(name=>[`/v1/departments/${name}/tasks`,{request:"売上と日報を整理"}]));
  for(const [path,body] of paths){
    assert.equal((await call(TOKEN,path,body)).status,403,path);
    assert.equal((await call("",path,body)).status,401,path);
  }
  assert.equal(sheetCalls.length,0);
  assert.equal((await call(TOKEN,"/v1/departments/content/tasks",{request:"動画の企画"})).status,201,"other departments still work");
});

test("answers made from company data are visible and changeable only for the owner",async t=>{
  const {call,changed}=await start(t);
  const list=await call(TOKEN,"/v1/jobs");
  assert.equal(list.text.includes(String(SECRET)),false);
  assert.deepEqual([JSON.parse(list.text).jobs.map(job=>job.id),JSON.parse(list.text).ownerOnlyCount],[[id(1),id(4)],2]);
  for(const n of [2,3]){
    assert.equal((await call(TOKEN,"/v1/jobs/"+id(n))).status,403);
    for(const action of ["cancel","retry"])assert.equal((await call(TOKEN,`/v1/jobs/${id(n)}/${action}`,{})).status,403);
  }
  assert.deepEqual(changed,[]);
  assert.equal((await call(TOKEN,"/v1/jobs/"+id(1))).status,200);
  assert.equal(JSON.parse((await call(OWNER,"/v1/jobs")).text).jobs.length,4);
  assert.equal((await call(OWNER,"/v1/jobs/"+id(3))).status,200);
});

test("the owner token alone is enough for company data, and does not open unrelated routes",async t=>{
  const {call}=await start(t);
  const financials=await call(OWNER,"/v1/company/financials");
  assert.equal(financials.status,200);
  assert.ok(financials.text.includes(String(SECRET)));
  for(const [path,body] of [["/v1/departments/tax/tasks",{request:"売上を整理"}],["/v1/jobs",{type:"assistant.request",payload:{request:"天気"}}]]) {
    assert.equal((await call(OWNER,path,body)).status,201,path);
  }
  assert.equal((await call(OWNER,"/v1/company/ask",{request:"売上は?"})).status,503,"let in, but this fixture has no daily reports");
  assert.equal((await call(OWNER,"/v1/status")).status,401);
});

test("without an owner token configured, company data stays closed",async t=>{
  const {call}=await start(t,{ownerToken:""});
  assert.equal((await call(TOKEN,"/v1/company/financials")).status,403);
  assert.equal((await call(TOKEN,"/v1/jobs/"+id(2))).status,403);
});
