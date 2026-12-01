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
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.createdAt) + 23 * 60 * 60 * 1000 });
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 409 });
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('does not create a provider session after the reservation cutoff', async () => {
    const { provider, rpc } = setup();
    const service = createGatewayService({ rpc, provider, now: () => Date.parse(order.expiresAt) + 1 });
    await expect(service.createCheckout(input)).rejects.toMatchObject({ status: 409 });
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
});
