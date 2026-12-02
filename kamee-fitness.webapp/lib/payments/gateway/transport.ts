import { HOSTED_GATEWAY_SUPABASE_URL } from './hosted-build';

/** No gateway credentials may leave this explicitly selected local Supabase instance. */
export function createLoopbackTransport(base: string, network: typeof fetch = fetch): typeof fetch {
  const target = new URL(base);
  if (target.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
      target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('Unsafe sandbox database');
  }
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== target.origin || url.username || url.password ||
        !['/auth/v1/', '/rest/v1/'].some((prefix) => url.pathname.startsWith(prefix))) {
      throw new Error('Unsafe sandbox transport');
    }
    return network(input, { ...init, redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
  };
}
const buyerRpcs = new Set([
  'reserve_coaching_gateway_hosted_order',
  'get_coaching_gateway_hosted_order',
  'get_coaching_gateway_hosted_offer',
  'get_coaching_gateway_hosted_content',
  'reconcile_coaching_gateway_hosted_reservation',
]);
const providerRpcs = new Set([
  'bind_coaching_gateway_hosted_checkout',
  'apply_coaching_gateway_hosted_fact',
  'get_coaching_gateway_hosted_order_for_processing',
  'record_coaching_gateway_hosted_notice',
  'claim_coaching_gateway_hosted_notices',
  'finish_coaching_gateway_hosted_notice',
]);

type HostedTransportScope = 'buyer' | 'provider' | 'checkout-preparer';

export function hostedGatewayRpcScope(name: string): HostedTransportScope | null {
  if (buyerRpcs.has(name)) return 'buyer';
  if (providerRpcs.has(name)) return 'provider';
  return name === 'prepare_coaching_gateway_hosted_checkout' ? 'checkout-preparer' : null;
}

/** Each credential is limited to the canonical project, methods and exact operations it needs. */
export function createHostedGatewayTransport(scope: HostedTransportScope, network: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : null;
    const address = request?.url ?? String(input);
    const url = new URL(address);
    const method = init?.method ?? request?.method ?? 'GET';
    const path = url.pathname + url.search;
    const rpc = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(path)?.[1];
    const allowedAuth = scope === 'buyer' && (
      (method === 'GET' && path === '/auth/v1/user') ||
      (method === 'POST' && path === '/auth/v1/token?grant_type=refresh_token')
    );
    const allowedRpc = method === 'POST' && rpc !== undefined && hostedGatewayRpcScope(rpc) === scope;
    if (address !== HOSTED_GATEWAY_SUPABASE_URL + path || (!allowedAuth && !allowedRpc)) {
      throw new Error('Unsafe hosted gateway transport');
    }
    const deadline = AbortSignal.timeout(5_000);
    const upstream = init?.signal ?? request?.signal;
    return network(input, { ...init, redirect: 'error', cache: 'no-store',
      signal: upstream ? AbortSignal.any([upstream, deadline]) : deadline });
  };
}
