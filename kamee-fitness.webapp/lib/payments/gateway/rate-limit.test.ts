import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHostedLimiter, createSandboxLimiter } from './rate-limit';

const { redis, ratelimit, limit } = vi.hoisted(() => ({
  redis: vi.fn(), ratelimit: vi.fn(), limit: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@upstash/redis', () => ({ Redis: class { constructor(options: unknown) { redis(options); } } }));
vi.mock('@upstash/ratelimit', () => ({ Ratelimit: class {
  static slidingWindow = vi.fn();
  limit = limit;
  constructor(options: unknown) { ratelimit(options); }
} }));

describe('local sandbox mutation limiter', () => {
  it('bounds each buyer and action separately', () => {
    const limit = createSandboxLimiter(() => 0);
    for (let i = 0; i < 10; i++) expect(limit('buyer', 'checkout')).toBe(true);
    expect(limit('buyer', 'checkout')).toBe(false);
    expect(limit('buyer', 'reconcile')).toBe(true);
    expect(limit('other', 'checkout')).toBe(true);
  });
  it('expires counters and bounds memory without evicting an active limit', () => {
    let now = 0;
    const limit = createSandboxLimiter(() => now, 2);
    expect(limit('one', 'checkout')).toBe(true);
    expect(limit('two', 'checkout')).toBe(true);
    expect(limit('three', 'checkout')).toBe(false);
    now = 60_000;
    expect(limit('three', 'checkout')).toBe(true);
  });
});

const redisUrl = 'https://isolated-example-10000.upstash.io';
const redisToken = 'fixture-redis-token';

describe('hosted Test mutation limiter', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('uses separate distributed keys and applies true quota failures', async () => {
    limit.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false });
    const check = createHostedLimiter({ redisUrl, redisToken });
    await expect(check('verified-buyer', 'checkout')).resolves.toBe(true);
    await expect(check('verified-buyer', 'reconcile')).resolves.toBe(false);
    const [[checkoutKey], [reconcileKey]] = limit.mock.calls;
    expect(checkoutKey).toMatch(/^[a-f\d]{64}$/);
    expect(reconcileKey).toBe(checkoutKey);
    expect(redis).toHaveBeenCalledTimes(1);
    expect(ratelimit).toHaveBeenCalledWith(expect.objectContaining({ prefix: 'rl:coaching-gateway-hosted:checkout' }));
    expect(ratelimit).toHaveBeenCalledWith(expect.objectContaining({ prefix: 'rl:coaching-gateway-hosted:reconcile' }));
  });

  it('maps errors and the SDK timeout success sentinel to 503', async () => {
    limit.mockResolvedValueOnce({ success: true, reason: 'timeout' }).mockRejectedValueOnce(new Error('private error'));
    const check = createHostedLimiter({ redisUrl, redisToken });
    await expect(check('verified-buyer', 'checkout')).rejects.toMatchObject({ status: 503 });
    await expect(check('verified-buyer', 'checkout')).rejects.toMatchObject({ status: 503 });
  });

  it.each([undefined, 'http://fixture.upstash.io', 'https://untrusted.example', `${redisUrl}/secret-path`, `${redisUrl}\n`])(
    'fails closed on missing or unsafe Redis endpoint %s',
    async (url) => {
      const check = createHostedLimiter({ redisUrl: url, redisToken });
      await expect(check('verified-buyer', 'checkout')).rejects.toMatchObject({ status: 503 });
      expect(redis).not.toHaveBeenCalled();
    },
  );

  it('rejects a token with trailing whitespace before initializing Redis', async () => {
    const check = createHostedLimiter({ redisUrl, redisToken: redisToken + '\n' });
    await expect(check('verified-buyer', 'checkout')).rejects.toMatchObject({ status: 503 });
    expect(redis).not.toHaveBeenCalled();
  });
});
