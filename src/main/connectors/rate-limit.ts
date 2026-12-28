// Small limits for web access: how many requests per minute, and a growing wait after wrong tokens.

/** At most `max` per window, per key ('*' for one shared limit). */
export class RateLimit {
  private hits = new Map<string, number[]>();

  constructor(
    readonly max: number,
    private readonly windowMs = 60_000,
  ) {}

  /** True (and counted) if one more is allowed now. */
  take(now: number, key = '*'): boolean {
    const since = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > since);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    // Keys nobody used in the window go, so the map stays small.
    if (this.hits.size > 200) for (const [k, v] of this.hits) if (!v.some((t) => t > since)) this.hits.delete(k);
    return true;
  }
}

/**
 * Wrong tokens: after each one, wrong tokens are refused outright (429) for a while, twice as long each time
 * (0.2 s, 0.4 s, ... up to a minute). A right token is never held up. Ten quiet minutes start it over.
 */
export class BadTokenGuard {
  private failures = 0;
  private last = 0;
  private until = 0;

  constructor(
    private readonly baseMs = 200,
    private readonly maxMs = 60_000,
  ) {}

  /** Milliseconds wrong tokens are still refused for (0: not now). */
  blockedFor(now: number): number {
    if (now - this.last > 10 * 60_000) this.failures = 0;
    return Math.max(0, this.until - now);
  }

  fail(now: number): void {
    if (now - this.last > 10 * 60_000) this.failures = 0;
    this.failures++;
    this.last = now;
    this.until = now + Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.failures - 1, 20));
  }
}
