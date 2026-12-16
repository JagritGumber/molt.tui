"""Unit tests for deterministic Python LRU + TTL cache (agents/core/ttl_cache.py)."""

from __future__ import annotations

import json

import pytest

from agents.core.ttl_cache import CacheEvictionEvent, TtlCache, deserialize_ttl_cache


def test_lru_capacity_eviction_and_promotion() -> None:
    now = 1_000
    evicted: list[CacheEvictionEvent[str]] = []
    cache = TtlCache[str](
        max_entries=3,
        now=lambda: now,
        on_evict=evicted.append,
    )

    cache.set("a", "alpha")
    now += 10
    cache.set("b", "beta")
    now += 10
    cache.set("c", "gamma")

    # Promote "a" to MRU so "b" becomes LRU.
    now += 10
    assert cache.get("a") == "alpha"
    assert cache.keys() == ["b", "c", "a"]

    now += 10
    cache.set("d", "delta")

    assert cache.keys() == ["c", "a", "d"]
    assert cache.has("b") is False
    assert evicted == [CacheEvictionEvent(key="b", value="beta", reason="capacity", at_ms=1_040)]

    stats = cache.get_stats()
    assert stats.hits == 1
    assert stats.misses == 0
    assert stats.hit_rate == 1.0
    assert stats.capacity_evictions == 1
    assert stats.evictions == 1
    assert stats.size == 3


def test_exact_ttl_expiry_boundary_and_purge() -> None:
    now = 5_000
    evicted: list[CacheEvictionEvent[int]] = []
    cache = TtlCache[int](
        max_entries=5,
        default_ttl_ms=500,
        now=lambda: now,
        on_evict=evicted.append,
    )

    cache.set("short", 1, ttl_ms=100)
    cache.set("default", 2)
    cache.set("forever", 3, ttl_ms=None)

    now = 5_099
    assert cache.peek("short") == 1
    assert cache.get("short") == 1

    # Exactly at expires_at_ms == 5_100: expired.
    now = 5_100
    assert cache.has("short") is False
    assert cache.peek("short") is None
    assert cache.get("short") is None
    assert evicted == [CacheEvictionEvent(key="short", value=1, reason="expired", at_ms=5_100)]

    now = 5_500
    assert cache.purge_expired() == ["default"]
    assert cache.keys() == ["forever"]
    assert cache.get("forever") == 3

    stats = cache.get_stats()
    assert stats.hits == 2
    assert stats.misses == 1
    assert stats.hit_rate == 0.6667
    assert stats.expirations == 2
    assert stats.capacity_evictions == 0


def test_purges_expired_entries_before_capacity_eviction() -> None:
    now = 10_000
    evicted: list[CacheEvictionEvent[str]] = []
    cache = TtlCache[str](
        max_entries=2,
        now=lambda: now,
        on_evict=evicted.append,
    )

    cache.set("expiring", "v1", ttl_ms=50)
    cache.set("sticky", "v2", ttl_ms=1_000)

    now = 10_050
    cache.set("fresh", "v3", ttl_ms=1_000)

    assert cache.keys() == ["sticky", "fresh"]
    assert evicted == [
        CacheEvictionEvent(key="expiring", value="v1", reason="expired", at_ms=10_050)
    ]
    assert cache.get_stats().capacity_evictions == 0
    assert cache.get_stats().expirations == 1


def test_touch_overwrite_delete_get_or_set_and_zero_ttl() -> None:
    now = 1_000
    cache = TtlCache[str](max_entries=3, default_ttl_ms=200, now=lambda: now)

    cache.set("k1", "v1")
    cache.set("k2", "v2")

    # touch=False does not reorder LRU
    assert cache.get("k1", touch=False) == "v1"
    assert cache.keys() == ["k1", "k2"]

    # touch promotes and extends TTL
    now = 1_150
    assert cache.touch("k1", ttl_ms=300) is True
    assert cache.keys() == ["k2", "k1"]

    # Overwrite live entry preserves created_at_ms
    now = 1_160
    cache.set("k2", "v2-updated")
    assert cache.keys() == ["k1", "k2"]
    k2 = [entry for entry in cache.entries() if entry.key == "k2"][0]
    assert k2.created_at_ms == 1_000
    assert k2.updated_at_ms == 1_160
    assert k2.value == "v2-updated"

    # get_or_set invokes factory only on miss
    calls = 0

    def factory() -> str:
        nonlocal calls
        calls += 1
        return "computed"

    assert cache.get_or_set("k2", factory) == "v2-updated"
    assert calls == 0
    assert cache.get_or_set("k3", factory) == "computed"
    assert calls == 1

    # Zero TTL expires immediately and does not retain entry
    assert cache.set("ephemeral", "gone", ttl_ms=0) is False
    assert cache.has("ephemeral") is False

    assert cache.delete("k1") is True
    assert cache.delete("k1") is False

    stats = cache.get_stats()
    assert stats.overwrites == 1
    assert stats.deletes == 1
    assert stats.sets == 5


def test_snapshot_roundtrip_cross_runtime_schema_and_shrink() -> None:
    now = 20_000
    cache = TtlCache[dict[str, int]](max_entries=3, default_ttl_ms=1_000, now=lambda: now)

    cache.set("first", {"count": 1}, ttl_ms=100)
    now = 20_010
    cache.set("second", {"count": 2}, ttl_ms=1_000)
    now = 20_020
    cache.set("third", {"count": 3}, ttl_ms=1_000)
    now = 20_030
    assert cache.get("second") == {"count": 2}
    assert cache.get("missing") is None

    raw_json = cache.serialize_snapshot()
    parsed = json.loads(raw_json)
    assert parsed["version"] == 1
    assert [e["key"] for e in parsed["entries"]] == ["first", "third", "second"]

    # Restore after "first" expired (20_100)
    restored_now = 20_150
    restored = deserialize_ttl_cache(raw_json, now=lambda: restored_now, max_entries=2)
    assert restored.keys() == ["third", "second"]
    assert restored.get_stats().hits == 1
    assert restored.get_stats().misses == 1
    assert restored.get_stats().expirations == 1

    # Restore with tighter capacity drops LRU ("third") and keeps MRU ("second")
    shrunk = TtlCache.from_snapshot(parsed, now=lambda: restored_now, max_entries=1)
    assert shrunk.keys() == ["second"]
    assert shrunk.get_stats().capacity_evictions == 1
    assert shrunk.get_stats().expirations == 1


def test_validation_and_clear() -> None:
    with pytest.raises(ValueError):
        TtlCache(max_entries=0)
    with pytest.raises(ValueError):
        TtlCache(max_entries=-3)
    with pytest.raises(ValueError):
        TtlCache(max_entries=2, default_ttl_ms=-5)

    cache = TtlCache[str](max_entries=2, now=lambda: 100)
    with pytest.raises(TypeError):
        cache.set("", "bad")

    cache.set("a", "1")
    cache.set("b", "2")
    assert len(cache) == 2
    assert cache.clear() == 2
    assert cache.clear() == 0
    assert cache.size() == 0
    cache.reset_stats()
    assert cache.get_stats().sets == 0
