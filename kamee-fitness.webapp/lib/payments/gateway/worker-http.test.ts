import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayWorkerHttp } from './worker-http';
import { runPayMongoReconcile } from '../../../../netlify/functions/paymongo-reconcile.mjs';

const secret = 'test_worker_secret_1234567890abcdef';
const counts = { processed: 1, retried: 1, review: 0 };
const url = 'https://kamee.fit/api/coaching/gateway/worker';
const scheduleEnv = { NETLIFY: 'true', CONTEXT: 'production', SITE_ID: '731e6d27-c805-4b18-aecf-2323dc01aab7',
  URL: 'https://kamee.fit', KAMEE_GATEWAY_SANDBOX: 'hosted-retained-test-v1', KAMEE_GATEWAY_WORKER_SECRET: secret };
const scheduleContext = { deploy: { context: 'production', published: true }, site: { id: scheduleEnv.SITE_ID, url: 'https://kamee.fit' } };

function setup() {
  const workWebhookQueue = vi.fn(async () => counts);
  const getWorker = vi.fn(async () => ({ secret, workWebhookQueue }));
  return { workWebhookQueue, getWorker, handle: createGatewayWorkerHttp({ getWorker }) };
}
function request(options: { url?: string; host?: string; method?: string; body?: string; headers?: Record<string, string> } = {}) {
  const method = options.method ?? 'POST';
  return new Request(options.url ?? url, { method,
    headers: { host: options.host ?? 'kamee.fit', authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...options.headers },
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: options.body ?? '{"action":"drain"}' }),
  });
}
afterEach(() => vi.useRealTimers());

describe('protected hosted gateway worker HTTP', () => {
  it.each([
    { url: 'https://preview.netlify.app/api/coaching/gateway/worker' },
    { url: 'http://kamee.fit/api/coaching/gateway/worker' },
    { host: 'kamee.fit:443' }, { host: 'www.kamee.fit' }, { host: 'attacker.invalid' },
    { url: `${url}?target=other` },
  ])('rejects noncanonical origin and exact Host before reading runtime credentials: %j', async (options) => {
    const env = setup();
    const response = await env.handle(request(options));
    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(env.getWorker).not.toHaveBeenCalled();
    expect(env.workWebhookQueue).not.toHaveBeenCalled();
  });

  it('never drains on GET or another method', async () => {
    const env = setup();
    expect((await env.handle(request({ method: 'GET' }))).status).toBe(405);
    expect((await env.handle(request({ method: 'DELETE' }))).status).toBe(405);
    expect(env.getWorker).not.toHaveBeenCalled();
  });

  it.each(['', 'Bearer wrong', `Bearer ${'x'.repeat(secret.length)}`, `Basic ${secret}`, `Bearer ${secret} extra`])('rejects an invalid bearer secret without queue effects: %s', async (authorization) => {
    const env = setup();
    const response = await env.handle(request({ headers: { authorization } }));
    expect(response.status).toBe(401);
    expect(env.workWebhookQueue).not.toHaveBeenCalled();
    expect(await response.text()).not.toContain(secret);
  });

  it('returns disabled 404 and sanitized unavailable 503 without queue effects', async () => {
    const workWebhookQueue = vi.fn(async () => counts);
    const disabled = createGatewayWorkerHttp({ getWorker: async () => null });
    expect((await disabled(request())).status).toBe(404);
    const failed = createGatewayWorkerHttp({ getWorker: async () => { throw new Error(`private ${secret}`); } });
    const response = await failed(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(secret);
    expect(workWebhookQueue).not.toHaveBeenCalled();
  });

  it.each(['{}', '{"action":"drain","limit":10}', '{"action":"reset"}', 'null', '{"action":', '[]'])('refuses malformed or expanded actions before draining: %s', async (body) => {
    const env = setup();
    expect((await env.handle(request({ body }))).status).toBe(400);
    expect(env.workWebhookQueue).not.toHaveBeenCalled();
  });

  it('bounds declared and streamed body bytes and accepts no authority from Content-Length', async () => {
    const env = setup();
    expect((await env.handle(request({ headers: { 'content-length': '129' } }))).status).toBe(413);
    expect((await env.handle(request({ body: ' '.repeat(129), headers: { 'content-length': '1' } }))).status).toBe(413);
    expect(env.workWebhookQueue).not.toHaveBeenCalled();
  });

  it('does not read an unauthenticated body and bounds an authenticated stalled body', async () => {
    const env = setup();
    const unauthorized = request({ headers: { authorization: 'Bearer wrong' } });
    const getReader = vi.spyOn(unauthorized.body!, 'getReader');
    expect((await env.handle(unauthorized)).status).toBe(401);
    expect(getReader).not.toHaveBeenCalled();
    vi.useFakeTimers();
    const stalled = new Request(url, { method: 'POST', duplex: 'half', body: new ReadableStream<Uint8Array>(),
      headers: { host: 'kamee.fit', authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    } as RequestInit);
    const response = env.handle(stalled);
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await response).status).toBe(400);
    expect(env.workWebhookQueue).not.toHaveBeenCalled();
  });

  it('accepts optional JSON Content-Type and rejects another media type before draining', async () => {
    const env = setup();
    expect((await env.handle(request({ headers: { 'content-type': 'text/plain' } }))).status).toBe(415);
    expect(env.workWebhookQueue).not.toHaveBeenCalled();
    const noType = request();
    noType.headers.delete('content-type');
    expect((await env.handle(noType)).status).toBe(200);
  });

  it('drains once after authentication and returns only bounded counts without caching', async () => {
    const env = setup();
    const response = await env.handle(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(counts);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(env.workWebhookQueue).toHaveBeenCalledTimes(1);
    env.workWebhookQueue.mockRejectedValueOnce(new Error(`provider private ${secret}`));
    const failed = await env.handle(request());
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain(secret);
  });

  it('refuses unexpected worker output instead of exposing private fields', async () => {
    const handle = createGatewayWorkerHttp({ getWorker: () => ({ secret,
      workWebhookQueue: async () => ({ ...counts, privateToken: secret }),
    }) });
    const response = await handle(request());
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain(secret);
  });
});

describe('bounded Netlify scheduled payment caller', () => {
  it('uses trusted published deploy context when build-only NETLIFY and CONTEXT are absent at function runtime', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    await runPayMongoReconcile({ ...scheduleEnv, NETLIFY: undefined, CONTEXT: undefined }, fetcher, scheduleContext);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it.each([
    { SITE_ID: 'other' }, { URL: 'https://preview.netlify.app' }, { URL: 'https://www.kamee.fit' },
    { KAMEE_GATEWAY_SANDBOX: undefined }, { KAMEE_GATEWAY_WORKER_SECRET: undefined }, { KAMEE_GATEWAY_WORKER_SECRET: 'short' },
  ])('never sends worker credentials outside exact production scope: %j', async (patch) => {
    const fetcher = vi.fn<typeof fetch>();
    await runPayMongoReconcile({ ...scheduleEnv, ...patch }, fetcher, scheduleContext);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    undefined, {}, { ...scheduleContext, deploy: { context: 'deploy-preview', published: false } },
    { ...scheduleContext, deploy: { context: 'branch-deploy', published: false } },
    { ...scheduleContext, deploy: { context: 'production', published: false } },
    { ...scheduleContext, site: { id: 'other', url: 'https://kamee.fit' } },
    { ...scheduleContext, site: { id: scheduleEnv.SITE_ID, url: 'https://preview.netlify.app' } },
  ])('rejects unpublished, preview, and foreign platform deployment contexts: %j', async (context) => {
    const fetcher = vi.fn<typeof fetch>();
    await runPayMongoReconcile(scheduleEnv, fetcher, context);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('posts only the fixed canonical drain request without redirects or response body reads', async () => {
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(`private ${secret}`)); } });
    const fetcher = vi.fn<typeof fetch>(async () => new Response(body, { status: 200 }));
    await runPayMongoReconcile(scheduleEnv, fetcher, scheduleContext);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [destination, options] = fetcher.mock.calls[0];
    expect(destination).toBe(url);
    expect(options).toMatchObject({ method: 'POST', body: '{"action":"drain"}', redirect: 'error', cache: 'no-store',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    });
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(body.locked).toBe(false);
  });

  it('sanitizes fetch rejection and never retries within an invocation', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => { throw new Error(`private ${secret}`); });
    await expect(runPayMongoReconcile(scheduleEnv, fetcher, scheduleContext)).rejects.toThrow('Payment worker invocation failed.');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('treats a non-success response as unavailable without reading its body', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(`private ${secret}`, { status: 503 }));
    await expect(runPayMongoReconcile(scheduleEnv, fetcher, scheduleContext)).rejects.toThrow('Payment worker invocation failed.');
  });
});
