// Token bucket: a bucket refills steadily and each request takes one token.
export class RateLimiter {
  constructor(now = Date.now) {
    this.now = now;
    this.buckets = new Map();
    this.open = new Map(); // key -> streams open right now
    this.lastPrune = now();
  }

  consume(key, perMinute) {
    this.prune();
    const time = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: perMinute, at: time };
    bucket.tokens = Math.min(perMinute, bucket.tokens + ((time - bucket.at) * perMinute) / 60_000);
    bucket.at = time;
    this.buckets.set(key, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { ok: true };
    }
    return { ok: false, retryAfter: Math.ceil(((1 - bucket.tokens) * 60) / perMinute) };
  }

  // Returns a function that closes the stream again, or null if at the limit.
  openStream(key, max) {
    const count = this.open.get(key) ?? 0;
    if (count >= max) return null;
    this.open.set(key, count + 1);
    return () => {
      const left = this.open.get(key) - 1;
      if (left === 0) this.open.delete(key);
      else this.open.set(key, left);
    };
  }

  // A bucket untouched for a minute is full again, so forgetting it changes nothing.
  prune() {
    const time = this.now();
    if (time - this.lastPrune < 60_000) return;
    this.lastPrune = time;
    for (const [key, bucket] of this.buckets) if (time - bucket.at >= 60_000) this.buckets.delete(key);
  }
}
