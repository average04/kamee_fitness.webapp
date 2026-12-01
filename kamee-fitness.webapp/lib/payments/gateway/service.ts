import { createHash } from 'node:crypto';
import { parseGatewayOrder, type GatewayFact, type GatewayOrder, type GatewayProvider } from './contracts';

export class GatewayError extends Error {
  constructor(public readonly status: number, public readonly code: string) { super(code); }
}

export type GatewayRpc = (name: string, args: Record<string, unknown>) => Promise<{
  data: unknown; error: { code?: string; message?: string } | null;
}>;
type CheckoutInput = { expectedBuyerId: string; listingId: string; requestId: string; expectedVersionId: string; expectedPriceRevisionId: string };
type Dependencies = { rpc: GatewayRpc; provider: GatewayProvider; now?: () => number };

/** Owner DTOs deliberately omit buyer identity and provider payment identifiers. */
function ownerDto(order: GatewayOrder, time: number) {
  return { orderId: order.orderId, listingId: order.listingId, versionId: order.versionId,
    priceRevisionId: order.priceRevisionId, amountMinor: order.amountMinor, currency: order.currency,
    state: order.state, checkoutUrl: order.state === 'pending' && time < Date.parse(order.expiresAt) ? order.checkoutUrl : null,
    expiresAt: order.expiresAt };
}

/** Injectable orchestration; only runtime.ts supplies privileged credentials. */
export function createGatewayService({ rpc, provider, now = Date.now }: Dependencies) {
  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    let result;
    try { result = await rpc(name, args); } catch { throw new GatewayError(503, 'gateway_unavailable'); }
    if (result.error) {
      const status = /^PT(400|401|403|404|409|429)$/.exec(result.error.code ?? '')?.[1];
      throw new GatewayError(status ? Number(status) : 503, 'gateway_unavailable');
    }
    return result.data;
  }
  function orderValue(value: unknown): GatewayOrder {
    try { return parseGatewayOrder(value); } catch { throw new GatewayError(503, 'invalid_gateway_state'); }
  }
  async function owned(buyerId: string, orderId: string) {
    const value = await call('get_coaching_gateway_order', { p_buyer_id: buyerId, p_order_id: orderId });
    if (value === null) return null;
    const order = orderValue(value);
    if (order.buyerId !== buyerId || order.orderId !== orderId) throw new GatewayError(503, 'invalid_gateway_state');
    return order;
  }
  function verifyBinding(order: GatewayOrder, fact: GatewayFact) {
    for (const key of ['orderId', 'buyerId', 'listingId', 'versionId', 'priceRevisionId', 'amountMinor', 'currency'] as const) {
      if (fact[key] !== order[key]) throw new GatewayError(503, 'provider_binding_mismatch');
    }
    if (fact.livemode !== false || (order.checkoutSessionId !== null && order.checkoutSessionId !== fact.sessionId)) {
      throw new GatewayError(503, 'provider_binding_mismatch');
    }
  }
  async function apply(order: GatewayOrder, fact: GatewayFact) {
    verifyBinding(order, fact);
    if (order.checkoutSessionId === null) {
      const value = await call('bind_coaching_gateway_checkout', {
        p_order_id: order.orderId, p_session_id: fact.sessionId, p_checkout_url: fact.checkoutUrl,
      });
      const bound = orderValue(value);
      if (bound.checkoutSessionId !== fact.sessionId) throw new GatewayError(503, 'provider_binding_mismatch');
    }
    // Store normalized facts only. Provider URLs/raw payloads stay outside the financial event ledger.
    const normalized = {
      eventId: fact.eventId, eventType: fact.eventType, orderId: fact.orderId, buyerId: fact.buyerId,
      listingId: fact.listingId, versionId: fact.versionId, priceRevisionId: fact.priceRevisionId,
      sessionId: fact.sessionId, paymentId: fact.paymentId, amountMinor: fact.amountMinor,
      currency: fact.currency, livemode: fact.livemode, status: fact.status,
      paidAt: fact.paidAt, refundedMinor: fact.refundedMinor,
    };
    return orderValue(await call('apply_coaching_gateway_fact', { p_fact: normalized }));
  }
  async function retrieve(order: GatewayOrder, eventId: string, eventType: string) {
    try { return await provider.retrieveFact(order, eventId, eventType); }
    catch { throw new GatewayError(503, 'provider_verification_unavailable'); }
  }
  const digest = (input: string) => createHash('sha256').update(input, 'utf8').digest('hex');

  return {
    async createCheckout(input: CheckoutInput) {
      const order = orderValue(await call('reserve_coaching_gateway_order', {
        p_buyer_id: input.expectedBuyerId, p_listing_id: input.listingId, p_request_id: input.requestId,
        p_expected_version_id: input.expectedVersionId, p_expected_price_revision_id: input.expectedPriceRevisionId,
      }));
      if (order.buyerId !== input.expectedBuyerId || order.listingId !== input.listingId) {
        throw new GatewayError(503, 'invalid_gateway_state');
      }
      if (order.checkoutSessionId !== null) return ownerDto(order, now());
      if (order.state !== 'reserved' || now() >= Date.parse(order.expiresAt) ||
          now() >= Date.parse(order.createdAt) + 23 * 60 * 60 * 1000) {
        throw new GatewayError(409, 'checkout_requires_reconciliation');
      }
      await call('prepare_coaching_gateway_checkout', {
        p_order_id: order.orderId, p_request_sha256: provider.checkoutRequestHash(order),
      });
      let session;
      try { session = await provider.createCheckout(order); }
      catch { throw new GatewayError(503, 'checkout_creation_uncertain'); }
      const bound = orderValue(await call('bind_coaching_gateway_checkout', {
        p_order_id: order.orderId, p_session_id: session.sessionId, p_checkout_url: session.checkoutUrl,
      }));
      const current = await owned(bound.buyerId, bound.orderId);
      if (current === null) throw new GatewayError(403, 'checkout_owner_unavailable');
      return ownerDto(current, now());
    },
    async getOrder(buyerId: string, orderId: string) {
      const order = await owned(buyerId, orderId);
      return order === null ? null : ownerDto(order, now());
    },
    async getContent(buyerId: string, orderId: string) {
      // SQL serializes live identity, erasure, grant expiry, restrictions and the exact pinned version.
      return call('get_coaching_gateway_content', { p_buyer_id: buyerId, p_order_id: orderId });
    },
    async reconcile(buyerId: string, orderId: string) {
      const order = await owned(buyerId, orderId);
      if (order === null) return null;
      if (order.checkoutSessionId === null) return ownerDto(order, now());
      let fact = await retrieve(order, 'reconcile', 'reconciliation');
      verifyBinding(order, fact);
      if (fact.status === 'pending' && now() >= Date.parse(order.expiresAt)) {
        // Expire may return 400 for paid/processing; an authoritative subsequent GET decides.
        try { await provider.expireCheckout(order); } catch { /* unresolved until independently retrieved */ }
        fact = await retrieve(order, 'reconcile', 'reconciliation');
        verifyBinding(order, fact);
      }
      const observation = [fact.orderId, fact.sessionId, fact.paymentId, fact.status, fact.amountMinor,
        fact.currency, fact.paidAt, fact.refundedMinor, fact.livemode];
      fact = { ...fact, eventId: `reconcile:${fact.sessionId}:${digest(JSON.stringify(observation))}`, eventType: 'reconciliation' };
      await apply(order, fact);
      const current = await owned(buyerId, orderId);
      return current === null ? null : ownerDto(current, now());
    },
    async webhook(raw: string, signature: string) {
      let notice;
      try { notice = provider.verifyWebhook(raw, signature); }
      catch { throw new GatewayError(400, 'invalid_webhook'); }
      const noticeArgs = { p_event_id: notice.eventId, p_event_type: notice.eventType,
        p_object_id: notice.objectId, p_payload_sha256: digest(raw) };
      // Persist minimized, authenticated delivery BEFORE external reads. Failed persistence is retryable.
      const recorded = await call('record_coaching_gateway_notice', { ...noticeArgs, p_reason: 'pending' });
      if (recorded && typeof recorded === 'object' && 'state' in recorded && recorded.state === 'applied') {
        return { state: 'applied' };
      }
      const supported = new Set(['checkout_session.payment.paid', 'payment.paid', 'payment.failed', 'payment.refunded', 'payment.refund.updated']);
      if (!supported.has(notice.eventType)) {
        await call('record_coaching_gateway_notice', { ...noticeArgs, p_reason: 'unsupported_event' });
        return { state: 'review' };
      }
      const lookup = {
        p_order_id: notice.orderId,
        p_session_id: !notice.orderId && notice.objectId.startsWith('cs_') ? notice.objectId : null,
        p_payment_id: !notice.orderId ? notice.paymentId ?? (notice.objectId.startsWith('pay_') ? notice.objectId : null) : null,
      };
      if (!lookup.p_order_id && !lookup.p_session_id && !lookup.p_payment_id) {
        await call('record_coaching_gateway_notice', { ...noticeArgs, p_reason: 'unmapped_session' });
        return { state: 'review' };
      }
      const value = await call('get_coaching_gateway_order_for_processing', lookup);
      if (value === null) {
        await call('record_coaching_gateway_notice', { ...noticeArgs, p_reason: 'unmapped_session' });
        return { state: 'review' };
      }
      const order = orderValue(value);
      const sourceOrder = order.checkoutSessionId === null && notice.objectId.startsWith('cs_')
        ? { ...order, checkoutSessionId: notice.objectId } : order;
      if (sourceOrder.checkoutSessionId === null) {
        await call('record_coaching_gateway_notice', { ...noticeArgs, p_reason: 'unmapped_session' });
        return { state: 'review' };
      }
      let fact: GatewayFact;
      try { fact = await provider.retrieveFact(sourceOrder, notice.eventId, notice.eventType); }
      catch (error) {
        if (error && typeof error === 'object' && 'kind' in error &&
            ['unsupported-event', 'invalid-response'].includes(String(error.kind))) {
          await call('record_coaching_gateway_notice', { ...noticeArgs, p_reason: 'ambiguous_provider_state' });
          return { state: 'review' };
        }
        throw new GatewayError(503, 'provider_verification_unavailable');
      }
      if ((notice.objectId.startsWith('cs_') && notice.objectId !== fact.sessionId) ||
          (notice.paymentId !== null && notice.paymentId !== fact.paymentId)) {
        throw new GatewayError(503, 'provider_event_mismatch');
      }
      fact = { ...fact, eventId: notice.eventId, eventType: notice.eventType };
      // Verify against durable order, including the unbound case, before binding or applying.
      await apply(order, fact);
      return { state: 'applied' };
    },
  };
}
