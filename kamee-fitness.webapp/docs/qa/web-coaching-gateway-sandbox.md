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
| `POST /api/coaching/gateway/orders/{orderId}/reconcile` | JSON `expectedBuyerId`; independently read provider facts and explicitly expire a pending session after cutoff. A failed expiry attempt never proves the session is closed. |
| `GET /api/coaching/gateway/orders/{orderId}/content` | Exact owner's currently valid sandbox grant and exact pinned text version, with no native/media/enrollment access. |
| `POST /api/coaching/gateway/webhook` | Original UTF-8 bytes and `Paymongo-Signature`; test HMAC/time verification, durable minimized notice, provider GET verification, atomic normalized fact. No user session required. Unknown reversals remain quarantined. |

## Safety and recovery

One unresolved checkout per buyer/listing spans client request IDs. The durable order ID is the provider idempotency key. The first request SHA-256 is immutable; changed config/adapter bytes reject before another POST. A timeout keeps the original order. Do not delete it or mint another ID. Unbound attempts past their cutoff, and uncertain sessions near the provider's 24-hour idempotency window, require operator investigation. Reaching local cutoff or closing the browser does not expire PayMongo's payable session.

Missing/contradictory amount, metadata, mode, payment identity, refunds or dispute evidence fail closed. Refund/dispute facts cannot be undone by an old paid event. Partial refunds suspend this sandbox's access. Any unresolved authenticated reversal/dispute notification conservatively pauses gateway sandbox reads globally; other payment families are untouched. Unsupported disputes are deliberately quarantined rather than automatically reinstated after a supposed win. This is not a provider-proven dispute automation.

Erasure detaches active buyers and clears their checkout URL; minimized payment history remains, and later callbacks cannot recreate access. This implementation permanently pins a content version **at reservation**, even when the checkout is abandoned. That is an explicit disposable-fixture exception and a blocker to hosted use. A real release needs separately reviewed reversible in-flight retention or an approved permanent-retention policy.

Rollback sets `checkout_enabled=false` to stop new provider sessions. Bound-order reconciliation, refunds, history and previously valid sandbox access remain available under the fixture scope. Never roll back by deleting orders, events, grants or retained roots. Taking the entire web feature flag off hides the API; it is not the graceful financial-processing rollback.

## Evidence limits and release proposal

No provider credentials were found in the scoped local declarations. Tests use deterministic provider HTTP fixtures and actual isolated PostgreSQL. Real PayMongo checkout/GCash/Maya/cards, provider-signed delivery, and actual refund/dispute shapes remain unverified. The current strict loopback HTTP gate intentionally cannot receive a public HTTPS provider webhook. An actual Test Mode acceptance run needs owner-supplied credentials plus separately reviewed authorization for a reachable HTTPS test endpoint and continued isolated-backend enforcement.

Keep public Preview checkout, native gateway access and purchase links disabled. Resolve the retention rule, provider field/API evidence, merchant/channel eligibility, gateway fee/refund/settlement basis and commercial terms before preparing a hosted sandbox release. Use 80% coach / 20% Kamee only as the existing policy intention; this code creates no payable balance and implements no coach payout. Apple coaching IAP availability and Google's mixed Premium-IAP/web-coaching access question remain native release gates. No release, native build or deployment is proposed for execution in this session.
