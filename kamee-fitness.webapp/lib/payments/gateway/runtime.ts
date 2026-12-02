import 'server-only';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { isUuid } from '@/lib/coaching/uuid';
import { readGatewayConfig, type GatewayConfig, type HostedGatewayConfig } from './config';
import { HOSTED_GATEWAY_MODE } from './hosted-build';
import { createHostedGatewayService } from './hosted-service';
import { createGatewayHttp } from './http';
import { createPayMongoGateway } from './paymongo';
import { createGatewayService, GatewayError, type GatewayRpc } from './service';
import { createHostedGatewayTransport, createLoopbackTransport, hostedGatewayRpcScope } from './transport';
import { createHostedLimiter, createSandboxLimiter } from './rate-limit';

const localLimiter = createSandboxLimiter();
let hostedLimiter: ReturnType<typeof createHostedLimiter> | undefined;

type HostedActor = { id: string; sessionId: string; accessToken: string };

function readConfiguredGateway() {
  // Netlify exposes CONTEXT at build time. Do not accept a raw runtime override of the build marker.
  return readGatewayConfig(process.env, process.env.KAMEE_GATEWAY_HOSTED_BUILD);
}

async function cookieClient(settings: GatewayConfig, network: typeof fetch) {
  const jar = await cookies();
  return createServerClient(settings.supabaseUrl, settings.anonKey, {
    global: { fetch: network },
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (values) => values.forEach(({ name, value, options }) => jar.set(name, value, options)),
    },
  });
}

async function verifyHostedActor(settings: HostedGatewayConfig): Promise<HostedActor | null> {
  const auth = await cookieClient(settings, createHostedGatewayTransport('buyer'));
  const session = await auth.auth.getSession();
  const accessToken = session.data.session?.access_token;
  if (session.error || !accessToken || accessToken.length > 16_384 ||
    !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(accessToken)) return null;

  // getSession only transports the cookie bearer. GoTrue verifies that same bearer online.
  const verified = await auth.auth.getUser(accessToken);
  if (verified.error || !isUuid(verified.data.user?.id) || verified.data.user.is_anonymous) return null;
  const id = verified.data.user.id.toLowerCase();
  try {
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
    if (claims?.sub !== id || claims.role !== 'authenticated' ||
      claims.iss !== `${settings.supabaseUrl}/auth/v1` ||
      !isUuid(claims.session_id) || claims.session_id.length !== 36) return null;
    return { id, sessionId: claims.session_id.toLowerCase(), accessToken };
  } catch {
    return null;
  }
}

function createHostedRuntime(
  settings: HostedGatewayConfig,
  getActor?: () => Promise<HostedActor | null>,
  network: typeof fetch = fetch,
) {
  let buyer: SupabaseClient | undefined;
  let providerAdmin: SupabaseClient | undefined;
  let checkoutAdmin: SupabaseClient | undefined;

  function createAdmin(scope: 'provider' | 'checkout-preparer') {
    return createClient(settings.supabaseUrl, settings.serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: createHostedGatewayTransport(scope, network) },
    });
  }

  const rpc: GatewayRpc = async (name, args) => {
    const scope = hostedGatewayRpcScope(name);
    if (scope === 'provider') {
      providerAdmin ??= createAdmin(scope);
      const { data, error } = await providerAdmin.rpc(name, args);
      return { data, error };
    }
    if (scope === null || !getActor) throw new GatewayError(503, 'unavailable');
    const actor = await getActor();
    if (!actor) throw new GatewayError(401, 'authentication_required');
    if (scope === 'checkout-preparer') {
      checkoutAdmin ??= createAdmin(scope);
      const { data, error } = await checkoutAdmin.rpc(name, {
        p_order_id: args.p_order_id, p_request_sha256: args.p_request_sha256,
        p_actor_id: actor.id, p_session_id: actor.sessionId,
      });
      return { data, error };
    }

    // PostgREST independently checks the signed bearer and its live session for each buyer RPC.
    buyer ??= createClient(settings.supabaseUrl, settings.anonKey, {
      accessToken: async () => actor.accessToken,
      global: { fetch: createHostedGatewayTransport(scope, network) },
    });
    const { data, error } = await buyer.rpc(name, args);
    return { data, error };
  };
  return createHostedGatewayService({ rpc, provider: createPayMongoGateway({
    mode: settings.mode, secretKey: settings.secretKey, webhookSecret: settings.webhookSecret,
    returnOrigin: settings.returnOrigin, fetch: network,
  }) });
}

/** Created per request; disabled routes never instantiate Auth, admin or provider clients. */
export async function getGatewayHttp() {
  let loaded: GatewayConfig | null | undefined;
  function config(): GatewayConfig | null {
    if (loaded === undefined) loaded = readConfiguredGateway();
    return loaded;
  }
  let actor: Promise<HostedActor | null> | undefined;
  function getHostedActor(settings: HostedGatewayConfig) {
    actor ??= verifyHostedActor(settings);
    return actor;
  }
  let hostedService: ReturnType<typeof createHostedRuntime> | undefined;
  function getHostedService(settings: HostedGatewayConfig) {
    return hostedService ??= createHostedRuntime(settings, () => getHostedActor(settings));
  }
  let localService: ReturnType<typeof createGatewayService> | undefined;
  function getService() {
    const settings = config();
    if (!settings) throw new GatewayError(404, 'unavailable');
    if (settings.mode === HOSTED_GATEWAY_MODE) return getHostedService(settings);
    if (localService) return localService;
    const admin = createClient(settings.supabaseUrl, settings.serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: createLoopbackTransport(settings.supabaseUrl) },
    });
    const rpc: GatewayRpc = async (name, args) => {
      const result = await admin.rpc(name, args);
      return { data: result.data, error: result.error };
    };
    localService = createGatewayService({ rpc, provider: createPayMongoGateway({
      secretKey: settings.secretKey, webhookSecret: settings.webhookSecret, returnOrigin: settings.returnOrigin,
    }) });
    return localService;
  }
  return createGatewayHttp({
    getConfig: config,
    checkRateLimit(actorId, action) {
      const settings = config();
      if (settings?.mode !== HOSTED_GATEWAY_MODE) return localLimiter(actorId, action);
      hostedLimiter ??= createHostedLimiter(settings);
      return hostedLimiter(actorId, action);
    },
    async getActor() {
      const settings = config();
      if (!settings) return null;
      if (settings.mode === HOSTED_GATEWAY_MODE) return (await getHostedActor(settings))?.id ?? null;
      const auth = await cookieClient(settings, createLoopbackTransport(settings.supabaseUrl));
      const result = await auth.auth.getUser();
      return result.error ? null : result.data.user?.id ?? null;
    },
    service: {
      createCheckout: (input) => getService().createCheckout(input),
      getOffer: (buyerId) => {
        const settings = config();
        return settings?.mode === HOSTED_GATEWAY_MODE
          ? getHostedService(settings).getOffer(buyerId)
          : Promise.resolve(null);
      },
      getOrder: (buyerId, orderId) => getService().getOrder(buyerId, orderId),
      getContent: (buyerId, orderId) => getService().getContent(buyerId, orderId),
      reconcile: (buyerId, orderId, checkoutSessionId) => getService().reconcile(buyerId, orderId, checkoutSessionId),
      webhook: (raw, signature) => getService().webhook(raw, signature),
    },
  });
}

/** Construct provider clients after the scheduled route verifies its secret. */
export function getGatewayWorker() {
  const settings = readConfiguredGateway();
  if (settings?.mode !== HOSTED_GATEWAY_MODE) return null;
  return {
    secret: settings.workerSecret,
    workWebhookQueue() {
      const deadline = AbortSignal.timeout(20_000);
      const network: typeof fetch = (input, init) => {
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        return fetch(input, { ...init, signal: signal ? AbortSignal.any([deadline, signal]) : deadline });
      };
      return createHostedRuntime(settings, undefined, network).workWebhookQueue();
    },
  };
}
