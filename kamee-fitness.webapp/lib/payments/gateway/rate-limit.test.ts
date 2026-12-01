import { describe, expect, it } from 'vitest';
import { createSandboxLimiter } from './rate-limit';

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
