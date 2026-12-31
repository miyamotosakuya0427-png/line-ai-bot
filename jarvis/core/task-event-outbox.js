"use strict";

// Durable scoped replay. NOTIFY is only a wake-up hint; callers always read rows
// from the outbox, so missed notifications do not lose events.
function createTaskEventOutbox({pool,maxBatch=500,listenOptions={}}={}) {
  if(!pool||typeof pool.query!=="function"||typeof pool.connect!=="function")throw new Error("PostgreSQL pool is required");
  if(!Number.isInteger(maxBatch)||maxBatch<1||maxBatch>5000)throw new Error("Invalid outbox batch size");
  const retryBaseMs=Number.isInteger(listenOptions.retryBaseMs)?Math.max(1,listenOptions.retryBaseMs):250;
  const retryMaxMs=Number.isInteger(listenOptions.retryMaxMs)?Math.max(retryBaseMs,listenOptions.retryMaxMs):10000;
  const maxRetries=Number.isInteger(listenOptions.maxRetries)?Math.max(0,listenOptions.maxRetries):8;
  const metrics={listenRegistrations:0,listenRegistrationSuccesses:0,listenRegistrationFailures:0,reconnects:0,reconnectDurationMs:0,poolErrors:0,listenerCount:0};
  async function replay({projectId,conversationId,afterCursor=0,limit=100}={}) {
    if(typeof projectId!=="string"||!projectId.trim()||projectId.length>128||
       typeof conversationId!=="string"||!conversationId.trim()||conversationId.length>128||
       !Number.isSafeInteger(afterCursor)||afterCursor<0||!Number.isInteger(limit)||limit<1||limit>maxBatch) {
      throw new Error("Invalid scoped outbox cursor request");
    }
    const bounds=await pool.query(
      "SELECT COALESCE(MAX(scope_cursor),0)::bigint AS max_cursor FROM jarvis.task_event_outbox WHERE project_id=$1 AND conversation_id=$2",
      [projectId,conversationId]
    );
    const maxCursor=Number(bounds.rows[0]?.max_cursor||0);
    if(afterCursor>maxCursor)throw new Error("Outbox cursor is ahead of the authorized scope");
    const result=await pool.query(
      "SELECT o.scope_cursor,o.source_event_id,o.task_id,o.event_type,o.created_at,e.aggregate_version,e.payload " +
      "FROM jarvis.task_event_outbox o JOIN jarvis.events e ON e.event_id=o.source_event_id " +
      "WHERE o.project_id=$1 AND o.conversation_id=$2 AND o.scope_cursor>$3 " +
      "ORDER BY o.scope_cursor ASC LIMIT $4",
      [projectId,conversationId,afterCursor,limit]
    );
    let expected=afterCursor+1;
    for(const row of result.rows){
      if(Number(row.scope_cursor)!==expected)throw new Error("Durable outbox cursor gap detected");
      expected++;
    }
    return result.rows.map(row=>({
      cursor:Number(row.scope_cursor),eventId:Number(row.source_event_id),taskId:row.task_id,
      version:Number(row.aggregate_version),eventType:row.event_type,createdAt:row.created_at,
      payload:row.payload
    }));
  }
  async function listen(onWake) {
    if(typeof onWake!=="function")throw new Error("Notification callback is required");
    let closed=false,activeClient=null,activeCheckout=null,retryTimer=null,retryCount=0,reconnecting=false,initialResolve,initialReject;
    let initialSettled=false,closePromise=null,disconnectedAt=null;
    const startedAt=Date.now();
    const initialReady=new Promise((resolve,reject)=>{initialResolve=resolve;initialReject=reject;});
    const wake=cursor=>Promise.resolve().then(()=>onWake(cursor)).catch(()=>{});
    const backoff=attempt=>Math.min(retryMaxMs,retryBaseMs*Math.pow(2,Math.max(0,attempt-1)));
    const removeClient=client=>{
      if(!client)return;
      client.removeListener("notification",onNotification);
      client.removeListener("error",onClientError);
      client.removeListener("end",onClientEnd);
    };
    let activeGeneration=0;
    const terminalClientErrorGuard=()=>{};
    function releaseClient(checkout,error){
      if(!checkout||checkout.released)return;
      checkout.released=true;
      const {client}=checkout;
      // A pooled client can be reused. Release state belongs to this checkout,
      // not to the pg Client object. Keep a guard through destructive cleanup.
      if(error)client.on("error",terminalClientErrorGuard);
      try{client.release(error||undefined);}finally{
        if(error&&!client.listeners("error").includes(terminalClientErrorGuard)){
          client.on("error",terminalClientErrorGuard);
        }
      }
    }
    function onNotification(message){
      if(closed||!activeClient||message.channel!=="jarvis_task_events")return;
      const cursor=Number(message.payload);
      if(Number.isSafeInteger(cursor)&&cursor>0)wake(cursor);
    }
    function failClient(client,error){
      if(closed||client!==activeClient)return;
      const checkout=activeCheckout;
      activeClient=null;activeCheckout=null;
      if(disconnectedAt===null)disconnectedAt=Date.now();
      metrics.listenerCount=Math.max(0,metrics.listenerCount-1);
      // Install the terminal error listener before removing the lifecycle
      // listener: pg can emit a late socket error while release(error) is
      // destroying the client, including immediately after an "end" event.
      releaseClient(checkout,error||new Error("PostgreSQL LISTEN connection ended"));
      removeClient(client);
      wake(0);
      scheduleReconnect();
    }
    function onClientError(error){failClient(this,error);}
    function onClientEnd(){failClient(this,new Error("PostgreSQL LISTEN connection ended"));}
    function scheduleReconnect(){
      if(closed||retryTimer||reconnecting)return;
      if(retryCount>=maxRetries){
        if(!initialSettled){initialSettled=true;initialReject(new Error("PostgreSQL LISTEN retry limit reached"));}
        return;
      }
      retryCount++;
      metrics.reconnects++;
      retryTimer=setTimeout(()=>{
        retryTimer=null;
        void register(true);
      },backoff(retryCount));
    }
    async function register(isReconnect){
      if(closed||reconnecting||activeClient)return;
      reconnecting=true;
      metrics.listenRegistrations++;
      let client,checkout;
      try{
        client=await pool.connect();
        checkout={client,released:false};
        if(closed){releaseClient(checkout);return;}
        const generation=++activeGeneration;
        activeClient=client;activeCheckout=checkout;
        client.on("notification",onNotification);
        client.on("error",onClientError);
        client.on("end",onClientEnd);
        await client.query("LISTEN jarvis_task_events");
        if(closed||generation!==activeGeneration||activeClient!==client){
          removeClient(client);releaseClient(checkout);return;
        }
        metrics.listenRegistrationSuccesses++;
        metrics.listenerCount++;
        if(isReconnect){
          if(disconnectedAt!==null)metrics.reconnectDurationMs+=Date.now()-disconnectedAt;
          disconnectedAt=null;
          retryCount=0;
        }
        if(!initialSettled){initialSettled=true;initialResolve();}
        // Always replay durable Outbox after (re-)registration; NOTIFY is not
        // treated as the source of truth and a missed wake-up cannot lose rows.
        wake(0);
      }catch(error){
        metrics.listenRegistrationFailures++;
        if(client){
          if(activeCheckout===checkout){activeClient=null;activeCheckout=null;}
          metrics.listenerCount=0;
          removeClient(client);
          releaseClient(checkout,error);
        }
        if(!initialSettled&&retryCount>=maxRetries){initialSettled=true;initialReject(new Error("PostgreSQL LISTEN registration failed"));}
      }finally{
      reconnecting=false;
      // Schedule only after the current registration attempt has unwound.
      // This also starts the initial-failure retry sequence (retryCount is 0).
      if(!closed&&!activeClient&&!retryTimer)scheduleReconnect();
    }
    }
    const onPoolError=()=>{
      metrics.poolErrors++;
      if(!closed&&activeClient)failClient(activeClient,new Error("PostgreSQL pool reported a connection failure"));
      else if(!closed)scheduleReconnect();
    };
    pool.on?.("error",onPoolError);
    await register(false);
    try{await initialReady;}
    catch(error){
      closed=true;
      if(retryTimer)clearTimeout(retryTimer);
      pool.removeListener?.("error",onPoolError);
      throw error;
    }
    const close=async()=>{
      if(closePromise)return closePromise;
      closePromise=(async()=>{
        closed=true;
        if(retryTimer){clearTimeout(retryTimer);retryTimer=null;}
        pool.removeListener?.("error",onPoolError);
        const client=activeClient,checkout=activeCheckout;
        activeClient=null;activeCheckout=null;
        if(client)metrics.listenerCount=Math.max(0,metrics.listenerCount-1);
        if(client){
          let releaseError;
          try{await client.query("UNLISTEN jarvis_task_events");}catch(error){releaseError=error;}
          finally{releaseClient(checkout,releaseError);removeClient(client);}
        }
      })();
      return closePromise;
    };
    close.getMetrics=()=>({...metrics,active:!closed&&!!activeClient,uptimeMs:Date.now()-startedAt});
    return close;
  }
  return {replay,listen,getMetrics:()=>({...metrics})};
}
module.exports={createTaskEventOutbox};
