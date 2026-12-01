import { describe, expect, it, vi } from 'vitest';
import { createLoopbackTransport } from './transport';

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
