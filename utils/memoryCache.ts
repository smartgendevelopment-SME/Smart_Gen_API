/**
 * BE-14: small in-process TTL cache for dashboard responses. Keys must include the user id:
 * results depend on RLS, so a cached result is only ever served back to the user it was built for.
 * Per instance; entries expire after the TTL and the map is capped.
 */
export class MemoryCache<T = unknown> {
  private readonly entries = new Map<string, { expires: number; value: Promise<T> }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 2000,
  ) {}

  /** Returns the cached value, or computes it once (concurrent callers share the same promise). */
  async getOrSet(key: string, compute: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && hit.expires > now) return hit.value;

    if (this.entries.size >= this.maxEntries) this.evict(now);
    const value = compute();
    this.entries.set(key, { expires: now + this.ttlMs, value });
    value.catch(() => this.entries.delete(key)); // never cache a failure
    return value;
  }

  clear(): void {
    this.entries.clear();
  }

  private evict(now: number) {
    for (const [k, e] of this.entries) if (e.expires <= now) this.entries.delete(k);
    // Still full: drop the oldest insertions (Map keeps insertion order).
    for (const k of this.entries.keys()) {
      if (this.entries.size < this.maxEntries) break;
      this.entries.delete(k);
    }
  }
}
