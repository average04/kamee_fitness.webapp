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
