"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const connectionString = process.env.JARVIS_MIGRATION_TEST_DATABASE_URL || "";
const enabled = Boolean(connectionString) && process.env.JARVIS_ALLOW_TEST_SCHEMA_RESET === "yes";

test("PostgreSQL migrations 0001-0012 apply and rerun safely in an isolated loopback test database", { skip: !enabled }, async () => {
  const { Pool } = require("pg");
  const { assertLoopbackTarget, applyMigration, MIGRATION_FILES, runMigrations } = require("./migrate-postgres");
  const parsed = assertLoopbackTarget(connectionString);
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!/(^|[_-])test([_-]|$)/i.test(database)) throw new Error("Migration integration database name must include test");
  const pool = new Pool({ connectionString, max: 2, ssl: false, application_name: "one-jarvis-migration-integration-test" });
  try {
    await pool.query("CREATE TABLE IF NOT EXISTS public.one_jarvis_migration_fixture (id integer PRIMARY KEY)");
    await pool.query("INSERT INTO public.one_jarvis_migration_fixture(id) VALUES (1) ON CONFLICT (id) DO NOTHING");
    await pool.query("DROP SCHEMA IF EXISTS jarvis CASCADE");

    const { createPostgresEventStore } = require("../core/postgres-event-store");
    const { createPostgresOperationalStores } = require("../core/postgres-operational-stores");
    const eventStore = createPostgresEventStore({ pool });
    const operational = createPostgresOperationalStores({ pool });
    assert.equal((await eventStore.health()).ok, false);
    await assert.rejects(operational.init(), /not installed/);
    assert.equal((await pool.query("SELECT to_regclass('jarvis.events') AS events")).rows[0].events, null);

    const first = await runMigrations({ pool });
    assert.equal(first.count, 12);
    assert.deepEqual(first.applied, MIGRATION_FILES);
    const versions = await pool.query("SELECT version FROM jarvis.schema_migrations ORDER BY version");
    assert.deepEqual(versions.rows.map(row => row.version), MIGRATION_FILES.map(file => file.slice(0, -4)));

    const second = await runMigrations({ pool });
    assert.equal(second.count, 12);
    assert.equal(second.applied.length, 0);
    assert.deepEqual(second.skipped, MIGRATION_FILES);
    const publicMarker = await pool.query("SELECT id FROM public.one_jarvis_migration_fixture WHERE id=1");
    assert.equal(publicMarker.rowCount, 1);

    const audit = await pool.query(
      "INSERT INTO jarvis.owner_audit_events(actor_kind, action, metadata) VALUES ('system', 'migration-rehearsal', '{\"resource_type\":\"fixture\"}'::jsonb) RETURNING audit_event_id"
    );
    assert.equal(audit.rowCount, 1);
    const id = audit.rows[0].audit_event_id;

    // A unique request_id + action pair must reject concurrent retries.
    const duplicateArgs = ["system", "parallel-request", "owner.parallel", "{}"];
    const duplicateSql = "INSERT INTO jarvis.owner_audit_events(actor_kind,request_id,action,metadata) VALUES($1,$2,$3,$4::jsonb)";
    const duplicateRace = await Promise.allSettled([
      pool.query(duplicateSql, duplicateArgs),
      pool.query(duplicateSql, duplicateArgs)
    ]);
    assert.equal(duplicateRace.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(duplicateRace.filter(result => result.status === "rejected").length, 1);

    // Prove business writes and the Owner audit row share one transaction.
    await pool.query("CREATE TABLE jarvis.owner_audit_business_fixture(id integer PRIMARY KEY)");
    await pool.query(
      "INSERT INTO jarvis.owner_audit_events(actor_kind,request_id,action,metadata) VALUES('system','atomic-request','owner.atomic','{}'::jsonb)"
    );
    const { createPostgresTransactionRunner } = require("../core/postgres-transaction");
    const { createOwnerAuditStore } = require("../core/owner-audit-store");
    const transactionRunner = createPostgresTransactionRunner(pool);
    const ownerIdentity = Object.freeze({ issuer: "https://mock-idp.example/", subject: "owner-subject", requestId: "atomic-request" });
    const ownerAudit = createOwnerAuditStore({
      isVerifiedIdentity: identity => identity === ownerIdentity,
      isTransactionClient: transactionRunner.isTransactionClient
    });
    await assert.rejects(transactionRunner.withTransaction(async client => {
      await client.query("INSERT INTO jarvis.owner_audit_business_fixture(id) VALUES(1)");
      await ownerAudit.appendOwnerEvent({ client, identity: ownerIdentity, action: "owner.atomic", metadata: { status: "approved" } });
    }), /OWNER_AUDIT_WRITE_FAILED/);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM jarvis.owner_audit_business_fixture")).rows[0].n, 0);

    // Provision and verify the least-privilege runtime role only in this isolated test DB.
    const runtimeRoleExists = await pool.query("SELECT 1 FROM pg_roles WHERE rolname='jarvis_runtime_test'");
    if (runtimeRoleExists.rowCount === 0) await pool.query("CREATE ROLE jarvis_runtime_test NOLOGIN");
    await pool.query("GRANT USAGE ON SCHEMA jarvis TO jarvis_runtime_test");
    await pool.query("GRANT SELECT, INSERT ON TABLE jarvis.owner_audit_events TO jarvis_runtime_test");
    await pool.query("GRANT USAGE, SELECT ON SEQUENCE jarvis.owner_audit_events_audit_event_id_seq TO jarvis_runtime_test");
    const roleFacts = await pool.query("SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname='jarvis_runtime_test'");
    assert.deepEqual(roleFacts.rows[0], { rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false });
    const runtimeClient = await pool.connect();
    try {
      await runtimeClient.query("SET ROLE jarvis_runtime_test");
      assert.equal((await runtimeClient.query("SELECT count(*) FROM jarvis.owner_audit_events")).rowCount, 1);
      await runtimeClient.query("INSERT INTO jarvis.owner_audit_events(actor_kind,action,metadata) VALUES('system','runtime-role-insert','{}'::jsonb)");
      await assert.rejects(runtimeClient.query("UPDATE jarvis.owner_audit_events SET action='forbidden'"), /(permission denied|must be owner)/);
      await assert.rejects(runtimeClient.query("DELETE FROM jarvis.owner_audit_events"), /(permission denied|must be owner)/);
      await assert.rejects(runtimeClient.query("TRUNCATE TABLE jarvis.owner_audit_events"), /(permission denied|must be owner)/);
      await assert.rejects(runtimeClient.query("CREATE TABLE jarvis.runtime_forbidden(id integer)"), /(permission denied|must be owner)/);
      await assert.rejects(runtimeClient.query("ALTER TABLE jarvis.owner_audit_events ADD COLUMN forbidden integer"), /(permission denied|must be owner)/);
      await assert.rejects(runtimeClient.query("DROP TABLE jarvis.owner_audit_events"), /(permission denied|must be owner)/);
    } finally {
      try { await runtimeClient.query("RESET ROLE"); } finally { runtimeClient.release(); }
    }
    await assert.rejects(pool.query("UPDATE jarvis.owner_audit_events SET action='tampered' WHERE audit_event_id=$1", [id]), /append-only/);
    await assert.rejects(pool.query("DELETE FROM jarvis.owner_audit_events WHERE audit_event_id=$1", [id]), /append-only/);
    await assert.rejects(pool.query("TRUNCATE TABLE jarvis.owner_audit_events"), /append-only/);

    await assert.rejects(applyMigration(pool, MIGRATION_FILES[11], "CREATE TABLE jarvis.rollback_probe(id integer); SELECT 1 / 0"));
    assert.equal((await pool.query("SELECT to_regclass('jarvis.rollback_probe') AS probe")).rows[0].probe, null);
    assert.deepEqual(await operational.init(), { ok: true });
    assert.equal((await eventStore.health()).ok, true);
  } finally {
    try { await pool.query("DROP SCHEMA IF EXISTS jarvis CASCADE"); }
    finally { await pool.end(); }
  }
});
