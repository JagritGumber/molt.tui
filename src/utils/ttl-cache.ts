// Deterministic LRU + TTL cache with injectable clock, telemetry, and snapshot serialization.
// Cross-runtime parity with agents/core/ttl_cache.py.

export type CacheEvictionReason = "capacity" | "expired" | "delete" | "clear" | "overwrite";

export interface CacheEvictionEvent<V> {
  key: string;
  value: V;
  reason: CacheEvictionReason;
  atMs: number;
}

export interface TtlCacheOptions<V = unknown> {
  maxEntries: number;
  defaultTtlMs?: number | null;
  now?: () => number;
  onEvict?: (event: CacheEvictionEvent<V>) => void;
}

export interface CacheSetOptions {
  ttlMs?: number | null;
  nowMs?: number;
}

export interface CacheGetOptions {
  nowMs?: number;
  touch?: boolean;
}

export interface CacheTouchOptions {
  ttlMs?: number | null;
  nowMs?: number;
}

export interface CacheStats {
  hits: number;
  misses: number;
  hitRate: number;
  sets: number;
  overwrites: number;
  deletes: number;
  evictions: number;
  capacityEvictions: number;
  expirations: number;
  size: number;
  maxEntries: number;
  defaultTtlMs: number | null;
}

export interface CacheEntrySnapshot<V> {
  key: string;
  value: V;
  createdAtMs: number;
  updatedAtMs: number;
  lastAccessedAtMs: number;
  expiresAtMs: number | null;
  hits: number;
}

export interface CacheSnapshot<V> {
  version: 1;
  capturedAtMs: number;
  maxEntries: number;
  defaultTtlMs: number | null;
  stats: CacheStats;
  entries: CacheEntrySnapshot<V>[];
}

export interface SnapshotOptions {
  nowMs?: number;
  includeExpired?: boolean;
}

export interface RestoreSnapshotOptions<V = unknown> {
  now?: () => number;
  nowMs?: number;
  maxEntries?: number;
  defaultTtlMs?: number | null;
  restoreStats?: boolean;
  onEvict?: (event: CacheEvictionEvent<V>) => void;
}

interface InternalEntry<V> {
  key: string;
  value: V;
  createdAtMs: number;
  updatedAtMs: number;
  lastAccessedAtMs: number;
  expiresAtMs: number | null;
  hits: number;
}

function round4(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 10_000) / 10_000;
  return rounded === 0 ? 0 : rounded;
}

function validateMaxEntries(maxEntries: number): number {
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError(`maxEntries must be a positive integer, got ${String(maxEntries)}`);
  }
  return maxEntries;
}

function validateTtlMs(ttlMs: number | null | undefined, label: string): number | null {
  if (ttlMs === undefined || ttlMs === null) return null;
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs < 0) {
    throw new RangeError(`${label} must be a non-negative finite number or null, got ${String(ttlMs)}`);
  }
  return Math.floor(ttlMs);
}

function normalizeNowMs(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new RangeError(`Clock timestamp must be a finite number, got ${String(value)}`);
  }
  return Math.floor(value);
}

function isExpiredEntry<V>(entry: InternalEntry<V>, nowMs: number): boolean {
  return entry.expiresAtMs !== null && nowMs >= entry.expiresAtMs;
}

function cloneSnapshotEntry<V>(entry: InternalEntry<V>): CacheEntrySnapshot<V> {
  return {
    key: entry.key,
    value: entry.value,
    createdAtMs: entry.createdAtMs,
    updatedAtMs: entry.updatedAtMs,
    lastAccessedAtMs: entry.lastAccessedAtMs,
    expiresAtMs: entry.expiresAtMs,
    hits: entry.hits,
  };
}

export class TtlCache<V = unknown> {
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number | null;
  private readonly clock: () => number;
  private readonly onEvict?: (event: CacheEvictionEvent<V>) => void;
  // JS Map preserves insertion order: oldest (LRU) at head, newest (MRU) at tail.
  private readonly store = new Map<string, InternalEntry<V>>();

  private hits = 0;
  private misses = 0;
  private sets = 0;
  private overwrites = 0;
  private deletes = 0;
  private capacityEvictions = 0;
  private expirations = 0;

  constructor(options: TtlCacheOptions<V>) {
    this.maxEntries = validateMaxEntries(options.maxEntries);
    this.defaultTtlMs = validateTtlMs(options.defaultTtlMs, "defaultTtlMs");
    this.clock = options.now ?? (() => Date.now());
    this.onEvict = options.onEvict;
  }

  private resolveNow(overrideMs?: number): number {
    return normalizeNowMs(overrideMs !== undefined ? overrideMs : this.clock());
  }

  private emitEvict(key: string, value: V, reason: CacheEvictionReason, atMs: number): void {
    if (this.onEvict) {
      this.onEvict({ key, value, reason, atMs });
    }
  }

  private resolveTtl(overrideTtlMs: number | null | undefined): number | null {
    if (overrideTtlMs === undefined) {
      return this.defaultTtlMs;
    }
    return validateTtlMs(overrideTtlMs, "ttlMs");
  }

  private expireOne(key: string, entry: InternalEntry<V>, nowMs: number): void {
    this.store.delete(key);
    this.expirations += 1;
    this.emitEvict(key, entry.value, "expired", nowMs);
  }

  /**
   * Insert or update a key. Moves the entry to MRU position.
   * Returns true if stored as live, or false if effective ttlMs is 0 (immediately expired).
   */
  set(key: string, value: V, options: CacheSetOptions = {}): boolean {
    if (typeof key !== "string" || key.length === 0) {
      throw new TypeError("Cache key must be a non-empty string");
    }
    const nowMs = this.resolveNow(options.nowMs);
    const effectiveTtl = this.resolveTtl(options.ttlMs);
    const existing = this.store.get(key);

    if (effectiveTtl !== null && effectiveTtl <= 0) {
      this.sets += 1;
      if (existing) {
        if (isExpiredEntry(existing, nowMs)) {
          this.expireOne(key, existing, nowMs);
        } else {
          this.store.delete(key);
          this.overwrites += 1;
          this.emitEvict(key, existing.value, "overwrite", nowMs);
        }
      }
      this.expirations += 1;
      this.emitEvict(key, value, "expired", nowMs);
      return false;
    }

    const expiresAtMs = effectiveTtl !== null ? nowMs + effectiveTtl : null;
    this.sets += 1;

    if (existing) {
      this.store.delete(key);
      if (isExpiredEntry(existing, nowMs)) {
        this.expirations += 1;
        this.emitEvict(key, existing.value, "expired", nowMs);
        this.store.set(key, {
          key,
          value,
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          lastAccessedAtMs: nowMs,
          expiresAtMs,
          hits: 0,
        });
      } else {
        this.overwrites += 1;
        this.emitEvict(key, existing.value, "overwrite", nowMs);
        this.store.set(key, {
          key,
          value,
          createdAtMs: existing.createdAtMs,
          updatedAtMs: nowMs,
          lastAccessedAtMs: nowMs,
          expiresAtMs,
          hits: existing.hits,
        });
      }
      return true;
    }

    // Before evicting a live LRU entry for capacity, sweep any already-expired entries first.
    if (this.store.size >= this.maxEntries) {
      this.purgeExpired(nowMs);
    }

    while (this.store.size >= this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestEntry = this.store.get(oldestKey)!;
      this.store.delete(oldestKey);
      this.capacityEvictions += 1;
      this.emitEvict(oldestKey, oldestEntry.value, "capacity", nowMs);
    }

    this.store.set(key, {
      key,
      value,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      lastAccessedAtMs: nowMs,
      expiresAtMs,
      hits: 0,
    });
    return true;
  }

  /**
   * Read a key. Records hit/miss telemetry, expires stale entries lazily,
   * and promotes live entries to MRU unless options.touch === false.
   */
  get(key: string, options: CacheGetOptions = {}): V | undefined {
    const nowMs = this.resolveNow(options.nowMs);
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }

    if (isExpiredEntry(entry, nowMs)) {
      this.expireOne(key, entry, nowMs);
      this.misses += 1;
      return undefined;
    }

    this.hits += 1;
    entry.hits += 1;
    entry.lastAccessedAtMs = nowMs;

    if (options.touch !== false) {
      this.store.delete(key);
      this.store.set(key, entry);
    }

    return entry.value;
  }

  /**
   * Return value if present and live without mutating LRU order, stats, or expiring entries.
   */
  peek(key: string, nowMs?: number): V | undefined {
    const refNow = this.resolveNow(nowMs);
    const entry = this.store.get(key);
    if (!entry || isExpiredEntry(entry, refNow)) {
      return undefined;
    }
    return entry.value;
  }

  /**
   * Check whether a key is present and live without mutating LRU order or hit/miss stats.
   */
  has(key: string, nowMs?: number): boolean {
    const refNow = this.resolveNow(nowMs);
    const entry = this.store.get(key);
    return entry !== undefined && !isExpiredEntry(entry, refNow);
  }

  /**
   * Refresh recency (and optionally TTL) of an existing live entry without counting as a hit.
   */
  touch(key: string, options: CacheTouchOptions = {}): boolean {
    const nowMs = this.resolveNow(options.nowMs);
    const entry = this.store.get(key);
    if (!entry) return false;
    if (isExpiredEntry(entry, nowMs)) {
      this.expireOne(key, entry, nowMs);
      return false;
    }

    if (options.ttlMs !== undefined) {
      const nextTtl = validateTtlMs(options.ttlMs, "ttlMs");
      if (nextTtl !== null && nextTtl <= 0) {
        this.expireOne(key, entry, nowMs);
        return false;
      }
      entry.expiresAtMs = nextTtl !== null ? nowMs + nextTtl : null;
    }

    entry.lastAccessedAtMs = nowMs;
    this.store.delete(key);
    this.store.set(key, entry);
    return true;
  }

  /**
   * Return cached value on hit, or compute and store via factory on miss.
   */
  getOrSet(key: string, factory: () => V, options: CacheSetOptions = {}): V {
    const nowMs = this.resolveNow(options.nowMs);
    const entry = this.store.get(key);
    if (entry && !isExpiredEntry(entry, nowMs)) {
      this.hits += 1;
      entry.hits += 1;
      entry.lastAccessedAtMs = nowMs;
      this.store.delete(key);
      this.store.set(key, entry);
      return entry.value;
    }

    if (entry) {
      this.expireOne(key, entry, nowMs);
    }
    this.misses += 1;
    const computed = factory();
    this.set(key, computed, { ttlMs: options.ttlMs, nowMs });
    return computed;
  }

  /**
   * Remove a key. Returns true if a live entry was removed.
   */
  delete(key: string, nowMs?: number): boolean {
    const refNow = this.resolveNow(nowMs);
    const entry = this.store.get(key);
    if (!entry) return false;
    if (isExpiredEntry(entry, refNow)) {
      this.expireOne(key, entry, refNow);
      return false;
    }
    this.store.delete(key);
    this.deletes += 1;
    this.emitEvict(key, entry.value, "delete", refNow);
    return true;
  }

  /**
   * Evict all expired entries in deterministic LRU-to-MRU order.
   */
  purgeExpired(nowMs?: number): string[] {
    const refNow = this.resolveNow(nowMs);
    const expiredKeys: string[] = [];
    for (const [key, entry] of this.store.entries()) {
      if (isExpiredEntry(entry, refNow)) {
        expiredKeys.push(key);
      }
    }
    for (const key of expiredKeys) {
      const entry = this.store.get(key);
      if (entry) {
        this.expireOne(key, entry, refNow);
      }
    }
    return expiredKeys;
  }

  /**
   * Remove all entries in LRU-to-MRU order. Returns the number of entries cleared.
   */
  clear(nowMs?: number): number {
    const refNow = this.resolveNow(nowMs);
    const count = this.store.size;
    if (count === 0) return 0;
    const items = Array.from(this.store.entries());
    this.store.clear();
    for (const [key, entry] of items) {
      this.emitEvict(key, entry.value, "clear", refNow);
    }
    return count;
  }

  /**
   * Count live entries at nowMs without mutating store state.
   */
  size(nowMs?: number): number {
    const refNow = this.resolveNow(nowMs);
    let count = 0;
    for (const entry of this.store.values()) {
      if (!isExpiredEntry(entry, refNow)) count += 1;
    }
    return count;
  }

  /**
   * Return live keys in LRU-to-MRU order without mutating store state.
   */
  keys(nowMs?: number): string[] {
    const refNow = this.resolveNow(nowMs);
    const result: string[] = [];
    for (const [key, entry] of this.store.entries()) {
      if (!isExpiredEntry(entry, refNow)) {
        result.push(key);
      }
    }
    return result;
  }

  /**
   * Return live entry snapshots in LRU-to-MRU order without mutating store state.
   */
  entries(nowMs?: number): CacheEntrySnapshot<V>[] {
    const refNow = this.resolveNow(nowMs);
    const result: CacheEntrySnapshot<V>[] = [];
    for (const entry of this.store.values()) {
      if (!isExpiredEntry(entry, refNow)) {
        result.push(cloneSnapshotEntry(entry));
      }
    }
    return result;
  }

  getStats(nowMs?: number): CacheStats {
    const totalLookups = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      hitRate: totalLookups > 0 ? round4(this.hits / totalLookups) : 0,
      sets: this.sets,
      overwrites: this.overwrites,
      deletes: this.deletes,
      evictions: this.capacityEvictions + this.expirations,
      capacityEvictions: this.capacityEvictions,
      expirations: this.expirations,
      size: this.size(nowMs),
      maxEntries: this.maxEntries,
      defaultTtlMs: this.defaultTtlMs,
    };
  }

  resetStats(): void {
    this.hits = 0;
    this.misses = 0;
    this.sets = 0;
    this.overwrites = 0;
    this.deletes = 0;
    this.capacityEvictions = 0;
    this.expirations = 0;
  }

  /**
   * Capture a deterministic, JSON-serializable snapshot preserving LRU-to-MRU order.
   */
  snapshot(options: SnapshotOptions = {}): CacheSnapshot<V> {
    const nowMs = this.resolveNow(options.nowMs);
    const includeExpired = options.includeExpired === true;
    const entries: CacheEntrySnapshot<V>[] = [];
    for (const entry of this.store.values()) {
      if (includeExpired || !isExpiredEntry(entry, nowMs)) {
        entries.push(cloneSnapshotEntry(entry));
      }
    }
    return {
      version: 1,
      capturedAtMs: nowMs,
      maxEntries: this.maxEntries,
      defaultTtlMs: this.defaultTtlMs,
      stats: this.getStats(nowMs),
      entries,
    };
  }

  serializeSnapshot(options: SnapshotOptions = {}): string {
    return JSON.stringify(this.snapshot(options));
  }

  static fromSnapshot<V>(
    snapshot: CacheSnapshot<V>,
    options: RestoreSnapshotOptions<V> = {},
  ): TtlCache<V> {
    if (!snapshot || typeof snapshot !== "object" || snapshot.version !== 1) {
      throw new Error("Unsupported or invalid cache snapshot (expected version 1)");
    }
    if (!Array.isArray(snapshot.entries)) {
      throw new Error("Invalid cache snapshot: entries must be an array");
    }

    const maxEntries = validateMaxEntries(options.maxEntries ?? snapshot.maxEntries);
    const defaultTtlMs =
      options.defaultTtlMs !== undefined
        ? validateTtlMs(options.defaultTtlMs, "defaultTtlMs")
        : validateTtlMs(snapshot.defaultTtlMs, "defaultTtlMs");

    const cache = new TtlCache<V>({
      maxEntries,
      defaultTtlMs,
      now: options.now,
      onEvict: options.onEvict,
    });

    const restoreNow = cache.resolveNow(options.nowMs);
    if (options.restoreStats !== false && snapshot.stats && typeof snapshot.stats === "object") {
      cache.hits = Math.max(0, Math.floor(snapshot.stats.hits || 0));
      cache.misses = Math.max(0, Math.floor(snapshot.stats.misses || 0));
      cache.sets = Math.max(0, Math.floor(snapshot.stats.sets || 0));
      cache.overwrites = Math.max(0, Math.floor(snapshot.stats.overwrites || 0));
      cache.deletes = Math.max(0, Math.floor(snapshot.stats.deletes || 0));
      cache.capacityEvictions = Math.max(0, Math.floor(snapshot.stats.capacityEvictions || 0));
      cache.expirations = Math.max(0, Math.floor(snapshot.stats.expirations || 0));
    }

    const liveEntries: InternalEntry<V>[] = [];
    for (const raw of snapshot.entries) {
      if (!raw || typeof raw !== "object" || typeof raw.key !== "string" || raw.key.length === 0) {
        throw new Error("Invalid cache snapshot entry: key must be a non-empty string");
      }
      const expiresAtMs =
        raw.expiresAtMs === null || raw.expiresAtMs === undefined
          ? null
          : normalizeNowMs(raw.expiresAtMs);
      const entry: InternalEntry<V> = {
        key: raw.key,
        value: raw.value,
        createdAtMs: normalizeNowMs(raw.createdAtMs),
        updatedAtMs: normalizeNowMs(raw.updatedAtMs),
        lastAccessedAtMs: normalizeNowMs(raw.lastAccessedAtMs),
        expiresAtMs,
        hits: Math.max(0, Math.floor(raw.hits || 0)),
      };
      if (isExpiredEntry(entry, restoreNow)) {
        cache.expirations += 1;
        cache.emitEvict(entry.key, entry.value, "expired", restoreNow);
        continue;
      }
      liveEntries.push(entry);
    }

    // If restored maxEntries is smaller than liveEntries, keep the most-recent entries
    // and record capacity evictions for the dropped LRU prefix.
    const overflow = Math.max(0, liveEntries.length - maxEntries);
    for (let i = 0; i < overflow; i++) {
      const dropped = liveEntries[i]!;
      cache.capacityEvictions += 1;
      cache.emitEvict(dropped.key, dropped.value, "capacity", restoreNow);
    }

    for (let i = overflow; i < liveEntries.length; i++) {
      const entry = liveEntries[i]!;
      cache.store.delete(entry.key);
      cache.store.set(entry.key, entry);
    }

    return cache;
  }
}

export function deserializeTtlCache<V = unknown>(
  rawJson: string,
  options: RestoreSnapshotOptions<V> = {},
): TtlCache<V> {
  const parsed = JSON.parse(rawJson) as CacheSnapshot<V>;
  return TtlCache.fromSnapshot<V>(parsed, options);
}
