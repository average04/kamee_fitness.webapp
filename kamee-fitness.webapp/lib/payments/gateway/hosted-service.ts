import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  HOSTED_GATEWAY_MODE, gatewayCheckoutUrl, gatewayPaymentId, gatewaySessionId, parseGatewayOrder,
  type GatewayFact, type GatewayProvider, type HostedGatewayOrder,
} from './contracts';
import { GatewayError, type GatewayRpc } from './service';

type CheckoutInput = { expectedBuyerId: string; listingId: string; requestId: string; expectedVersionId: string; expectedPriceRevisionId: string };
type RecoveryAction = 'new_request' | 'retry_checkout' | 'inspect_or_wait' | 'reconcile_checkout' | 'operator_review';
type Dependencies = { rpc: GatewayRpc; provider: GatewayProvider; now?: () => number };
const money = z.string().regex(/^[1-9]\d{0,9}$/).refine((value) => Number(value) <= 2_147_483_647);
const nonnegativeMoney = z.string().regex(/^(?:0|[1-9]\d{0,9})$/).refine((value) => Number(value) <= 2_147_483_647);
const eventId = z.string().regex(/^(?:evt_[A-Za-z0-9]{1,100}|paymongo:notice:[a-f\d]{64})$/);
const noticeSchema = z.object({
  eventId, eventType: z.string().max(100).regex(/^[a-z\d_]+(?:\.[a-z\d_]+)+$/),
  objectId: z.string().max(128).regex(/^[A-Za-z\d][A-Za-z\d_-]*$/),
  objectType: z.string().max(100).regex(/^[a-z\d_]+$/),
  paymentId: gatewayPaymentId.nullable(), orderId: z.string().uuid().nullable(),
}).strict();
const leaseSchema = noticeSchema.extend({
  payloadSha256: z.string().regex(/^[a-f\d]{64}$/), leaseToken: z.string().uuid(), attempts: z.number().int().min(1).max(12),
}).strict();
const offerSchema = z.object({
  buyerId: z.string().uuid(), listingId: z.string().uuid(), versionId: z.string().uuid(), priceRevisionId: z.string().uuid(),
  title: z.string().trim().min(1).max(240), amountMinor: money, currency: z.literal('PHP'),
}).strict();
const factSchema = z.object({
  eventId: z.string().min(1).max(256), eventType: z.string().min(1).max(100),
  orderId: z.string().uuid(), buyerId: z.string().uuid(), listingId: z.string().uuid(), versionId: z.string().uuid(), priceRevisionId: z.string().uuid(),
  amountMinor: money, currency: z.literal('PHP'), sessionId: gatewaySessionId, checkoutUrl: gatewayCheckoutUrl,
  paymentId: gatewayPaymentId.nullable(), livemode: z.literal(false),
  status: z.enum(['pending', 'paid', 'expired', 'failed', 'refunded', 'disputed']),
  paidAt: z.string().datetime({ offset: true }).nullable(), refundedMinor: nonnegativeMoney,
}).refine((fact) => Number(fact.refundedMinor) <= Number(fact.amountMinor) &&
  (!['paid', 'refunded', 'disputed'].includes(fact.status) || (fact.paymentId !== null && fact.paidAt !== null)) &&
  (fact.status !== 'refunded' || Number(fact.refundedMinor) > 0) &&
  (['refunded', 'disputed'].includes(fact.status) || fact.refundedMinor === '0'));
const supportedEvents = new Set(['checkout_session.payment.paid', 'payment.paid', 'payment.refunded', 'payment.refund.updated', 'dispute.created', 'dispute.resolved']);
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function ownerDto(order: HostedGatewayOrder, time: number) {
  return { orderId: order.orderId, listingId: order.listingId, versionId: order.versionId,
    priceRevisionId: order.priceRevisionId, amountMinor: order.amountMinor, currency: order.currency,
    state: order.state, checkoutUrl: order.state === 'pending' && time < Date.parse(order.expiresAt) ? order.checkoutUrl : null,
    expiresAt: order.expiresAt };
}

function recoveryAction(order: HostedGatewayOrder, time: number): RecoveryAction {
  if (order.state === 'expired') return 'new_request';
  if (['paid', 'refunded', 'disputed', 'review'].includes(order.state)) return 'operator_review';
  if (order.checkoutSessionId !== null) return 'reconcile_checkout';
  return time < Date.parse(order.expiresAt) && time < Date.parse(order.createdAt) + 23 * 60 * 60 * 1000
    ? 'retry_checkout' : 'inspect_or_wait';
}

/** Hosted orchestration uses auth-scoped owner RPCs and opaque service-only financial facts. */
export function createHostedGatewayService({ rpc, provider, now = Date.now }: Dependencies) {
  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    let result;
    try { result = await rpc(name, args); } catch { throw new GatewayError(503, 'gateway_unavailable'); }
    if (result.error) {
      const status = /^PT(400|401|403|404|409|429)$/.exec(result.error.code ?? '')?.[1];
      throw new GatewayError(status ? Number(status) : 503, 'gateway_unavailable');
    }
    return result.data;
  }

  function orderValue(value: unknown): HostedGatewayOrder {
    try {
      const order = parseGatewayOrder(value);
      if (order.mode !== HOSTED_GATEWAY_MODE) throw new Error('mode');
      return order;
    } catch { throw new GatewayError(503, 'invalid_gateway_state'); }
  }

  function sameOrder(original: HostedGatewayOrder, current: HostedGatewayOrder) {
    for (const key of ['mode', 'providerBinding', 'orderId', 'buyerId', 'listingId', 'versionId', 'priceRevisionId', 'amountMinor', 'currency', 'createdAt', 'expiresAt'] as const) {
      if (original[key] !== current[key]) throw new GatewayError(503, 'invalid_gateway_state');
    }
    if (current.ownerId !== null && current.ownerId !== original.ownerId) throw new GatewayError(503, 'invalid_gateway_state');
  }

  async function owned(expectedBuyerId: string, orderId: string) {
    const value = await call('get_coaching_gateway_hosted_order', { p_order_id: orderId });
    if (value === null) return null;
    const order = orderValue(value);
    if (order.orderId !== orderId) throw new GatewayError(503, 'invalid_gateway_state');
    return order.ownerId === expectedBuyerId ? order : null;
  }

  function verifiedFact(order: HostedGatewayOrder, input: GatewayFact): GatewayFact {
    const result = factSchema.safeParse(input);
    if (!result.success) throw new GatewayError(503, 'provider_binding_mismatch');
    const fact = result.data;
    for (const key of ['orderId', 'buyerId', 'listingId', 'versionId', 'priceRevisionId', 'amountMinor', 'currency'] as const) {
      if (fact[key] !== order[key]) throw new GatewayError(503, 'provider_binding_mismatch');
    }
    if ((order.checkoutSessionId !== null && order.checkoutSessionId !== fact.sessionId) ||
        (order.checkoutUrl !== null && order.checkoutUrl !== fact.checkoutUrl)) {
      throw new GatewayError(503, 'provider_binding_mismatch');
    }
    // The provider adapter verifies canonical Test mode and the private binding nonce before deriving this fact.
    return fact;
  }

  async function bindVerified(order: HostedGatewayOrder, fact: GatewayFact) {
    verifiedFact(order, fact);
    if (order.checkoutSessionId !== null) return order;
    const bound = orderValue(await call('bind_coaching_gateway_hosted_checkout', {
      p_order_id: order.orderId, p_session_id: fact.sessionId, p_checkout_url: fact.checkoutUrl,
    }));
    sameOrder(order, bound);
    verifiedFact(bound, fact);
    if (bound.checkoutSessionId !== fact.sessionId) throw new GatewayError(503, 'provider_binding_mismatch');
    return bound;
  }

  async function apply(order: HostedGatewayOrder, input: GatewayFact) {
    const fact = verifiedFact(order, input);
    await bindVerified(order, fact);
    const normalized = {
      eventId: fact.eventId, eventType: fact.eventType, orderId: fact.orderId, buyerId: fact.buyerId,
      listingId: fact.listingId, versionId: fact.versionId, priceRevisionId: fact.priceRevisionId,
      sessionId: fact.sessionId, paymentId: fact.paymentId, amountMinor: fact.amountMinor,
      currency: fact.currency, livemode: fact.livemode, status: fact.status,
      paidAt: fact.paidAt, refundedMinor: fact.refundedMinor,
    };
    const current = orderValue(await call('apply_coaching_gateway_hosted_fact', { p_fact: normalized }));
    sameOrder(order, current);
    if (current.checkoutSessionId !== fact.sessionId) throw new GatewayError(503, 'provider_binding_mismatch');
    return current;
  }

  async function retrieve(order: HostedGatewayOrder, eventId: string, eventType: string) {
    let fact;
    try { fact = await provider.retrieveFact(order, eventId, eventType); }
    catch { throw new GatewayError(503, 'provider_verification_unavailable'); }
    return verifiedFact(order, fact);
  }

  async function recovery(order: HostedGatewayOrder, expectedBuyerId: string, action?: RecoveryAction) {
    const current = await owned(expectedBuyerId, order.orderId);
    if (current === null) return null;
    sameOrder(order, current);
    return { ...ownerDto(current, now()), checkoutUrl: null,
      recoveryRequired: true, recoveryAction: action ?? recoveryAction(current, now()) };
  }

  async function reconcileUnbound(order: HostedGatewayOrder, expectedBuyerId: string) {
    const value = await call('reconcile_coaching_gateway_hosted_reservation', { p_order_id: order.orderId });
    if (value === null) return null;
    const current = orderValue(value);
    sameOrder(order, current);
    return recovery(current, expectedBuyerId);
  }

  async function reconcileBound(order: HostedGatewayOrder, firstFact: GatewayFact, expectedBuyerId: string) {
    let fact = verifiedFact(order, firstFact);
    if (fact.status === 'pending' && now() >= Date.parse(order.expiresAt)) {
      // A failed expiry may mean processing or payment; only the following authenticated GET decides.
      try { await provider.expireCheckout(order); } catch { /* keep the reservation held until readback */ }
      fact = await retrieve(order, 'reconcile', 'reconciliation');
    }
    const observation = [fact.orderId, fact.sessionId, fact.paymentId, fact.status, fact.amountMinor,
      fact.currency, fact.paidAt, fact.refundedMinor, fact.livemode];
    await apply(order, { ...fact, eventId: `reconcile:${fact.sessionId}:${digest(JSON.stringify(observation))}`, eventType: 'reconciliation' });
    const current = await owned(expectedBuyerId, order.orderId);
    if (current === null) return null;
    sameOrder(order, current);
    return current.state === 'expired'
      ? { ...ownerDto(current, now()), checkoutUrl: null, recoveryRequired: true, recoveryAction: 'new_request' as const }
      : ownerDto(current, now());
  }

  async function reconcile(expectedBuyerId: string, orderId: string, checkoutSessionId?: string) {
    if (checkoutSessionId !== undefined && !gatewaySessionId.safeParse(checkoutSessionId).success) throw new GatewayError(400, 'invalid_checkout_session');
    let order = await owned(expectedBuyerId, orderId);
    if (order === null) return null;
    if (checkoutSessionId !== undefined && order.checkoutSessionId !== null && checkoutSessionId !== order.checkoutSessionId) {
      throw new GatewayError(409, 'checkout_binding_conflict');
    }
    if (order.checkoutSessionId === null) {
      if (checkoutSessionId === undefined) return reconcileUnbound(order, expectedBuyerId);
      const fact = await retrieve({ ...order, checkoutSessionId }, 'reconcile', 'reconciliation');
      // Commit the verified session before any expiry; an incompatible concurrent binding must stop here.
      order = await bindVerified(order, fact);
      return reconcileBound(order, fact, expectedBuyerId);
    }
    return reconcileBound(order, await retrieve(order, 'reconcile', 'reconciliation'), expectedBuyerId);
  }

  type Lease = z.infer<typeof leaseSchema>;
  type Outcome = { result: 'applied' | 'retry' | 'review'; reason: string };
  async function processNotice(notice: Lease): Promise<Outcome> {
    if (!supportedEvents.has(notice.eventType)) return { result: 'review', reason: 'unsupported_event' };
    const sessionObject = gatewaySessionId.safeParse(notice.objectId).success && notice.objectType === 'checkout_session';
    const paymentObject = gatewayPaymentId.safeParse(notice.objectId).success && notice.objectType === 'payment';
    const refundObject = /^ref_[A-Za-z0-9]{1,100}$/.test(notice.objectId) && notice.objectType === 'refund';
    const disputeObject = /^dsp_[A-Za-z0-9]{1,100}$/.test(notice.objectId) && notice.objectType === 'dispute';
    if (!(sessionObject || paymentObject || refundObject || disputeObject)) return { result: 'review', reason: 'provider_event_mismatch' };
    if ((notice.eventType === 'checkout_session.payment.paid' && !sessionObject) ||
        (notice.eventType === 'payment.paid' && !paymentObject) ||
        (notice.eventType.startsWith('dispute.') && !disputeObject) ||
        (notice.eventType.startsWith('payment.refund') && !refundObject && !paymentObject)) {
      return { result: 'review', reason: 'provider_event_mismatch' };
    }
    if ((refundObject || disputeObject) && notice.paymentId === null) return { result: 'retry', reason: 'unmapped_session' };
    const lookup = { p_order_id: notice.orderId,
      p_session_id: notice.orderId === null && sessionObject ? notice.objectId : null,
      p_payment_id: notice.orderId === null ? notice.paymentId ?? (paymentObject ? notice.objectId : null) : null };
    if (!lookup.p_order_id && !lookup.p_session_id && !lookup.p_payment_id) return { result: 'retry', reason: 'unmapped_session' };
    const value = await call('get_coaching_gateway_hosted_order_for_processing', lookup);
    if (value === null) return { result: 'retry', reason: 'unmapped_session' };
    const order = orderValue(value);
    if (notice.orderId !== null && notice.orderId !== order.orderId) return { result: 'review', reason: 'provider_binding_mismatch' };
    const source = order.checkoutSessionId === null && sessionObject ? { ...order, checkoutSessionId: notice.objectId } : order;
    if (source.checkoutSessionId === null) return { result: 'retry', reason: 'unmapped_session' };
    let input: GatewayFact;
    try { input = await provider.retrieveFact(source, notice.eventId, notice.eventType); }
    catch (error) {
      const kind = error && typeof error === 'object' && 'kind' in error ? error.kind : undefined;
      return kind === 'invalid-response' || kind === 'unsupported-event'
        ? { result: 'review', reason: 'ambiguous_provider_state' } : { result: 'retry', reason: 'provider_unavailable' };
    }
    const fact = verifiedFact(source, input);
    if ((sessionObject && notice.objectId !== fact.sessionId) ||
        (paymentObject && notice.objectId !== fact.paymentId) ||
        (notice.paymentId !== null && notice.paymentId !== fact.paymentId) ||
        (notice.eventType.startsWith('payment.refund') && !['refunded', 'disputed'].includes(fact.status)) ||
        (notice.eventType.startsWith('dispute.') && fact.status !== 'disputed') ||
        (notice.eventType.endsWith('.paid') && !['paid', 'refunded', 'disputed'].includes(fact.status))) {
      return { result: 'review', reason: 'provider_event_mismatch' };
    }
    await apply(order, { ...fact, eventId: notice.eventId, eventType: notice.eventType });
    return { result: 'applied', reason: 'applied' };
  }

  return {
    async getOffer(expectedBuyerId?: string) {
      const value = await call('get_coaching_gateway_hosted_offer', {});
      if (value === null) return null;
      const result = offerSchema.safeParse(value);
      if (!result.success) throw new GatewayError(503, 'invalid_gateway_state');
      if (expectedBuyerId !== undefined && result.data.buyerId !== expectedBuyerId) throw new GatewayError(403, 'checkout_owner_unavailable');
      return result.data;
    },

    async createCheckout(input: CheckoutInput) {
      const order = orderValue(await call('reserve_coaching_gateway_hosted_order', {
        p_listing_id: input.listingId, p_request_id: input.requestId,
        p_expected_version_id: input.expectedVersionId, p_expected_price_revision_id: input.expectedPriceRevisionId,
      }));
      if (order.ownerId !== input.expectedBuyerId) throw new GatewayError(403, 'checkout_owner_unavailable');
      if (order.listingId !== input.listingId) throw new GatewayError(503, 'invalid_gateway_state');
      if (order.versionId !== input.expectedVersionId || order.priceRevisionId !== input.expectedPriceRevisionId) {
        return recovery(order, input.expectedBuyerId, order.state === 'reserved' && order.checkoutSessionId === null ? 'inspect_or_wait' : undefined);
      }
      if (order.state === 'expired') return recovery(order, input.expectedBuyerId, 'new_request');
      if (order.checkoutSessionId !== null) {
        return order.state === 'pending' && now() >= Date.parse(order.expiresAt)
          ? recovery(order, input.expectedBuyerId) : ownerDto(order, now());
      }
      if (order.state !== 'reserved' || now() >= Date.parse(order.expiresAt) || now() >= Date.parse(order.createdAt) + 23 * 60 * 60 * 1000) {
        return reconcileUnbound(order, input.expectedBuyerId);
      }
      let requestHash: string;
      try { requestHash = provider.checkoutRequestHash(order); } catch { throw new GatewayError(503, 'invalid_gateway_state'); }
      if (!/^[a-f\d]{64}$/.test(requestHash)) throw new GatewayError(503, 'invalid_gateway_state');
      const prepared = await call('prepare_coaching_gateway_hosted_checkout', { p_order_id: order.orderId, p_request_sha256: requestHash });
      // Provider idempotency does not guarantee one session. Only the first committed database
      // claim may authorize a create POST; a lost response stays held for verified recovery.
      if (prepared === false) return recovery(order, input.expectedBuyerId, 'inspect_or_wait');
      if (prepared !== true) throw new GatewayError(503, 'invalid_gateway_state');
      let session;
      try { session = await provider.createCheckout(order); }
      catch { throw new GatewayError(503, 'checkout_creation_uncertain'); }
      const parsed = z.object({ sessionId: gatewaySessionId, checkoutUrl: gatewayCheckoutUrl }).strict().safeParse(session);
      if (!parsed.success) throw new GatewayError(503, 'provider_binding_mismatch');
      const bound = orderValue(await call('bind_coaching_gateway_hosted_checkout', {
        p_order_id: order.orderId, p_session_id: parsed.data.sessionId, p_checkout_url: parsed.data.checkoutUrl,
      }));
      sameOrder(order, bound);
      if (bound.checkoutSessionId !== parsed.data.sessionId || (bound.checkoutUrl !== null && bound.checkoutUrl !== parsed.data.checkoutUrl)) {
        throw new GatewayError(503, 'provider_binding_mismatch');
      }
      const current = await owned(input.expectedBuyerId, order.orderId);
      if (current === null) throw new GatewayError(403, 'checkout_owner_unavailable');
      sameOrder(order, current);
      if (current.checkoutSessionId !== parsed.data.sessionId) throw new GatewayError(503, 'provider_binding_mismatch');
      return ownerDto(current, now());
    },

    async getOrder(expectedBuyerId: string, orderId: string) {
      const order = await owned(expectedBuyerId, orderId);
      return order === null ? null : ownerDto(order, now());
    },

    async getContent(expectedBuyerId: string, orderId: string) {
      const result = await reconcile(expectedBuyerId, orderId);
      if (result === null || result.state !== 'paid' || ('recoveryRequired' in result && result.recoveryRequired)) return null;
      // SQL repeats current session, erasure, admission, grant and immutable version checks after provider I/O.
      return call('get_coaching_gateway_hosted_content', { p_order_id: orderId });
    },

    reconcile,

    async webhook(raw: string, signature: string) {
      let input;
      try { input = provider.verifyWebhook(raw, signature); } catch { throw new GatewayError(400, 'invalid_webhook'); }
      const notice = noticeSchema.safeParse(input);
      if (!notice.success) throw new GatewayError(400, 'invalid_webhook');
      const recorded = await call('record_coaching_gateway_hosted_notice', {
        p_notice: { ...notice.data, payloadSha256: digest(raw) },
      });
      const result = z.object({ state: z.enum(['pending', 'processing', 'retry', 'applied', 'review']) }).safeParse(recorded);
      if (!result.success) throw new GatewayError(503, 'invalid_gateway_state');
      // Acknowledgment depends only on the signed minimized notice being durably committed.
      return { state: result.data.state };
    },

    async workWebhookQueue() {
      const value = await call('claim_coaching_gateway_hosted_notices', { p_limit: 2 });
      const parsed = z.array(leaseSchema).max(2).safeParse(value);
      if (!parsed.success) throw new GatewayError(503, 'invalid_gateway_state');
      const counts = { processed: 0, retried: 0, review: 0 };
      for (const notice of parsed.data) {
        let outcome: Outcome;
        try { outcome = await processNotice(notice); }
        catch (error) {
          outcome = error instanceof GatewayError && ['provider_binding_mismatch', 'invalid_gateway_state'].includes(error.code)
            ? { result: 'review', reason: error.code } : { result: 'retry', reason: 'processing_unavailable' };
        }
        const finished = await call('finish_coaching_gateway_hosted_notice', {
          p_event_id: notice.eventId, p_lease_token: notice.leaseToken, p_result: outcome.result, p_reason: outcome.reason,
        });
        if (finished !== true && finished !== false) throw new GatewayError(503, 'invalid_gateway_state');
        // A stale lease may have applied a deduplicated fact, but cannot finish or count another worker's lease.
        if (finished) counts[outcome.result === 'applied' ? 'processed' : outcome.result === 'retry' ? 'retried' : 'review']++;
      }
      return counts;
    },
  };
}
