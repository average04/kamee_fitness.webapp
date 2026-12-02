import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { HOSTED_GATEWAY_MODE, type GatewayFact, type GatewayProvider, type HostedGatewayOrder } from './contracts';
import type { GatewayRpc } from './service';
import { createHostedGatewayService } from './hosted-service';

const ownerId = '10000000-0000-4000-8000-000000000009';
const order: HostedGatewayOrder = {
  mode: HOSTED_GATEWAY_MODE, ownerId, providerBinding: '10000000-0000-4000-8000-000000000007',
  orderId: '10000000-0000-4000-8000-000000000001', buyerId: '10000000-0000-4000-8000-000000000002',
  listingId: '10000000-0000-4000-8000-000000000003', versionId: '10000000-0000-4000-8000-000000000004',
  priceRevisionId: '10000000-0000-4000-8000-000000000005', amountMinor: '20000', currency: 'PHP',
  state: 'reserved', checkoutSessionId: null, checkoutUrl: null,
  createdAt: '2026-12-02T00:00:00.000Z', expiresAt: '2026-12-02T00:30:00.000Z',
};
const session = { sessionId: 'cs_hosted1', checkoutUrl: 'https://checkout.paymongo.com/hosted_1' };
const bound: HostedGatewayOrder = { ...order, state: 'pending', checkoutSessionId: session.sessionId, checkoutUrl: session.checkoutUrl };
const fact: GatewayFact = {
  eventId: 'evt_paid1', eventType: 'checkout_session.payment.paid', orderId: order.orderId, buyerId: order.buyerId,
  listingId: order.listingId, versionId: order.versionId, priceRevisionId: order.priceRevisionId,
  amountMinor: '20000', currency: 'PHP', ...session, paymentId: 'pay_hosted1', livemode: false,
  status: 'paid', paidAt: '2026-12-02T00:10:00.000Z', refundedMinor: '0',
};
const notice = { eventId: 'evt_paid1', eventType: 'checkout_session.payment.paid', objectId: session.sessionId,
  objectType: 'checkout_session', paymentId: null, orderId: order.orderId };
const claim = { ...notice, payloadSha256: 'a'.repeat(64), leaseToken: '10000000-0000-4000-8000-000000000008', attempts: 1 };
const input = { expectedBuyerId: ownerId, listingId: order.listingId, requestId: '10000000-0000-4000-8000-000000000006',
  expectedVersionId: order.versionId, expectedPriceRevisionId: order.priceRevisionId };
const offer = { buyerId: ownerId, listingId: order.listingId, versionId: order.versionId,
  priceRevisionId: order.priceRevisionId, title: 'Retained plan', amountMinor: '20000', currency: 'PHP' };

function setup(initial: HostedGatewayOrder = order, time = Date.parse('2026-12-02T00:20:00Z')) {
  let stored = initial;
  let authorized = true;
  let preparedHash: string | null = null;
  let queue: unknown[] = [claim];
  const rpc = vi.fn<GatewayRpc>(async (name, args) => {
    switch (name) {
      case 'get_coaching_gateway_hosted_offer': return { data: offer, error: null };
      case 'get_coaching_gateway_hosted_order': return { data: authorized ? stored : null, error: null };
      case 'get_coaching_gateway_hosted_content': return { data: authorized && stored.state === 'paid' ? { title: 'Verified content' } : null, error: null };
      case 'claim_coaching_gateway_hosted_notices': { const data = queue; queue = []; return { data, error: null }; }
      case 'record_coaching_gateway_hosted_notice': return { data: { state: 'pending' }, error: null };
      case 'finish_coaching_gateway_hosted_notice': return { data: true, error: null };
      case 'prepare_coaching_gateway_hosted_checkout': {
        if (preparedHash !== null) return preparedHash === args.p_request_sha256
          ? { data: false, error: null } : { data: null, error: { code: 'PT409' } };
        preparedHash = args.p_request_sha256 as string;
        return { data: true, error: null };
      }
      case 'bind_coaching_gateway_hosted_checkout': stored = { ...stored, state: 'pending', checkoutSessionId: args.p_session_id as string, checkoutUrl: args.p_checkout_url as string }; break;
      case 'apply_coaching_gateway_hosted_fact': {
        const applied = args.p_fact as GatewayFact;
        if (!['refunded', 'disputed', 'review'].includes(stored.state)) stored = { ...stored, state: applied.status };
        break;
      }
    }
    return { data: stored, error: null };
  });
  const provider = {
    checkoutRequestHash: vi.fn(() => 'a'.repeat(64)),
    createCheckout: vi.fn<GatewayProvider['createCheckout']>(async () => session),
    retrieveFact: vi.fn<GatewayProvider['retrieveFact']>(async () => fact),
    expireCheckout: vi.fn<GatewayProvider['expireCheckout']>(async () => {}),
    verifyWebhook: vi.fn<GatewayProvider['verifyWebhook']>(() => notice),
  };
  const service = createHostedGatewayService({ rpc, provider, now: () => time });
  return { service, rpc, provider, erase: () => { authorized = false; stored = { ...stored, ownerId: null, checkoutUrl: null }; },
    setQueue: (value: unknown[]) => { queue = value; }, setTime: (value: number) => { time = value; } };
}
const appliedFacts = (rpc: ReturnType<typeof setup>['rpc']) => rpc.mock.calls.filter(([name]) => name === 'apply_coaching_gateway_hosted_fact').map(([, args]) => args.p_fact as GatewayFact);

describe('hosted gateway owner and checkout authority', () => {
  it('uses auth-derived buyer RPCs and keeps opaque identity and private binding out of public orders', async () => {
    const { service, rpc } = setup();
    const result = await service.createCheckout(input);
    expect(rpc.mock.calls[0]).toEqual(['reserve_coaching_gateway_hosted_order', {
      p_listing_id: order.listingId, p_request_id: input.requestId,
      p_expected_version_id: order.versionId, p_expected_price_revision_id: order.priceRevisionId,
    }]);
    expect(result).toEqual({ orderId: order.orderId, listingId: order.listingId, versionId: order.versionId,
      priceRevisionId: order.priceRevisionId, amountMinor: '20000', currency: 'PHP', state: 'pending',
      checkoutUrl: session.checkoutUrl, expiresAt: order.expiresAt });
    expect(JSON.stringify(result)).not.toContain(order.providerBinding);
    expect(JSON.stringify(result)).not.toContain(order.buyerId);
    expect(JSON.stringify(result)).not.toContain(ownerId);
  });

  it('exposes only a validated exact offer and rejects an account mismatch', async () => {
    const { service, rpc } = setup();
    expect(await service.getOffer(ownerId)).toEqual(offer);
    expect(rpc.mock.calls[0]).toEqual(['get_coaching_gateway_hosted_offer', {}]);
    await expect(service.getOffer(order.buyerId)).rejects.toMatchObject({ status: 403 });
    rpc.mockResolvedValueOnce({ data: { ...offer, providerBinding: order.providerBinding }, error: null });
    await expect(service.getOffer(ownerId)).rejects.toMatchObject({ status: 503 });
  });

  it('hides foreign status and never accepts the opaque buyer reference as the live owner', async () => {
    const { service, provider } = setup(bound);
    expect(await service.getOrder(order.buyerId, order.orderId)).toBeNull();
    await expect(service.createCheckout({ ...input, expectedBuyerId: order.buyerId })).rejects.toMatchObject({ status: 403 });
    expect(provider.createCheckout).not.toHaveBeenCalled();
    expect(provider.retrieveFact).not.toHaveBeenCalled();
  });

  it('refuses a legacy or wrong-mode privileged order before contacting PayMongo', async () => {
    const { service, provider, rpc } = setup();
    const { mode, ownerId: unusedOwner, providerBinding: unusedBinding, ...legacy } = order;
    void mode; void unusedOwner; void unusedBinding;
    rpc.mockResolvedValueOnce({ data: legacy, error: null });
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 503 });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('records creation but publishes no bearer link when erasure wins during provider I/O', async () => {
    const env = setup();
    env.provider.createCheckout.mockImplementationOnce(async () => { env.erase(); return session; });
    await expect(env.service.createCheckout(input)).rejects.toMatchObject({ status: 403 });
    expect(env.rpc.mock.calls.map(([name]) => name)).toContain('bind_coaching_gateway_hosted_checkout');
  });

  it('rechecks live owner after reconciliation and does not publish erased checkout links', async () => {
    const env = setup(bound);
    env.provider.retrieveFact.mockImplementationOnce(async () => { env.erase(); return { ...fact, status: 'pending', paymentId: null, paidAt: null }; });
    expect(await env.service.reconcile(ownerId, order.orderId)).toBeNull();
    expect(appliedFacts(env.rpc)).toHaveLength(1);
  });

  it('stores stable request bytes and holds an uncertain creation without a second provider POST across service instances', async () => {
    const { service, rpc, provider } = setup();
    provider.createCheckout.mockRejectedValueOnce(new Error('secret provider body'));
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 503, code: 'checkout_creation_uncertain' });
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['reserve_coaching_gateway_hosted_order', 'prepare_coaching_gateway_hosted_checkout']);
    expect(rpc.mock.calls[1][1]).toEqual({ p_order_id: order.orderId, p_request_sha256: 'a'.repeat(64) });
    const retried = createHostedGatewayService({ rpc, provider, now: () => Date.parse('2026-12-02T00:20:00Z') });
    expect(await retried.createCheckout(input)).toMatchObject({ orderId: order.orderId,
      checkoutUrl: null, recoveryRequired: true, recoveryAction: 'inspect_or_wait' });
    expect(provider.createCheckout.mock.calls.map(([value]) => value.orderId)).toEqual([order.orderId]);
    expect(rpc.mock.calls.filter(([name]) => name === 'prepare_coaching_gateway_hosted_checkout').map(([, args]) => args.p_request_sha256))
      .toEqual(['a'.repeat(64), 'a'.repeat(64)]);
  });

  it('allows only the database creation claimant to POST while a parallel request is still in flight', async () => {
    const { service, provider } = setup();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    provider.createCheckout.mockImplementationOnce(async () => { entered(); await gate; return session; });
    const creating = service.createCheckout(input);
    await started;
    let repeated;
    try { repeated = await service.createCheckout(input); } finally { release(); }
    await creating;
    expect(repeated).toMatchObject({ checkoutUrl: null, recoveryRequired: true, recoveryAction: 'inspect_or_wait' });
    expect(provider.createCheckout).toHaveBeenCalledTimes(1);
  });

  it.each([null, {}, 'true', 1])('refuses an ambiguous preparation result without any provider POST: %j', async (result) => {
    const { service, rpc, provider } = setup();
    const normal = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (name, args) => name === 'prepare_coaching_gateway_hosted_checkout'
      ? { data: result, error: null } : normal(name, args));
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 503, code: 'invalid_gateway_state' });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('never retries creation after an unknown preparation commit response', async () => {
    const { service, rpc, provider } = setup();
    const normal = rpc.getMockImplementation()!;
    let lost = true;
    rpc.mockImplementation(async (name, args) => {
      const result = await normal(name, args);
      if (name === 'prepare_coaching_gateway_hosted_checkout' && lost) {
        lost = false;
        throw new Error('commit response lost');
      }
      return result;
    });
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 503 });
    expect(await service.createCheckout(input)).toMatchObject({ checkoutUrl: null, recoveryAction: 'inspect_or_wait' });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('does not create after a request hash conflict or the 23 hour uncertainty cutoff', async () => {
    const env = setup();
    env.rpc.mockImplementationOnce(async () => ({ data: order, error: null }))
      .mockImplementationOnce(async () => ({ data: null, error: { code: 'PT409' } }));
    await expect(env.service.createCheckout(input)).rejects.toMatchObject({ status: 409 });
    env.rpc.mockResolvedValue({ data: { ...order, expiresAt: '2026-12-04T00:00:00Z' }, error: null });
    env.setTime(Date.parse(order.createdAt) + 23 * 60 * 60 * 1000);
    expect(await env.service.createCheckout(input)).toMatchObject({ recoveryAction: 'inspect_or_wait', checkoutUrl: null });
    expect(env.provider.createCheckout).not.toHaveBeenCalled();
  });

  it('keeps an old offer recoverable without linking or creating a replacement', async () => {
    const { service, provider } = setup(bound);
    expect(await service.createCheckout({ ...input, expectedVersionId: input.requestId })).toMatchObject({
      orderId: order.orderId, checkoutUrl: null, recoveryRequired: true, recoveryAction: 'reconcile_checkout',
    });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('refuses an unsafe provider creation URL before binding', async () => {
    const { service, rpc, provider } = setup();
    provider.createCheckout.mockResolvedValueOnce({ ...session, checkoutUrl: 'https://attacker.invalid/checkout' });
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 503 });
    expect(rpc.mock.calls.some(([name]) => name === 'bind_coaching_gateway_hosted_checkout')).toBe(false);
  });

  it('rejects a changed private binding returned by a privileged bind RPC', async () => {
    const { service, rpc } = setup();
    const normal = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (name, args) => name === 'bind_coaching_gateway_hosted_checkout'
      ? { data: { ...bound, providerBinding: input.requestId }, error: null } : normal(name, args));
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 503 });
  });
});

describe('hosted canonical reconciliation and content', () => {
  it.each(['amountMinor', 'buyerId', 'sessionId', 'checkoutUrl', 'livemode'] as const)('rejects a canonical %s mismatch before applying or expiring', async (key) => {
    const { service, rpc, provider } = setup(bound, Date.parse(order.expiresAt) + 1);
    const replacements = { amountMinor: '20100', buyerId: ownerId, sessionId: 'cs_other', checkoutUrl: 'https://checkout.paymongo.com/other', livemode: true };
    provider.retrieveFact.mockResolvedValueOnce({ ...fact, [key]: replacements[key] } as GatewayFact);
    await expect(service.reconcile(ownerId, order.orderId)).rejects.toMatchObject({ status: 503 });
    expect(appliedFacts(rpc)).toHaveLength(0);
    expect(provider.expireCheckout).not.toHaveBeenCalled();
  });

  it('binds a verified recovered session before explicit expiry and authoritative readback', async () => {
    const { service, provider, rpc } = setup(order, Date.parse(order.expiresAt) + 1);
    provider.retrieveFact.mockResolvedValueOnce({ ...fact, status: 'pending', paidAt: null, paymentId: null })
      .mockResolvedValueOnce({ ...fact, status: 'expired', paidAt: null, paymentId: null });
    provider.expireCheckout.mockImplementationOnce(async () => {
      expect(rpc.mock.calls.some(([name]) => name === 'bind_coaching_gateway_hosted_checkout')).toBe(true);
    });
    expect(await service.reconcile(ownerId, order.orderId, session.sessionId)).toMatchObject({ state: 'expired', recoveryAction: 'new_request', checkoutUrl: null });
    expect(provider.retrieveFact).toHaveBeenCalledTimes(2);
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('does not expire after a concurrent recovered binding conflict', async () => {
    const { service, rpc, provider } = setup(order, Date.parse(order.expiresAt) + 1);
    rpc.mockImplementation(async (name) => name === 'bind_coaching_gateway_hosted_checkout'
      ? { data: null, error: { code: 'PT409' } } : { data: order, error: null });
    await expect(service.reconcile(ownerId, order.orderId, session.sessionId)).rejects.toMatchObject({ status: 409 });
    expect(provider.expireCheckout).not.toHaveBeenCalled();
  });

  it('never infers provider expiry from a clock or failed expire call', async () => {
    const { service, rpc, provider } = setup(bound, Date.parse(order.expiresAt) + 1);
    provider.retrieveFact.mockResolvedValue({ ...fact, status: 'pending', paidAt: null, paymentId: null });
    provider.expireCheckout.mockRejectedValueOnce(new Error('provider paid or processing'));
    expect(await service.reconcile(ownerId, order.orderId)).toMatchObject({ state: 'pending', checkoutUrl: null });
    expect(provider.retrieveFact).toHaveBeenCalledTimes(2);
    expect(appliedFacts(rpc)[0].status).toBe('pending');
  });

  it('reconciles current provider state before SQL content access and has no paid fallback on outage', async () => {
    const env = setup({ ...bound, state: 'paid' });
    env.provider.retrieveFact.mockRejectedValueOnce(new Error('offline'));
    await expect(env.service.getContent(ownerId, order.orderId)).rejects.toMatchObject({ status: 503 });
    expect(env.rpc.mock.calls.some(([name]) => name === 'get_coaching_gateway_hosted_content')).toBe(false);
    env.provider.retrieveFact.mockResolvedValueOnce({ ...fact, status: 'refunded', refundedMinor: '20000' });
    expect(await env.service.getContent(ownerId, order.orderId)).toBeNull();
    expect(appliedFacts(env.rpc)[0].status).toBe('refunded');
  });

  it('returns canonical paid content only after provider verification and a fresh DB grant check', async () => {
    const { service, rpc } = setup(bound);
    expect(await service.getContent(ownerId, order.orderId)).toEqual({ title: 'Verified content' });
    const calls = rpc.mock.calls.map(([name]) => name);
    expect(calls.indexOf('apply_coaching_gateway_hosted_fact')).toBeLessThan(calls.indexOf('get_coaching_gateway_hosted_content'));
  });

  it('does not contact the provider or content RPC for a foreign owner', async () => {
    const { service, rpc, provider } = setup(bound);
    expect(await service.getContent(order.buyerId, order.orderId)).toBeNull();
    expect(provider.retrieveFact).not.toHaveBeenCalled();
    expect(rpc.mock.calls.some(([name]) => name === 'get_coaching_gateway_hosted_content')).toBe(false);
  });

  it('does not request content for an unresolved unbound reservation without a canonical payment read', async () => {
    const { service, rpc, provider } = setup();
    expect(await service.getContent(ownerId, order.orderId)).toBeNull();
    expect(provider.retrieveFact).not.toHaveBeenCalled();
    expect(rpc.mock.calls.some(([name]) => name === 'get_coaching_gateway_hosted_content')).toBe(false);
  });
});

describe('durable hosted webhook queue', () => {
  it('verifies and durably acknowledges minimized evidence without external provider I/O', async () => {
    const { service, rpc, provider } = setup(bound);
    const raw = '{"signed":"private payload"}';
    expect(await service.webhook(raw, 'signature')).toEqual({ state: 'pending' });
    expect(rpc.mock.calls).toEqual([['record_coaching_gateway_hosted_notice', { p_notice: {
      ...notice, payloadSha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
    } }]]);
    expect(provider.retrieveFact).not.toHaveBeenCalled();
    expect(provider.createCheckout).not.toHaveBeenCalled();
    expect(provider.expireCheckout).not.toHaveBeenCalled();
  });

  it('refuses invalid HMAC and refuses acknowledgement when durable insertion fails', async () => {
    const env = setup();
    env.provider.verifyWebhook.mockImplementationOnce(() => { throw new Error('signature'); });
    await expect(env.service.webhook('{}', 'bad')).rejects.toMatchObject({ status: 400 });
    expect(env.rpc).not.toHaveBeenCalled();
    env.rpc.mockResolvedValueOnce({ data: null, error: { code: 'XX000', message: 'private database error' } });
    await expect(env.service.webhook('{}', 'good')).rejects.toMatchObject({ status: 503 });
    expect(env.provider.retrieveFact).not.toHaveBeenCalled();
  });

  it('drains at most the leased batch of two and finishes only after normalized apply', async () => {
    const { service, rpc } = setup(bound);
    expect(await service.workWebhookQueue()).toEqual({ processed: 1, retried: 0, review: 0 });
    expect(rpc.mock.calls[0]).toEqual(['claim_coaching_gateway_hosted_notices', { p_limit: 2 }]);
    expect(rpc.mock.calls.at(-1)).toEqual(['finish_coaching_gateway_hosted_notice', {
      p_event_id: claim.eventId, p_lease_token: claim.leaseToken, p_result: 'applied', p_reason: 'applied',
    }]);
    const applied = appliedFacts(rpc)[0];
    expect(applied.eventId).toBe(notice.eventId);
    expect(applied.buyerId).toBe(order.buyerId);
    for (const key of ['ownerId', 'providerBinding', 'mode', 'checkoutUrl']) expect(applied).not.toHaveProperty(key);
  });

  it('retries a provider outage durably with the same notice lease', async () => {
    const { service, rpc, provider } = setup(bound);
    provider.retrieveFact.mockRejectedValueOnce(new Error('private upstream error'));
    expect(await service.workWebhookQueue()).toEqual({ processed: 0, retried: 1, review: 0 });
    expect(appliedFacts(rpc)).toHaveLength(0);
    expect(rpc.mock.calls.at(-1)?.[1]).toEqual({ p_event_id: claim.eventId, p_lease_token: claim.leaseToken,
      p_result: 'retry', p_reason: 'provider_unavailable' });
  });

  it('retries creation mapping races and an unresolvable ref_ notice without granting', async () => {
    const env = setup();
    env.setQueue([{ ...claim, eventType: 'payment.refunded', objectId: 'ref_unknown', objectType: 'refund', paymentId: null, orderId: null }]);
    expect(await env.service.workWebhookQueue()).toEqual({ processed: 0, retried: 1, review: 0 });
    expect(env.provider.retrieveFact).not.toHaveBeenCalled();
    expect(appliedFacts(env.rpc)).toHaveLength(0);
    expect(env.rpc.mock.calls.some(([name]) => name === 'get_coaching_gateway_hosted_order_for_processing')).toBe(false);
  });

  it('does not use order metadata to invent a missing refund payment correlation', async () => {
    const env = setup(bound);
    env.setQueue([{ ...claim, eventType: 'payment.refunded', objectId: 'ref_missing', objectType: 'refund', paymentId: null }]);
    env.provider.retrieveFact.mockResolvedValueOnce({ ...fact, status: 'refunded', refundedMinor: '20000' });
    expect(await env.service.workWebhookQueue()).toEqual({ processed: 0, retried: 1, review: 0 });
    expect(env.provider.retrieveFact).not.toHaveBeenCalled();
    expect(appliedFacts(env.rpc)).toHaveLength(0);
  });

  it('reviews unsupported notices without globally disabling another order in the same batch', async () => {
    const env = setup(bound);
    env.setQueue([{ ...claim, eventId: 'evt_unknown', eventType: 'payment.failed', objectId: 'pay_failed', objectType: 'payment', paymentId: 'pay_failed' }, claim]);
    expect(await env.service.workWebhookQueue()).toEqual({ processed: 1, retried: 0, review: 1 });
    expect(appliedFacts(env.rpc)).toHaveLength(1);
  });

  it.each([
    { objectId: 'cs_wrong', paymentId: null },
    { objectId: 'pay_wrong', objectType: 'payment', paymentId: null, eventType: 'payment.paid' },
    { objectId: 'ref_wrong', objectType: 'refund', paymentId: 'pay_wrong', eventType: 'payment.refunded' },
  ])('reviews mismatched canonical event/payment correlation: %j', async (patch) => {
    const env = setup(bound);
    env.setQueue([{ ...claim, ...patch }]);
    expect(await env.service.workWebhookQueue()).toEqual({ processed: 0, retried: 0, review: 1 });
    expect(appliedFacts(env.rpc)).toHaveLength(0);
  });

  it('applies refund before paid without turning it into a paid grant', async () => {
    const env = setup(bound);
    env.setQueue([{ ...claim, eventType: 'payment.refunded', objectId: 'ref_first', objectType: 'refund', paymentId: 'pay_hosted1' }]);
    env.provider.retrieveFact.mockResolvedValueOnce({ ...fact, status: 'refunded', refundedMinor: '20000' });
    expect(await env.service.workWebhookQueue()).toEqual({ processed: 1, retried: 0, review: 0 });
    expect(appliedFacts(env.rpc)[0]).toMatchObject({ status: 'refunded', refundedMinor: '20000' });
  });

  it('correlates the documented dsp_ dispute object with an independently verified disputed payment', async () => {
    const env = setup(bound);
    env.setQueue([{ ...claim, eventType: 'dispute.created', objectId: 'dsp_test1', objectType: 'dispute', paymentId: 'pay_hosted1' }]);
    env.provider.retrieveFact.mockResolvedValueOnce({ ...fact, status: 'disputed' });
    expect(await env.service.workWebhookQueue()).toEqual({ processed: 1, retried: 0, review: 0 });
    expect(appliedFacts(env.rpc)[0]).toMatchObject({ status: 'disputed', paymentId: 'pay_hosted1' });
  });

  it('does not resolve an uncorrelated dsp_ dispute by order metadata or grant any paid fact', async () => {
    const env = setup(bound);
    env.setQueue([{ ...claim, eventType: 'dispute.created', objectId: 'dsp_unmapped', objectType: 'dispute', paymentId: null }]);
    expect(await env.service.workWebhookQueue()).toEqual({ processed: 0, retried: 1, review: 0 });
    expect(env.provider.retrieveFact).not.toHaveBeenCalled();
    expect(appliedFacts(env.rpc)).toHaveLength(0);
  });

  it('rejects malformed claims before provider work and safely replays after a lost finish lease', async () => {
    const env = setup(bound);
    env.setQueue([{ ...claim, leaseToken: 'invalid' }]);
    await expect(env.service.workWebhookQueue()).rejects.toMatchObject({ status: 503 });
    expect(env.provider.retrieveFact).not.toHaveBeenCalled();
    env.setQueue([claim]);
    const normal = env.rpc.getMockImplementation()!;
    env.rpc.mockImplementation(async (name, args) => name === 'finish_coaching_gateway_hosted_notice'
      ? { data: false, error: null } : normal(name, args));
    expect(await env.service.workWebhookQueue()).toEqual({ processed: 0, retried: 0, review: 0 });
    expect(appliedFacts(env.rpc)[0].eventId).toBe(claim.eventId);
  });
});
