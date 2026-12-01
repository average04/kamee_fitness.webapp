import { createHash } from 'node:crypto';
import { gatewaySessionId, parseGatewayOrder, type GatewayFact, type GatewayOrder, type GatewayProvider } from './contracts';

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

type RecoveryAction = 'new_request' | 'retry_checkout' | 'inspect_or_wait' | 'reconcile_checkout' | 'operator_review';
function recoveryAction(order: GatewayOrder, time: number): RecoveryAction {
  if (order.state === 'expired') return 'new_request';
  if (['paid', 'refunded', 'disputed', 'review'].includes(order.state)) return 'operator_review';
  if (order.checkoutSessionId !== null) return 'reconcile_checkout';
  return time < Date.parse(order.expiresAt) && time < Date.parse(order.createdAt) + 23 * 60 * 60 * 1000
    ? 'retry_checkout' : 'inspect_or_wait';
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
  async function bindVerified(order: GatewayOrder, fact: GatewayFact) {
    verifyBinding(order, fact);
    if (order.checkoutSessionId === null) {
      const value = await call('bind_coaching_gateway_checkout', {
        p_order_id: order.orderId, p_session_id: fact.sessionId, p_checkout_url: fact.checkoutUrl,
      });
      const bound = orderValue(value);
      verifyBinding(bound, fact);
      if (bound.orderId !== order.orderId || bound.checkoutSessionId !== fact.sessionId) throw new GatewayError(503, 'provider_binding_mismatch');
      return bound;
    }
    return order;
  }
  async function apply(order: GatewayOrder, fact: GatewayFact) {
    await bindVerified(order, fact);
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
  async function recovery(order: GatewayOrder, action?: RecoveryAction) {
    const current = await owned(order.buyerId, order.orderId);
    return current === null ? null : { ...ownerDto(current, now()), checkoutUrl: null,
      recoveryRequired: true, recoveryAction: action ?? recoveryAction(current, now()) };
  }
  async function reconcileUnbound(order: GatewayOrder) {
    const result = await call('reconcile_coaching_gateway_reservation', { p_buyer_id: order.buyerId, p_order_id: order.orderId });
    if (result === null) return null;
    const checked = orderValue(result);
    if (checked.buyerId !== order.buyerId || checked.orderId !== order.orderId) throw new GatewayError(503, 'invalid_gateway_state');
    return recovery(checked);
  }
  async function reconcileBound(order: GatewayOrder, firstFact: GatewayFact) {
    let fact = firstFact;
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
    const current = await owned(order.buyerId, order.orderId);
    if (current === null) return null;
    return current.state === 'expired'
      ? { ...ownerDto(current, now()), checkoutUrl: null, recoveryRequired: true, recoveryAction: 'new_request' as const }
      : ownerDto(current, now());
  }

  return {
    async createCheckout(input: CheckoutInput) {
      const order = orderValue(await call('reserve_coaching_gateway_order', {
        p_buyer_id: input.expectedBuyerId, p_listing_id: input.listingId, p_request_id: input.requestId,
        p_expected_version_id: input.expectedVersionId, p_expected_price_revision_id: input.expectedPriceRevisionId,
      }));
      if (order.buyerId !== input.expectedBuyerId || order.listingId !== input.listingId) {
        throw new GatewayError(503, 'invalid_gateway_state');
      }
      if (order.versionId !== input.expectedVersionId || order.priceRevisionId !== input.expectedPriceRevisionId) {
        const current = await recovery(order, order.state === 'reserved' && order.checkoutSessionId === null ? 'inspect_or_wait' : undefined);
        if (current === null) throw new GatewayError(403, 'checkout_owner_unavailable');
        return current;
      }
      if (order.state === 'expired') return recovery(order, 'new_request');
      if (order.checkoutSessionId !== null) {
        if (order.state === 'pending' && now() >= Date.parse(order.expiresAt)) return recovery(order);
        return ownerDto(order, now());
      }
      if (order.state !== 'reserved' || now() >= Date.parse(order.expiresAt) ||
          now() >= Date.parse(order.createdAt) + 23 * 60 * 60 * 1000) {
        return reconcileUnbound(order);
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
    async reconcile(buyerId: string, orderId: string, checkoutSessionId?: string) {
      if (checkoutSessionId !== undefined && (!gatewaySessionId.safeParse(checkoutSessionId).success || /\s/.test(checkoutSessionId))) {
        throw new GatewayError(400, 'invalid_checkout_session');
      }
      let order = await owned(buyerId, orderId);
      if (order === null) return null;
      if (checkoutSessionId !== undefined && order.checkoutSessionId !== null && checkoutSessionId !== order.checkoutSessionId) {
        throw new GatewayError(409, 'checkout_binding_conflict');
      }
      if (order.checkoutSessionId === null) {
        if (checkoutSessionId === undefined) return reconcileUnbound(order);
        const candidate = { ...order, checkoutSessionId };
        const fact = await retrieve(candidate, 'reconcile', 'reconciliation');
        verifyBinding(candidate, fact);
        // Commit the authoritative binding before any provider expiry mutation; a concurrent
        // different session binding must conflict without mutating that other checkout.
        order = await bindVerified(order, fact);
        // Reuse the verified observation below; expiry always follows with a new provider GET.
        return reconcileBound(order, fact);
      }
      const fact = await retrieve(order, 'reconcile', 'reconciliation');
      return reconcileBound(order, fact);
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
      // A failed attempt's pay_ ID may differ from the session's eventual paid child.
      // Capture it durably without comparing those IDs or changing payment/access state.
      const supported = new Set(['checkout_session.payment.paid', 'payment.paid', 'payment.refunded', 'payment.refund.updated']);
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
