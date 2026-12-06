"use strict";

const ALLOWED_METADATA_KEYS = new Set([
  "resource_type", "resource_id", "action", "decision", "status", "reason_code",
  "department_id", "worker_id", "project_id", "conversation_id", "approval_id", "job_id"
]);
const SENSITIVE_KEY = /(?:token|secret|password|authorization|cookie|credential|private.?key|api.?key|jwt|bearer)/i;
const SENSITIVE_VALUE = /(?:bearer\s+[A-Za-z0-9._~-]{12,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.)/i;
const MAX_METADATA_BYTES = 4096;
const MAX_DEPTH = 3;
const MAX_STRING_LENGTH = 256;

function validateMetadata(metadata) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
      (Object.getPrototypeOf(metadata) !== Object.prototype && Object.getPrototypeOf(metadata) !== null)) {
    throw new Error("OWNER_AUDIT_METADATA_INVALID");
  }
  const seen = new WeakSet();
  const visit = (value, depth) => {
    if (depth > MAX_DEPTH) throw new Error("OWNER_AUDIT_METADATA_TOO_DEEP");
    if (value === null || typeof value === "boolean") return;
    if (typeof value === "string") {
      if (value.length > MAX_STRING_LENGTH || SENSITIVE_VALUE.test(value)) throw new Error("OWNER_AUDIT_METADATA_SENSITIVE");
      return;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new Error("OWNER_AUDIT_METADATA_INVALID");
      return;
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) throw new Error("OWNER_AUDIT_METADATA_INVALID");
      seen.add(value);
      for (const entry of value) visit(entry, depth + 1);
      seen.delete(value);
      return;
    }
    if (typeof value !== "object" || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
      throw new Error("OWNER_AUDIT_METADATA_INVALID");
    }
    if (seen.has(value)) throw new Error("OWNER_AUDIT_METADATA_INVALID");
    seen.add(value);
    for (const [key, entry] of Object.entries(value)) {
      if (!ALLOWED_METADATA_KEYS.has(key) || SENSITIVE_KEY.test(key)) throw new Error("OWNER_AUDIT_METADATA_KEY_DENIED");
      visit(entry, depth + 1);
    }
    seen.delete(value);
  };
  visit(metadata, 0);
  let encoded;
  try { encoded = JSON.stringify(metadata); } catch { throw new Error("OWNER_AUDIT_METADATA_INVALID"); }
  if (Buffer.byteLength(encoded, "utf8") > MAX_METADATA_BYTES) throw new Error("OWNER_AUDIT_METADATA_TOO_LARGE");
  return encoded;
}

function validText(value, max, code) {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(code);
  return value.trim();
}

function createOwnerAuditStore({ pool, isVerifiedIdentity } = {}) {
  if (!pool || typeof pool.connect !== "function") throw new Error("PostgreSQL pool is required");
  if (typeof isVerifiedIdentity !== "function") throw new Error("OIDC identity verifier is required");
  const transactionClients = new WeakSet();

  async function withTransaction(callback) {
    if (typeof callback !== "function") throw new Error("Transaction callback is required");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      transactionClients.add(client);
      const result = await callback(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch {}
      throw error;
    } finally {
      transactionClients.delete(client);
      client.release();
    }
  }

  async function appendEvent({ client, actorKind, identity = null, requestId = null, action, metadata = {} } = {}) {
    if (!client || !transactionClients.has(client)) throw new Error("OWNER_AUDIT_TRANSACTION_REQUIRED");
    const safeAction = validText(action, 120, "OWNER_AUDIT_ACTION_INVALID");
    const encodedMetadata = validateMetadata(metadata);
    let issuer = null;
    let subject = null;
    let safeRequestId = null;

    if (actorKind === "oidc_owner") {
      if (!identity || !isVerifiedIdentity(identity)) throw new Error("OWNER_AUDIT_IDENTITY_UNVERIFIED");
      issuer = validText(identity.issuer, 512, "OWNER_AUDIT_IDENTITY_INVALID");
      subject = validText(identity.subject, 255, "OWNER_AUDIT_IDENTITY_INVALID");
      safeRequestId = validText(identity.requestId, 128, "OWNER_AUDIT_REQUEST_ID_REQUIRED");
    } else if (actorKind === "system" || actorKind === "legacy_shared_owner_token") {
      if (identity !== null) throw new Error("OWNER_AUDIT_IDENTITY_NOT_ALLOWED");
      if (requestId !== null && requestId !== undefined) safeRequestId = validText(requestId, 128, "OWNER_AUDIT_REQUEST_ID_INVALID");
    } else {
      throw new Error("OWNER_AUDIT_ACTOR_KIND_INVALID");
    }

    try {
      const result = await client.query(
        "INSERT INTO jarvis.owner_audit_events(actor_kind, operator_issuer, operator_subject, request_id, action, metadata) VALUES($1,$2,$3,$4,$5,$6::jsonb) RETURNING audit_event_id, occurred_at",
        [actorKind, issuer, subject, safeRequestId, safeAction, encodedMetadata]
      );
      if (result.rowCount !== 1 || !result.rows?.[0]) throw new Error("OWNER_AUDIT_INSERT_FAILED");
      return { auditEventId: result.rows[0].audit_event_id, occurredAt: result.rows[0].occurred_at };
    } catch {
      throw new Error("OWNER_AUDIT_WRITE_FAILED");
    }
  }

  return Object.freeze({
    withTransaction,
    appendEvent,
    appendOwnerEvent(input = {}) {
      return appendEvent({ ...input, actorKind: "oidc_owner" });
    },
    appendSystemEvent(input = {}) {
      return appendEvent({ ...input, actorKind: "system", identity: null });
    },
    appendLegacyEvent(input = {}) {
      return appendEvent({ ...input, actorKind: "legacy_shared_owner_token", identity: null });
    }
  });
}

module.exports = { ALLOWED_METADATA_KEYS, MAX_METADATA_BYTES, MAX_DEPTH, MAX_STRING_LENGTH, validateMetadata, createOwnerAuditStore };
