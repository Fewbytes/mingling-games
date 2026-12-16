// Token bucket per key.
export class RateLimiter {
  constructor({ capacity, perSecond, now = () => Date.now() }) {
    this.capacity = capacity;
    this.perMs = perSecond / 1000;
    this.now = now;
    this.buckets = new Map();
  }

  take(key) {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, t };
    b.tokens = Math.min(this.capacity, b.tokens + (t - b.t) * this.perMs);
    b.t = t;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    this.buckets.set(key, b);
    if (this.buckets.size > 10000) this.buckets.delete(this.buckets.keys().next().value);
    return ok;
  }
}
