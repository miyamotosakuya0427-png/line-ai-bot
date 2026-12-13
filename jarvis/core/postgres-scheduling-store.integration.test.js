"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {createPostgresSchedulingStore}=require("./postgres-scheduling-store");
const {createPostgresLodgingStore}=require("./postgres-lodging-store");

const url=process.env.JARVIS_SCHEDULING_TEST_DATABASE_URL||"";
const enabled=Boolean(url)&&process.env.JARVIS_ALLOW_TEST_SCHEMA_RESET==="yes";

test("real PostgreSQL reservation store persists state and append-only audit with concurrent transition fencing",{skip:!enabled},async()=>{
 const {Pool}=require("pg");
 const parsed=new URL(url),database=decodeURIComponent(parsed.pathname.replace(/^\//,""));
 if(!["localhost","127.0.0.1","::1"].includes(parsed.hostname))throw new Error("Scheduling integration tests are restricted to local PostgreSQL; remote databases are prohibited");
 if(!/(^|[_-])test([_-]|$)/i.test(database))throw new Error("Test database name must include test");
 const pool=new Pool({connectionString:url,max:8,ssl:parsed.searchParams.get("sslmode")==="disable"?false:{rejectUnauthorized:true}});
 try{
  await pool.query("DROP SCHEMA IF EXISTS jarvis CASCADE");
  const fs=require("node:fs/promises"),path=require("node:path"),root=path.join(__dirname,"..");
  for(const file of ["0001_neon_event_store.sql","0003_append_only_event_ledger.sql","0006_scheduling_reservation_store.sql"])await pool.query(await fs.readFile(path.join(root,"migrations",file),"utf8"));
  const store=createPostgresSchedulingStore({pool});
  const record={id:"reservation-fixture-1",type:"reservation",state:"proposed",operationHash:"a".repeat(64),idempotencyKey:"fixture-key-1",createdAt:"2026-11-18T00:00:00.000Z",updatedAt:"2026-11-18T00:00:00.000Z",proposal:{title:"Synthetic fixture"}};
  const created=await store.create(record);
  assert.equal(created.version,1);
  assert.equal((await store.create(record)).id,record.id,"idempotent create returns existing record");
  const attempts=await Promise.allSettled([
   store.update(record.id,{state:"approval_pending",approvalId:"approval-a"}),
   store.update(record.id,{state:"approval_pending",approvalId:"approval-b"})
  ]);
  assert.equal(attempts.filter(x=>x.status==="fulfilled").length,1,"only one concurrent state transition may win");
  const current=await store.get(record.id);
  assert.equal(current.state,"approval_pending");
  assert.equal(current.version,2);
  const audit=await pool.query("SELECT event_type,payload FROM jarvis.events WHERE aggregate_type='reservation_audit' AND aggregate_id=$1 ORDER BY aggregate_version",[record.id]);
  assert.equal(audit.rows.length,2,"creation and state transition are both audited");
  const lodgingStore=createPostgresLodgingStore({pool});
  await lodgingStore.init();
  const offer={id:"provider-a:listing-1",providerId:"provider-a",title:"Synthetic whole-home stay",totalPrice:{amount:42000,currency:"JPY"},createdAt:"2026-12-13T00:00:00.000Z"};
  const savedOffer=await lodgingStore.saveOffer(offer);
  assert.equal(savedOffer.id,offer.id);
  assert.equal((await lodgingStore.saveOffer(offer)).id,offer.id,"offer save is idempotent");
  assert.equal((await lodgingStore.getOffer(offer.id)).providerId,"provider-a");

  const preparation={id:"lodging-preparation-fixture-1",offerId:offer.id,providerId:"provider-a",state:"awaiting_owner_approval",quoteDigest:"b".repeat(64),idempotencyKey:"lodging-fixture-key-1",quote:{totalPrice:{amount:42000,currency:"JPY"}}};
  await lodgingStore.savePreparation(preparation);
  assert.equal((await lodgingStore.getPreparation(preparation.id)).state,"awaiting_owner_approval");
  await lodgingStore.savePreparation({...preparation,state:"confirmed",updatedAt:"2026-12-13T00:01:00.000Z"});
  assert.equal((await lodgingStore.getPreparation(preparation.id)).state,"confirmed");

  const lodgingReservation={id:preparation.id,providerId:"provider-a",state:"approval_pending",quoteDigest:preparation.quoteDigest,idempotencyKey:preparation.idempotencyKey,paymentMode:"pay_at_property",paymentRequired:false,approvedBy:"owner-1",approvalId:"approval-1"};
  await lodgingStore.saveReservation(lodgingReservation);
  await lodgingStore.updateReservation(lodgingReservation.id,{...lodgingReservation,state:"outcome_unknown",dispatchMayHaveStartedAt:"2026-12-13T00:02:00.000Z"});
  await lodgingStore.updateReservation(lodgingReservation.id,{...lodgingReservation,state:"confirmed",reservationId:"BOOK-1001"});
  assert.equal((await lodgingStore.getReservation(lodgingReservation.id)).state,"confirmed");
  const lodgingAudit=await pool.query("SELECT COUNT(*)::int AS count FROM jarvis.events WHERE aggregate_type='lodging_audit'");
  assert.ok(lodgingAudit.rows[0].count>=4,"lodging state changes have append-only audit entries");

  await assert.rejects(pool.query("UPDATE jarvis.events SET event_type='tampered' WHERE aggregate_type='reservation' AND aggregate_id=$1",[record.id]),/append-only/);
  await assert.rejects(pool.query("DELETE FROM jarvis.events WHERE aggregate_type='lodging_reservation' AND aggregate_id=$1",[lodgingReservation.id]),/append-only/);
 } finally {try{await pool.query("DROP SCHEMA IF EXISTS jarvis CASCADE");}finally{await pool.end();}}
});
