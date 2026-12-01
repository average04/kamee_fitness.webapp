import { describe, expect, it, vi } from 'vitest';
import { createGatewayService, type GatewayRpc } from './service';
import type { GatewayProvider } from './contracts';

const order = {
  orderId: '10000000-0000-4000-8000-000000000001', buyerId: '10000000-0000-4000-8000-000000000002',
  listingId: '10000000-0000-4000-8000-000000000003', versionId: '10000000-0000-4000-8000-000000000004',
  priceRevisionId: '10000000-0000-4000-8000-000000000005', amountMinor: '20000', currency: 'PHP' as const,
  state: 'reserved' as const, checkoutSessionId: null, checkoutUrl: null,
  createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-01T00:30:00.000Z',
};
const session = { sessionId: 'cs_test1', checkoutUrl: 'https://checkout.paymongo.com/test_1' };
const bound = { ...order, state: 'pending' as const, checkoutSessionId: session.sessionId, checkoutUrl: session.checkoutUrl };
const fact = {
  ...order, eventId: 'evt_paid_1', eventType: 'checkout_session.payment.paid', sessionId: session.sessionId,
  checkoutUrl: session.checkoutUrl, paymentId: 'pay_test1', livemode: false as const, status: 'paid' as const,
  paidAt: '2026-12-01T00:10:00.000Z', refundedMinor: '0',
};
const input = { expectedBuyerId: order.buyerId, listingId: order.listingId, requestId: '10000000-0000-4000-8000-000000000006',
  expectedVersionId: order.versionId, expectedPriceRevisionId: order.priceRevisionId };

function setup(initial: typeof order | typeof bound = order) {
  let stored: Record<string, unknown> = initial;
  const notices: unknown[] = [];
  const rpc = vi.fn<GatewayRpc>(async (name, args) => {
    if (name === 'record_coaching_gateway_notice') { notices.push(args); return { data: { state: 'pending' }, error: null }; }
    if (name === 'bind_coaching_gateway_checkout') stored = { ...stored, ...bound };
    if (name === 'apply_coaching_gateway_fact') stored = { ...stored, state: (args.p_fact as typeof fact).status };
    return { data: stored, error: null };
  });
  const provider = {
    checkoutRequestHash: vi.fn(() => 'a'.repeat(64)),
    createCheckout: vi.fn<GatewayProvider['createCheckout']>(async () => session),
    retrieveFact: vi.fn<GatewayProvider['retrieveFact']>(async () => fact),
    expireCheckout: vi.fn<GatewayProvider['expireCheckout']>(async () => {}),
    verifyWebhook: vi.fn<GatewayProvider['verifyWebhook']>(() => ({ eventId: 'evt_paid_1', eventType: 'checkout_session.payment.paid', objectId: session.sessionId, objectType: 'checkout_session', paymentId: null, orderId: order.orderId })),
  };
  const service = createGatewayService({ rpc, provider, now: () => Date.parse('2026-12-01T00:20:00Z') });
  return { service, rpc, provider, notices };
}

describe('gateway orchestration', () => {
  it('reserves server pricing before calling the provider and binds its result', async () => {
    const { service, rpc, provider } = setup();
    const result = await service.createCheckout(input);
    expect(rpc.mock.calls[0]).toEqual(['reserve_coaching_gateway_order', {
      p_buyer_id: order.buyerId, p_listing_id: order.listingId, p_request_id: input.requestId,
      p_expected_version_id: order.versionId, p_expected_price_revision_id: order.priceRevisionId,
    }]);
    expect(provider.createCheckout).toHaveBeenCalledWith(order);
    expect(result).toMatchObject({ orderId: order.orderId, checkoutUrl: session.checkoutUrl, amountMinor: '20000' });
    expect(result).not.toHaveProperty('buyerId');
  });

  it('recovers an already bound checkout without opening another session', async () => {
    const { service, provider } = setup(bound);
    await service.createCheckout(input);
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('retains an uncertain reserved attempt after provider timeout', async () => {
    const { service, provider, rpc } = setup();
    provider.createCheckout.mockRejectedValueOnce(new Error('private provider response'));
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 503 });
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['reserve_coaching_gateway_order', 'prepare_coaching_gateway_checkout']);
    await service.createCheckout(input);
    expect(provider.createCheckout.mock.calls[1][0].orderId).toBe(order.orderId);
  });

  it('persists the exact request hash before provider creation and refuses changed retry bytes', async () => {
    const { service, provider, rpc } = setup();
    rpc.mockImplementationOnce(async () => ({ data: order, error: null }));
    rpc.mockImplementationOnce(async () => ({ data: null, error: { code: 'PT409' } }));
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 409 });
    expect(rpc.mock.calls[1]).toEqual(['prepare_coaching_gateway_checkout', { p_order_id: order.orderId, p_request_sha256: 'a'.repeat(64) }]);
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('never recreates an uncertain checkout near the provider idempotency deadline', async () => {
    const { provider, rpc } = setup();
    rpc.mockResolvedValue({ data: { ...order, expiresAt: '2026-12-02T00:00:00.000Z' }, error: null });
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.createdAt) + 23 * 60 * 60 * 1000 });
    expect(await service.createCheckout(input)).toMatchObject({ orderId: order.orderId, checkoutUrl: null, recoveryRequired: true, recoveryAction: 'inspect_or_wait' });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('does not create a provider session after the reservation cutoff', async () => {
    const { provider, rpc } = setup();
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.expiresAt) + 1 });
    expect(await service.createCheckout(input)).toMatchObject({ orderId: order.orderId, checkoutUrl: null, recoveryRequired: true });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('does not expose a checkout URL for a terminal or locally expired attempt', async () => {
    const { provider, rpc } = setup(bound);
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.expiresAt) + 1 });
    expect(await service.getOrder(order.buyerId, order.orderId)).toMatchObject({ checkoutUrl: null });
    rpc.mockResolvedValueOnce({ data: { ...bound, state: 'paid' }, error: null });
    expect(await service.getOrder(order.buyerId, order.orderId)).toMatchObject({ checkoutUrl: null });
  });

  it('uses fresh owner authorization after provider reconciliation before returning a bearer link', async () => {
    const { service, provider, rpc } = setup(bound);
    provider.retrieveFact.mockResolvedValueOnce({ ...fact, status: 'pending', paidAt: null, paymentId: null });
    rpc.mockImplementation(async (name) => ({ data: name === 'get_coaching_gateway_order' ? { ...bound, checkoutUrl: null } : bound, error: null }));
    expect(await service.reconcile(order.buyerId, order.orderId)).toMatchObject({ checkoutUrl: null });
  });

  it('rechecks authorization after session binding before returning a checkout URL', async () => {
    const { service, rpc } = setup();
    rpc.mockImplementation(async (name) => ({ data: name === 'get_coaching_gateway_order' ? { ...bound, checkoutUrl: null } : name === 'reserve_coaching_gateway_order' ? order : bound, error: null }));
    expect(await service.createCheckout(input)).toMatchObject({ checkoutUrl: null });
  });

  it('keeps GET status read-only and hides foreign orders', async () => {
    const { service, provider, rpc } = setup(bound);
    await service.getOrder(order.buyerId, order.orderId);
    expect(provider.retrieveFact).not.toHaveBeenCalled();
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['get_coaching_gateway_order']);
    rpc.mockResolvedValueOnce({ data: null as unknown as Record<string, unknown>, error: null });
    expect(await service.getOrder('10000000-0000-4000-8000-000000000099', order.orderId)).toBeNull();
  });

  it('records a notice before provider retrieval and never acknowledges failed persistence', async () => {
    const { service, provider, rpc } = setup(bound);
    rpc.mockResolvedValueOnce({ data: null as unknown as Record<string, unknown>, error: { code: 'XX000', message: 'private' } } as never);
    await expect(service.webhook('{"signed":true}', 'signature')).rejects.toMatchObject({ status: 503 });
    expect(provider.retrieveFact).not.toHaveBeenCalled();
  });

  it('acknowledges an exact applied delivery without refetching later provider state', async () => {
    const { service, provider, rpc } = setup(bound);
    rpc.mockResolvedValueOnce({ data: { state: 'applied' }, error: null });
    expect(await service.webhook('{}', 'sig')).toEqual({ state: 'applied' });
    expect(provider.retrieveFact).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it('binds a verified webhook received before create response and grants only after provider verification', async () => {
    const { service, rpc, provider } = setup();
    await service.webhook('{"signed":true}', 'signature');
    expect(provider.retrieveFact).toHaveBeenCalled();
    const names = rpc.mock.calls.map(([name]) => name);
    expect(names).toEqual(['record_coaching_gateway_notice', 'get_coaching_gateway_order_for_processing', 'bind_coaching_gateway_checkout', 'apply_coaching_gateway_fact']);
  });

  it('durably quarantines an unmapped authentic event without a grant', async () => {
    const { service, provider, rpc } = setup();
    provider.verifyWebhook.mockReturnValueOnce({ eventId: 'evt_unknown', eventType: 'dispute.created', objectId: 'dp_1', objectType: 'dispute', orderId: null } as never);
    rpc.mockImplementation(async (name) => ({ data: name === 'record_coaching_gateway_notice' ? { state: 'pending' } : null, error: null } as never));
    expect(await service.webhook('{}', 'sig')).toMatchObject({ state: 'review' });
    expect(rpc.mock.calls.map(([name]) => name)).not.toContain('apply_coaching_gateway_fact');
  });

  it('quarantines a refund notice without a correlated payment instead of calling an empty lookup', async () => {
    const { service, provider, rpc } = setup();
    provider.verifyWebhook.mockReturnValueOnce({ eventId: 'evt_unknown', eventType: 'payment.refund.updated', objectId: 'ref_unknown', objectType: 'refund', paymentId: null, orderId: null });
    expect(await service.webhook('{}', 'sig')).toMatchObject({ state: 'review' });
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['record_coaching_gateway_notice', 'record_coaching_gateway_notice']);
  });

  it('does not turn a provider verification outage into a paid grant', async () => {
    const { service, provider, rpc } = setup(bound);
    provider.retrieveFact.mockRejectedValueOnce(new Error('provider offline'));
    await expect(service.webhook('{}', 'sig')).rejects.toMatchObject({ status: 503 });
    expect(rpc.mock.calls.map(([name]) => name)).not.toContain('apply_coaching_gateway_fact');
  });

  it('quarantines an authentic reversal whose provider representation cannot be verified', async () => {
    const { service, provider, rpc } = setup(bound);
    provider.retrieveFact.mockRejectedValueOnce(Object.assign(new Error('not documented'), { kind: 'unsupported-event' }));
    expect(await service.webhook('{}', 'sig')).toMatchObject({ state: 'review' });
    expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({ p_reason: 'ambiguous_provider_state' });
    expect(rpc.mock.calls.map(([name]) => name)).not.toContain('apply_coaching_gateway_fact');
  });

  it('does not associate a signed event with a different payment', async () => {
    const { service, provider, rpc } = setup(bound);
    provider.verifyWebhook.mockReturnValueOnce({ eventId: 'evt_wrong', eventType: 'payment.refunded', objectId: 'ref_test1', objectType: 'refund', paymentId: 'pay_other', orderId: order.orderId });
    await expect(service.webhook('{}', 'sig')).rejects.toMatchObject({ status: 503 });
    expect(rpc.mock.calls.map(([name]) => name)).not.toContain('apply_coaching_gateway_fact');
  });

  it('rejects mismatched money before binding or applying', async () => {
    const { service, provider, rpc } = setup(bound);
    provider.retrieveFact.mockResolvedValueOnce({ ...fact, amountMinor: '20100' });
    await expect(service.reconcile(order.buyerId, order.orderId)).rejects.toMatchObject({ status: 503 });
    expect(rpc.mock.calls.map(([name]) => name)).not.toContain('apply_coaching_gateway_fact');
  });

  it('requires provider-confirmed expiry, even after the local cutoff', async () => {
    const { provider, rpc } = setup(bound);
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.expiresAt) + 1 });
    provider.retrieveFact.mockResolvedValue({ ...fact, status: 'pending', paidAt: null, paymentId: null } as never);
    provider.expireCheckout.mockRejectedValueOnce(new Error('400 paid or processing'));
    await service.reconcile(order.buyerId, order.orderId);
    expect(provider.retrieveFact).toHaveBeenCalledTimes(2);
    expect(provider.expireCheckout).toHaveBeenCalledTimes(1);
    expect((rpc.mock.calls.find(([name]) => name === 'apply_coaching_gateway_fact')?.[1].p_fact as typeof fact).status).toBe('pending');
  });

  it('uses a stable reconciliation observation ID for repeated identical facts', async () => {
    const { service, rpc } = setup(bound);
    await service.reconcile(order.buyerId, order.orderId);
    await service.reconcile(order.buyerId, order.orderId);
    const facts = rpc.mock.calls.filter(([name]) => name === 'apply_coaching_gateway_fact').map(([, args]) => args.p_fact as typeof fact);
    expect(facts[0].eventId).toMatch(/^reconcile:cs_test1:[a-f0-9]{64}$/);
    expect(facts[0].eventId).toBe(facts[1].eventId);
  });

  it('returns the prior owner order for a changed offer without starting or linking a checkout', async () => {
    const { service, provider } = setup(bound);
    expect(await service.createCheckout({ ...input, expectedPriceRevisionId: '10000000-0000-4000-8000-000000000088' }))
      .toMatchObject({ orderId: order.orderId, versionId: order.versionId, priceRevisionId: order.priceRevisionId,
        checkoutUrl: null, recoveryRequired: true, recoveryAction: 'reconcile_checkout' });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('returns a terminal unbound order for an original request rather than recreating its session', async () => {
    const { service, rpc, provider } = setup();
    rpc.mockResolvedValue({ data: { ...order, state: 'expired' }, error: null });
    expect(await service.createCheckout(input)).toMatchObject({ orderId: order.orderId, state: 'expired',
      checkoutUrl: null, recoveryAction: 'new_request' });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('delegates unbound expiry to SQL and preserves an uncertain prepared order', async () => {
    const { rpc, provider } = setup();
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.expiresAt) + 1 });
    expect(await service.reconcile(order.buyerId, order.orderId)).toMatchObject({ orderId: order.orderId,
      state: 'reserved', recoveryAction: 'inspect_or_wait' });
    expect(rpc).toHaveBeenCalledWith('reconcile_coaching_gateway_reservation', { p_buyer_id: order.buyerId, p_order_id: order.orderId });
    expect(provider.retrieveFact).not.toHaveBeenCalled();
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('returns new-request recovery only after SQL confirms never-attempted reservation expiry', async () => {
    const { rpc, provider } = setup();
    rpc.mockImplementation(async (name) => ({ data: name === 'get_coaching_gateway_order' && rpc.mock.calls.length === 1
      ? order : { ...order, state: 'expired' }, error: null }));
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.expiresAt) + 1 });
    expect(await service.reconcile(order.buyerId, order.orderId)).toMatchObject({ state: 'expired', recoveryAction: 'new_request' });
    expect(provider.retrieveFact).not.toHaveBeenCalled();
  });

  it('verifies and atomically binds the recovered provider session before expiring it', async () => {
    const { rpc, provider } = setup();
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.expiresAt) + 1 });
    provider.retrieveFact.mockResolvedValueOnce({ ...fact, status: 'pending', paidAt: null, paymentId: null })
      .mockResolvedValueOnce({ ...fact, status: 'expired', paidAt: null, paymentId: null });
    provider.expireCheckout.mockImplementationOnce(async () => {
      expect(rpc.mock.calls.some(([name]) => name === 'bind_coaching_gateway_checkout')).toBe(true);
    });
    expect(await service.reconcile(order.buyerId, order.orderId, session.sessionId)).toMatchObject({ state: 'expired', checkoutUrl: null });
    expect(provider.retrieveFact).toHaveBeenCalledTimes(2);
    expect(provider.createCheckout).not.toHaveBeenCalled();
    expect(rpc.mock.calls.filter(([name]) => name === 'bind_coaching_gateway_checkout')).toHaveLength(1);
  });

  it('does not expire a candidate that conflicts with a concurrent durable binding', async () => {
    const { rpc, provider } = setup();
    rpc.mockImplementation(async (name) => name === 'bind_coaching_gateway_checkout'
      ? { data: null, error: { code: 'PT409' } } : { data: order, error: null });
    provider.retrieveFact.mockResolvedValue({ ...fact, status: 'pending', paidAt: null, paymentId: null });
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.expiresAt) + 1 });
    await expect(service.reconcile(order.buyerId, order.orderId, session.sessionId)).rejects.toMatchObject({ status: 409 });
    expect(provider.expireCheckout).not.toHaveBeenCalled();
    expect(rpc.mock.calls.some(([name]) => name === 'apply_coaching_gateway_fact')).toBe(false);
  });

  it('rejects a wrong recovered session before binding, expiring, or applying payment', async () => {
    const { service, rpc, provider } = setup();
    provider.retrieveFact.mockResolvedValueOnce({ ...fact, amountMinor: '99900' });
    await expect(service.reconcile(order.buyerId, order.orderId, session.sessionId)).rejects.toMatchObject({ status: 503 });
    expect(provider.expireCheckout).not.toHaveBeenCalled();
    expect(rpc.mock.calls.some(([name]) => name === 'bind_coaching_gateway_checkout')).toBe(false);
  });

  it('does not query or mutate another supplied session for an already bound order', async () => {
    const { service, provider } = setup(bound);
    await expect(service.reconcile(order.buyerId, order.orderId, 'cs_other')).rejects.toMatchObject({ status: 409 });
    expect(provider.retrieveFact).not.toHaveBeenCalled();
    expect(provider.expireCheckout).not.toHaveBeenCalled();
  });

  it('recovers a timed-out creation after cutoff without a second provider create request', async () => {
    const { rpc, provider } = setup();
    let time = Date.parse('2026-12-01T00:20:00Z');
    const service = createGatewayService({ rpc, provider, now: () => time });
    provider.createCheckout.mockRejectedValueOnce(new Error('creation response lost'));
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 503 });
    time = Date.parse(order.expiresAt) + 1;
    expect(await service.createCheckout(input)).toMatchObject({ orderId: order.orderId, recoveryAction: 'inspect_or_wait' });
    provider.retrieveFact.mockResolvedValueOnce({ ...fact, status: 'pending', paidAt: null, paymentId: null })
      .mockResolvedValueOnce({ ...fact, status: 'expired', paidAt: null, paymentId: null });
    expect(await service.reconcile(order.buyerId, order.orderId, session.sessionId)).toMatchObject({ state: 'expired', recoveryAction: 'new_request' });
    expect(provider.createCheckout).toHaveBeenCalledTimes(1);
  });

  it('preserves a recovered legitimate paid purchase rather than expiring it', async () => {
    const { service, provider, rpc } = setup();
    expect(await service.reconcile(order.buyerId, order.orderId, session.sessionId)).toMatchObject({ state: 'paid', checkoutUrl: null });
    expect(provider.expireCheckout).not.toHaveBeenCalled();
    expect(provider.createCheckout).not.toHaveBeenCalled();
    expect(rpc.mock.calls.some(([name]) => name === 'apply_coaching_gateway_fact')).toBe(true);
  });

  it.each([order.orderId, null])('durably quarantines a failed attempt without comparing its ID to a different paid attempt: %s', async (orderId) => {
    const { service, rpc, provider } = setup(bound);
    provider.verifyWebhook.mockReturnValueOnce({ eventId: 'evt_failed', eventType: 'payment.failed',
      objectId: 'pay_failed', objectType: 'payment', orderId, paymentId: 'pay_failed' });
    expect(await service.webhook('{}', 'sig')).toEqual({ state: 'review' });
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['record_coaching_gateway_notice', 'record_coaching_gateway_notice']);
    expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({ p_reason: 'unsupported_event' });
    expect(provider.retrieveFact).not.toHaveBeenCalled();
  });

  it('does not tell an untouched stale-offer reservation to supply an impossible session', async () => {
    const { service, provider } = setup();
    expect(await service.createCheckout({ ...input, expectedVersionId: '10000000-0000-4000-8000-000000000088' }))
      .toMatchObject({ orderId: order.orderId, recoveryRequired: true, recoveryAction: 'inspect_or_wait', checkoutUrl: null });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('keeps a paid old offer in operator review instead of suggesting checkout reconciliation', async () => {
    const { service, rpc } = setup(bound);
    rpc.mockResolvedValue({ data: { ...bound, state: 'paid' }, error: null });
    expect(await service.createCheckout({ ...input, expectedPriceRevisionId: '10000000-0000-4000-8000-000000000088' }))
      .toMatchObject({ state: 'paid', recoveryAction: 'operator_review', checkoutUrl: null });
  });
});
