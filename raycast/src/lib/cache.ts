export interface Listing {
  text: string;
  lineCount: number;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

interface Entry<T> {
  value: T;
  bytes: number;
  expiresAt: number;
}

export interface CacheStats {
  entries: number;
  bytes: number;
  pending: number;
  generation: number;
}

/**
 * Session-only cache for directory listings.
 * Stores promises so concurrent keystrokes share one scan; evicts by entry count and bytes.
 */
export class ListingCache<T extends Listing = Listing> {
  private entries = new Map<string, Entry<T>>();
  private pending = new Map<string, Promise<T>>();
  private bytes = 0;
  private generation = 0;

  constructor(
    public ttlMs = 60_000,
    public maxEntries = 8,
    public maxBytes = 64 * 1024 * 1024,
    private readonly now: () => number = () => Date.now(),
  ) {}

  configure(ttlMs: number): void {
    this.ttlMs = ttlMs;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.drop(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T): void {
    this.drop(key);
    const bytes = Buffer.byteLength(value.text, "utf8");
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { value, bytes, expiresAt: this.now() + this.ttlMs });
    this.bytes += bytes;
    this.evict();
  }

  async load(key: string, factory: () => Promise<T>, shouldStore: (value: T) => boolean = () => true): Promise<T> {
    const cached = this.get(key);
    if (cached) return cached;

    const running = this.pending.get(key);
    if (running) {
      // A shared scan killed by another view's abort must not fail this view: run a fresh scan instead.
      try {
        return await running;
      } catch (error) {
        if (isAbortError(error)) {
          if (this.pending.get(key) === running) this.pending.delete(key);
        } else {
          throw error;
        }
      }
    }

    const generation = this.generation;
    const promise = factory()
      .then((value) => {
        if (generation === this.generation && shouldStore(value)) this.set(key, value);
        return value;
      })
      .finally(() => {
        if (this.pending.get(key) === promise) this.pending.delete(key);
      });

    this.pending.set(key, promise);
    return promise;
  }

  invalidate(key: string): void {
    this.drop(key);
    this.pending.delete(key);
  }

  invalidatePrefix(prefix: string): void {
    this.generation += 1;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) this.drop(key);
    }
    for (const key of [...this.pending.keys()]) {
      if (key.startsWith(prefix)) this.pending.delete(key);
    }
  }

  clear(): void {
    this.generation += 1;
    this.entries.clear();
    this.pending.clear();
    this.bytes = 0;
  }

  stats(): CacheStats {
    return { entries: this.entries.size, bytes: this.bytes, pending: this.pending.size, generation: this.generation };
  }

  private drop(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }

  private evict(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
    while (this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
  }
}

export function createListingCache(ttlMs = 60_000): ListingCache {
  return new ListingCache(ttlMs);
}
