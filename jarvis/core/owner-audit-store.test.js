"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createOwnerAuditStore, validateMetadata } = require("./owner-audit-store");
const { createPostgresTransactionRunner } = require("./postgres-transaction");

function fixture({ failInsert = false } = {}) {
  const statements = [];
  const client = {
    async query(sql, values) {
      statements.push({ sql, values });
      if (failInsert && sql.startsWith("INSERT INTO jarvis.owner_audit_events")) throw new Error("sensitive database detail");
      if (sql.startsWith("INSERT INTO jarvis.owner_audit_events")) return { rowCount: 1, rows: [{ audit_event_id: "7", occurred_at: "2026-12-06T00:00:00Z" }] };
      return { rowCount: 0, rows: [] };
    },
    release() { statements.push({ sql: "RELEASE" }); }
  };
  const pool = { async connect() { return client; } };
  const identity = Object.freeze({ issuer: "https://issuer.example", subject: "owner-subject-1", requestId: "req-1" });
  const transactions = createPostgresTransactionRunner(pool);
  const store = createOwnerAuditStore({ isVerifiedIdentity: value => value === identity, isTransactionClient: transactions.isTransactionClient });
  return { store, transactions, identity, statements };
}

test("metadata allowlist, size, depth and sensitive values fail closed", () => {
  assert.doesNotThrow(() => validateMetadata({ action: "approve", project_id: "p1", status: "accepted" }));
  assert.throws(() => validateMetadata({ unexpected: "value" }), /KEY_DENIED/);
  assert.throws(() => validateMetadata({ action: "x".repeat(257) }), /STRING_TOO_LONG/);
  assert.throws(() => validateMetadata({ action: { decision: { status: { reason_code: "x" } } } }), /TOO_DEEP/);
  assert.throws(() => validateMetadata({ resource_id: "Bearer abcdefghijklmnopqrstuvwxyz" }), /SENSITIVE/);
  assert.throws(() => validateMetadata([]), /INVALID/);
  const cyclic = { action: null }; cyclic.action = cyclic;
  assert.throws(() => validateMetadata(cyclic), /INVALID/);
  assert.throws(() => validateMetadata({ action: Array(20).fill("x".repeat(256)) }), /TOO_LARGE/);
});

test("Owner audit accepts only a verifier-issued identity and a transaction client", async () => {
  const { store, transactions, identity, statements } = fixture();
  await assert.rejects(store.appendOwnerEvent({ client: {}, identity, action: "owner.approve" }), /TRANSACTION_REQUIRED/);
  await transactions.withTransaction(async client => {
    await assert.rejects(store.appendOwnerEvent({
      client,
      identity: { issuer: identity.issuer, subject: identity.subject, requestId: identity.requestId },
      action: "owner.approve"
    }), /IDENTITY_UNVERIFIED/);
    return store.appendOwnerEvent({ client, identity, action: "owner.approve", metadata: { action: "approve" } });
  });
  assert.equal(statements.filter(x => x.sql === "BEGIN").length, 1);
  assert.equal(statements.filter(x => x.sql === "COMMIT").length, 1);
  assert.equal(statements.filter(x => x.sql.startsWith("INSERT INTO jarvis.owner_audit_events")).length, 1);
});

test("audit insert failure rolls back and exposes only a safe error code", async () => {
  const { store, transactions, identity, statements } = fixture({ failInsert: true });
  await assert.rejects(transactions.withTransaction(client =>
    store.appendOwnerEvent({ client, identity, action: "owner.approve", metadata: {} })
  ), /OWNER_AUDIT_WRITE_FAILED/);
  assert.ok(statements.some(x => x.sql === "ROLLBACK"));
  assert.equal(statements.some(x => JSON.stringify(x).includes("sensitive database detail")), false);
});

test("system and legacy actors are explicitly distinguished", async () => {
  const { store, transactions, statements } = fixture();
  await transactions.withTransaction(async client => {
    await store.appendSystemEvent({ client, action: "system.reconcile", metadata: { status: "ok" } });
    await store.appendLegacyEvent({ client, action: "legacy.owner.action", requestId: "legacy-1", metadata: {} });
  });
  const inserts = statements.filter(x => x.sql.startsWith("INSERT INTO jarvis.owner_audit_events"));
  assert.equal(inserts.length, 2);
  assert.equal(inserts[0].values[0], "system");
  assert.equal(inserts[1].values[0], "legacy_shared_owner_token");
});
