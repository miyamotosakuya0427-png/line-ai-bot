"use strict";

const crypto = require("node:crypto");

const PAYMENT_MODES = new Set(["pay_now", "pay_at_property", "no_payment_required", "card_guarantee"]);
const AUTOMATION_MODES = new Set(["official_api", "partner_api", "permitted_browser", "manual_only"]);

function stable(value) {
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + stable(value[k])).join(",") + "}";
  return JSON.stringify(value);
}
function digest(value) {
  return crypto.createHash("sha256").update(stable(value)).digest("hex");
}
function text(value, max = 500) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}
function dateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
function validateCriteria(criteria = {}) {
  if (!dateOnly(criteria.checkIn) || !dateOnly(criteria.checkOut) || criteria.checkOut <= criteria.checkIn) {
    throw new Error("Valid check-in and check-out dates are required");
  }
  if (!Number.isInteger(criteria.guests) || criteria.guests < 1 || criteria.guests > 20) throw new Error("Invalid guest count");
  if (!Number.isFinite(criteria.maxTotalPrice) || criteria.maxTotalPrice <= 0) throw new Error("A positive maximum total price is required");
  if (typeof criteria.currency !== "string" || !/^[A-Z]{3}$/.test(criteria.currency)) throw new Error("A three-letter currency is required");
  if (!Number.isFinite(criteria.maxDriveMinutes) || criteria.maxDriveMinutes < 1 || criteria.maxDriveMinutes > 360) throw new Error("Invalid maximum driving time");
  if (!criteria.origin || !Number.isFinite(criteria.origin.latitude) || Math.abs(criteria.origin.latitude) > 90 ||
      !Number.isFinite(criteria.origin.longitude) || Math.abs(criteria.origin.longitude) > 180) throw new Error("A valid origin coordinate is required");
  if (!Array.isArray(criteria.lodgingTypes) || criteria.lodgingTypes.length < 1 ||
      !criteria.lodgingTypes.every(v => ["entire_place", "private_room", "guesthouse", "apartment", "house", "hotel", "other"].includes(v))) {
    throw new Error("At least one valid lodging type is required");
  }
  return Object.freeze({
    checkIn: criteria.checkIn, checkOut: criteria.checkOut, guests: criteria.guests,
    maxTotalPrice: criteria.maxTotalPrice, currency: criteria.currency,
    maxDriveMinutes: criteria.maxDriveMinutes,
    origin: { latitude: criteria.origin.latitude, longitude: criteria.origin.longitude },
    lodgingTypes: [...new Set(criteria.lodgingTypes)],
    amenities: Array.isArray(criteria.amenities) ? criteria.amenities.filter(v => text(v, 80)).slice(0, 20) : []
  });
}
function safeUrl(value) {
  if (typeof value !== "string") return null;
  try { const u = new URL(value); return u.protocol === "https:" ? u.toString() : null; } catch { return null; }
}
function policyAllows(provider, action) {
  const p = provider && provider.policy;
  return Boolean(p && p.status === "approved" && AUTOMATION_MODES.has(p.automationMode) &&
    p.automationMode !== "manual_only" && dateOnly(p.termsReviewedAt) &&
    Array.isArray(p.allowedActions) && p.allowedActions.includes(action));
}
function validRouteResult(result, criteria) {
  return Boolean(result && Number.isFinite(result.minutes) && result.minutes >= 0 && result.minutes <= criteria.maxDriveMinutes &&
    Number.isFinite(result.distanceKm) && result.distanceKm >= 0 && text(result.source, 120) &&
    typeof result.checkedAt === "string" && Number.isFinite(Date.parse(result.checkedAt)));
}
function providerCanCreate(provider) {
  const p = provider && provider.policy;
  return policyAllows(provider, "create_reservation") && p &&
    ["official_api", "partner_api"].includes(p.automationMode) &&
    dateOnly(p.idempotencyVerifiedAt) && dateOnly(p.reconciliationVerifiedAt) &&
    provider.supportsIdempotency === true && typeof provider.createReservation === "function" &&
    typeof provider.getReservationByIdempotencyKey === "function";
}
function normalizePrice(value, currency) {
  if (!value || !Number.isFinite(value.amount) || value.amount < 0 || value.currency !== currency ||
      value.taxIncluded !== true || value.feesIncluded !== true) return null;
  return { amount: value.amount, currency: value.currency, taxIncluded: true, feesIncluded: true };
}
function createLodgingReservationAgent({ providers = {}, route, store, authorizeApproval, clock = () => new Date().toISOString() } = {}) {
  if (!store || !["saveOffer", "getOffer", "savePreparation", "getPreparation", "saveReservation", "getReservation", "updateReservation"].every(k => typeof store[k] === "function")) {
    throw new Error("A durable lodging store adapter is required");
  }
  if (typeof authorizeApproval !== "function") throw new Error("An owner approval verifier is required");
  if (!route || typeof route.getDriveTime !== "function" || !policyAllows(route, "measure_drive_time")) throw new Error("An approved driving-time adapter is required");

  function providerFor(id) {
    const provider = providers[id];
    if (!provider || provider.id !== id) throw new Error("Provider is not registered");
    return provider;
  }
  function offerValid(offer, criteria) {
    const price = normalizePrice(offer.totalPrice, criteria.currency);
    return text(offer.id, 160) && text(offer.title, 300) && offer.available === true &&
      price && price.amount <= criteria.maxTotalPrice &&
      criteria.lodgingTypes.includes(offer.lodgingType) &&
      safeUrl(offer.listingUrl) && text(offer.cancellationPolicy, 2000) &&
      PAYMENT_MODES.has(offer.paymentMode);
  }
  async function searchOffers(input) {
    const criteria = validateCriteria(input);
    const entries = Object.values(providers);
    const results = await Promise.all(entries.map(async provider => {
      if (!policyAllows(provider, "search_availability") || typeof provider.searchAvailability !== "function") {
        return { providerId: provider.id, skipped: true, reason: "Provider is not approved for automated availability search" };
      }
      try {
        const raw = await provider.searchAvailability(criteria);
        if (!Array.isArray(raw)) return { providerId: provider.id, skipped: true, reason: "Provider returned an invalid result" };
        const offers = [];
        for (const item of raw) {
          if (!offerValid(item, criteria)) continue;
          if (!item.destination || !Number.isFinite(item.destination.latitude) || !Number.isFinite(item.destination.longitude)) continue;
          const routeResult = await route.getDriveTime({ origin: criteria.origin, destination: item.destination, mode: "driving" });
          if (!validRouteResult(routeResult, criteria)) continue;
          const offer = {
            ...item, id: provider.id + ":" + item.id, providerOfferId: item.id, criteria, providerId: provider.id,
            driveMinutes: routeResult.minutes, distanceKm: routeResult.distanceKm,
            routeEvidence: { source: routeResult.source, checkedAt: routeResult.checkedAt },
            totalPrice: normalizePrice(item.totalPrice, criteria.currency),
            availabilityCheckedAt: clock(), criteriaDigest: digest(criteria),
            termsReviewedAt: provider.policy.termsReviewedAt,
            automationMode: provider.policy.automationMode
          };
          await store.saveOffer(offer);
          offers.push(offer);
        }
        return { providerId: provider.id, offers };
      } catch {
        return { providerId: provider.id, skipped: true, reason: "Provider search failed; details withheld" };
      }
    }));
    const offers = results.flatMap(r => r.offers || []).sort((a, b) => a.totalPrice.amount - b.totalPrice.amount);
    return { criteria, offers, providersChecked: results.length, providersSkipped: results.filter(r => r.skipped).map(r => r.providerId), checkedAt: clock() };
  }

  async function prepareReservation({ offerId } = {}) {
    if (!text(offerId, 160)) throw new Error("Invalid offer identifier");
    const offer = await store.getOffer(offerId);
    if (!offer) throw new Error("Offer not found or expired");
    const provider = providerFor(offer.providerId);
    if (!policyAllows(provider, "verify_quote") || typeof provider.getQuote !== "function" ||
        typeof provider.checkAvailability !== "function") {
      return { status: "manual_handoff_required", listingUrl: safeUrl(offer.listingUrl), reason: "Provider cannot be automatically re-verified under its approved policy" };
    }
    const criteria = validateCriteria(offer.criteria);
    const routeResult = await route.getDriveTime({ origin: criteria.origin, destination: offer.destination, mode: "driving" });
    if (!validRouteResult(routeResult, criteria)) return { status: "outside_drive_limit", reason: "The latest route estimate exceeds the requested driving-time limit or could not be verified" };
    const availability = await provider.checkAvailability({ offer, criteria });
    if (!availability || availability.available !== true) return { status: "unavailable", reason: "Availability could not be reconfirmed" };
    const quote = await provider.getQuote({ offer, criteria });
    const price = normalizePrice(quote && quote.totalPrice, criteria.currency);
    if (!quote || quote.available !== true || !price || price.amount > criteria.maxTotalPrice ||
        !PAYMENT_MODES.has(quote.paymentMode) || !text(quote.cancellationPolicy, 2000)) {
      return { status: "requote_or_manual_check_required", reason: "A complete, tax-and-fee-inclusive quote could not be verified" };
    }
    const samePrice = price.amount === offer.totalPrice.amount && price.currency === offer.totalPrice.currency;
    const preparation = {
      id: crypto.randomUUID(), offerId, providerId: provider.id, state: samePrice ? "awaiting_owner_approval" : "reapproval_required",
      criteria, routeEvidence: { minutes: routeResult.minutes, distanceKm: routeResult.distanceKm, source: routeResult.source, checkedAt: routeResult.checkedAt },
      quote: { totalPrice: price, paymentMode: quote.paymentMode, cancellationPolicy: quote.cancellationPolicy },
      quoteDigest: digest({ offerId, providerId: provider.id, criteria, route: { minutes: routeResult.minutes, distanceKm: routeResult.distanceKm }, totalPrice: price, paymentMode: quote.paymentMode, cancellationPolicy: quote.cancellationPolicy }),
      idempotencyKey: "jarvis-lodging-" + crypto.randomUUID(), createdAt: clock(),
      listingUrl: safeUrl(offer.listingUrl), paymentRequired: quote.paymentMode === "pay_now" || quote.paymentMode === "card_guarantee",
      requiresHumanPayment: quote.paymentMode === "pay_now" || quote.paymentMode === "card_guarantee"
    };
    await store.savePreparation(preparation);
    return { status: preparation.state, preparation, priceChanged: !samePrice };
  }

  async function commitReservation({ preparationId, approval } = {}) {
    if (!text(preparationId, 160)) throw new Error("Invalid preparation identifier");
    const preparation = await store.getPreparation(preparationId);
    if (!preparation) throw new Error("Prepared reservation not found");
    if (preparation.state === "confirmed") return { status: "confirmed", reservation: await store.getReservation(preparationId), duplicate: true };
    if (preparation.state !== "awaiting_owner_approval") throw new Error("Preparation is not eligible for booking");
    const provider = providerFor(preparation.providerId);
    const approved = await authorizeApproval(approval, {
      action: "lodging.reservation.create", resourceId: preparation.id, operationHash: preparation.quoteDigest
    });
    if (!approved || approved.approved !== true || approved.operationHash !== preparation.quoteDigest ||
        !text(approved.approvalId, 160) || !text(approved.approverId, 160)) {
      throw new Error("Exact reservation approval from the owner is required");
    }
    if (preparation.requiresHumanPayment) {
      return { status: "human_payment_required", listingUrl: preparation.listingUrl, paymentRequired: true,
        message: "Online payment or card guarantee is required. Continue on the provider site; JARVIS will not enter card details or submit payment." };
    }
    if (!providerCanCreate(provider)) {
      return { status: "manual_handoff_required", listingUrl: preparation.listingUrl,
        message: "Provider booking automation is not approved or does not provide verified idempotency and reconciliation." };
    }
    const criteria = preparation.criteria;
    const offer = await store.getOffer(preparation.offerId);
    if (!offer) return { status: "manual_handoff_required", listingUrl: preparation.listingUrl, reason: "The original offer snapshot is no longer available" };
    const routeResult = await route.getDriveTime({ origin: criteria.origin, destination: offer.destination, mode: "driving" });
    const availability = validRouteResult(routeResult, criteria)
      ? await provider.checkAvailability({ offer, criteria }) : null;
    const quote = availability ? await provider.getQuote({ offer, criteria }) : null;
    const currentPrice = normalizePrice(quote && quote.totalPrice, criteria.currency);
    const currentDigest = quote && currentPrice ? digest({
      offerId: preparation.offerId, providerId: provider.id, criteria,
      route: { minutes: routeResult.minutes, distanceKm: routeResult.distanceKm },
      totalPrice: currentPrice, paymentMode: quote.paymentMode, cancellationPolicy: quote.cancellationPolicy
    }) : null;
    if (!availability || availability.available !== true || !currentDigest || currentDigest !== preparation.quoteDigest) {
      await store.savePreparation({ ...preparation, state: "reapproval_required", updatedAt: clock() });
      return { status: "reapproval_required", reason: "Availability, total price, payment mode, or cancellation terms changed. Owner approval must be renewed." };
    }
    const existingReservation = await store.getReservation(preparation.id);
    if (existingReservation && existingReservation.state === "confirmed") return { status: "confirmed", reservation: existingReservation, duplicate: true };
    if (existingReservation && existingReservation.state === "outcome_unknown") return { status: "outcome_unknown", message: "A previous booking request may have completed. Reconcile before any retry." };
    if (existingReservation && existingReservation.state !== "approval_pending") return { status: "manual_handoff_required", listingUrl: preparation.listingUrl, reason: "Existing reservation state is not safe to retry" };
    const reservation = {
      id: preparation.id, providerId: provider.id, state: "approval_pending",
      quoteDigest: preparation.quoteDigest, idempotencyKey: preparation.idempotencyKey,
      paymentMode: preparation.quote.paymentMode, paymentRequired: false,
      approvedBy: approved.approverId, approvalId: approved.approvalId, createdAt: clock()
    };
    const persistedReservation = await store.saveReservation(reservation);
    if (persistedReservation && persistedReservation.state === "confirmed") return { status: "confirmed", reservation: persistedReservation, duplicate: true };
    if (persistedReservation && persistedReservation.state === "outcome_unknown") return { status: "outcome_unknown", message: "A previous booking request may have completed. Reconcile before any retry." };
    // Persist the uncertain state before dispatch so a process crash cannot leave a booking request looking safely retryable.
    await store.updateReservation(preparation.id, { ...reservation, state: "outcome_unknown", dispatchMayHaveStartedAt: clock() });
    let result;
    try {
      result = await provider.createReservation({
        offer, criteria, quote: preparation.quote,
        idempotencyKey: preparation.idempotencyKey, approvalId: approved.approvalId
      });
    } catch {
      return { status: "outcome_unknown", message: "The provider request may have been accepted. Do not retry; reconcile with the provider." };
    }
    if (!result || result.confirmed !== true || !text(result.reservationId, 200)) {
      return { status: "outcome_unknown", message: "Provider did not return a definitive booking confirmation. Do not retry automatically." };
    }
    const confirmed = { ...reservation, state: "confirmed", reservationId: result.reservationId,
      confirmationReference: text(result.confirmationReference, 200) ? result.confirmationReference : null, confirmedAt: clock() };
    try {
      await store.updateReservation(preparation.id, confirmed);
    } catch {
      return { status: "outcome_unknown", message: "The provider confirmed the booking, but durable confirmation storage failed. Reconcile before any further action." };
    }
    try {
      await store.savePreparation({ ...preparation, state: "confirmed", updatedAt: clock() });
    } catch {
      return { status: "confirmed", reservation: confirmed, preparationSyncPending: true, paymentRequired: false };
    }
    return { status: "confirmed", reservation: confirmed, paymentRequired: false };
  }

  async function reconcileReservation({ preparationId } = {}) {
    const reservation = await store.getReservation(preparationId);
    if (reservation && reservation.state === "confirmed") return { status: "confirmed", reservation, alreadyReconciled: true };
    if (!reservation || reservation.state !== "outcome_unknown") throw new Error("No uncertain reservation exists");
    const provider = providerFor(reservation.providerId);
    const result = await provider.getReservationByIdempotencyKey(reservation.idempotencyKey);
    if (!result || result.status === "not_found") return { status: "manual_reconciliation_required", message: "Not found is not proof that a delayed booking cannot still complete." };
    if (result.confirmed === true && text(result.reservationId, 200)) {
      const confirmed = { ...reservation, state: "confirmed", reservationId: result.reservationId,
        confirmationReference: text(result.confirmationReference, 200) ? result.confirmationReference : null, confirmedAt: clock() };
      await store.updateReservation(preparationId, confirmed);
      return { status: "confirmed", reservation: confirmed };
    }
    return { status: "manual_reconciliation_required", message: "Provider outcome remains ambiguous." };
  }

  return { searchOffers, prepareReservation, commitReservation, reconcileReservation };
}

module.exports = { createLodgingReservationAgent, validateCriteria, policyAllows, providerCanCreate, digest, PAYMENT_MODES };
