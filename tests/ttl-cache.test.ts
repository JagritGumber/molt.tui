import { describe, expect, test } from "bun:test";
import {
  deserializeTtlCache,
  TtlCache,
  type CacheEvictionEvent,
} from "../src/utils/ttl-cache.ts";

describe("TtlCache (deterministic LRU + TTL)", () => {
  test("evicts least-recently-used entry on capacity overflow and promotes on get", () => {
    let now = 1_000;
    const evicted: CacheEvictionEvent<string>[] = [];
    const cache = new TtlCache<string>({
      maxEntries: 3,
      now: () => now,
      onEvict: (event) => evicted.push(event),
    });

    cache.set("a", "alpha");
    now += 10;
    cache.set("b", "beta");
    now += 10;
    cache.set("c", "gamma");

    // Promote "a" to MRU so "b" becomes LRU.
    now += 10;
    expect(cache.get("a")).toBe("alpha");
    expect(cache.keys()).toEqual(["b", "c", "a"]);

    now += 10;
    cache.set("d", "delta");

    expect(cache.keys()).toEqual(["c", "a", "d"]);
    expect(cache.has("b")).toBe(false);
    expect(evicted).toEqual([
      { key: "b", value: "beta", reason: "capacity", atMs: 1_040 },
    ]);

    const stats = cache.getStats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(0);
    expect(stats.hitRate).toBe(1);
    expect(stats.capacityEvictions).toBe(1);
    expect(stats.evictions).toBe(1);
    expect(stats.size).toBe(3);
  });

  test("enforces exact TTL expiry boundary (expired at now === expiresAtMs)", () => {
    let now = 5_000;
    const evicted: CacheEvictionEvent<number>[] = [];
    const cache = new TtlCache<number>({
      maxEntries: 5,
      defaultTtlMs: 500,
      now: () => now,
      onEvict: (event) => evicted.push(event),
    });

    cache.set("short", 1, { ttlMs: 100 });
    cache.set("default", 2);
    cache.set("forever", 3, { ttlMs: null });

    now = 5_099;
    expect(cache.peek("short")).toBe(1);
    expect(cache.get("short")).toBe(1);

    // Exactly at expiresAtMs = 5_100: expired.
    now = 5_100;
    expect(cache.has("short")).toBe(false);
    expect(cache.peek("short")).toBeUndefined();
    expect(cache.get("short")).toBeUndefined();
    expect(evicted).toEqual([
      { key: "short", value: 1, reason: "expired", atMs: 5_100 },
    ]);

    now = 5_500;
    expect(cache.purgeExpired()).toEqual(["default"]);
    expect(cache.keys()).toEqual(["forever"]);
    expect(cache.get("forever")).toBe(3);

    const stats = cache.getStats();
    expect(stats.hits).toBe(2);
    expect(stats.misses).toBe(1);
    expect(stats.hitRate).toBe(0.6667);
    expect(stats.expirations).toBe(2);
    expect(stats.capacityEvictions).toBe(0);
  });

  test("purges expired entries before evicting live entries on capacity pressure", () => {
    let now = 10_000;
    const evicted: CacheEvictionEvent<string>[] = [];
    const cache = new TtlCache<string>({
      maxEntries: 2,
      now: () => now,
      onEvict: (event) => evicted.push(event),
    });

    cache.set("expiring", "v1", { ttlMs: 50 });
    cache.set("sticky", "v2", { ttlMs: 1_000 });

    now = 10_050;
    cache.set("fresh", "v3", { ttlMs: 1_000 });

    expect(cache.keys()).toEqual(["sticky", "fresh"]);
    expect(evicted).toEqual([
      { key: "expiring", value: "v1", reason: "expired", atMs: 10_050 },
    ]);
    expect(cache.getStats().capacityEvictions).toBe(0);
    expect(cache.getStats().expirations).toBe(1);
  });

  test("supports peek, get(touch=false), touch, overwrite, delete, getOrSet, and zero-TTL sets", () => {
    let now = 1_000;
    const cache = new TtlCache<string>({
      maxEntries: 3,
      defaultTtlMs: 200,
      now: () => now,
    });

    cache.set("k1", "v1");
    cache.set("k2", "v2");

    // touch=false does not reorder LRU
    expect(cache.get("k1", { touch: false })).toBe("v1");
    expect(cache.keys()).toEqual(["k1", "k2"]);

    // touch promotes and extends TTL
    now = 1_150;
    expect(cache.touch("k1", { ttlMs: 300 })).toBe(true);
    expect(cache.keys()).toEqual(["k2", "k1"]);

    // Overwrite live key preserves createdAtMs and updates value/MRU
    now = 1_160;
    cache.set("k2", "v2-updated");
    expect(cache.keys()).toEqual(["k1", "k2"]);
    const entries = cache.entries();
    const k2Entry = entries.find((e) => e.key === "k2")!;
    expect(k2Entry.createdAtMs).toBe(1_000);
    expect(k2Entry.updatedAtMs).toBe(1_160);
    expect(k2Entry.value).toBe("v2-updated");

    // getOrSet invokes factory only on miss
    let calls = 0;
    expect(cache.getOrSet("k2", () => { calls += 1; return "unused"; })).toBe("v2-updated");
    expect(calls).toBe(0);
    expect(cache.getOrSet("k3", () => { calls += 1; return "computed"; })).toBe("computed");
    expect(calls).toBe(1);

    // Zero TTL does not retain entry
    expect(cache.set("ephemeral", "gone", { ttlMs: 0 })).toBe(false);
    expect(cache.has("ephemeral")).toBe(false);

    // Delete live vs missing
    expect(cache.delete("k1")).toBe(true);
    expect(cache.delete("k1")).toBe(false);

    const stats = cache.getStats();
    expect(stats.overwrites).toBe(1);
    expect(stats.deletes).toBe(1);
    expect(stats.sets).toBe(5);
  });

  test("serializes and restores snapshots with exact LRU order, stats, and expiry filtering", () => {
    let now = 20_000;
    const cache = new TtlCache<{ count: number }>({
      maxEntries: 3,
      defaultTtlMs: 1_000,
      now: () => now,
    });

    cache.set("first", { count: 1 }, { ttlMs: 100 });
    now = 20_010;
    cache.set("second", { count: 2 }, { ttlMs: 1_000 });
    now = 20_020;
    cache.set("third", { count: 3 }, { ttlMs: 1_000 });
    now = 20_030;
    expect(cache.get("second")).toEqual({ count: 2 });
    expect(cache.get("missing")).toBeUndefined();

    const json = cache.serializeSnapshot();
    const snap = cache.snapshot();
    expect(snap.version).toBe(1);
    expect(snap.entries.map((e) => e.key)).toEqual(["first", "third", "second"]);

    // Restore at a later time after "first" expired (20_100) and with tighter maxEntries=1
    let restoredNow = 20_150;
    const restored = deserializeTtlCache<{ count: number }>(json, {
      now: () => restoredNow,
      maxEntries: 2,
    });

    expect(restored.keys()).toEqual(["third", "second"]);
    expect(restored.getStats().hits).toBe(1);
    expect(restored.getStats().misses).toBe(1);
    expect(restored.getStats().expirations).toBe(1);

    // Restoring with maxEntries=1 drops LRU ("third") and keeps MRU ("second")
    const shrunk = TtlCache.fromSnapshot(snap, {
      now: () => restoredNow,
      maxEntries: 1,
    });
    expect(shrunk.keys()).toEqual(["second"]);
    expect(shrunk.getStats().capacityEvictions).toBe(1);
    expect(shrunk.getStats().expirations).toBe(1);
  });

  test("validates configuration and clears cleanly", () => {
    expect(() => new TtlCache({ maxEntries: 0 })).toThrow(RangeError);
    expect(() => new TtlCache({ maxEntries: -2 })).toThrow(RangeError);
    expect(() => new TtlCache({ maxEntries: 2, defaultTtlMs: -1 })).toThrow(RangeError);

    const cache = new TtlCache<string>({ maxEntries: 2, now: () => 100 });
    expect(() => cache.set("", "bad")).toThrow(TypeError);
    cache.set("a", "1");
    cache.set("b", "2");
    expect(cache.clear()).toBe(2);
    expect(cache.clear()).toBe(0);
    expect(cache.size()).toBe(0);
    cache.resetStats();
    expect(cache.getStats().sets).toBe(0);
  });
});
