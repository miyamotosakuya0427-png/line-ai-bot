"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { assertLoopbackTarget, applyMigration, MIGRATION_FILES, MIGRATION_LOCK_KEY, runMigrations } = require("./migrate-postgres");

test("migration CLI accepts PostgreSQL loopback targets only", () => {
  assert.equal(assertLoopbackTarget("postgres://postgres:postgres@localhost:5432/jarvis_test").hostname, "localhost");
  assert.equal(assertLoopbackTarget("postgres://postgres:postgres@127.0.0.1:5432/jarvis_test").hostname, "127.0.0.1");
  assert.equal(assertLoopbackTarget("postgres://postgres:postgres@[::1]:5432/jarvis_test").hostname.replace(/^\[|\]$/g, ""), "::1");
  assert.throws(() => assertLoopbackTarget("postgres://user:pass@db.example.com:5432/prod"), /loopback/);
  assert.throws(() => assertLoopbackTarget("postgres://user:pass@localhost:5432/prod?host=db.example.com"), /overrides/);
  assert.throws(() => assertLoopbackTarget("https://localhost/prod"), /PostgreSQL/);
});

test("migration CLI fixes the complete ordered migration set 0001-0012", async () => {
  assert.equal(MIGRATION_FILES.length, 12);
  assert.equal(MIGRATION_FILES.at(-1), "0012_owner_audit_request_action_unique.sql");
  await assert.rejects(runMigrations({ pool: { connect() {} }, files: MIGRATION_FILES.slice(0, 9) }), /complete ordered/);
});

test("failed migration rolls back and does not expose database error details", async () => {
  const statements = [];
  const pool = {
    async connect() {
      return {
        async query(sql) {
          statements.push(sql);
          if (sql.includes("FORCED_MIGRATION_FAILURE")) throw new Error("private connection detail");
          return { rows: [] };
        },
        release() {}
      };
    }
  };
  await assert.rejects(
    applyMigration(pool, "9999_fixture_failure.sql", "SELECT FORCED_MIGRATION_FAILURE"),
    /Invalid migration filename/
  );
  assert.deepEqual(statements, []);
});

test("migration transaction rolls back on SQL failure", async () => {
  const statements = [];
  const pool = {
    async connect() {
      return {
        async query(sql) {
          statements.push(sql);
          if (sql.includes("FORCED_MIGRATION_FAILURE")) throw new Error("private connection detail");
          return { rows: [] };
        },
        release() {}
      };
    }
  };
  // Exercise the public helper with an allowlisted file; SQL failure is simulated by the fake client.
  await assert.rejects(
    applyMigration(pool, MIGRATION_FILES[0], "SELECT FORCED_MIGRATION_FAILURE"),
    /Migration 0001_neon_event_store.sql failed; its transaction was rolled back/
  );
  assert.deepEqual(statements, ["BEGIN", "SELECT FORCED_MIGRATION_FAILURE", "ROLLBACK"]);
  assert.equal(statements.some(sql => sql.includes("private connection detail")), false);
});

test("runner serializes with a session advisory lock and skips recorded migrations", async () => {
  const calls = [];
  let migrationIndex = 0;
  const client = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("to_regclass")) return { rows: [{ migrations: "jarvis.schema_migrations" }] };
      if (sql.includes("SELECT EXISTS") && sql.includes("WHERE version")) {
        return { rows: [{ applied: true }] };
      }
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const result = await runMigrations({
    pool: { async connect() { return client; } },
    migrationDir: "/nonexistent-unused-migrations"
  });
  assert.equal(result.count, 12);
  assert.equal(result.skipped.length, 12);
  assert.equal(result.applied.length, 0);
  assert.deepEqual(calls[0], { sql: "SELECT pg_advisory_lock($1)", params: [MIGRATION_LOCK_KEY] });
  assert.ok(calls.some(call => call.sql === "SELECT pg_advisory_unlock($1)"));
  assert.equal(calls.at(-1).sql, "RELEASE");
});
