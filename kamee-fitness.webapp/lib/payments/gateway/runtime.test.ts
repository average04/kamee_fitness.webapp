import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getGatewayHttp, getGatewayWorker } from './runtime';
import { HOSTED_GATEWAY_SITE_ID, HOSTED_GATEWAY_SUPABASE_URL } from './hosted-build';

const { createClient, createServerClient, getSession, getUser, rpc, createProvider, cookies } = vi.hoisted(() => ({
  createClient: vi.fn(), createServerClient: vi.fn(), getSession: vi.fn(), getUser: vi.fn(),
  rpc: vi.fn(), createProvider: vi.fn(), cookies: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('next/headers', () => ({ cookies }));
vi.mock('@supabase/ssr', () => ({ createServerClient }));
vi.mock('@supabase/supabase-js', () => ({ createClient }));
vi.mock('./rate-limit', () => ({ createSandboxLimiter: () => () => true, createHostedLimiter: () => () => true }));
vi.mock('./paymongo', () => ({ createPayMongoGateway: createProvider }));
vi.mock('./hosted-service', () => ({ createHostedGatewayService: ({ rpc: call }: { rpc: typeof rpc }) => ({
  async getOrder(_buyerId: string, orderId: string) {
    return (await call('get_coaching_gateway_hosted_order', { p_order_id: orderId })).data;
  },
  async createCheckout({ requestId }: { requestId: string }) {
    return (await call('prepare_coaching_gateway_hosted_checkout', {
      p_order_id: requestId, p_request_sha256: 'c'.repeat(64),
      p_actor_id: 'input-must-be-ignored', p_session_id: 'input-must-be-ignored',
    })).data;
  },
  async workWebhookQueue() {
    return (await call('claim_coaching_gateway_hosted_notices', { p_limit: 1 })).data;
  },
}) }));

const actor = 'aaaaaaaa-0000-4000-8000-000000000000';
const session = 'bbbbbbbb-0000-4000-8000-000000000000';
const order = 'cccccccc-0000-4000-8000-000000000000';
const base = 'https://kamee.fit';
const api = base + '/api/coaching/gateway';
const publicAnonKey = 'test-anon';
const adminKey = 'test-service';

function jwt(replacements: Record<string, string> = {}) {
  const claims = { sub: actor, session_id: session, role: 'authenticated',
    iss: HOSTED_GATEWAY_SUPABASE_URL + '/auth/v1', ...replacements };
  return 'e30.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.test-signature';
}

describe('hosted gateway runtime privileges', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    for (const [name, value] of Object.entries({
      KAMEE_GATEWAY_SANDBOX: 'hosted-retained-test-v1', KAMEE_GATEWAY_HOSTED_BUILD: 'true',
      KAMEE_GATEWAY_WORKER_SECRET: 'w'.repeat(32), SITE_ID: HOSTED_GATEWAY_SITE_ID,
      NEXT_PUBLIC_SUPABASE_URL: HOSTED_GATEWAY_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY: publicAnonKey,
      SUPABASE_SERVICE_ROLE_KEY: adminKey, PAYMONGO_SECRET_KEY: 'sk_test_fixture',
      PAYMONGO_WEBHOOK_SECRET: 'fixture-webhook-secret',
    })) vi.stubEnv(name, value);
    getSession.mockResolvedValue({ data: { session: { access_token: jwt(), user: { id: 'not-authoritative' } } } });
    getUser.mockResolvedValue({ data: { user: { id: actor } }, error: null });
    cookies.mockResolvedValue({ getAll: () => [], set: vi.fn() });
    createServerClient.mockReturnValue({ auth: { getSession, getUser } });
    createClient.mockReturnValue({ rpc });
    rpc.mockResolvedValue({ data: { orderId: order }, error: null });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('creates no credentialed clients if disabled or requested on another site host', async () => {
    vi.stubEnv('KAMEE_GATEWAY_HOSTED_BUILD', 'false');
    const disabled = await (await getGatewayHttp()).status(new Request(api), order);
    expect(disabled.status).toBe(404);
    vi.stubEnv('KAMEE_GATEWAY_HOSTED_BUILD', 'true');
    const alias = await (await getGatewayHttp()).status(new Request('https://other.example/status'), order);
    expect(alias.status).toBe(404);
    expect(cookies).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
    expect(createProvider).not.toHaveBeenCalled();
  });

  it('verifies the exact cookie bearer online and uses only that bearer for buyer RPCs', async () => {
    const response = await (await getGatewayHttp()).status(new Request(api, { headers: { Host: 'kamee.fit' } }), order);
    expect(response.status).toBe(200);
    expect(getUser).toHaveBeenCalledExactlyOnceWith(jwt());
    expect(createServerClient).toHaveBeenCalledExactlyOnceWith(HOSTED_GATEWAY_SUPABASE_URL, publicAnonKey, expect.anything());
    expect(createClient).toHaveBeenCalledExactlyOnceWith(HOSTED_GATEWAY_SUPABASE_URL, publicAnonKey,
      expect.objectContaining({ accessToken: expect.any(Function) }));
    expect(await createClient.mock.calls[0][2].accessToken()).toBe(jwt());
    expect(rpc).toHaveBeenCalledExactlyOnceWith('get_coaching_gateway_hosted_order', { p_order_id: order });
  });

  it('uses the same bearer on the wire with the installed Supabase SSR and PostgREST clients', async () => {
    const sdk = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js');
    const ssr = await vi.importActual<typeof import('@supabase/ssr')>('@supabase/ssr');
    createClient.mockImplementation(sdk.createClient);
    createServerClient.mockImplementation(ssr.createServerClient);
    const authCookie = {
      name: 'sb-ywkqixaobbjxdncvnqav-auth-token',
      value: 'base64-' + Buffer.from(JSON.stringify({
        access_token: jwt(), refresh_token: 'test-refresh-token', expires_at: Date.now() / 1000 + 3_600,
        user: { id: actor },
      })).toString('base64url'),
    };
    cookies.mockResolvedValue({ getAll: () => [authCookie], set: vi.fn() });
    const network = vi.fn<typeof fetch>(async (input) => String(input).endsWith('/auth/v1/user')
      ? Response.json({ id: actor })
      : Response.json({ orderId: order }));
    vi.stubGlobal('fetch', network);

    const response = await (await getGatewayHttp()).status(new Request(api, { headers: { Host: 'kamee.fit' } }), order);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ orderId: order });
    expect(network.mock.calls.map(([url, init]) => {
      const headers = new Headers(init?.headers);
      return [String(url), init?.method, headers.get('Authorization'), headers.get('apikey'), init?.redirect, init?.cache];
    })).toEqual([
      [HOSTED_GATEWAY_SUPABASE_URL + '/auth/v1/user', 'GET', 'Bearer ' + jwt(), publicAnonKey, 'error', 'no-store'],
      [HOSTED_GATEWAY_SUPABASE_URL + '/rest/v1/rpc/get_coaching_gateway_hosted_order', 'POST',
        'Bearer ' + jwt(), publicAnonKey, 'error', 'no-store'],
    ]);
  });

  it('does not use claims if Auth rejects the bearer, returns another user or session_id is missing', async () => {
    getSession.mockResolvedValueOnce({ data: { session: { access_token: jwt({ session_id: '' }) } } });
    getUser.mockResolvedValueOnce({ data: { user: { id: actor } }, error: null })
      .mockResolvedValueOnce({ data: { user: null }, error: new Error('not verified') })
      .mockResolvedValueOnce({ data: { user: { id: order } }, error: null });
    for (let i = 0; i < 3; i++) {
      const response = await (await getGatewayHttp()).status(new Request(api, { headers: { Host: 'kamee.fit' } }), order);
      expect(response.status).toBe(404);
    }
    expect(createClient).not.toHaveBeenCalled();
  });

  it('uses the service credential for preparation and injects the verified actor and session', async () => {
    const response = await (await getGatewayHttp()).create(new Request(api, {
      method: 'POST', headers: { Host: 'kamee.fit', Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedBuyerId: actor, listingId: order, requestId: order,
        expectedVersionId: order, expectedPriceRevisionId: order }),
    }));
    expect(response.status).toBe(200);
    expect(getUser).toHaveBeenCalledExactlyOnceWith(jwt());
    expect(createClient).toHaveBeenCalledExactlyOnceWith(HOSTED_GATEWAY_SUPABASE_URL, adminKey, expect.anything());
    expect(rpc).toHaveBeenCalledExactlyOnceWith('prepare_coaching_gateway_hosted_checkout', {
      p_order_id: order, p_request_sha256: 'c'.repeat(64), p_actor_id: actor, p_session_id: session,
    });
  });

  it('builds a worker without touching cookies and bounds its service-role scope', async () => {
    const worker = getGatewayWorker();
    expect(worker?.secret).toBe('w'.repeat(32));
    expect(createClient).not.toHaveBeenCalled();
    expect(createProvider).not.toHaveBeenCalled();
    await worker?.workWebhookQueue();
    expect(rpc).toHaveBeenCalledExactlyOnceWith('claim_coaching_gateway_hosted_notices', { p_limit: 1 });
    const fetchWithService = createClient.mock.calls[0][2].global.fetch;
    await expect(fetchWithService(HOSTED_GATEWAY_SUPABASE_URL + '/rest/v1/rpc/prepare_coaching_gateway_hosted_checkout',
      { method: 'POST' })).rejects.toThrow('Unsafe hosted gateway transport');
    expect(cookies).not.toHaveBeenCalled();
  });
});
