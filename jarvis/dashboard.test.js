"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const {dashboardPage}=require("./dashboard");

test("dashboard approval controls render and embedded JavaScript parses",()=>{
 const html=dashboardPage();
 assert.match(html,/id="approvals-panel"/);
 assert.match(html,/id="voice-panel"/);
 assert.match(html,/SpeechRecognition/);
 assert.match(html,/webkitSpeechRecognition/);
 assert.match(html,/speakAnswer/);
 assert.match(html,/常時録音・ウェイクワード待機は行いません/);
 assert.match(html,/内容を確認して「依頼を送信」/);
 assert.match(html,/id="approval-form"/);
 assert.match(html,/外部処理は実行されません/);
 assert.match(html,/AIに企画・台本下書きを依頼/);
 assert.match(html,/標準は8〜12分の長尺動画です/);
 assert.match(html,/証跡が揃わない限り/);
 assert.match(html,/AI下書きタスク/);
 assert.match(html,/v.planJob.result.answer/);
 assert.match(html,/台本を保存して次工程へ/);
 assert.match(html,/一次資料・数字・固有名詞の確認が必要/);
 assert.match(html,/needs_source_review/);
 assert.match(html,/scriptMetrics/);
 assert.match(html,/ナレーション：/);
 assert.match(html,/録音後に実測/);
 assert.match(html,/\/draft/);
 assert.match(html,/AIに企画・台本下書きを依頼/);
 assert.match(html,/\/v1\/content\/videos\//);
 const match=/<script>([\s\S]*?)<\/script>/.exec(html);
 assert.ok(match,"dashboard script must exist");
 assert.doesNotThrow(()=>new vm.Script(match[1]));
});

test("dashboard sends the owner token only to owner-only routes",()=>{
 const source=/function needsOwner\(path\)\{.*\}/.exec(dashboardPage())[0];
 const needsOwner=vm.runInNewContext("("+source+")");
 for(const path of ["/v1/company/financials","/v1/company/ask","/v1/approvals?limit=100","/v1/approvals/x/decision","/v1/content/approvals","/v1/content/videos/V01/review"])assert.equal(needsOwner(path),true,path);
 for(const path of ["/v1/jobs?limit=30","/v1/content/batches?limit=200","/v1/content/videos/V01/draft"])assert.equal(needsOwner(path),false,path);
});
