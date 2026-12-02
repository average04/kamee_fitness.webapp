import { describe, expect, it, vi } from 'vitest';
import { createHostedGatewayTransport, createLoopbackTransport } from './transport';

describe('gateway database transport', () => {
  it('sends Auth and RPC requests to the same loopback server without following redirects', async () => {
    const network = vi.fn<typeof fetch>(async () => new Response('{}'));
    const transport = createLoopbackTransport('http://127.0.0.1:44321', network);
    await transport('http://127.0.0.1:44321/auth/v1/user', { headers: { Authorization: 'Bearer isolated-test' } });
    await transport(new Request('http://127.0.0.1:44321/rest/v1/rpc/test'), { method: 'POST' });
    expect(network).toHaveBeenCalledTimes(2);
    expect(network.mock.calls[0][1]).toMatchObject({ redirect: 'error', cache: 'no-store' });
    expect(network.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    'https://live.supabase.co/rest/v1/rpc/test', 'http://127.0.0.1:44322/rest/v1/rpc/test',
    'http://localhost:44321/auth/v1/user', 'http://127.0.0.1:44321/storage/v1/object',
    'http://127.0.0.1:44321/rest/v1evil', 'http://127.0.0.1:44321/auth/v1/../../private',
  ])('rejects a different server or API boundary before the network: %s', async (url) => {
    const network = vi.fn<typeof fetch>(async () => new Response('{}'));
    const transport = createLoopbackTransport('http://127.0.0.1:44321', network);
    await expect(transport(url)).rejects.toThrow();
    expect(network).not.toHaveBeenCalled();
  });

  it.each(['https://example.com', 'http://127.0.0.1:44321/remote', 'http://localtest.me:44321'])('rejects an unsafe configured server: %s', (url) => {
    expect(() => createLoopbackTransport(url)).toThrow();
  });
});

const host = 'https://ywkqixaobbjxdncvnqav.supabase.co';
const buyerRpc = '/rest/v1/rpc/get_coaching_gateway_hosted_order';
const serviceRpc = '/rest/v1/rpc/claim_coaching_gateway_hosted_notices';
const prepareRpc = '/rest/v1/rpc/prepare_coaching_gateway_hosted_checkout';

describe('hosted gateway database transport', () => {
  it('allows only the pinned auth and RPC operations assigned to each credential', async () => {
    const network = vi.fn<typeof fetch>(async () => new Response('{}'));
    const buyer = createHostedGatewayTransport('buyer', network);
    const admin = createHostedGatewayTransport('provider', network);
    await buyer(`${host}/auth/v1/user`, { method: 'GET' });
    await buyer(`${host}/auth/v1/token?grant_type=refresh_token`, { method: 'POST' });
    await buyer(new Request(host + buyerRpc, { method: 'POST' }));
    await admin(host + serviceRpc, { method: 'POST', signal: AbortSignal.timeout(100) });
    await createHostedGatewayTransport('checkout-preparer', network)(host + prepareRpc, { method: 'POST' });
    expect(network).toHaveBeenCalledTimes(5);
    for (const [, init] of network.mock.calls) {
      expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it.each([
    ['buyer', host + buyerRpc, 'GET'],
    ['buyer', host + serviceRpc, 'POST'],
    ['provider', host + buyerRpc, 'POST'],
    ['provider', host + prepareRpc, 'POST'],
    ['buyer', host + prepareRpc, 'POST'],
    ['checkout-preparer', host + serviceRpc, 'POST'],
    ['provider', host + '/auth/v1/user', 'GET'],
    ['buyer', host + '/auth/v1/token?grant_type=password', 'POST'],
    ['buyer', host + '/auth/v1/token?grant_type=refresh_token&other=1', 'POST'],
    ['buyer', host + '/auth/v1/user?', 'GET'],
    ['buyer', host + '/rest/v1/profiles', 'POST'],
    ['buyer', host + '/rest/v1/rpc/get_coaching_gateway_order', 'POST'],
    ['buyer', host + '/rest/v1/rpc/%67et_coaching_gateway_hosted_order', 'POST'],
    ['buyer', host + '/rest/v1/rpc/./get_coaching_gateway_hosted_order', 'POST'],
    ['buyer', host + buyerRpc + '#fragment', 'POST'],
    ['buyer', host + ':443' + buyerRpc, 'POST'],
    ['buyer', 'https://different.supabase.co' + buyerRpc, 'POST'],
  ] as const)('blocks %s %s %s before credentials leave the process', async (scope, url, method) => {
    const network = vi.fn<typeof fetch>();
    await expect(createHostedGatewayTransport(scope, network)(url, { method })).rejects.toThrow();
    expect(network).not.toHaveBeenCalled();
  });
});
