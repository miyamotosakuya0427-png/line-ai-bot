"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");

const MIGRATION_FILES = Object.freeze([
  "0001_neon_event_store.sql",
  "0002_job_approval_stores.sql",
  "0003_append_only_event_ledger.sql",
  "0004_task_registry.sql",
  "0005_task_registry_scoped_dedupe.sql",
  "0006_scheduling_reservation_store.sql",
  "0007_execution_kernel_fencing.sql",
  "0008_worker_scope_grants.sql",
  "0009_task_event_outbox.sql",
  "0010_task_registry_agent_revocations.sql",
  "0011_owner_audit_identity.sql"
]);
const MIGRATION_LOCK_KEY = 0x4f4e454a; // "ONEJ"
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function assertLoopbackTarget(connectionString) {
  if (typeof connectionString !== "string" || !connectionString.trim()) {
    throw new Error("A local PostgreSQL connection string is required");
  }
  let parsed;
  try { parsed = new URL(connectionString); }
  catch { throw new Error("PostgreSQL connection string is invalid"); }
  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error("Only PostgreSQL connection strings are accepted");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error("PostgreSQL migrations are restricted to loopback hosts; remote databases are prohibited");
  }
  for (const key of ["host", "hostaddr", "service", "servicefile", "options"]) {
    if (parsed.searchParams.has(key)) {
      throw new Error("PostgreSQL connection-string overrides are prohibited");
    }
  }
  if (parsed.username === "" || parsed.pathname.length < 2) {
    throw new Error("A PostgreSQL user and database are required");
  }
  return parsed;
}

function validateMigration(filename, sql) {
  if (typeof filename !== "string" || !MIGRATION_FILES.includes(filename)) {
    throw new Error("Migration filename is not in the fixed 0001-0011 allowlist");
  }
  if (typeof sql !== "string" || !sql.trim()) throw new Error("Migration SQL is empty");
}

async function applyMigrationOnClient(client, filename, sql) {
  validateMigration(filename, sql);
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
    return { filename, committed: true };
  } catch {
    try { await client.query("ROLLBACK"); } catch {}
    throw new Error("Migration " + filename + " failed; its transaction was rolled back");
  }
}

async function applyMigration(pool, filename, sql) {
  if (!pool || typeof pool.connect !== "function") throw new Error("PostgreSQL pool is required");
  if (typeof filename !== "string" || !/^[0-9]{4}_[a-z0-9_]+\.sql$/.test(filename)) {
    throw new Error("Invalid migration filename");
  }
  if (typeof sql !== "string" || !sql.trim()) throw new Error("Migration SQL is empty");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
    return { filename, committed: true };
  } catch {
    try { await client.query("ROLLBACK"); } catch {}
    throw new Error("Migration " + filename + " failed; its transaction was rolled back");
  } finally {
    client.release();
  }
}

async function runMigrations({ pool, migrationDir = path.join(__dirname, "..", "migrations"), files = MIGRATION_FILES } = {}) {
  if (!pool || typeof pool.connect !== "function") throw new Error("PostgreSQL pool is required");
  if (!Array.isArray(files) || files.length !== MIGRATION_FILES.length ||
      files.some((file, index) => file !== MIGRATION_FILES[index])) {
    throw new Error("The complete ordered ONE JARVIS migration set 0001-0011 is required");
  }

  const client = await pool.connect();
  const applied = [];
  const skipped = [];
  let lockHeld = false;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    lockHeld = true;
    for (const filename of files) {
      const version = filename.slice(0, -4);
      const table = await client.query("SELECT to_regclass('jarvis.schema_migrations') AS migrations");
      if (table.rows[0]?.migrations) {
        const existing = await client.query(
          "SELECT EXISTS(SELECT 1 FROM jarvis.schema_migrations WHERE version = $1) AS applied",
          [version]
        );
        if (existing.rows[0]?.applied === true) {
          skipped.push(filename);
          continue;
        }
      } else if (filename !== MIGRATION_FILES[0]) {
        throw new Error("Migration history is missing before " + filename + "; refusing an unsafe partial replay");
      }

      const sql = await fs.readFile(path.join(migrationDir, filename), "utf8");
      await applyMigrationOnClient(client, filename, sql);
      const recorded = await client.query(
        "SELECT EXISTS(SELECT 1 FROM jarvis.schema_migrations WHERE version = $1) AS applied",
        [version]
      );
      if (recorded.rows[0]?.applied !== true) {
        throw new Error("Migration " + filename + " did not record its version");
      }
      applied.push(filename);
    }
    return { applied, skipped, count: applied.length + skipped.length };
  } finally {
    if (lockHeld) {
      try { await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]); } catch {}
    }
    client.release();
  }
}

async function main() {
  const connectionString = process.env.DATABASE_URL_UNPOOLED || process.env.DATABASE_URL || "";
  assertLoopbackTarget(connectionString);
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString, max: 2, ssl: false, application_name: "one-jarvis-migration-cli" });
  try {
    const result = await runMigrations({ pool });
    process.stdout.write("ONE JARVIS local migrations verified: " + result.count +
      " versions (applied " + result.applied.length + ", already present " + result.skipped.length + ").\n");
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  });
}

module.exports = { MIGRATION_FILES, MIGRATION_LOCK_KEY, assertLoopbackTarget, applyMigration, runMigrations };
