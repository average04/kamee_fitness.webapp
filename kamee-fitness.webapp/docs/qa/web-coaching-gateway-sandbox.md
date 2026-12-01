# Coaching gateway local API sandbox

December 1, 2026. BUILT locally, default off. This is a disposable synthetic-data API sandbox, not a hosted checkout release or a functioning web coaching product. Native purchases, Premium, enrollments, consents, messages and proposals retain their existing authority.

The backend design, migration/tests, research and full checkpoint are in the paired mobile worktree under `docs/superpowers/specs/2026-12-01-web-coaching-gateway-design.md` and `docs/qa/web-coaching-gateway-2026-12-01.md`.

## Local setup

Use a separate, demonstrably disposable database containing only scoped synthetic fixtures. A loopback address alone does not prove that a database is disposable. Never point this sandbox at the shared backend or a local restore containing real customer data. Do not reset an existing local Supabase stack. The backend verification runner creates its own network-isolated container and disposes it.

The backend migration is additive and seeds checkout off with no fixture scope. Local fixture setup must explicitly set `private.coaching_gateway_config.fixture_scope = 'local-disposable-fixtures-v1'`, enable checkouts, and authorize the exact synthetic buyer for at most 30 days. Existing 45 PHP presets, current enabled choices, current seller terms and immutable version approval still apply. This flag is not a substitute for admission/inspection of the disposable target. No fixture identity is intended for the shared backend.

The web runtime requires these **server environment variable names**; put real secrets in local secret storage, never commit or paste them into the QA record:

- `KAMEE_GATEWAY_SANDBOX=local-only-v1`
- `NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:<isolated-api-port>`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` for that same isolated instance
- `PAYMONGO_SECRET_KEY` with a PayMongo Test Mode `sk_test_` key
- `PAYMONGO_WEBHOOK_SECRET` for the matching Test Mode endpoint
- `KAMEE_GATEWAY_RETURN_ORIGIN=http://127.0.0.1:<web-port>`

Launch with `npm run dev -- --hostname 127.0.0.1 --port <web-port>` (or bind the optimized server explicitly to the same loopback address). Use the exact configured host/port in the browser and fixtures. URL origin and supplied Host must match. The limiter is per-process and suitable only for this local sandbox.

## API contract

All responses are no-store. Disabled routes return 404. Cookie-bound mutations require exact `Origin` plus JSON. The user must be verified by the local Auth service and match `expectedBuyerId`. No request accepts a client amount, currency, payment result or grant assertion.

| Method and route | Input and behavior |
| --- | --- |
| `POST /api/coaching/gateway/checkouts` | UUID strings `expectedBuyerId`, `listingId`, `requestId`, `expectedVersionId`, `expectedPriceRevisionId`; reserve server price/version, persist exact request hash, create/recover TEST checkout, independently GET/verify its binding before returning URL. |
| `GET /api/coaching/gateway/orders/{orderId}` | Current owner's status only. This is also both provider return URLs; it does not reconcile or grant. Terminal/cutoff/unauthorized checkout links are hidden. |
| `POST /api/coaching/gateway/orders/{orderId}/reconcile` | JSON `expectedBuyerId`, optionally `checkoutSessionId` for a session whose creation response was lost. Independently GET/verify and atomically bind the exact candidate before any expiry mutation; explicitly expire after cutoff and re-fetch. A failed expiry attempt never proves the session is closed. |
| `GET /api/coaching/gateway/orders/{orderId}/content` | Exact owner's currently valid sandbox grant and exact pinned text version, with no native/media/enrollment access. |
| `POST /api/coaching/gateway/webhook` | Original UTF-8 bytes and `Paymongo-Signature`; test HMAC/time verification, durable minimized notice, provider GET verification, atomic normalized fact. No user session required. Unknown reversals remain quarantined. |

## Safety and recovery

One unresolved checkout per buyer/listing spans client request IDs. The durable order ID is the provider idempotency key. The first request SHA-256 is immutable; changed config/adapter bytes reject before another POST. A timeout keeps the original order. Do not delete it or mint another ID while the provider outcome is unknown. Reaching local cutoff or closing the browser does not expire PayMongo's payable session.

Checkout retries past cutoff or the 23-hour retry safety ceiling return the original owner-bound `orderId`, `recoveryRequired: true` and `recoveryAction`, with no checkout URL. A fresh request for a changed price/version likewise returns the old recovery order; it never silently charges the old offer. A discovery request on a different offer is not permanently mapped to that old order.

- `retry_checkout`: the reservation is still within its retry window. Retry the same immutable request; the same order/provider idempotency key is retained.
- `inspect_or_wait`: there may be no provider session at all. For an untouched reservation, wait until `expiresAt` and reconcile without a session ID; SQL can then confirm safe local expiry. After a create timeout, inspect the merchant TEST dashboard or retained provider receipt using the order reference. If an actual session is found, POST that exact candidate `checkoutSessionId` to reconciliation as the verified buyer. The server checks the original amount/currency/reference/buyer/listing/version/price metadata via provider GET, then CAS-binds before any expiry request. Never invent a candidate, and never treat a client-supplied ID as payment/expiry proof. Without definitive provider evidence the financial hold remains.
- `reconcile_checkout`: reconcile the original bound order. If cutoff passed, a provider-confirmed expiry can close it. An expiry error, processing payment or ambiguous provider response keeps the financial hold.
- `new_request`: SQL confirmed an untouched reservation was never prepared and has expired, or provider facts confirmed the bound session expired. Only then may a fresh request ID allocate a replacement. An exact old request retry continues to return its original expired order.
- `operator_review`: a financial hold such as a dispute or partial refund requires separately reviewed resolution. Do not manufacture a second payment to work around it.

Local expiry without a provider session is allowed **only** when the prepared request digest is NULL: the approved runtime persists that digest before contacting PayMongo, so this is proof of no attempted create. Prepared/uncertain reservations are never freed merely by time. If the provider session cannot be identified and independently verified, the reservation stays held. An audited operator/provider-assisted disposition for that unresolved case remains a hosted gate. Closing an order must never resurrect its provider binding as payable; late conflicting paid facts enter review and cannot grant content.

Missing/contradictory amount, metadata, mode, payment identity, refunds or dispute evidence fail closed. Refund/dispute facts cannot be undone by an old paid event. **Any succeeded partial refund suspends access and blocks repurchase pending operator resolution.** A verified full refund permits a fresh purchase. This conservative disposable-fixture rule is not accepted commercial policy; partial-refund access and repurchase terms require an owner decision before hosted use.

Any unresolved authenticated reversal/dispute notification conservatively pauses gateway sandbox reads globally; other payment families are untouched. Unsupported disputes and failed/pending refund representations without confirmed reversal facts are deliberately quarantined. A review acknowledgement does not mean the financial case was resolved. There is no general audited operator resolution/release flow yet; a successful supported fact may resolve its matching notice, but ordinary reconciliation does not clear an unrelated review notice. **Audited operator resolution, order-level correlation/pause scope and failed-refund recovery are hosted blockers.** Never clear rows or restore grants by hand on a hosted backend.

A signed `payment.failed` delivery is captured in review and acknowledged without comparing its failed attempt ID with the session's current paid child. It does not grant access, close the session, revoke a valid purchase, or trigger the global reversal pause. A later paid delivery still requires its normal independently verified facts. This deliberate informational quarantine avoids a retry loop and is distinct from an unresolved refund/dispute.

Erasure detaches active buyers and clears their checkout URL; minimized payment history remains, and later callbacks cannot recreate access. This implementation permanently pins a content version **at reservation**, even when the checkout is abandoned. That is an explicit disposable-fixture exception and a blocker to hosted use. A real release needs separately reviewed reversible in-flight retention or an approved permanent-retention policy.

Rollback sets `checkout_enabled=false` to stop new provider sessions. Bound-order reconciliation, refunds, history and previously valid sandbox access remain available under the fixture scope. Never roll back by deleting orders, events, grants or retained roots. Taking the entire web feature flag off hides the API; it is not the graceful financial-processing rollback.

## Evidence limits and release proposal

No provider credentials were found in the scoped local declarations. Tests use deterministic provider HTTP fixtures and actual isolated PostgreSQL. Real PayMongo checkout/GCash/Maya/cards, provider-signed delivery, and actual refund/dispute shapes remain unverified. The current strict loopback HTTP gate intentionally cannot receive a public HTTPS provider webhook. An actual Test Mode acceptance run needs owner-supplied credentials plus separately reviewed authorization for a reachable HTTPS test endpoint and continued isolated-backend enforcement.

PayMongo sessions can outlive Kamee's order/authorization window and remain payable when the browser stays open. A late payment is retained in review with no grant; this is financial quarantine, not a suitable hosted customer experience. Before any hosted gate, implement scheduled provider expiry/reconciliation or verify and enforce a provider-supported session TTL, with races against paid/processing sessions tested. Buyer-triggered reconciliation alone is insufficient for hosted use.

Two further hosted admissions remain: verify PayMongo's exact identical-request replay/response behavior before automating recovery of a lost session ID; inspect the legacy state/session constraint definition before altering a real schema. Recovery installs the explicitly named `coaching_gateway_order_session_state` constraint, but its predecessor has the historical generated name `coaching_gateway_orders_check3`. Never infer that name's meaning on an altered database or rewrite the previously tested migration to hide the prerequisite.

Keep public Preview checkout, native gateway access and purchase links disabled. Resolve the retention rule, provider field/API evidence, merchant/channel eligibility, gateway fee/refund/settlement basis and commercial terms before preparing a hosted sandbox release. Use 80% coach / 20% Kamee only as the existing policy intention; this code creates no payable balance and implements no coach payout. Apple coaching IAP availability and Google's mixed Premium-IAP/web-coaching access question remain native release gates. No release, native build or deployment is proposed for execution in this session.
