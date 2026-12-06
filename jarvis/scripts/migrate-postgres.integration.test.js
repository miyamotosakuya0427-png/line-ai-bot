"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const connectionString = process.env.JARVIS_MIGRATION_TEST_DATABASE_URL || "";
const enabled = Boolean(connectionString) && process.env.JARVIS_ALLOW_TEST_SCHEMA_RESET === "yes";

test("PostgreSQL migrations 0001-0012 apply and rerun safely in an isolated loopback test database", { skip: !enabled }, async () => {
  const { Pool } = require("pg");
  const { assertLoopbackTarget, MIGRATION_FILES, runMigrations } = require("./migrate-postgres");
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
    await assert.rejects(pool.query("UPDATE jarvis.owner_audit_events SET action='tampered' WHERE audit_event_id=$1", [id]), /append-only/);
    await assert.rejects(pool.query("DELETE FROM jarvis.owner_audit_events WHERE audit_event_id=$1", [id]), /append-only/);
    await assert.rejects(pool.query("TRUNCATE TABLE jarvis.owner_audit_events"), /append-only/);

    await assert.rejects(pool.query("CREATE TABLE jarvis.rollback_probe(id integer); SELECT 1 / 0"));
    assert.equal((await pool.query("SELECT to_regclass('jarvis.rollback_probe') AS probe")).rows[0].probe, null);
    assert.deepEqual(await operational.init(), { ok: true });
    assert.equal((await eventStore.health()).ok, true);
  } finally {
    try { await pool.query("DROP SCHEMA IF EXISTS jarvis CASCADE"); }
    finally { await pool.end(); }
  }
});
