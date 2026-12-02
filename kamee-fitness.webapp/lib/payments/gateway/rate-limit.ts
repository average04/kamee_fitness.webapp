import 'server-only';
import { createHash } from 'node:crypto';
import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';
import { GatewayError } from './service';

/** Per-process bound for this loopback-only sandbox; never presented as a public service limiter. */
export function createSandboxLimiter(now: () => number = Date.now, capacity = 1000) {
  const counters = new Map<string, { count: number; expiresAt: number }>();
  return (actorId: string, action: 'checkout' | 'reconcile') => {
    const time = now();
    for (const [key, value] of counters) if (value.expiresAt <= time) counters.delete(key);
    const key = `${actorId}:${action}`;
    const entry = counters.get(key);
    if (entry) {
      if (entry.count >= (action === 'checkout' ? 10 : 20)) return false;
      entry.count++;
    } else {
      if (counters.size >= capacity) return false;
      counters.set(key, { count: 1, expiresAt: time + 60_000 });
    }
    return true;
  };
}
type GatewayMutation = 'checkout' | 'reconcile';

export function createHostedLimiter({ redisUrl, redisToken }: { redisUrl?: string; redisToken?: string }) {
  const unavailable = () => new GatewayError(503, 'rate_limit_unavailable');
  if (!redisUrl || !/^https:\/\/[a-z\d-]+\.upstash\.io\/?$/.test(redisUrl) ||
    !redisToken || !/^[\x21-\x7e]+$/.test(redisToken)) {
    return async (): Promise<boolean> => { throw unavailable(); };
  }
  const redis = new Redis({ url: redisUrl, token: redisToken, retry: false, signal: () => AbortSignal.timeout(2_000) });
  const windows = { checkout: 10, reconcile: 20 };
  const limiters = new Map<GatewayMutation, Ratelimit>();

  return async (actorId: string, action: GatewayMutation): Promise<boolean> => {
    try {
      let limiter = limiters.get(action);
      if (!limiter) {
        limiter = new Ratelimit({ redis, limiter: Ratelimit.slidingWindow(windows[action], '60 s'),
          prefix: `rl:coaching-gateway-hosted:${action}`, analytics: false, timeout: 1_500 });
        limiters.set(action, limiter);
      }
      const key = createHash('sha256').update(`coaching-gateway-hosted:${actorId}`).digest('hex');
      const result = await limiter.limit(key);
      if (result.reason === 'timeout') throw unavailable();
      return result.success;
    } catch {
      throw unavailable();
    }
  };
}
