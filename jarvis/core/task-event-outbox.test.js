"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {createTaskEventOutbox}=require("./task-event-outbox");

function fixture(){
  const client=new EventEmitter();
  const calls=[];
  let releaseCalls=0,releaseError=null;
  client.query=async sql=>{calls.push(sql);return {rows:[]};};
  client.release=error=>{releaseCalls++;releaseError=error||null;};
  const pool=new EventEmitter();
  pool.query=async()=>({rows:[]});
  pool.connect=async()=>client;
  return {client,calls,pool,get releaseCalls(){return releaseCalls;},get releaseError(){return releaseError;}};
}
const tick=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test("LISTEN client backend termination is handled without an uncaught error and wakes replay",async()=>{
  const f=fixture(),wakeups=[];
  const outbox=createTaskEventOutbox({pool:f.pool});
  const close=await outbox.listen(async cursor=>{wakeups.push(cursor);});
  await tick(0); // initial LISTEN registration closes the replay/subscribe race
  f.client.emit("notification",{channel:"jarvis_task_events",payload:"7"});
  await tick(0);
  assert.deepEqual(wakeups,[0,7]);
  f.client.emit("error",Object.assign(new Error("simulated backend termination"),{code:"57P01"}));
  await tick(0);
  assert.deepEqual(wakeups,[0,7,0],"listener loss signals the SSE replay loop");
  assert.equal(f.releaseCalls,1,"lost checked-out client is released exactly once");
  assert.ok(f.releaseError,"lost client is destroyed rather than returned to the pool");
  await close();
  assert.equal(f.releaseCalls,1,"close after a connection error is idempotent");
});

test("normal LISTEN close unregisters notification and error handlers and releases once",async()=>{
  const f=fixture(),outbox=createTaskEventOutbox({pool:f.pool});
  const close=await outbox.listen(()=>{});
  await close();
  await close();
  assert.deepEqual(f.calls,["LISTEN jarvis_task_events","UNLISTEN jarvis_task_events"]);
  assert.equal(f.releaseCalls,1);
  assert.equal(f.releaseError,null);
  assert.equal(f.client.listenerCount("notification"),0);
  assert.equal(f.client.listenerCount("error"),0);
});

test("LISTEN setup failure is retried with a bounded backoff budget",async()=>{
  const pool=new EventEmitter();let connects=0,releases=0;
  pool.query=async()=>({rows:[]});
  pool.connect=async()=>{
    connects++;
    const client=new EventEmitter();
    client.query=async()=>{throw new Error("simulated LISTEN setup failure");};
    client.release=error=>{releases++;assert.ok(error);};
    return client;
  };
  const outbox=createTaskEventOutbox({pool,listenOptions:{retryBaseMs:1,retryMaxMs:2,maxRetries:2}});
  await assert.rejects(outbox.listen(()=>{}),/LISTEN/);
  assert.equal(connects,3,"initial attempt plus two bounded retries");
  assert.equal(releases,3,"every failed checked-out client is destroyed once");
  assert.equal(pool.listenerCount("error"),0,"failed setup removes the Pool error listener");
});

test("LISTEN reconnects once after client termination and wakes durable Outbox replay",async()=>{
  const pool=new EventEmitter(),first=new EventEmitter(),second=new EventEmitter();
  const calls=[[],[]],released=[0,0],wakeups=[];
  for(const [index,client] of [first,second].entries()){
    client.query=async sql=>{calls[index].push(sql);return {rows:[]};};
    client.release=()=>{released[index]++;};
  }
  let connects=0;
  pool.query=async()=>({rows:[]});
  pool.connect=async()=>[first,second][connects++];
  const outbox=createTaskEventOutbox({pool,listenOptions:{retryBaseMs:2,retryMaxMs:4,maxRetries:3}});
  const close=await outbox.listen(cursor=>{wakeups.push(cursor);});
  assert.equal(connects,1);
  first.emit("error",new Error("connection terminated"));
  await tick(20);
  assert.equal(connects,2,"a replacement client is acquired");
  assert.deepEqual(calls[1],["LISTEN jarvis_task_events"],"LISTEN registration is repeated");
  assert.deepEqual(wakeups,[0,0,0],"initial, disconnect and re-registration each trigger durable replay");
  assert.equal(released[0],1,"old client is destroyed once");
  assert.equal(close.getMetrics().listenRegistrationSuccesses,2);
  assert.equal(close.getMetrics().reconnects,1);
  assert.equal(close.getMetrics().listenerCount,1);
  await close();
  assert.deepEqual(calls[1],["LISTEN jarvis_task_events","UNLISTEN jarvis_task_events"]);
  assert.equal(released[1],1);
  assert.equal(close.getMetrics().listenerCount,0);
});

test("Pool error forces listener recovery without creating duplicate listeners",async()=>{
  const pool=new EventEmitter(),clients=[new EventEmitter(),new EventEmitter()];
  const registrations=[0,0],released=[0,0];let connects=0;
  clients.forEach((client,index)=>{
    client.query=async sql=>{if(sql==="LISTEN jarvis_task_events")registrations[index]++;return {rows:[]};};
    client.release=()=>{released[index]++;};
  });
  pool.query=async()=>({rows:[]});pool.connect=async()=>clients[connects++];
  const outbox=createTaskEventOutbox({pool,listenOptions:{retryBaseMs:2,retryMaxMs:4,maxRetries:3}});
  const close=await outbox.listen(()=>{});
  pool.emit("error",new Error("idle pool connection failed"));
  await tick(20);
  assert.equal(connects,2);
  assert.deepEqual(registrations,[1,1]);
  assert.deepEqual(released,[1,0]);
  assert.equal(close.getMetrics().listenerCount,1);
  await close();
  assert.equal(released[1],1);
});

test("LISTEN close cancels pending reconnect and removes Pool error handler",async()=>{
  const pool=new EventEmitter(),client=new EventEmitter();
  client.query=async()=>({rows:[]});client.release=()=>{};
  pool.query=async()=>({rows:[]});pool.connect=async()=>client;
  const outbox=createTaskEventOutbox({pool,listenOptions:{retryBaseMs:20,retryMaxMs:20,maxRetries:2}});
  const close=await outbox.listen(()=>{});
  client.emit("error",new Error("lost"));
  await close();
  await tick(30);
  assert.equal(pool.listenerCount("error"),0);
  assert.equal(close.getMetrics().listenerCount,0);
});

test("destroyed pg Client late socket error is consumed after the application handler is detached",async()=>{
  const pool=new EventEmitter(),client=new EventEmitter();let releaseCount=0;
  client.query=async()=>({rows:[]});
  client.release=error=>{
    releaseCount++;
    if(error){
      // Model pg-pool detaching application error listeners during release.
      client.removeAllListeners("error");
      queueMicrotask(()=>client.emit("error",new Error("late socket close")));
    }
  };
  pool.query=async()=>({rows:[]});pool.connect=async()=>client;
  const outbox=createTaskEventOutbox({pool,listenOptions:{maxRetries:0}});
  const close=await outbox.listen(()=>{});
  client.emit("error",new Error("backend terminated"));
  await tick(0);
  assert.equal(releaseCount,1);
  assert.equal(close.getMetrics().listenerCount,0);
  await close();
});

test("a reused PostgreSQL Client is released and guarded for its second checkout",async()=>{
  const f=fixture(),outbox=createTaskEventOutbox({pool:f.pool,listenOptions:{maxRetries:0}});
  const firstClose=await outbox.listen(()=>{});
  await firstClose();
  assert.equal(f.releaseCalls,1);
  const secondClose=await outbox.listen(()=>{});
  const failure=new Error("backend terminated after reuse");
  f.client.emit("error",failure);
  assert.equal(f.releaseCalls,2,"the second lease must be destroyed");
  assert.equal(f.releaseError,failure);
  assert.doesNotThrow(()=>f.client.emit("error",new Error("socket closed")));
  await secondClose();
  assert.equal(f.releaseCalls,2,"cleanup must not double-release");
});

test("LISTEN startup failure has an error guard during and after destructive release",async()=>{
  const f=fixture(),outbox=createTaskEventOutbox({pool:f.pool,listenOptions:{maxRetries:0}});
  f.client.query=async()=>{throw new Error("LISTEN failed");};
  let guardedDuringRelease=false;
  f.client.release=error=>{
    assert.ok(error);
    guardedDuringRelease=f.client.emit("error",new Error("release-time socket error"));
    f.client.removeAllListeners("error");
  };
  await assert.rejects(outbox.listen(()=>{}),/LISTEN/);
  assert.equal(guardedDuringRelease,true);
  assert.doesNotThrow(()=>f.client.emit("error",new Error("late socket error")));
});
