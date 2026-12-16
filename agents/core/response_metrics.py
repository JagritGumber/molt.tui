"""Offline cohort-retention and reply-response-time analyzer.

Computes deterministic median/p90 reply latency statistics and 7-day/30-day
peer retention cohorts over local interaction logs with zero network or LLM calls.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal, Mapping, Optional, Sequence, Union

Direction = Literal["inbound", "outbound"]
CohortGranularity = Literal["day", "week"]
RetentionMode = Literal["within_window", "on_or_after"]
LatencyDirection = Literal["self_to_peer", "peer_to_self"]

DEFAULT_REPLY_KINDS: tuple[str, ...] = ("reply", "mention", "quote", "dm")
DEFAULT_MAX_REPLY_WINDOW_SECONDS = 7 * 24 * 3600.0
DEFAULT_MIN_RETURN_GAP_HOURS = 24.0


def _round4(value: float) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return 0.0
    rounded = round(float(value), 4)
    return 0.0 if rounded == 0.0 else rounded


def normalize_peer_handle(raw: str) -> str:
    cleaned = raw.strip().lower()
    while cleaned.startswith("@"):
        cleaned = cleaned[1:]
    return cleaned.strip()


def _parse_utc_dt(value: Optional[Union[str, datetime]]) -> Optional[datetime]:
    if value is None:
        return None
    if isinstance(value, datetime):
        return (
            value.replace(tzinfo=timezone.utc)
            if value.tzinfo is None
            else value.astimezone(timezone.utc)
        )
    raw = str(value).strip()
    if not raw:
        return None
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def _format_utc_iso(dt: datetime) -> str:
    utc = dt.astimezone(timezone.utc)
    return utc.isoformat().replace("+00:00", "Z")


def _format_cohort_bucket(dt: datetime, granularity: CohortGranularity) -> str:
    utc = dt.astimezone(timezone.utc)
    if granularity == "day":
        return utc.strftime("%Y-%m-%d")
    iso_year, iso_week, _ = utc.isocalendar()
    return f"{iso_year:04d}-W{iso_week:02d}"


def compute_percentile(values: Sequence[float], percentile: float) -> Optional[float]:
    """Deterministic inclusive linear-interpolation percentile (0 <= p <= 100)."""
    clean = sorted(
        float(v)
        for v in values
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v))
    )
    if not clean:
        return None
    p = max(0.0, min(100.0, float(percentile)))
    if len(clean) == 1:
        return _round4(clean[0])
    pos = (len(clean) - 1) * (p / 100.0)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return _round4(clean[lo])
    weight = pos - lo
    return _round4(clean[lo] * (1.0 - weight) + clean[hi] * weight)


@dataclass(frozen=True)
class InteractionLogEvent:
    peer: str
    direction: Direction
    kind: str
    ts: str
    event_id: Optional[str] = None
    thread_id: Optional[str] = None
    in_reply_to: Optional[str] = None
    platform: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "peer": self.peer,
            "direction": self.direction,
            "kind": self.kind,
            "ts": self.ts,
            "eventId": self.event_id,
            "threadId": self.thread_id,
            "inReplyTo": self.in_reply_to,
            "platform": self.platform,
        }


@dataclass(frozen=True)
class InteractionLogLoadResult:
    file_path: str
    exists: bool
    events: list[InteractionLogEvent]
    corrupt_lines: list[int]
    total_lines: int


@dataclass(frozen=True)
class ReplyLatencyPair:
    peer: str
    direction: LatencyDirection
    prompt_ts: str
    reply_ts: str
    latency_seconds: float
    thread_id: Optional[str] = None
    prompt_event_id: Optional[str] = None
    reply_event_id: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "peer": self.peer,
            "direction": self.direction,
            "promptTs": self.prompt_ts,
            "replyTs": self.reply_ts,
            "latencySeconds": self.latency_seconds,
            "threadId": self.thread_id,
            "promptEventId": self.prompt_event_id,
            "replyEventId": self.reply_event_id,
        }


@dataclass(frozen=True)
class LatencyStats:
    count: int
    min_seconds: Optional[float]
    median_seconds: Optional[float]
    p75_seconds: Optional[float]
    p90_seconds: Optional[float]
    mean_seconds: Optional[float]
    max_seconds: Optional[float]
    sla_within_1h_rate: float
    sla_within_24h_rate: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "count": self.count,
            "minSeconds": self.min_seconds,
            "medianSeconds": self.median_seconds,
            "p75Seconds": self.p75_seconds,
            "p90Seconds": self.p90_seconds,
            "meanSeconds": self.mean_seconds,
            "maxSeconds": self.max_seconds,
            "slaWithin1hRate": self.sla_within_1h_rate,
            "slaWithin24hRate": self.sla_within_24h_rate,
        }


@dataclass(frozen=True)
class PeerResponseSummary:
    peer: str
    first_seen_at: str
    last_seen_at: str
    cohort: str
    total_interactions: int
    inbound_count: int
    outbound_count: int
    active_days: int
    eligible_7d: bool
    retained_7d: bool
    eligible_30d: bool
    retained_30d: bool
    self_reply_count: int
    self_reply_median_seconds: Optional[float]
    self_reply_p90_seconds: Optional[float]
    peer_reply_count: int
    peer_reply_median_seconds: Optional[float]
    peer_reply_p90_seconds: Optional[float]

    def to_dict(self) -> dict[str, Any]:
        return {
            "peer": self.peer,
            "firstSeenAt": self.first_seen_at,
            "lastSeenAt": self.last_seen_at,
            "cohort": self.cohort,
            "totalInteractions": self.total_interactions,
            "inboundCount": self.inbound_count,
            "outboundCount": self.outbound_count,
            "activeDays": self.active_days,
            "eligible7d": self.eligible_7d,
            "retained7d": self.retained_7d,
            "eligible30d": self.eligible_30d,
            "retained30d": self.retained_30d,
            "selfReplyCount": self.self_reply_count,
            "selfReplyMedianSeconds": self.self_reply_median_seconds,
            "selfReplyP90Seconds": self.self_reply_p90_seconds,
            "peerReplyCount": self.peer_reply_count,
            "peerReplyMedianSeconds": self.peer_reply_median_seconds,
            "peerReplyP90Seconds": self.peer_reply_p90_seconds,
        }


@dataclass(frozen=True)
class RetentionCohortBucket:
    cohort: str
    cohort_size: int
    eligible_7d: int
    retained_7d: int
    retention_7d_rate: Optional[float]
    eligible_30d: int
    retained_30d: int
    retention_30d_rate: Optional[float]

    def to_dict(self) -> dict[str, Any]:
        return {
            "cohort": self.cohort,
            "cohortSize": self.cohort_size,
            "eligible7d": self.eligible_7d,
            "retained7d": self.retained_7d,
            "retention7dRate": self.retention_7d_rate,
            "eligible30d": self.eligible_30d,
            "retained30d": self.retained_30d,
            "retention30dRate": self.retention_30d_rate,
        }


@dataclass(frozen=True)
class RetentionWindowSummary:
    window_days: int
    eligible_peers: int
    retained_peers: int
    retention_rate: Optional[float]

    def to_dict(self) -> dict[str, Any]:
        return {
            "windowDays": self.window_days,
            "eligiblePeers": self.eligible_peers,
            "retainedPeers": self.retained_peers,
            "retentionRate": self.retention_rate,
        }


@dataclass(frozen=True)
class ResponseMetricsReport:
    as_of: Optional[str]
    cohort_granularity: CohortGranularity
    retention_mode: RetentionMode
    total_events: int
    skipped_events: int
    unique_peers: int
    self_reply_latency: LatencyStats
    peer_reply_latency: LatencyStats
    combined_reply_latency: LatencyStats
    retention_7d: RetentionWindowSummary
    retention_30d: RetentionWindowSummary
    cohorts: list[RetentionCohortBucket] = field(default_factory=list)
    peers: list[PeerResponseSummary] = field(default_factory=list)
    latency_pairs: list[ReplyLatencyPair] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "asOf": self.as_of,
            "cohortGranularity": self.cohort_granularity,
            "retentionMode": self.retention_mode,
            "totalEvents": self.total_events,
            "skippedEvents": self.skipped_events,
            "uniquePeers": self.unique_peers,
            "selfReplyLatency": self.self_reply_latency.to_dict(),
            "peerReplyLatency": self.peer_reply_latency.to_dict(),
            "combinedReplyLatency": self.combined_reply_latency.to_dict(),
            "retention7d": self.retention_7d.to_dict(),
            "retention30d": self.retention_30d.to_dict(),
            "cohorts": [c.to_dict() for c in self.cohorts],
            "peers": [p.to_dict() for p in self.peers],
            "latencyPairs": [pair.to_dict() for pair in self.latency_pairs],
        }


def compute_latency_stats(latencies: Sequence[float]) -> LatencyStats:
    clean = sorted(
        float(v)
        for v in latencies
        if isinstance(v, (int, float))
        and not isinstance(v, bool)
        and math.isfinite(float(v))
        and float(v) >= 0.0
    )
    if not clean:
        return LatencyStats(
            count=0,
            min_seconds=None,
            median_seconds=None,
            p75_seconds=None,
            p90_seconds=None,
            mean_seconds=None,
            max_seconds=None,
            sla_within_1h_rate=0.0,
            sla_within_24h_rate=0.0,
        )
    count = len(clean)
    within_1h = sum(1 for v in clean if v <= 3600.0)
    within_24h = sum(1 for v in clean if v <= 86400.0)
    return LatencyStats(
        count=count,
        min_seconds=_round4(clean[0]),
        median_seconds=compute_percentile(clean, 50.0),
        p75_seconds=compute_percentile(clean, 75.0),
        p90_seconds=compute_percentile(clean, 90.0),
        mean_seconds=_round4(sum(clean) / count),
        max_seconds=_round4(clean[-1]),
        sla_within_1h_rate=_round4(within_1h / count),
        sla_within_24h_rate=_round4(within_24h / count),
    )


def _coerce_event(
    raw: Union[InteractionLogEvent, Mapping[str, Any]],
) -> Optional[tuple[InteractionLogEvent, datetime]]:
    if isinstance(raw, InteractionLogEvent):
        peer = normalize_peer_handle(raw.peer)
        dt = _parse_utc_dt(raw.ts)
        if not peer or dt is None or raw.direction not in ("inbound", "outbound"):
            return None
        normalized = InteractionLogEvent(
            peer=peer,
            direction=raw.direction,
            kind=raw.kind.strip().lower() or "reply",
            ts=_format_utc_iso(dt),
            event_id=raw.event_id.strip()
            if isinstance(raw.event_id, str) and raw.event_id.strip()
            else None,
            thread_id=raw.thread_id.strip()
            if isinstance(raw.thread_id, str) and raw.thread_id.strip()
            else None,
            in_reply_to=raw.in_reply_to.strip()
            if isinstance(raw.in_reply_to, str) and raw.in_reply_to.strip()
            else None,
            platform=raw.platform.strip().lower()
            if isinstance(raw.platform, str) and raw.platform.strip()
            else None,
        )
        return normalized, dt

    if not isinstance(raw, Mapping):
        return None

    raw_peer = raw.get("peer") or raw.get("handle") or raw.get("actor") or raw.get("author")
    if not isinstance(raw_peer, str):
        return None
    peer = normalize_peer_handle(raw_peer)
    if not peer:
        return None

    raw_dir = raw.get("direction")
    if not isinstance(raw_dir, str):
        return None
    direction = raw_dir.strip().lower()
    if direction not in ("inbound", "outbound"):
        return None

    raw_ts = raw.get("ts") or raw.get("timestamp") or raw.get("created_at") or raw.get("createdAt")
    dt = _parse_utc_dt(raw_ts)
    if dt is None:
        return None

    raw_kind = raw.get("kind") or raw.get("type") or "reply"
    kind = str(raw_kind).strip().lower() or "reply"

    def opt_str(*keys: str) -> Optional[str]:
        for k in keys:
            val = raw.get(k)
            if isinstance(val, str) and val.strip():
                return val.strip()
        return None

    platform = opt_str("platform")
    event = InteractionLogEvent(
        peer=peer,
        direction=direction,  # type: ignore[arg-type]
        kind=kind,
        ts=_format_utc_iso(dt),
        event_id=opt_str("event_id", "eventId", "id"),
        thread_id=opt_str("thread_id", "threadId"),
        in_reply_to=opt_str("in_reply_to", "inReplyTo", "parent_id", "parentId"),
        platform=platform.lower() if platform else None,
    )
    return event, dt


def load_interaction_events_jsonl(file_path: Union[str, Path]) -> InteractionLogLoadResult:
    path = Path(file_path)
    if not path.exists():
        return InteractionLogLoadResult(
            file_path=str(path),
            exists=False,
            events=[],
            corrupt_lines=[],
            total_lines=0,
        )

    events: list[InteractionLogEvent] = []
    corrupt_lines: list[int] = []
    total_lines = 0
    for idx, raw_line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw_line.strip()
        if not line:
            continue
        total_lines += 1
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            corrupt_lines.append(idx)
            continue
        coerced = _coerce_event(parsed)
        if coerced is None:
            corrupt_lines.append(idx)
            continue
        events.append(coerced[0])

    return InteractionLogLoadResult(
        file_path=str(path),
        exists=True,
        events=events,
        corrupt_lines=corrupt_lines,
        total_lines=total_lines,
    )


def _extract_reply_latency_pairs(
    parsed_events: Sequence[tuple[InteractionLogEvent, datetime]],
    *,
    reply_kinds: frozenset[str],
    max_reply_window_seconds: float,
) -> list[ReplyLatencyPair]:
    eligible = [
        (idx, ev, dt) for idx, (ev, dt) in enumerate(parsed_events) if ev.kind in reply_kinds
    ]
    if not eligible:
        return []

    by_event_id: dict[str, tuple[int, InteractionLogEvent, datetime]] = {}
    for entry in eligible:
        if entry[1].event_id:
            by_event_id[entry[1].event_id] = entry

    pairs: list[ReplyLatencyPair] = []
    consumed_prompt_indices: set[int] = set()
    consumed_reply_indices: set[int] = set()

    # Pass 1: explicit in_reply_to links take precedence
    for idx, ev, dt in eligible:
        if not ev.in_reply_to:
            continue
        parent = by_event_id.get(ev.in_reply_to)
        if parent is None:
            continue
        p_idx, p_ev, p_dt = parent
        if p_ev.peer != ev.peer or p_ev.direction == ev.direction:
            continue
        delta = (dt - p_dt).total_seconds()
        if delta < 0.0 or delta > max_reply_window_seconds:
            continue
        pair_dir: LatencyDirection = (
            "self_to_peer" if p_ev.direction == "inbound" else "peer_to_self"
        )
        pairs.append(
            ReplyLatencyPair(
                peer=ev.peer,
                direction=pair_dir,
                prompt_ts=p_ev.ts,
                reply_ts=ev.ts,
                latency_seconds=_round4(delta),
                thread_id=ev.thread_id or p_ev.thread_id,
                prompt_event_id=p_ev.event_id,
                reply_event_id=ev.event_id,
            )
        )
        consumed_prompt_indices.add(p_idx)
        consumed_reply_indices.add(idx)

    # Pass 2: chronological opposite-direction pairing within (peer, thread_id or "")
    buckets: dict[tuple[str, str], list[tuple[int, InteractionLogEvent, datetime]]] = {}
    for entry in eligible:
        idx, ev, _dt = entry
        key = (ev.peer, ev.thread_id or "")
        buckets.setdefault(key, []).append(entry)

    for key in sorted(buckets.keys()):
        stream = buckets[key]
        pending_inbound: Optional[tuple[int, InteractionLogEvent, datetime]] = None
        pending_outbound: Optional[tuple[int, InteractionLogEvent, datetime]] = None

        for idx, ev, dt in stream:
            if ev.direction == "inbound":
                if pending_outbound is not None and idx not in consumed_reply_indices:
                    p_idx, p_ev, p_dt = pending_outbound
                    delta = (dt - p_dt).total_seconds()
                    if 0.0 <= delta <= max_reply_window_seconds:
                        pairs.append(
                            ReplyLatencyPair(
                                peer=ev.peer,
                                direction="peer_to_self",
                                prompt_ts=p_ev.ts,
                                reply_ts=ev.ts,
                                latency_seconds=_round4(delta),
                                thread_id=ev.thread_id or p_ev.thread_id,
                                prompt_event_id=p_ev.event_id,
                                reply_event_id=ev.event_id,
                            )
                        )
                        consumed_prompt_indices.add(p_idx)
                        consumed_reply_indices.add(idx)
                    pending_outbound = None
                if idx not in consumed_prompt_indices and pending_inbound is None:
                    pending_inbound = (idx, ev, dt)
            else:
                if pending_inbound is not None and idx not in consumed_reply_indices:
                    p_idx, p_ev, p_dt = pending_inbound
                    delta = (dt - p_dt).total_seconds()
                    if 0.0 <= delta <= max_reply_window_seconds:
                        pairs.append(
                            ReplyLatencyPair(
                                peer=ev.peer,
                                direction="self_to_peer",
                                prompt_ts=p_ev.ts,
                                reply_ts=ev.ts,
                                latency_seconds=_round4(delta),
                                thread_id=ev.thread_id or p_ev.thread_id,
                                prompt_event_id=p_ev.event_id,
                                reply_event_id=ev.event_id,
                            )
                        )
                        consumed_prompt_indices.add(p_idx)
                        consumed_reply_indices.add(idx)
                    pending_inbound = None
                if idx not in consumed_prompt_indices and pending_outbound is None:
                    pending_outbound = (idx, ev, dt)

    pairs.sort(key=lambda p: (p.reply_ts, p.prompt_ts, p.peer, p.direction))
    return pairs


def _is_peer_retained(
    first_seen: datetime,
    timestamps: Sequence[datetime],
    window_days: int,
    *,
    retention_mode: RetentionMode,
    min_return_gap: timedelta,
) -> bool:
    window_end = first_seen + timedelta(days=window_days)
    if retention_mode == "on_or_after":
        return any(ts >= window_end for ts in timestamps)
    min_return_ts = first_seen + min_return_gap
    return any(min_return_ts <= ts <= window_end for ts in timestamps)


def analyze_response_metrics(
    events: Sequence[Union[InteractionLogEvent, Mapping[str, Any]]],
    *,
    self_handle: Optional[str] = None,
    as_of: Optional[Union[str, datetime]] = None,
    cohort_granularity: CohortGranularity = "week",
    retention_mode: RetentionMode = "within_window",
    min_return_gap_hours: float = DEFAULT_MIN_RETURN_GAP_HOURS,
    reply_kinds: Sequence[str] = DEFAULT_REPLY_KINDS,
    max_reply_window_seconds: float = DEFAULT_MAX_REPLY_WINDOW_SECONDS,
    platform: Optional[str] = None,
) -> ResponseMetricsReport:
    norm_self = normalize_peer_handle(self_handle) if self_handle else None
    norm_platform = platform.strip().lower() if platform and platform.strip() else None
    reply_kind_set = frozenset(k.strip().lower() for k in reply_kinds if k.strip())
    min_return_gap = timedelta(hours=max(0.0, float(min_return_gap_hours)))

    parsed: list[tuple[InteractionLogEvent, datetime]] = []
    skipped = 0
    for raw in events:
        coerced = _coerce_event(raw)
        if coerced is None:
            skipped += 1
            continue
        ev, dt = coerced
        if norm_self and ev.peer == norm_self:
            skipped += 1
            continue
        if norm_platform and ev.platform != norm_platform:
            continue
        parsed.append((ev, dt))

    parsed.sort(
        key=lambda entry: (entry[1], entry[0].peer, entry[0].direction, entry[0].event_id or "")
    )

    explicit_as_of = _parse_utc_dt(as_of)
    resolved_as_of: Optional[datetime] = explicit_as_of or (parsed[-1][1] if parsed else None)

    latency_pairs = _extract_reply_latency_pairs(
        parsed,
        reply_kinds=reply_kind_set,
        max_reply_window_seconds=max_reply_window_seconds,
    )

    self_latencies = [p.latency_seconds for p in latency_pairs if p.direction == "self_to_peer"]
    peer_latencies = [p.latency_seconds for p in latency_pairs if p.direction == "peer_to_self"]
    all_latencies = [p.latency_seconds for p in latency_pairs]

    per_peer_self_lat: dict[str, list[float]] = {}
    per_peer_peer_lat: dict[str, list[float]] = {}
    for pair in latency_pairs:
        if pair.direction == "self_to_peer":
            per_peer_self_lat.setdefault(pair.peer, []).append(pair.latency_seconds)
        else:
            per_peer_peer_lat.setdefault(pair.peer, []).append(pair.latency_seconds)

    peer_events: dict[str, list[tuple[InteractionLogEvent, datetime]]] = {}
    for ev, dt in parsed:
        peer_events.setdefault(ev.peer, []).append((ev, dt))

    peer_summaries: list[PeerResponseSummary] = []
    cohort_accum: dict[str, list[int]] = {}  # [size, elig7, ret7, elig30, ret30]

    total_elig_7 = 0
    total_ret_7 = 0
    total_elig_30 = 0
    total_ret_30 = 0

    for peer in sorted(peer_events.keys()):
        entries = peer_events[peer]
        timestamps = [dt for _, dt in entries]
        first_dt = timestamps[0]
        last_dt = timestamps[-1]
        cohort_key = _format_cohort_bucket(first_dt, cohort_granularity)

        inbound_count = sum(1 for ev, _ in entries if ev.direction == "inbound")
        outbound_count = len(entries) - inbound_count
        active_days = len({dt.strftime("%Y-%m-%d") for dt in timestamps})

        eligible_7d = resolved_as_of is not None and (resolved_as_of - first_dt) >= timedelta(
            days=7
        )
        eligible_30d = resolved_as_of is not None and (resolved_as_of - first_dt) >= timedelta(
            days=30
        )

        retained_7d = eligible_7d and _is_peer_retained(
            first_dt,
            timestamps,
            7,
            retention_mode=retention_mode,
            min_return_gap=min_return_gap,
        )
        retained_30d = eligible_30d and _is_peer_retained(
            first_dt,
            timestamps,
            30,
            retention_mode=retention_mode,
            min_return_gap=min_return_gap,
        )

        acc = cohort_accum.setdefault(cohort_key, [0, 0, 0, 0, 0])
        acc[0] += 1
        if eligible_7d:
            acc[1] += 1
            total_elig_7 += 1
            if retained_7d:
                acc[2] += 1
                total_ret_7 += 1
        if eligible_30d:
            acc[3] += 1
            total_elig_30 += 1
            if retained_30d:
                acc[4] += 1
                total_ret_30 += 1

        s_lats = per_peer_self_lat.get(peer, [])
        p_lats = per_peer_peer_lat.get(peer, [])

        peer_summaries.append(
            PeerResponseSummary(
                peer=peer,
                first_seen_at=_format_utc_iso(first_dt),
                last_seen_at=_format_utc_iso(last_dt),
                cohort=cohort_key,
                total_interactions=len(entries),
                inbound_count=inbound_count,
                outbound_count=outbound_count,
                active_days=active_days,
                eligible_7d=eligible_7d,
                retained_7d=retained_7d,
                eligible_30d=eligible_30d,
                retained_30d=retained_30d,
                self_reply_count=len(s_lats),
                self_reply_median_seconds=compute_percentile(s_lats, 50.0),
                self_reply_p90_seconds=compute_percentile(s_lats, 90.0),
                peer_reply_count=len(p_lats),
                peer_reply_median_seconds=compute_percentile(p_lats, 50.0),
                peer_reply_p90_seconds=compute_percentile(p_lats, 90.0),
            )
        )

    cohorts: list[RetentionCohortBucket] = []
    for cohort_key in sorted(cohort_accum.keys()):
        size, e7, r7, e30, r30 = cohort_accum[cohort_key]
        cohorts.append(
            RetentionCohortBucket(
                cohort=cohort_key,
                cohort_size=size,
                eligible_7d=e7,
                retained_7d=r7,
                retention_7d_rate=_round4(r7 / e7) if e7 > 0 else None,
                eligible_30d=e30,
                retained_30d=r30,
                retention_30d_rate=_round4(r30 / e30) if e30 > 0 else None,
            )
        )

    return ResponseMetricsReport(
        as_of=_format_utc_iso(resolved_as_of) if resolved_as_of is not None else None,
        cohort_granularity=cohort_granularity,
        retention_mode=retention_mode,
        total_events=len(parsed),
        skipped_events=skipped,
        unique_peers=len(peer_summaries),
        self_reply_latency=compute_latency_stats(self_latencies),
        peer_reply_latency=compute_latency_stats(peer_latencies),
        combined_reply_latency=compute_latency_stats(all_latencies),
        retention_7d=RetentionWindowSummary(
            window_days=7,
            eligible_peers=total_elig_7,
            retained_peers=total_ret_7,
            retention_rate=_round4(total_ret_7 / total_elig_7) if total_elig_7 > 0 else None,
        ),
        retention_30d=RetentionWindowSummary(
            window_days=30,
            eligible_peers=total_elig_30,
            retained_peers=total_ret_30,
            retention_rate=_round4(total_ret_30 / total_elig_30) if total_elig_30 > 0 else None,
        ),
        cohorts=cohorts,
        peers=peer_summaries,
        latency_pairs=latency_pairs,
    )


def _fmt_seconds(value: Optional[float]) -> str:
    if value is None:
        return "n/a"
    if value < 60.0:
        return f"{value:.1f}s"
    if value < 3600.0:
        return f"{value / 60.0:.1f}m"
    return f"{value / 3600.0:.2f}h"


def _fmt_rate(value: Optional[float]) -> str:
    if value is None:
        return "n/a"
    return f"{value * 100.0:.1f}%"


def format_response_metrics_markdown(report: ResponseMetricsReport) -> str:
    lines = [
        "# Response Latency & Peer Retention Report",
        "",
        f"- As of: {report.as_of or 'n/a'}",
        f"- Events analyzed: {report.total_events} (skipped: {report.skipped_events})",
        f"- Unique peers: {report.unique_peers}",
        "",
        "## Reply Latency",
        "",
        "| Direction | Pairs | Median | P90 | Mean | <=1h SLA | <=24h SLA |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        (
            f"| self_to_peer | {report.self_reply_latency.count} | "
            f"{_fmt_seconds(report.self_reply_latency.median_seconds)} | "
            f"{_fmt_seconds(report.self_reply_latency.p90_seconds)} | "
            f"{_fmt_seconds(report.self_reply_latency.mean_seconds)} | "
            f"{_fmt_rate(report.self_reply_latency.sla_within_1h_rate)} | "
            f"{_fmt_rate(report.self_reply_latency.sla_within_24h_rate)} |"
        ),
        (
            f"| peer_to_self | {report.peer_reply_latency.count} | "
            f"{_fmt_seconds(report.peer_reply_latency.median_seconds)} | "
            f"{_fmt_seconds(report.peer_reply_latency.p90_seconds)} | "
            f"{_fmt_seconds(report.peer_reply_latency.mean_seconds)} | "
            f"{_fmt_rate(report.peer_reply_latency.sla_within_1h_rate)} | "
            f"{_fmt_rate(report.peer_reply_latency.sla_within_24h_rate)} |"
        ),
        "",
        "## Peer Retention Cohorts",
        "",
        (
            f"- Overall 7-day retention: {report.retention_7d.retained_peers}/"
            f"{report.retention_7d.eligible_peers} ({_fmt_rate(report.retention_7d.retention_rate)})"
        ),
        (
            f"- Overall 30-day retention: {report.retention_30d.retained_peers}/"
            f"{report.retention_30d.eligible_peers} ({_fmt_rate(report.retention_30d.retention_rate)})"
        ),
        "",
        "| Cohort | Size | 7d Retained/Eligible | 7d Rate | 30d Retained/Eligible | 30d Rate |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
    ]

    for bucket in report.cohorts:
        lines.append(
            f"| {bucket.cohort} | {bucket.cohort_size} | "
            f"{bucket.retained_7d}/{bucket.eligible_7d} | {_fmt_rate(bucket.retention_7d_rate)} | "
            f"{bucket.retained_30d}/{bucket.eligible_30d} | {_fmt_rate(bucket.retention_30d_rate)} |"
        )

    return "\n".join(lines).rstrip() + "\n"
