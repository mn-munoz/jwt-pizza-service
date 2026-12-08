// A small fixed-window counter: at most `max` hits per key in each `windowMs`.
// It lives in memory, so each running instance of the service keeps its own counts and
// a restart clears them. That is enough to stop one client hammering login or register.
class RateLimiter {
  constructor({ windowMs, max }) {
    this.windowMs = windowMs;
    this.max = max;
    this.entries = new Map(); // key -> { count, resetAt }
  }

  isLimited(key) {
    return this.entry(key).count >= this.max;
  }

  hit(key) {
    this.entry(key).count++;
  }

  reset(key) {
    this.entries.delete(key);
  }

  resetAll() {
    this.entries.clear();
  }

  retryAfterSeconds(key) {
    return Math.max(1, Math.ceil((this.entry(key).resetAt - Date.now()) / 1000));
  }

  entry(key) {
    const now = Date.now();
    let entry = this.entries.get(key);
    if (!entry || entry.resetAt <= now) {
      // Don't let keys from long-gone clients pile up forever.
      if (this.entries.size > 10000) {
        for (const [k, e] of this.entries) {
          if (e.resetAt <= now) this.entries.delete(k);
        }
      }
      entry = { count: 0, resetAt: now + this.windowMs };
      this.entries.set(key, entry);
    }
    return entry;
  }
}

function tooManyRequests(res, limiter, key) {
  res.set('Retry-After', String(limiter.retryAfterSeconds(key)));
  return res.status(429).json({ message: 'too many attempts, try again later' });
}

module.exports = { RateLimiter, tooManyRequests };
