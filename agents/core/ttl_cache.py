"""Deterministic LRU + TTL cache with injectable clock, telemetry, and snapshot serialization.

Cross-runtime parity with src/utils/ttl-cache.ts.
"""

from __future__ import annotations

import json
import math
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Callable, Generic, Literal, Mapping, Optional, TypeVar

V = TypeVar("V")

CacheEvictionReason = Literal["capacity", "expired", "delete", "clear", "overwrite"]


def _round4(value: float) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return 0.0
    rounded = round(float(value), 4)
    return 0.0 if rounded == 0.0 else rounded


def _validate_max_entries(max_entries: int) -> int:
    if isinstance(max_entries, bool) or not isinstance(max_entries, int) or max_entries < 1:
        raise ValueError(f"max_entries must be a positive integer, got {max_entries!r}")
    return max_entries


def _validate_ttl_ms(ttl_ms: Optional[int | float], label: str) -> Optional[int]:
    if ttl_ms is None:
        return None
    if (
        isinstance(ttl_ms, bool)
        or not isinstance(ttl_ms, (int, float))
        or not math.isfinite(ttl_ms)
        or ttl_ms < 0
    ):
        raise ValueError(f"{label} must be a non-negative finite number or None, got {ttl_ms!r}")
    return math.floor(ttl_ms)


def _normalize_now_ms(value: int | float) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"Clock timestamp must be a finite number, got {value!r}")
    return math.floor(value)


def _default_now_ms() -> int:
    return int(time.time() * 1000)


@dataclass(frozen=True)
class CacheEvictionEvent(Generic[V]):
    key: str
    value: V
    reason: CacheEvictionReason
    at_ms: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "value": self.value,
            "reason": self.reason,
            "atMs": self.at_ms,
        }


@dataclass(frozen=True)
class CacheStats:
    hits: int
    misses: int
    hit_rate: float
    sets: int
    overwrites: int
    deletes: int
    evictions: int
    capacity_evictions: int
    expirations: int
    size: int
    max_entries: int
    default_ttl_ms: Optional[int]

    def to_dict(self) -> dict[str, Any]:
        return {
            "hits": self.hits,
            "misses": self.misses,
            "hitRate": self.hit_rate,
            "sets": self.sets,
            "overwrites": self.overwrites,
            "deletes": self.deletes,
            "evictions": self.evictions,
            "capacityEvictions": self.capacity_evictions,
            "expirations": self.expirations,
            "size": self.size,
            "maxEntries": self.max_entries,
            "defaultTtlMs": self.default_ttl_ms,
        }


@dataclass(frozen=True)
class CacheEntrySnapshot(Generic[V]):
    key: str
    value: V
    created_at_ms: int
    updated_at_ms: int
    last_accessed_at_ms: int
    expires_at_ms: Optional[int]
    hits: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "key": self.key,
            "value": self.value,
            "createdAtMs": self.created_at_ms,
            "updatedAtMs": self.updated_at_ms,
            "lastAccessedAtMs": self.last_accessed_at_ms,
            "expiresAtMs": self.expires_at_ms,
            "hits": self.hits,
        }


@dataclass(frozen=True)
class CacheSnapshot(Generic[V]):
    version: int
    captured_at_ms: int
    max_entries: int
    default_ttl_ms: Optional[int]
    stats: CacheStats
    entries: list[CacheEntrySnapshot[V]]

    def to_dict(self) -> dict[str, Any]:
        return {
            "version": self.version,
            "capturedAtMs": self.captured_at_ms,
            "maxEntries": self.max_entries,
            "defaultTtlMs": self.default_ttl_ms,
            "stats": self.stats.to_dict(),
            "entries": [entry.to_dict() for entry in self.entries],
        }


@dataclass
class _InternalEntry(Generic[V]):
    key: str
    value: V
    created_at_ms: int
    updated_at_ms: int
    last_accessed_at_ms: int
    expires_at_ms: Optional[int]
    hits: int


_UNSET: Any = object()


class TtlCache(Generic[V]):
    """Deterministic LRU + TTL cache matching src/utils/ttl-cache.ts semantics."""

    def __init__(
        self,
        max_entries: int,
        default_ttl_ms: Optional[int | float] = None,
        now: Optional[Callable[[], int | float]] = None,
        on_evict: Optional[Callable[[CacheEvictionEvent[V]], None]] = None,
    ) -> None:
        self._max_entries = _validate_max_entries(max_entries)
        self._default_ttl_ms = _validate_ttl_ms(default_ttl_ms, "default_ttl_ms")
        self._clock: Callable[[], int | float] = now if now is not None else _default_now_ms
        self._on_evict = on_evict
        # OrderedDict keeps LRU at head (beginning) and MRU at tail (end).
        self._store: OrderedDict[str, _InternalEntry[V]] = OrderedDict()

        self._hits = 0
        self._misses = 0
        self._sets = 0
        self._overwrites = 0
        self._deletes = 0
        self._capacity_evictions = 0
        self._expirations = 0

    def _resolve_now(self, override_ms: Optional[int | float] = None) -> int:
        raw = override_ms if override_ms is not None else self._clock()
        return _normalize_now_ms(raw)

    @staticmethod
    def _is_expired(entry: _InternalEntry[V], now_ms: int) -> bool:
        return entry.expires_at_ms is not None and now_ms >= entry.expires_at_ms

    def _emit_evict(self, key: str, value: V, reason: CacheEvictionReason, at_ms: int) -> None:
        if self._on_evict is not None:
            self._on_evict(CacheEvictionEvent(key=key, value=value, reason=reason, at_ms=at_ms))

    def _resolve_ttl(self, override_ttl_ms: Any) -> Optional[int]:
        if override_ttl_ms is _UNSET:
            return self._default_ttl_ms
        return _validate_ttl_ms(override_ttl_ms, "ttl_ms")

    def _expire_one(self, key: str, entry: _InternalEntry[V], now_ms: int) -> None:
        self._store.pop(key, None)
        self._expirations += 1
        self._emit_evict(key, entry.value, "expired", now_ms)

    @staticmethod
    def _to_entry_snapshot(entry: _InternalEntry[V]) -> CacheEntrySnapshot[V]:
        return CacheEntrySnapshot(
            key=entry.key,
            value=entry.value,
            created_at_ms=entry.created_at_ms,
            updated_at_ms=entry.updated_at_ms,
            last_accessed_at_ms=entry.last_accessed_at_ms,
            expires_at_ms=entry.expires_at_ms,
            hits=entry.hits,
        )

    def set(
        self,
        key: str,
        value: V,
        *,
        ttl_ms: Any = _UNSET,
        now_ms: Optional[int | float] = None,
    ) -> bool:
        """Insert or update a key at MRU position.

        Returns True if stored as live, or False when effective ttl_ms is 0.
        """
        if not isinstance(key, str) or len(key) == 0:
            raise TypeError("Cache key must be a non-empty string")

        ref_now = self._resolve_now(now_ms)
        effective_ttl = self._resolve_ttl(ttl_ms)
        existing = self._store.get(key)

        if effective_ttl is not None and effective_ttl <= 0:
            self._sets += 1
            if existing is not None:
                if self._is_expired(existing, ref_now):
                    self._expire_one(key, existing, ref_now)
                else:
                    self._store.pop(key, None)
                    self._overwrites += 1
                    self._emit_evict(key, existing.value, "overwrite", ref_now)
            self._expirations += 1
            self._emit_evict(key, value, "expired", ref_now)
            return False

        expires_at_ms = ref_now + effective_ttl if effective_ttl is not None else None
        self._sets += 1

        if existing is not None:
            self._store.pop(key, None)
            if self._is_expired(existing, ref_now):
                self._expirations += 1
                self._emit_evict(key, existing.value, "expired", ref_now)
                self._store[key] = _InternalEntry(
                    key=key,
                    value=value,
                    created_at_ms=ref_now,
                    updated_at_ms=ref_now,
                    last_accessed_at_ms=ref_now,
                    expires_at_ms=expires_at_ms,
                    hits=0,
                )
            else:
                self._overwrites += 1
                self._emit_evict(key, existing.value, "overwrite", ref_now)
                self._store[key] = _InternalEntry(
                    key=key,
                    value=value,
                    created_at_ms=existing.created_at_ms,
                    updated_at_ms=ref_now,
                    last_accessed_at_ms=ref_now,
                    expires_at_ms=expires_at_ms,
                    hits=existing.hits,
                )
            return True

        # Sweep already-expired entries before evicting live LRU entries for capacity.
        if len(self._store) >= self._max_entries:
            self.purge_expired(now_ms=ref_now)

        while len(self._store) >= self._max_entries:
            oldest_key, oldest_entry = self._store.popitem(last=False)
            self._capacity_evictions += 1
            self._emit_evict(oldest_key, oldest_entry.value, "capacity", ref_now)

        self._store[key] = _InternalEntry(
            key=key,
            value=value,
            created_at_ms=ref_now,
            updated_at_ms=ref_now,
            last_accessed_at_ms=ref_now,
            expires_at_ms=expires_at_ms,
            hits=0,
        )
        return True

    def get(
        self,
        key: str,
        default: Any = None,
        *,
        now_ms: Optional[int | float] = None,
        touch: bool = True,
    ) -> Any:
        """Read a key, recording hit/miss telemetry and promoting to MRU unless touch=False."""
        ref_now = self._resolve_now(now_ms)
        entry = self._store.get(key)
        if entry is None:
            self._misses += 1
            return default

        if self._is_expired(entry, ref_now):
            self._expire_one(key, entry, ref_now)
            self._misses += 1
            return default

        self._hits += 1
        entry.hits += 1
        entry.last_accessed_at_ms = ref_now

        if touch:
            self._store.move_to_end(key, last=True)

        return entry.value

    def peek(
        self,
        key: str,
        default: Any = None,
        *,
        now_ms: Optional[int | float] = None,
    ) -> Any:
        """Read a live value without mutating LRU order, stats, or expiring entries."""
        ref_now = self._resolve_now(now_ms)
        entry = self._store.get(key)
        if entry is None or self._is_expired(entry, ref_now):
            return default
        return entry.value

    def has(self, key: str, *, now_ms: Optional[int | float] = None) -> bool:
        """Check live presence without mutating LRU order or hit/miss stats."""
        ref_now = self._resolve_now(now_ms)
        entry = self._store.get(key)
        return entry is not None and not self._is_expired(entry, ref_now)

    def touch(
        self,
        key: str,
        *,
        ttl_ms: Any = _UNSET,
        now_ms: Optional[int | float] = None,
    ) -> bool:
        """Refresh recency (and optionally TTL) of a live entry without counting a hit."""
        ref_now = self._resolve_now(now_ms)
        entry = self._store.get(key)
        if entry is None:
            return False
        if self._is_expired(entry, ref_now):
            self._expire_one(key, entry, ref_now)
            return False

        if ttl_ms is not _UNSET:
            next_ttl = _validate_ttl_ms(ttl_ms, "ttl_ms")
            if next_ttl is not None and next_ttl <= 0:
                self._expire_one(key, entry, ref_now)
                return False
            entry.expires_at_ms = ref_now + next_ttl if next_ttl is not None else None

        entry.last_accessed_at_ms = ref_now
        self._store.move_to_end(key, last=True)
        return True

    def get_or_set(
        self,
        key: str,
        factory: Callable[[], V],
        *,
        ttl_ms: Any = _UNSET,
        now_ms: Optional[int | float] = None,
    ) -> V:
        """Return cached value on hit, or compute and store via factory on miss."""
        ref_now = self._resolve_now(now_ms)
        entry = self._store.get(key)
        if entry is not None and not self._is_expired(entry, ref_now):
            self._hits += 1
            entry.hits += 1
            entry.last_accessed_at_ms = ref_now
            self._store.move_to_end(key, last=True)
            return entry.value

        if entry is not None:
            self._expire_one(key, entry, ref_now)
        self._misses += 1
        computed = factory()
        self.set(key, computed, ttl_ms=ttl_ms, now_ms=ref_now)
        return computed

    def delete(self, key: str, *, now_ms: Optional[int | float] = None) -> bool:
        """Delete a key. Returns True if a live entry was removed."""
        ref_now = self._resolve_now(now_ms)
        entry = self._store.get(key)
        if entry is None:
            return False
        if self._is_expired(entry, ref_now):
            self._expire_one(key, entry, ref_now)
            return False
        self._store.pop(key, None)
        self._deletes += 1
        self._emit_evict(key, entry.value, "delete", ref_now)
        return True

    def purge_expired(self, *, now_ms: Optional[int | float] = None) -> list[str]:
        """Evict all expired entries in deterministic LRU-to-MRU order."""
        ref_now = self._resolve_now(now_ms)
        expired_keys = [k for k, entry in self._store.items() if self._is_expired(entry, ref_now)]
        for key in expired_keys:
            entry = self._store.get(key)
            if entry is not None:
                self._expire_one(key, entry, ref_now)
        return expired_keys

    def clear(self, *, now_ms: Optional[int | float] = None) -> int:
        """Remove all entries in LRU-to-MRU order. Returns cleared count."""
        ref_now = self._resolve_now(now_ms)
        count = len(self._store)
        if count == 0:
            return 0
        items = list(self._store.items())
        self._store.clear()
        for key, entry in items:
            self._emit_evict(key, entry.value, "clear", ref_now)
        return count

    def size(self, *, now_ms: Optional[int | float] = None) -> int:
        """Count live entries at now_ms without mutating store state."""
        ref_now = self._resolve_now(now_ms)
        return sum(1 for entry in self._store.values() if not self._is_expired(entry, ref_now))

    def __len__(self) -> int:
        return self.size()

    def keys(self, *, now_ms: Optional[int | float] = None) -> list[str]:
        """Return live keys in LRU-to-MRU order without mutating store state."""
        ref_now = self._resolve_now(now_ms)
        return [k for k, entry in self._store.items() if not self._is_expired(entry, ref_now)]

    def entries(self, *, now_ms: Optional[int | float] = None) -> list[CacheEntrySnapshot[V]]:
        """Return live entry snapshots in LRU-to-MRU order without mutating store state."""
        ref_now = self._resolve_now(now_ms)
        return [
            self._to_entry_snapshot(entry)
            for entry in self._store.values()
            if not self._is_expired(entry, ref_now)
        ]

    def get_stats(self, *, now_ms: Optional[int | float] = None) -> CacheStats:
        total_lookups = self._hits + self._misses
        hit_rate = _round4(self._hits / total_lookups) if total_lookups > 0 else 0.0
        return CacheStats(
            hits=self._hits,
            misses=self._misses,
            hit_rate=hit_rate,
            sets=self._sets,
            overwrites=self._overwrites,
            deletes=self._deletes,
            evictions=self._capacity_evictions + self._expirations,
            capacity_evictions=self._capacity_evictions,
            expirations=self._expirations,
            size=self.size(now_ms=now_ms),
            max_entries=self._max_entries,
            default_ttl_ms=self._default_ttl_ms,
        )

    def reset_stats(self) -> None:
        self._hits = 0
        self._misses = 0
        self._sets = 0
        self._overwrites = 0
        self._deletes = 0
        self._capacity_evictions = 0
        self._expirations = 0

    def snapshot(
        self,
        *,
        now_ms: Optional[int | float] = None,
        include_expired: bool = False,
    ) -> CacheSnapshot[V]:
        """Capture a deterministic snapshot preserving LRU-to-MRU order."""
        ref_now = self._resolve_now(now_ms)
        entries = [
            self._to_entry_snapshot(entry)
            for entry in self._store.values()
            if include_expired or not self._is_expired(entry, ref_now)
        ]
        return CacheSnapshot(
            version=1,
            captured_at_ms=ref_now,
            max_entries=self._max_entries,
            default_ttl_ms=self._default_ttl_ms,
            stats=self.get_stats(now_ms=ref_now),
            entries=entries,
        )

    def serialize_snapshot(
        self,
        *,
        now_ms: Optional[int | float] = None,
        include_expired: bool = False,
    ) -> str:
        return json.dumps(
            self.snapshot(now_ms=now_ms, include_expired=include_expired).to_dict(),
            separators=(",", ":"),
        )

    @classmethod
    def from_snapshot(
        cls,
        snapshot: CacheSnapshot[V] | Mapping[str, Any],
        *,
        now: Optional[Callable[[], int | float]] = None,
        now_ms: Optional[int | float] = None,
        max_entries: Optional[int] = None,
        default_ttl_ms: Any = _UNSET,
        restore_stats: bool = True,
        on_evict: Optional[Callable[[CacheEvictionEvent[V]], None]] = None,
    ) -> "TtlCache[V]":
        raw: Mapping[str, Any]
        if isinstance(snapshot, CacheSnapshot):
            raw = snapshot.to_dict()
        elif isinstance(snapshot, Mapping):
            raw = snapshot
        else:
            raise ValueError("Unsupported or invalid cache snapshot (expected version 1)")

        if raw.get("version") != 1:
            raise ValueError("Unsupported or invalid cache snapshot (expected version 1)")

        raw_entries = raw.get("entries")
        if not isinstance(raw_entries, list):
            raise ValueError("Invalid cache snapshot: entries must be a list")

        snap_max = raw.get("maxEntries", raw.get("max_entries"))
        snap_default_ttl = raw.get("defaultTtlMs", raw.get("default_ttl_ms"))
        resolved_max = _validate_max_entries(
            max_entries if max_entries is not None else snap_max  # type: ignore[arg-type]
        )
        resolved_default_ttl = (
            _validate_ttl_ms(default_ttl_ms, "default_ttl_ms")
            if default_ttl_ms is not _UNSET
            else _validate_ttl_ms(snap_default_ttl, "default_ttl_ms")
        )

        cache: TtlCache[V] = cls(
            max_entries=resolved_max,
            default_ttl_ms=resolved_default_ttl,
            now=now,
            on_evict=on_evict,
        )

        restore_now = cache._resolve_now(now_ms)
        raw_stats = raw.get("stats")
        if restore_stats and isinstance(raw_stats, Mapping):
            cache._hits = max(0, int(raw_stats.get("hits", 0) or 0))
            cache._misses = max(0, int(raw_stats.get("misses", 0) or 0))
            cache._sets = max(0, int(raw_stats.get("sets", 0) or 0))
            cache._overwrites = max(0, int(raw_stats.get("overwrites", 0) or 0))
            cache._deletes = max(0, int(raw_stats.get("deletes", 0) or 0))
            cache._capacity_evictions = max(
                0,
                int(
                    raw_stats.get("capacityEvictions", raw_stats.get("capacity_evictions", 0)) or 0
                ),
            )
            cache._expirations = max(0, int(raw_stats.get("expirations", 0) or 0))

        live_entries: list[_InternalEntry[V]] = []
        for item in raw_entries:
            if not isinstance(item, Mapping):
                raise ValueError("Invalid cache snapshot entry: expected mapping")
            key = item.get("key")
            if not isinstance(key, str) or len(key) == 0:
                raise ValueError("Invalid cache snapshot entry: key must be a non-empty string")
            exp_raw = item.get("expiresAtMs", item.get("expires_at_ms"))
            expires_at_ms = None if exp_raw is None else _normalize_now_ms(exp_raw)
            entry: _InternalEntry[V] = _InternalEntry(
                key=key,
                value=item.get("value"),  # type: ignore[arg-type]
                created_at_ms=_normalize_now_ms(
                    item.get("createdAtMs", item.get("created_at_ms", 0))
                ),
                updated_at_ms=_normalize_now_ms(
                    item.get("updatedAtMs", item.get("updated_at_ms", 0))
                ),
                last_accessed_at_ms=_normalize_now_ms(
                    item.get("lastAccessedAtMs", item.get("last_accessed_at_ms", 0))
                ),
                expires_at_ms=expires_at_ms,
                hits=max(0, int(item.get("hits", 0) or 0)),
            )
            if cache._is_expired(entry, restore_now):
                cache._expirations += 1
                cache._emit_evict(entry.key, entry.value, "expired", restore_now)
                continue
            live_entries.append(entry)

        overflow = max(0, len(live_entries) - resolved_max)
        for dropped in live_entries[:overflow]:
            cache._capacity_evictions += 1
            cache._emit_evict(dropped.key, dropped.value, "capacity", restore_now)

        for entry in live_entries[overflow:]:
            cache._store.pop(entry.key, None)
            cache._store[entry.key] = entry

        return cache


def deserialize_ttl_cache(
    raw_json: str,
    *,
    now: Optional[Callable[[], int | float]] = None,
    now_ms: Optional[int | float] = None,
    max_entries: Optional[int] = None,
    default_ttl_ms: Any = _UNSET,
    restore_stats: bool = True,
    on_evict: Optional[Callable[[CacheEvictionEvent[Any]], None]] = None,
) -> TtlCache[Any]:
    parsed = json.loads(raw_json)
    return TtlCache.from_snapshot(
        parsed,
        now=now,
        now_ms=now_ms,
        max_entries=max_entries,
        default_ttl_ms=default_ttl_ms,
        restore_stats=restore_stats,
        on_evict=on_evict,
    )
