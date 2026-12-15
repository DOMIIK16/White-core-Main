const buckets = new Map();

function sweep(now) {
  if (buckets.size < 2000) return;
  for (const [key, entry] of buckets) {
    if (entry.resetAt <= now) buckets.delete(key);
  }
}

/**
 * Tiny in-memory fixed-window limiter. Serverless instances do not share
 * memory, so this raises the cost of brute force rather than replacing a
 * dedicated WAF or Upstash limiter.
 */
export function rateLimit({ key, limit, windowMs }) {
  const now = Date.now();
  sweep(now);

  let entry = buckets.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    buckets.set(key, entry);
  }

  entry.count += 1;

  if (entry.count > limit) {
    return {
      ok: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
    };
  }

  return { ok: true, remaining: limit - entry.count };
}

export function resetRateLimit(key) {
  buckets.delete(key);
}

export function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "")
    .split(",")[0]
    .trim();
  return forwarded || req.ip || req.socket?.remoteAddress || "unknown";
}
