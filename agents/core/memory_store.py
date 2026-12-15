"""Deterministic agent memory-note indexing, tag search, and recency-weighted retrieval.

Cross-runtime parity with src/agents/memory-index.ts and src/agents/learnings.ts.
Reads and writes compatible JSON under MOLTUI_HOME/learnings/<agent_id>.json and can
also index operator notes from x-profile.json.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping, Optional, Sequence, Union

from agents.core.config import HOME, load_json, save_json

DEFAULT_HALF_LIFE_HOURS = 168.0  # 7 days
DEFAULT_MIN_RECENCY_WEIGHT = 0.15
VALID_MEMORY_TYPES = frozenset({"style", "tone", "topic", "avoid", "prefer", "correction"})
_SAFE_AGENT_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]*$")

_STOPWORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "by",
        "for",
        "from",
        "in",
        "is",
        "it",
        "of",
        "on",
        "or",
        "that",
        "the",
        "to",
        "with",
    }
)


@dataclass(frozen=True)
class MemoryNote:
    id: str
    timestamp: str
    type: str
    lesson: str
    strength: int = 3
    context: Optional[str] = None
    tags: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "id": self.id,
            "timestamp": self.timestamp,
            "type": self.type,
            "lesson": self.lesson,
            "strength": self.strength,
        }
        if self.context is not None:
            out["context"] = self.context
        if self.tags:
            out["tags"] = list(self.tags)
        return out


@dataclass(frozen=True)
class MemoryIndex:
    notes: tuple[MemoryNote, ...]
    notes_by_id: dict[str, MemoryNote]
    by_tag: dict[str, tuple[str, ...]]
    by_type: dict[str, tuple[str, ...]]
    by_token: dict[str, tuple[str, ...]]
    all_tags: tuple[str, ...]


@dataclass(frozen=True)
class RetrievedMemoryNote:
    note: MemoryNote
    score: float
    relevance_score: float
    lexical_score: float
    tag_score: float
    strength_factor: float
    recency_weight: float
    matched_tokens: tuple[str, ...]
    matched_tags: tuple[str, ...]


def is_valid_agent_id(agent_id: str) -> bool:
    return (
        isinstance(agent_id, str)
        and bool(_SAFE_AGENT_ID_RE.match(agent_id))
        and ".." not in agent_id
    )


def _round6(value: float) -> float:
    return round(value, 6)


def _clamp_strength(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return 3
    return max(1, min(5, int(round(value))))


def normalize_memory_tag(raw: str) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip().lower()
    cleaned = re.sub(r"[\s_]+", "-", cleaned)
    cleaned = re.sub(r"[^a-z0-9._-]", "", cleaned)
    cleaned = re.sub(r"-+", "-", cleaned)
    return cleaned.strip("-")


def normalize_memory_tags(tags: Optional[Sequence[str]]) -> tuple[str, ...]:
    if not tags:
        return ()
    unique = {norm for raw in tags if isinstance(raw, str) and (norm := normalize_memory_tag(raw))}
    return tuple(sorted(unique))


def tokenize_memory_text(text: str) -> tuple[str, ...]:
    if not isinstance(text, str) or not text:
        return ()
    cleaned = re.sub(r"[^a-z0-9]+", " ", text.lower()).strip()
    if not cleaned:
        return ()
    unique = {tok for tok in cleaned.split() if len(tok) >= 2 and tok not in _STOPWORDS}
    return tuple(sorted(unique))


def _extract_note_tokens(note: MemoryNote) -> tuple[str, ...]:
    tag_text = " ".join(note.tags)
    combined = f"{note.lesson} {note.context or ''} {tag_text}"
    return tokenize_memory_text(combined)


def _parse_timestamp_ms(timestamp: str) -> Optional[float]:
    if not isinstance(timestamp, str) or not timestamp.strip():
        return None
    raw = timestamp.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp() * 1000.0


def compute_memory_recency_weight(
    timestamp: str,
    now_ms: float,
    *,
    half_life_hours: float = DEFAULT_HALF_LIFE_HOURS,
    min_weight: float = DEFAULT_MIN_RECENCY_WEIGHT,
) -> float:
    """Exponential half-life recency decay in [min_weight, 1.0]."""
    safe_min = (
        max(0.0, min(1.0, float(min_weight)))
        if isinstance(min_weight, (int, float)) and math.isfinite(min_weight)
        else DEFAULT_MIN_RECENCY_WEIGHT
    )
    safe_half = (
        float(half_life_hours)
        if isinstance(half_life_hours, (int, float))
        and math.isfinite(half_life_hours)
        and half_life_hours > 0
        else DEFAULT_HALF_LIFE_HOURS
    )
    ts_ms = _parse_timestamp_ms(timestamp)
    if ts_ms is None or not math.isfinite(now_ms):
        return _round6(safe_min)
    age_ms = now_ms - ts_ms
    if age_ms <= 0:
        return 1.0
    age_hours = age_ms / (60.0 * 60.0 * 1000.0)
    decayed = math.exp(-math.log(2.0) * (age_hours / safe_half))
    return _round6(max(safe_min, min(1.0, decayed)))


def normalize_memory_note(raw: Any) -> Optional[MemoryNote]:
    if isinstance(raw, MemoryNote):
        return MemoryNote(
            id=raw.id,
            timestamp=raw.timestamp,
            type=raw.type if raw.type in VALID_MEMORY_TYPES else "correction",
            lesson=raw.lesson.strip(),
            strength=_clamp_strength(raw.strength),
            context=raw.context,
            tags=normalize_memory_tags(raw.tags),
        )
    if not isinstance(raw, Mapping):
        return None
    note_id = raw.get("id")
    lesson = raw.get("lesson")
    if not isinstance(note_id, str) or not note_id.strip():
        return None
    if not isinstance(lesson, str) or not lesson.strip():
        return None
    note_type = raw.get("type")
    safe_type = (
        note_type
        if isinstance(note_type, str) and note_type in VALID_MEMORY_TYPES
        else "correction"
    )
    ts = raw.get("timestamp")
    ctx = raw.get("context")
    raw_tags = raw.get("tags")
    tags = normalize_memory_tags(raw_tags) if isinstance(raw_tags, (list, tuple)) else ()
    return MemoryNote(
        id=note_id,
        timestamp=ts if isinstance(ts, str) else "",
        type=safe_type,
        lesson=lesson.strip(),
        strength=_clamp_strength(raw.get("strength", 3)),
        context=ctx if isinstance(ctx, str) else None,
        tags=tags,
    )


def build_memory_index(notes: Sequence[Union[MemoryNote, Mapping[str, Any]]]) -> MemoryIndex:
    normalized: list[MemoryNote] = []
    notes_by_id: dict[str, MemoryNote] = {}
    tag_map: dict[str, set[str]] = {}
    type_map: dict[str, set[str]] = {}
    token_map: dict[str, set[str]] = {}

    parsed_notes = [n for raw in notes if (n := normalize_memory_note(raw)) is not None]
    parsed_notes.sort(key=lambda n: n.id)

    for note in parsed_notes:
        if note.id in notes_by_id:
            continue
        normalized.append(note)
        notes_by_id[note.id] = note

        for tag in note.tags:
            tag_map.setdefault(tag, set()).add(note.id)

        type_map.setdefault(note.type, set()).add(note.id)

        for token in _extract_note_tokens(note):
            token_map.setdefault(token, set()).add(note.id)

    by_tag = {tag: tuple(sorted(ids)) for tag, ids in sorted(tag_map.items())}
    by_type = {tp: tuple(sorted(ids)) for tp, ids in sorted(type_map.items())}
    by_token = {tok: tuple(sorted(ids)) for tok, ids in sorted(token_map.items())}

    return MemoryIndex(
        notes=tuple(normalized),
        notes_by_id=notes_by_id,
        by_tag=by_tag,
        by_type=by_type,
        by_token=by_token,
        all_tags=tuple(by_tag.keys()),
    )


def _ensure_index(
    source: Union[MemoryIndex, Sequence[Union[MemoryNote, Mapping[str, Any]]]],
) -> MemoryIndex:
    return source if isinstance(source, MemoryIndex) else build_memory_index(source)


def _descending_str_key(text: str) -> tuple[int, ...]:
    return tuple(-ord(ch) for ch in text) + (1,)


def search_memory_by_tags(
    source: Union[MemoryIndex, Sequence[Union[MemoryNote, Mapping[str, Any]]]],
    tags: Sequence[str],
    *,
    match_mode: str = "any",
    types: Optional[Sequence[str]] = None,
    limit: Optional[int] = None,
) -> list[MemoryNote]:
    index = _ensure_index(source)
    query_tags = normalize_memory_tags(tags)
    if not query_tags:
        return []

    type_filter = set(types) if types else None
    if match_mode == "all":
        first = index.by_tag.get(query_tags[0])
        if not first:
            return []
        candidate_ids = set(first)
        for tag in query_tags[1:]:
            candidate_ids &= set(index.by_tag.get(tag, ()))
            if not candidate_ids:
                return []
    else:
        candidate_ids = set()
        for tag in query_tags:
            candidate_ids.update(index.by_tag.get(tag, ()))

    results: list[MemoryNote] = []
    for note_id in candidate_ids:
        note = index.notes_by_id.get(note_id)
        if note is None:
            continue
        if type_filter is not None and note.type not in type_filter:
            continue
        results.append(note)

    results.sort(
        key=lambda n: (
            -n.strength,
            _descending_str_key(n.timestamp),
            n.id,
        )
    )
    if limit is not None and limit >= 0:
        return results[:limit]
    return results


def retrieve_memory_notes(
    source: Union[MemoryIndex, Sequence[Union[MemoryNote, Mapping[str, Any]]]],
    *,
    query: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
    tag_match_mode: str = "any",
    types: Optional[Sequence[str]] = None,
    now_ms: Optional[float] = None,
    half_life_hours: float = DEFAULT_HALF_LIFE_HOURS,
    min_recency_weight: float = DEFAULT_MIN_RECENCY_WEIGHT,
    min_score: float = 0.0,
    include_zero_relevance: bool = False,
    limit: Optional[int] = None,
) -> list[RetrievedMemoryNote]:
    index = _ensure_index(source)
    if not index.notes:
        return []

    effective_now = (
        float(now_ms) if now_ms is not None else datetime.now(timezone.utc).timestamp() * 1000.0
    )
    query_raw = (query or "").strip().lower()
    query_tokens = tokenize_memory_text(query_raw)
    query_tags = normalize_memory_tags(tags)
    has_query = len(query_tokens) > 0
    has_tags = len(query_tags) > 0
    type_filter = set(types) if types else None

    scored: list[RetrievedMemoryNote] = []
    for note in index.notes:
        if type_filter is not None and note.type not in type_filter:
            continue

        note_tag_set = set(note.tags)
        matched_tags = tuple(tag for tag in query_tags if tag in note_tag_set)
        if has_tags and tag_match_mode == "all" and len(matched_tags) < len(query_tags):
            continue

        note_token_set = set(_extract_note_tokens(note))
        matched_tokens = tuple(tok for tok in query_tokens if tok in note_token_set)

        lexical_score = 0.0
        if has_query:
            token_coverage = len(matched_tokens) / len(query_tokens)
            haystack = f"{note.lesson} {note.context or ''}".lower()
            phrase_bonus = 0.25 if len(query_raw) >= 3 and query_raw in haystack else 0.0
            lexical_score = _round6(min(1.0, token_coverage + phrase_bonus))

        tag_score = _round6(len(matched_tags) / len(query_tags)) if has_tags else 0.0

        if has_query and has_tags:
            relevance_score = _round6(0.55 * lexical_score + 0.45 * tag_score)
        elif has_query:
            relevance_score = lexical_score
        elif has_tags:
            relevance_score = tag_score
        else:
            relevance_score = 1.0

        if (has_query or has_tags) and relevance_score <= 0.0 and not include_zero_relevance:
            continue

        strength_factor = _round6(_clamp_strength(note.strength) / 5.0)
        recency_weight = compute_memory_recency_weight(
            note.timestamp,
            effective_now,
            half_life_hours=half_life_hours,
            min_weight=min_recency_weight,
        )
        priority_factor = 0.55 * strength_factor + 0.45 * recency_weight
        score = _round6(relevance_score * priority_factor)

        if score < min_score:
            continue

        scored.append(
            RetrievedMemoryNote(
                note=note,
                score=score,
                relevance_score=relevance_score,
                lexical_score=lexical_score,
                tag_score=tag_score,
                strength_factor=strength_factor,
                recency_weight=recency_weight,
                matched_tokens=matched_tokens,
                matched_tags=matched_tags,
            )
        )

    scored.sort(
        key=lambda item: (
            -item.score,
            -item.note.strength,
            _descending_str_key(item.note.timestamp),
            item.note.id,
        )
    )
    if limit is not None and limit >= 0:
        return scored[:limit]
    return scored


def _format_utc_iso(dt: datetime) -> str:
    aware = dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    utc = aware.astimezone(timezone.utc)
    ms = utc.microsecond // 1000
    return utc.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


class MemoryStore:
    """Learning-note store backed by MOLTUI_HOME/learnings/<agent_id>.json."""

    def __init__(
        self,
        state_dir: Optional[Path] = None,
        *,
        clock: Optional[Callable[[], datetime]] = None,
    ):
        self.state_dir = Path(state_dir) if state_dir is not None else HOME
        self._clock = clock or (lambda: datetime.now(timezone.utc))

    @property
    def learnings_dir(self) -> Path:
        return self.state_dir / "learnings"

    def _agent_path(self, agent_id: str) -> Path:
        if not is_valid_agent_id(agent_id):
            raise ValueError(f"Invalid agent ID: {agent_id}")
        return self.learnings_dir / f"{agent_id}.json"

    def load_notes(self, agent_id: str) -> list[MemoryNote]:
        path = self._agent_path(agent_id)
        if not path.exists():
            return []
        raw = load_json(path, [])
        if not isinstance(raw, list):
            return []
        return [n for item in raw if (n := normalize_memory_note(item)) is not None]

    def load_operator_notes_as_memory(self) -> list[MemoryNote]:
        """Convert x-profile.json operator_notes into MemoryNote entries for indexing."""
        profile_path = self.state_dir / "x-profile.json"
        if not profile_path.exists():
            return []
        profile = load_json(profile_path, {})
        if not isinstance(profile, dict):
            return []
        raw_notes = profile.get("operator_notes")
        if not isinstance(raw_notes, list):
            return []
        converted: list[MemoryNote] = []
        for idx, item in enumerate(raw_notes):
            if not isinstance(item, dict):
                continue
            text = item.get("note")
            if not isinstance(text, str) or not text.strip():
                continue
            added_at = item.get("added_at")
            if isinstance(added_at, (int, float)) and math.isfinite(added_at):
                ts = _format_utc_iso(datetime.fromtimestamp(float(added_at), tz=timezone.utc))
            else:
                ts = ""
            raw_tags = item.get("tags")
            tags = normalize_memory_tags(raw_tags) if isinstance(raw_tags, list) else ("operator",)
            converted.append(
                MemoryNote(
                    id=f"op-{idx:04d}",
                    timestamp=ts,
                    type="correction",
                    lesson=text.strip(),
                    strength=_clamp_strength(item.get("strength", 4)),
                    tags=tags or ("operator",),
                )
            )
        return converted

    def add_note(
        self,
        agent_id: str,
        lesson: str,
        *,
        note_type: str = "prefer",
        strength: int = 3,
        context: Optional[str] = None,
        tags: Optional[Sequence[str]] = None,
        note_id: Optional[str] = None,
    ) -> MemoryNote:
        clean_lesson = lesson.strip()
        if not clean_lesson:
            raise ValueError("Memory note lesson must be non-empty")
        safe_type = note_type if note_type in VALID_MEMORY_TYPES else "correction"
        now_dt = self._clock()
        ts = _format_utc_iso(now_dt)
        existing = self.load_notes(agent_id)
        resolved_id = note_id or f"mem-{int(now_dt.timestamp() * 1000)}-{len(existing) + 1}"
        entry = MemoryNote(
            id=resolved_id,
            timestamp=ts,
            type=safe_type,
            lesson=clean_lesson,
            strength=_clamp_strength(strength),
            context=context,
            tags=normalize_memory_tags(tags),
        )
        notes = [*existing, entry]
        if len(notes) > 100:
            notes.sort(
                key=lambda n: (-n.strength, _descending_str_key(n.timestamp), n.id),
            )
            notes = notes[:100]
            if not any(n.id == entry.id for n in notes):
                notes[-1] = entry

        save_json(self._agent_path(agent_id), [n.to_dict() for n in notes])
        return entry

    def remove_note(self, agent_id: str, note_id: str) -> bool:
        notes = self.load_notes(agent_id)
        remaining = [n for n in notes if n.id != note_id]
        if len(remaining) == len(notes):
            return False
        save_json(self._agent_path(agent_id), [n.to_dict() for n in remaining])
        return True

    def build_index(self, agent_id: str) -> MemoryIndex:
        return build_memory_index(self.load_notes(agent_id))

    def search_by_tags(
        self,
        agent_id: str,
        tags: Sequence[str],
        *,
        match_mode: str = "any",
        types: Optional[Sequence[str]] = None,
        limit: Optional[int] = None,
    ) -> list[MemoryNote]:
        return search_memory_by_tags(
            self.load_notes(agent_id),
            tags,
            match_mode=match_mode,
            types=types,
            limit=limit,
        )

    def retrieve(
        self,
        agent_id: str,
        *,
        query: Optional[str] = None,
        tags: Optional[Sequence[str]] = None,
        tag_match_mode: str = "any",
        types: Optional[Sequence[str]] = None,
        now_ms: Optional[float] = None,
        half_life_hours: float = DEFAULT_HALF_LIFE_HOURS,
        min_recency_weight: float = DEFAULT_MIN_RECENCY_WEIGHT,
        min_score: float = 0.0,
        limit: Optional[int] = None,
    ) -> list[RetrievedMemoryNote]:
        effective_now = (
            float(now_ms)
            if now_ms is not None
            else self._clock().astimezone(timezone.utc).timestamp() * 1000.0
        )
        return retrieve_memory_notes(
            self.load_notes(agent_id),
            query=query,
            tags=tags,
            tag_match_mode=tag_match_mode,
            types=types,
            now_ms=effective_now,
            half_life_hours=half_life_hours,
            min_recency_weight=min_recency_weight,
            min_score=min_score,
            limit=limit,
        )

    def build_contextual_prompt(
        self,
        agent_id: str,
        *,
        query: Optional[str] = None,
        tags: Optional[Sequence[str]] = None,
        limit: int = 12,
        now_ms: Optional[float] = None,
    ) -> str:
        retrieved = self.retrieve(
            agent_id,
            query=query,
            tags=tags,
            limit=limit,
            now_ms=now_ms,
        )
        if not retrieved:
            return ""
        label_by_type = {
            "avoid": "DON'T",
            "prefer": "DO",
            "style": "STYLE",
            "tone": "TONE",
            "correction": "LEARNED",
            "topic": "TOPIC",
        }
        lines = []
        for entry in retrieved:
            label = label_by_type.get(entry.note.type, "LEARNED")
            suffix = f" [{', '.join(entry.note.tags)}]" if entry.note.tags else ""
            lines.append(f"- {label}: {entry.note.lesson}{suffix}")
        return "\nRELEVANT MEMORY NOTES:\n" + "\n".join(lines)
