"use strict";

const crypto = require("node:crypto");

const TYPES = Object.freeze({
  offer: "lodging_offer",
  preparation: "lodging_preparation",
  reservation: "lodging_reservation",
  audit: "lodging_audit"
});
const PREPARATION_TRANSITIONS = Object.freeze({
  awaiting_owner_approval: new Set(["reapproval_required", "confirmed"]),
  reapproval_required: new Set([]),
  confirmed: new Set([])
});
const RESERVATION_TRANSITIONS = Object.freeze({
  approval_pending: new Set(["outcome_unknown", "failed"]),
  outcome_unknown: new Set(["confirmed", "failed"]),
  confirmed: new Set([]),
  failed: new Set([])
});
function stable(value) {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + stable(value[k])).join(",") + "}";
  return JSON.stringify(value);
}
function digest(value) {
  return crypto.createHash("sha256").update(stable(value)).digest("hex");
}
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function createPostgresLodgingStore({ pool, clock = () => new Date().toISOString() } = {}) {
  if (!pool || typeof pool.connect !== "function" || typeof pool.query !== "function") throw new Error("PostgreSQL pool is required");
  let initialized = false;

  async function init() {
    if (initialized) return;
    const result = await pool.query(
      "SELECT to_regclass('jarvis.events') AS events, EXISTS(SELECT 1 FROM jarvis.schema_migrations WHERE version='0006_scheduling_reservation_store') AS migration"
    );
    if (!result.rows[0]?.events || result.rows[0]?.migration !== true) throw new Error("Scheduling reservation migration 0006 is not installed");
    initialized = true;
  }
  async function tx(fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const value = await fn(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch {}
      throw error;
    } finally {
      client.release();
    }
  }
  async function lock(client, key) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
  }
  async function latest(client, type, id) {
    const result = await client.query(
      "SELECT aggregate_version,payload FROM jarvis.events WHERE aggregate_type=$1 AND aggregate_id=$2 ORDER BY aggregate_version DESC LIMIT 1",
      [type, id]
    );
    return result.rows[0] ? { version: Number(result.rows[0].aggregate_version), record: result.rows[0].payload } : null;
  }
  async function append(client, type, id, eventType, payload, idempotencyKey) {
    const result = await client.query(
      "SELECT COALESCE(MAX(aggregate_version),0)::bigint AS version FROM jarvis.events WHERE aggregate_type=$1 AND aggregate_id=$2",
      [type, id]
    );
    const version = Number(result.rows[0].version) + 1;
    await client.query(
      "INSERT INTO jarvis.events(aggregate_type,aggregate_id,aggregate_version,event_type,payload,idempotency_key,created_at) VALUES($1,$2,$3,$4,$5::jsonb,$6,$7)",
      [type, id, version, eventType, JSON.stringify(payload), idempotencyKey || null, clock()]
    );
    return version;
  }
  async function audit(client, id, action, record, actor = "system") {
    await lock(client, "lodging-audit:" + id);
    await append(client, TYPES.audit, id, "lodging_" + action, {
      resourceId: id, action, actor, state: record.state || "created",
      recordDigest: digest(record), at: clock()
    }, null);
  }
  async function get(type, id) {
    await init();
    const result = await pool.query(
      "SELECT aggregate_version,payload FROM jarvis.events WHERE aggregate_type=$1 AND aggregate_id=$2 ORDER BY aggregate_version DESC LIMIT 1",
      [type, id]
    );
    return result.rows[0] ? { ...clone(result.rows[0].payload), version: Number(result.rows[0].aggregate_version) } : null;
  }

  return {
    async init() { await init(); return { ok: true }; },
    async saveOffer(offer) {
      await init();
      if (!offer || typeof offer.id !== "string" || !offer.id.trim() || offer.id.length > 200 || typeof offer.providerId !== "string") throw new Error("Invalid lodging offer");
      return tx(async client => {
        await lock(client, "lodging-offer:" + offer.id);
        const current = await latest(client, TYPES.offer, offer.id);
        if (current) {
          if (digest(current.record) !== digest(offer)) throw new Error("Lodging offer identifier conflict");
          return { ...clone(current.record), version: current.version };
        }
        const version = await append(client, TYPES.offer, offer.id, "created", offer, "lodging-offer:" + offer.id);
        await audit(client, offer.id, "offer_created", offer, offer.providerId);
        return { ...clone(offer), version };
      });
    },
    async getOffer(id) { return get(TYPES.offer, id); },
    async savePreparation(preparation) {
      await init();
      if (!preparation || typeof preparation.id !== "string" || !preparation.id.trim() || !Object.hasOwn(PREPARATION_TRANSITIONS, preparation.state)) throw new Error("Invalid lodging preparation");
      return tx(async client => {
        await lock(client, "lodging-preparation:" + preparation.id);
        const current = await latest(client, TYPES.preparation, preparation.id);
        if (!current) {
          const version = await append(client, TYPES.preparation, preparation.id, "created", preparation, "lodging-preparation:" + preparation.id);
          await audit(client, preparation.id, "preparation_created", preparation, "owner-approval-pending");
          return { ...clone(preparation), version };
        }
        const previous = current.record;
        if (previous.id !== preparation.id || previous.offerId !== preparation.offerId ||
            previous.providerId !== preparation.providerId || previous.quoteDigest !== preparation.quoteDigest ||
            previous.idempotencyKey !== preparation.idempotencyKey) throw new Error("Lodging preparation immutable fields changed");
        if (previous.state === preparation.state && digest(previous) === digest(preparation)) return { ...clone(previous), version: current.version };
        if (!PREPARATION_TRANSITIONS[previous.state]?.has(preparation.state)) throw new Error("Invalid lodging preparation transition");
        const version = await append(client, TYPES.preparation, preparation.id, "state_changed", preparation, null);
        await audit(client, preparation.id, "preparation_state_changed", preparation, "owner");
        return { ...clone(preparation), version };
      });
    },
    async getPreparation(id) { return get(TYPES.preparation, id); },
    async saveReservation(reservation) {
      await init();
      if (!reservation || typeof reservation.id !== "string" || !reservation.id.trim() ||
          reservation.state !== "approval_pending" || typeof reservation.idempotencyKey !== "string" || !reservation.idempotencyKey.trim()) {
        throw new Error("Invalid lodging reservation");
      }
      return tx(async client => {
        await lock(client, "lodging-reservation-idempotency:" + reservation.idempotencyKey);
        const duplicate = await client.query(
          "SELECT aggregate_id FROM jarvis.events WHERE aggregate_type=$1 AND payload->>'idempotencyKey'=$2 ORDER BY created_at DESC LIMIT 1",
          [TYPES.reservation, reservation.idempotencyKey]
        );
        if (duplicate.rows[0]) {
          if (duplicate.rows[0].aggregate_id !== reservation.id) throw new Error("Lodging reservation idempotency conflict");
          const current = await latest(client, TYPES.reservation, reservation.id);
          return current ? { ...clone(current.record), version: current.version } : null;
        }
        await lock(client, "lodging-reservation:" + reservation.id);
        const existing = await latest(client, TYPES.reservation, reservation.id);
        if (existing) throw new Error("Lodging reservation already exists");
        const version = await append(client, TYPES.reservation, reservation.id, "created", reservation, reservation.idempotencyKey);
        await audit(client, reservation.id, "reservation_created", reservation, reservation.approvedBy || "owner");
        return { ...clone(reservation), version };
      });
    },
    async getReservation(id) { return get(TYPES.reservation, id); },
    async updateReservation(id, next) {
      await init();
      if (typeof id !== "string" || !id.trim() || !next || typeof next !== "object" || Array.isArray(next)) throw new Error("Invalid lodging reservation update");
      return tx(async client => {
        await lock(client, "lodging-reservation:" + id);
        const current = await latest(client, TYPES.reservation, id);
        if (!current) return null;
        const previous = current.record;
        if (next.id !== id || next.idempotencyKey !== previous.idempotencyKey ||
            next.providerId !== previous.providerId || next.quoteDigest !== previous.quoteDigest) throw new Error("Lodging reservation immutable fields changed");
        if (!RESERVATION_TRANSITIONS[previous.state]?.has(next.state)) {
          if (previous.state === next.state && digest(previous) === digest(next)) return { ...clone(previous), version: current.version };
          throw new Error("Invalid lodging reservation transition or concurrent update");
        }
        const version = await append(client, TYPES.reservation, id, "state_changed", next, null);
        await audit(client, id, "reservation_state_changed", next, next.approvedBy || "owner");
        return { ...clone(next), version };
      });
    }
  };
}

module.exports = { createPostgresLodgingStore, TYPES, PREPARATION_TRANSITIONS, RESERVATION_TRANSITIONS, digest };
