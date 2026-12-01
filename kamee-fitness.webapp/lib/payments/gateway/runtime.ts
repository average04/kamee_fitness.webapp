import 'server-only';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { readGatewayConfig, type GatewayConfig } from './config';
import { createGatewayHttp } from './http';
import { createPayMongoGateway } from './paymongo';
import { createGatewayService, GatewayError, type GatewayRpc } from './service';
import { createLoopbackTransport } from './transport';
import { createSandboxLimiter } from './rate-limit';

const checkRateLimit = createSandboxLimiter();

/** Created per request; disabled routes never instantiate Auth, admin or provider clients. */
export async function getGatewayHttp() {
  let loaded: GatewayConfig | null | undefined;
  function config(): GatewayConfig | null {
    if (loaded === undefined) loaded = readGatewayConfig(process.env);
    return loaded;
  }
  let service: ReturnType<typeof createGatewayService> | undefined;
  function getService() {
    if (service) return service;
    const settings = config();
    if (!settings) throw new GatewayError(404, 'unavailable');
    const admin = createClient(settings.supabaseUrl, settings.serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: createLoopbackTransport(settings.supabaseUrl) },
    });
    const rpc: GatewayRpc = async (name, args) => {
      const result = await admin.rpc(name, args);
      return { data: result.data, error: result.error };
    };
    service = createGatewayService({ rpc, provider: createPayMongoGateway({
      secretKey: settings.secretKey, webhookSecret: settings.webhookSecret, returnOrigin: settings.returnOrigin,
    }) });
    return service;
  }
  return createGatewayHttp({
    getConfig: config,
    checkRateLimit,
    async getActor() {
      const settings = config();
      if (!settings) return null;
      const jar = await cookies();
      const auth = createServerClient(settings.supabaseUrl, settings.anonKey, {
        global: { fetch: createLoopbackTransport(settings.supabaseUrl) },
        cookies: {
          getAll: () => jar.getAll(),
          setAll: (values) => values.forEach(({ name, value, options }) => jar.set(name, value, options)),
        },
      });
      const result = await auth.auth.getUser();
      return result.error ? null : result.data.user?.id ?? null;
    },
    service: {
      createCheckout: (input) => getService().createCheckout(input),
      getOrder: (buyerId, orderId) => getService().getOrder(buyerId, orderId),
      getContent: (buyerId, orderId) => getService().getContent(buyerId, orderId),
      reconcile: (buyerId, orderId, checkoutSessionId) => getService().reconcile(buyerId, orderId, checkoutSessionId),
      webhook: (raw, signature) => getService().webhook(raw, signature),
    },
  });
}
