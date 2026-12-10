// Small fixed-window rate limiter kept in memory. Good for a single server
// instance; swap for Redis if you ever run several behind a load balancer.
export function createLimiter({ windowMs, max }) {
  const hits = new Map();
  const timer = setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [k, v] of hits) if (v.start < cutoff) hits.delete(k);
  }, windowMs).unref();

  return {
    // Returns true when the call is allowed.
    take(key) {
      const t = Date.now();
      const entry = hits.get(key);
      if (!entry || t - entry.start >= windowMs) {
        hits.set(key, { start: t, n: 1 });
        return true;
      }
      entry.n += 1;
      return entry.n <= max;
    },
    reset: (key) => hits.delete(key),
    stop: () => clearInterval(timer),
  };
}
