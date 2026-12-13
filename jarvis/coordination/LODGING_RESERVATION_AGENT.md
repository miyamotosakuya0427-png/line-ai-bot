# ONE JARVIS lodging reservation agent

## Owner-selected behavior

- Search domestic and international lodging providers, including hotels, Airbnb-style marketplaces, guesthouses, apartments, and whole homes.
- Prefer the lowest verified total price that meets the owner's budget and driving-time limit.
- Automatically search availability and reach a fully refreshed quote / reservation-preparation state.
- Require a per-reservation Owner approval bound to the exact quote digest before any booking create request.
- For a provider-confirmed `pay_at_property` or `no_payment_required` offer, JARVIS may create the reservation after that exact approval only when the provider is explicitly allowlisted and supports verified idempotency plus outcome reconciliation.
- For `pay_now` or `card_guarantee`, hand the browser/session to the Owner. JARVIS must not enter card data, create a payment method, submit payment, or bypass a payment screen.
- Keep the reservation unconfirmed until the provider returns a definitive confirmation. Ambiguous outcomes become `outcome_unknown`; do not retry automatically.

## Provider onboarding and terms gate

There is no universal permission to automate every booking site. "All sites" means the provider registry can represent all relevant providers, not that every site is automatically enabled.

Every provider must be individually reviewed and registered with:
- Provider identity and canonical domain.
- Automation mode: `official_api`, `partner_api`, `permitted_browser`, or `manual_only`.
- Dated terms/policy review.
- Exact allowlisted actions (availability search, quote verification, reservation creation).
- Documented authentication method and rate limits.
- Verified full-price semantics, cancellation policy, payment mode, idempotency, and reconciliation contract. Automated reservation creation is limited to official/partner APIs with separately dated idempotency and reconciliation verification; browser automation alone is never sufficient to create a booking.

Default is disabled. No scraping, login automation, anti-bot circumvention, CAPTCHA bypass, hidden endpoint use, or use of credentials outside the provider's approved integration method. If a site's terms prohibit automation or are unclear, use a user-directed manual handoff with a verified listing/booking URL.

## Core workflow

1. Validate check-in/out, guest count, origin coordinates, maximum total price, currency, driving-time ceiling, and lodging types.
2. Search only approved providers. Reject unavailable offers, incomplete totals, insecure URLs, missing cancellation terms, unverified payment modes, over-budget offers, and offers outside the drive-time limit.
3. Sort by verified tax-and-fee-inclusive total price; retain provider, listing, availability timestamp, drive-time evidence, and terms review metadata.
4. Measure the actual driving route through a separately approved routing adapter; recheck route, availability, and a fresh total quote before preparation and again before booking.
5. Bind the exact offer, dates, guest count, measured route, total, payment mode, and cancellation terms into a SHA-256 approval digest.
6. Require an Owner approval for that exact digest. Any changed quote, route measurement, or terms invalidates the approval.
7. If online payment/card guarantee is needed, stop and hand off to the Owner.
8. If no online payment is required, call only an approved idempotent provider adapter. Reconcile uncertain outcomes; never blindly retry.
9. Save provider confirmation and audit evidence. Payment, cancellation, amendment, and outbound communication remain separate actions requiring separate approvals.

## Data and security boundaries

- Never collect or store card numbers, CVV, bank credentials, passwords, or raw browser cookies.
- Never print tokens, credentials, raw provider errors, or personal data into logs.
- Do not copy ChatGPT connector credentials into the deployed JARVIS service.
- Provider adapters receive only the minimum data required for the approved operation.
- All production persistence must be append-only/audited and must use a separately reviewed migration. No migration is auto-applied at startup.
- No production database, Render configuration, LINE, Google Sheets, external booking, or payment operation is performed by this branch.

## Implementation status in this branch

Implemented:
- Provider-policy allowlist and terms-review gate.
- Dedicated routing-adapter policy gate and fresh measured route evidence.
- Criteria validation for dates, guests, currency, budget, coordinates, drive-time limit, and lodging types.
- Multi-provider availability search orchestration and lowest-total sorting.
- Rejection of incomplete tax/fee totals and invalid listing URLs.
- Fresh availability/quote verification and exact quote digest.
- Per-booking Owner approval.
- Pay-now/card-guarantee handoff without payment submission.
- Pay-at-property/no-payment booking path guarded by provider policy, dated idempotency/reconciliation evidence, and crash-safe `outcome_unknown` persistence before external request dispatch.
- `outcome_unknown` handling without automatic retry.
- Unit tests with fake providers and in-memory test storage.
- Append-only PostgreSQL lodging store adapter reusing the existing `jarvis.events` ledger and requiring already-installed migration 0006; no new migration or startup migration is introduced.
- PostgreSQL 16 integration coverage for offer/preparation/reservation persistence, idempotent offer writes, state transitions, audit events, and append-only protection.

Not yet implemented / explicitly blocked:
- No live Airbnb, Booking.com, Expedia, Agoda, Jalan, Rakuten Travel, or direct-property adapter is enabled.
- No provider-specific legal/terms review, routing API approval, or partner API credential setup has been performed.
- The PostgreSQL lodging store adapter is not yet wired into the live runtime; no new migration has been added or applied.
- No server route, dashboard screen, LINE command, or production runtime feature flag is wired.
- No real provider account login, live availability check, booking, or payment has been performed.

## Next engineering stages

1. Independent code/security review and CI on this isolated branch.
2. Design an additive, append-only lodging store migration and isolated PostgreSQL 16/18 tests; never apply it to Neon from CI or startup.
3. Add provider registry/configuration with each provider disabled until its terms and API contract are approved.
4. Add the authenticated owner API and dashboard UI behind a disabled-by-default feature flag.
5. Add one provider at a time, beginning with an official/partner API that documents availability, quote, reservation idempotency, and lookup.
6. Add browser handoff that opens the exact provider page for manual-only or payment-required providers.
7. Verify LINE integration only as a notification/command surface after the web flow is independently tested; preserve the existing production LINE and Sheets integrations.

## Acceptance criteria

- Search never calls a provider that is not explicitly approved for `search_availability`.
- No offer is shown as within budget unless taxes and all mandatory fees are included in the total.
- No offer is shown as within drive radius unless a routing adapter returns a measured route time.
- Every prepared reservation has a current availability result, full quote, cancellation policy, and digest.
- No booking create call occurs without matching Owner approval for the exact digest.
- No card/payment submission can be invoked by this agent.
- Providers without verified idempotency and outcome lookup cannot be booked automatically.
- A timeout after request dispatch is quarantined as `outcome_unknown`; the agent does not retry.
- All provider/routing tests use fakes; PostgreSQL persistence tests use the isolated CI PostgreSQL 16 test database only.
