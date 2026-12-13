"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createLodgingReservationAgent, validateCriteria, policyAllows } = require("./lodging-reservation-agent");

const criteria = {
  checkIn: "2026-12-14", checkOut: "2026-12-19", guests: 1,
  maxTotalPrice: 50000, currency: "JPY", maxDriveMinutes: 40,
  origin: { latitude: 35.2301667, longitude: 135.0126389 },
  lodgingTypes: ["entire_place", "private_room", "guesthouse", "apartment", "house"]
};
function fixture({ paymentMode = "pay_at_property", createError = null, idempotency = true, quoteMutation = null, policyActions = ["search_availability", "verify_quote", "create_reservation"] } = {}) {
  const offers = new Map(), preparations = new Map(), reservations = new Map();
  let creates = 0;
  const store = {
    async saveOffer(value) { offers.set(value.id, value); return value; },
    async getOffer(id) { return offers.get(id) || null; },
    async savePreparation(value) { preparations.set(value.id, value); return value; },
    async getPreparation(id) { return preparations.get(id) || null; },
    async saveReservation(value) { reservations.set(value.id, value); return value; },
    async getReservation(id) { return reservations.get(id) || null; },
    async updateReservation(id, value) { reservations.set(id, value); return value; }
  };
  const quote = () => ({
    available: true,
    totalPrice: { amount: 42000, currency: "JPY", taxIncluded: true, feesIncluded: true },
    paymentMode,
    cancellationPolicy: "無料キャンセル：宿泊日の3日前まで"
  });
  const route = {
    policy: { status: "approved", automationMode: "official_api", termsReviewedAt: "2026-12-01", allowedActions: ["measure_drive_time"] },
    async getDriveTime() { return { minutes: 28, distanceKm: 19.4, source: "fake-router", checkedAt: "2026-12-13T00:00:00.000Z" }; }
  };
  const provider = {
    id: "provider-a",
    policy: { status: "approved", automationMode: "official_api", termsReviewedAt: "2026-12-01",
      allowedActions: policyActions, idempotencyVerifiedAt: "2026-12-01", reconciliationVerifiedAt: "2026-12-01" },
    supportsIdempotency: idempotency,
    async searchAvailability() {
      return [{
        id: "listing-1", title: "一棟貸しテスト宿", available: true,
        totalPrice: { amount: 42000, currency: "JPY", taxIncluded: true, feesIncluded: true },
        destination: { latitude: 35.25, longitude: 135.02 }, lodgingType: "entire_place", listingUrl: "https://example.test/listing/1",
        cancellationPolicy: "無料キャンセル：宿泊日の3日前まで", paymentMode
      }];
    },
    async checkAvailability() { return { available: true }; },
    async getQuote() { return quoteMutation ? quoteMutation(quote()) : quote(); },
    async createReservation() {
      creates++;
      if (createError) throw createError;
      return { confirmed: true, reservationId: "BOOK-1001", confirmationReference: "ABC123" };
    },
    async getReservationByIdempotencyKey() { return { confirmed: true, reservationId: "BOOK-1001" }; }
  };
  const authorizeApproval = async (approval, context) => approval?.operationHash === context.operationHash
    ? { approved: true, operationHash: context.operationHash, approvalId: "owner-approval-1", approverId: "owner-1" }
    : null;
  const agent = createLodgingReservationAgent({ providers: { "provider-a": provider }, route, store, authorizeApproval });
  return { agent, provider, route, store, offers, preparations, reservations, get creates() { return creates; } };
}

test("criteria validation rejects malformed dates, budgets, coordinates and drive limits", () => {
  assert.throws(() => validateCriteria({ ...criteria, checkOut: "2026-12-14" }), /dates/);
  assert.throws(() => validateCriteria({ ...criteria, maxTotalPrice: 0 }), /price/);
  assert.throws(() => validateCriteria({ ...criteria, maxDriveMinutes: 400 }), /driving time/);
  assert.throws(() => validateCriteria({ ...criteria, origin: { latitude: 100, longitude: 0 } }), /coordinate/);
});

test("provider automation is disabled unless terms and action policy are explicitly approved", () => {
  assert.equal(policyAllows({ policy: { status: "approved", automationMode: "official_api", termsReviewedAt: "2026-12-01", allowedActions: ["search_availability"] } }, "search_availability"), true);
  assert.equal(policyAllows({ policy: { status: "pending", automationMode: "official_api", termsReviewedAt: "2026-12-01", allowedActions: ["search_availability"] } }, "search_availability"), false);
  assert.equal(policyAllows({ policy: { status: "approved", automationMode: "manual_only", termsReviewedAt: "2026-12-01", allowedActions: ["search_availability"] } }, "search_availability"), false);
});

test("search returns only fully priced available offers inside budget and driving radius", async () => {
  const f = fixture();
  const result = await f.agent.searchOffers(criteria);
  assert.equal(result.offers.length, 1);
  assert.equal(result.offers[0].totalPrice.amount, 42000);
  assert.equal(result.offers[0].criteria.checkIn, criteria.checkIn);
  assert.equal(result.offers[0].id, "provider-a:listing-1");
});

test("search skips unapproved providers without calling them", async () => {
  const f = fixture();
  let called = false;
  f.provider.policy.status = "pending";
  f.provider.searchAvailability = async () => { called = true; return []; };
  const result = await f.agent.searchOffers(criteria);
  assert.equal(called, false);
  assert.deepEqual(result.providersSkipped, ["provider-a"]);
});

test("search rejects totals that omit taxes or fees and insecure listing URLs", async () => {
  const f = fixture();
  f.provider.searchAvailability = async () => [{
    id: "bad-1", title: "Incomplete price", available: true,
    totalPrice: { amount: 1000, currency: "JPY", taxIncluded: false, feesIncluded: true },
    driveMinutes: 1, lodgingType: "entire_place", listingUrl: "http://example.test",
    cancellationPolicy: "terms", paymentMode: "pay_at_property"
  }];
  const result = await f.agent.searchOffers(criteria);
  assert.equal(result.offers.length, 0);
});

test("prepare rechecks availability and creates an exact quote requiring owner approval", async () => {
  const f = fixture();
  const found = await f.agent.searchOffers(criteria);
  const result = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  assert.equal(result.status, "awaiting_owner_approval");
  assert.equal(result.preparation.paymentRequired, false);
  assert.equal(result.preparation.quote.totalPrice.amount, 42000);
  assert.equal(result.preparation.routeEvidence.minutes, 28);
});

test("prepare fails closed when the latest driving route exceeds the requested limit", async () => {
  const f = fixture();
  const found = await f.agent.searchOffers(criteria);
  f.route.getDriveTime = async () => ({ minutes: 55, distanceKm: 44, source: "fake-router", checkedAt: "2026-12-13T00:00:00.000Z" });
  const result = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  assert.equal(result.status, "outside_drive_limit");
});

test("prepare fails closed when availability is no longer available", async () => {
  const f = fixture();
  const found = await f.agent.searchOffers(criteria);
  f.provider.checkAvailability = async () => ({ available: false });
  const result = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  assert.equal(result.status, "unavailable");
});

test("booking cannot proceed without owner approval bound to the exact quote digest", async () => {
  const f = fixture();
  const found = await f.agent.searchOffers(criteria);
  const prep = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  await assert.rejects(f.agent.commitReservation({ preparationId: prep.preparation.id, approval: { approved: true } }), /Exact reservation approval/);
  assert.equal(f.creates, 0);
});

test("pay-at-property booking is created only after exact owner approval; no payment is sent", async () => {
  const f = fixture();
  const found = await f.agent.searchOffers(criteria);
  const prep = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  const result = await f.agent.commitReservation({
    preparationId: prep.preparation.id, approval: { operationHash: prep.preparation.quoteDigest }
  });
  assert.equal(result.status, "confirmed");
  assert.equal(result.paymentRequired, false);
  assert.equal(result.reservation.reservationId, "BOOK-1001");
  assert.equal(f.creates, 1);
});

test("online payment and card-guarantee offers hand off to the owner without creating a booking", async () => {
  const f = fixture({ paymentMode: "pay_now" });
  const found = await f.agent.searchOffers(criteria);
  const prep = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  const result = await f.agent.commitReservation({
    preparationId: prep.preparation.id, approval: { operationHash: prep.preparation.quoteDigest }
  });
  assert.equal(result.status, "human_payment_required");
  assert.equal(f.creates, 0);
});

test("changed driving route requires renewed owner approval", async () => {
  const f = fixture();
  const found = await f.agent.searchOffers(criteria);
  const prep = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  f.route.getDriveTime = async () => ({ minutes: 34, distanceKm: 22, source: "fake-router", checkedAt: "2026-12-13T00:05:00.000Z" });
  const result = await f.agent.commitReservation({
    preparationId: prep.preparation.id, approval: { operationHash: prep.preparation.quoteDigest }
  });
  assert.equal(result.status, "reapproval_required");
  assert.equal(f.creates, 0);
});

test("changed quote requires renewed owner approval and is not booked", async () => {
  let changed = false;
  const f = fixture({ quoteMutation: q => changed ? { ...q, totalPrice: { ...q.totalPrice, amount: 43000 } } : q });
  const found = await f.agent.searchOffers(criteria);
  const prep = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  changed = true;
  const result = await f.agent.commitReservation({
    preparationId: prep.preparation.id, approval: { operationHash: prep.preparation.quoteDigest }
  });
  assert.equal(result.status, "reapproval_required");
  assert.equal(f.creates, 0);
});

test("provider without idempotency is never used for automated reservation creation", async () => {
  const f = fixture({ idempotency: false });
  const found = await f.agent.searchOffers(criteria);
  const prep = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  const result = await f.agent.commitReservation({
    preparationId: prep.preparation.id, approval: { operationHash: prep.preparation.quoteDigest }
  });
  assert.equal(result.status, "manual_handoff_required");
  assert.equal(f.creates, 0);
});

test("reservation creation is blocked unless idempotency and reconciliation contracts were separately verified", async () => {
  const f = fixture();
  const found = await f.agent.searchOffers(criteria);
  const prep = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  delete f.provider.policy.idempotencyVerifiedAt;
  const result = await f.agent.commitReservation({
    preparationId: prep.preparation.id, approval: { operationHash: prep.preparation.quoteDigest }
  });
  assert.equal(result.status, "manual_handoff_required");
  assert.equal(f.creates, 0);
});

test("ambiguous booking outcome is quarantined and never retried automatically", async () => {
  const f = fixture({ createError: new Error("timeout") });
  const found = await f.agent.searchOffers(criteria);
  const prep = await f.agent.prepareReservation({ offerId: found.offers[0].id });
  const result = await f.agent.commitReservation({
    preparationId: prep.preparation.id, approval: { operationHash: prep.preparation.quoteDigest }
  });
  assert.equal(result.status, "outcome_unknown");
  assert.equal(f.creates, 1);
  const retry = await f.agent.commitReservation({
    preparationId: prep.preparation.id, approval: { operationHash: prep.preparation.quoteDigest }
  });
  assert.equal(retry.status, "outcome_unknown");
  assert.equal(f.creates, 1, "uncertain reservations are not submitted twice");
  const reconciled = await f.agent.reconcileReservation({ preparationId: prep.preparation.id });
  assert.equal(reconciled.status, "confirmed");
  assert.equal(f.creates, 1);
});

test("provider failures are sanitized and do not expose error text", async () => {
  const f = fixture();
  f.provider.searchAvailability = async () => { throw new Error("secret=do-not-leak"); };
  const result = await f.agent.searchOffers(criteria);
  assert.equal(result.providersSkipped.length, 1);
  assert.equal(JSON.stringify(result).includes("do-not-leak"), false);
});

test("missing approved route adapter is rejected", () => {
  const f = fixture();
  assert.throws(() => createLodgingReservationAgent({ providers: {}, store: f.store, authorizeApproval: async () => null }), /driving-time adapter/);
});

test("missing durable store or owner approval verifier is rejected", () => {
  assert.throws(() => createLodgingReservationAgent({}), /durable lodging store/);
});
