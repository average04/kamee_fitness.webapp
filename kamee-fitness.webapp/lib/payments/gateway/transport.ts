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
