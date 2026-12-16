"""Offline audience reciprocity and recurring-engager analyzer.

Computes deterministic reply reciprocity scores, repeat interaction cohorts,
retention cohort buckets, and top conversation peers from local interaction logs
with zero network or LLM calls.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Literal, Mapping, Optional, Sequence, Union

InteractionKind = Literal["reply", "quote", "mention", "repost", "like", "bookmark"]
CohortTier = Literal["core_advocate", "recurring", "occasional", "one_time"]
PeerDirection = Literal["mutual", "inbound_only", "outbound_only"]
ReplyDirection = Literal["mutual", "inbound_only", "outbound_only", "none"]
PeriodGranularity = Literal["day", "week"]

VALID_INTERACTION_KINDS = ("reply", "quote", "mention", "repost", "like", "bookmark")
COHORT_TIER_ORDER: tuple[CohortTier, ...] = (
    "core_advocate",
    "recurring",
    "occasional",
    "one_time",
)


def _round4(value: float) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return 0.0
    rounded = round(float(value), 4)
    return 0.0 if rounded == 0.0 else rounded


def normalize_handle(raw: str) -> str:
    cleaned = raw.strip().lower()
    while cleaned.startswith("@"):
        cleaned = cleaned[1:]
    return cleaned.strip()


def _parse_utc_dt(value: Optional[str | datetime]) -> Optional[datetime]:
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
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _format_period_bucket(dt: datetime, granularity: PeriodGranularity) -> str:
    utc_dt = dt.astimezone(timezone.utc)
    if granularity == "day":
        return utc_dt.strftime("%Y-%m-%d")
    iso_year, iso_week, _ = utc_dt.isocalendar()
    return f"{iso_year:04d}-W{iso_week:02d}"


@dataclass(frozen=True)
class InteractionWeights:
    reply: float = 5.0
    quote: float = 4.0
    mention: float = 3.0
    repost: float = 3.0
    bookmark: float = 2.0
    like: float = 1.0

    def weight_for(self, kind: str) -> float:
        mapping = {
            "reply": self.reply,
            "quote": self.quote,
            "mention": self.mention,
            "repost": self.repost,
            "bookmark": self.bookmark,
            "like": self.like,
        }
        return float(mapping.get(kind, 1.0))


@dataclass(frozen=True)
class CohortThresholds:
    core_min_interactions: int = 8
    core_min_active_days: int = 3
    core_requires_mutual_reply: bool = True
    recurring_min_interactions: int = 3
    recurring_min_active_days: int = 2
    occasional_min_interactions: int = 2


@dataclass(frozen=True)
class InteractionEvent:
    source: str
    target: str
    kind: InteractionKind = "reply"
    ts: Optional[str | datetime] = None
    thread_id: Optional[str] = None
    post_id: Optional[str] = None
    weight: Optional[float] = None


InteractionInput = Union[InteractionEvent, Mapping[str, Any]]


@dataclass(frozen=True)
class PeerReciprocityMetrics:
    handle: str
    outbound_replies: int
    inbound_replies: int
    total_replies: int
    outbound_interactions: int
    inbound_interactions: int
    total_interactions: int
    weighted_outbound: float
    weighted_inbound: float
    total_weight: float
    reply_reciprocity_score: float
    overall_reciprocity_score: float
    direction: PeerDirection
    reply_direction: ReplyDirection
    cohort: CohortTier
    conversation_score: float
    active_days: int
    distinct_threads: int
    first_seen_ts: Optional[str]
    last_seen_ts: Optional[str]
    first_seen_period: Optional[str]
    kind_counts: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "handle": self.handle,
            "outboundReplies": self.outbound_replies,
            "inboundReplies": self.inbound_replies,
            "totalReplies": self.total_replies,
            "outboundInteractions": self.outbound_interactions,
            "inboundInteractions": self.inbound_interactions,
            "totalInteractions": self.total_interactions,
            "weightedOutbound": self.weighted_outbound,
            "weightedInbound": self.weighted_inbound,
            "totalWeight": self.total_weight,
            "replyReciprocityScore": self.reply_reciprocity_score,
            "overallReciprocityScore": self.overall_reciprocity_score,
            "direction": self.direction,
            "replyDirection": self.reply_direction,
            "cohort": self.cohort,
            "conversationScore": self.conversation_score,
            "activeDays": self.active_days,
            "distinctThreads": self.distinct_threads,
            "firstSeenTs": self.first_seen_ts,
            "lastSeenTs": self.last_seen_ts,
            "firstSeenPeriod": self.first_seen_period,
            "kindCounts": dict(self.kind_counts),
        }


@dataclass(frozen=True)
class EngagementCohortSummary:
    tier: CohortTier
    peer_count: int
    share_of_peers: float
    total_interactions: int
    share_of_interactions: float
    mean_reply_reciprocity: float
    handles: list[str]

    def to_dict(self) -> dict[str, Any]:
        return {
            "tier": self.tier,
            "peerCount": self.peer_count,
            "shareOfPeers": self.share_of_peers,
            "totalInteractions": self.total_interactions,
            "shareOfInteractions": self.share_of_interactions,
            "meanReplyReciprocity": self.mean_reply_reciprocity,
            "handles": list(self.handles),
        }


@dataclass(frozen=True)
class RetentionCohortBucket:
    period: str
    cohort_size: int
    repeat_peers: int
    multi_day_peers: int
    mutual_reply_peers: int
    repeat_rate: float
    multi_day_retention_rate: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "period": self.period,
            "cohortSize": self.cohort_size,
            "repeatPeers": self.repeat_peers,
            "multiDayPeers": self.multi_day_peers,
            "mutualReplyPeers": self.mutual_reply_peers,
            "repeatRate": self.repeat_rate,
            "multiDayRetentionRate": self.multi_day_retention_rate,
        }


@dataclass(frozen=True)
class ReciprocitySummary:
    self_handle: str
    total_events: int
    ignored_events: int
    unique_peers: int
    total_replies: int
    mutual_peers: int
    mutual_reply_peers: int
    one_way_inbound_reply_peers: int
    one_way_outbound_reply_peers: int
    network_reply_reciprocity_rate: float
    mean_reply_reciprocity_score: float
    repeat_engager_count: int
    repeat_engager_rate: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "selfHandle": self.self_handle,
            "totalEvents": self.total_events,
            "ignoredEvents": self.ignored_events,
            "uniquePeers": self.unique_peers,
            "totalReplies": self.total_replies,
            "mutualPeers": self.mutual_peers,
            "mutualReplyPeers": self.mutual_reply_peers,
            "oneWayInboundReplyPeers": self.one_way_inbound_reply_peers,
            "oneWayOutboundReplyPeers": self.one_way_outbound_reply_peers,
            "networkReplyReciprocityRate": self.network_reply_reciprocity_rate,
            "meanReplyReciprocityScore": self.mean_reply_reciprocity_score,
            "repeatEngagerCount": self.repeat_engager_count,
            "repeatEngagerRate": self.repeat_engager_rate,
        }


@dataclass(frozen=True)
class AudienceGraphReport:
    summary: ReciprocitySummary
    peers: list[PeerReciprocityMetrics]
    cohorts: list[EngagementCohortSummary]
    retention_buckets: list[RetentionCohortBucket]
    top_conversation_peers: list[PeerReciprocityMetrics]
    top_unreciprocated_inbound: list[PeerReciprocityMetrics]
    top_unreciprocated_outbound: list[PeerReciprocityMetrics]

    def to_dict(self) -> dict[str, Any]:
        return {
            "summary": self.summary.to_dict(),
            "peers": [peer.to_dict() for peer in self.peers],
            "cohorts": [cohort.to_dict() for cohort in self.cohorts],
            "retentionBuckets": [bucket.to_dict() for bucket in self.retention_buckets],
            "topConversationPeers": [peer.to_dict() for peer in self.top_conversation_peers],
            "topUnreciprocatedInbound": [
                peer.to_dict() for peer in self.top_unreciprocated_inbound
            ],
            "topUnreciprocatedOutbound": [
                peer.to_dict() for peer in self.top_unreciprocated_outbound
            ],
        }


def compute_reciprocity_score(outbound: float, inbound: float) -> float:
    """Compute balanced two-way reciprocity in [0.0, 1.0].

    Returns 0.0 for one-way interactions, and 1.0 for exact outbound == inbound > 0.
    Uses 2 * min(out, in) / (out + in).
    """
    if outbound <= 0.0 or inbound <= 0.0:
        return 0.0
    total = outbound + inbound
    if total <= 0.0:
        return 0.0
    return _round4((2.0 * min(outbound, inbound)) / total)


def classify_cohort_tier(
    *,
    total_interactions: int,
    active_days: int,
    has_mutual_replies: bool,
    thresholds: CohortThresholds,
) -> CohortTier:
    meets_core_volume = (
        total_interactions >= thresholds.core_min_interactions
        and active_days >= thresholds.core_min_active_days
    )
    if meets_core_volume and (not thresholds.core_requires_mutual_reply or has_mutual_replies):
        return "core_advocate"
    if (
        total_interactions >= thresholds.recurring_min_interactions
        or active_days >= thresholds.recurring_min_active_days
    ):
        return "recurring"
    if total_interactions >= thresholds.occasional_min_interactions:
        return "occasional"
    return "one_time"


def _coerce_event(item: InteractionInput) -> Optional[InteractionEvent]:
    if isinstance(item, InteractionEvent):
        return item
    if not isinstance(item, Mapping):
        return None
    source = str(item.get("source", item.get("from", item.get("actor", ""))) or "")
    target = str(item.get("target", item.get("to", "")) or "")
    kind_raw = str(item.get("kind", item.get("type", "reply")) or "reply").strip().lower()
    kind: InteractionKind = (
        kind_raw if kind_raw in VALID_INTERACTION_KINDS else "reply"  # type: ignore[assignment]
    )
    ts = item.get("ts", item.get("timestamp"))
    thread_raw = item.get("thread_id", item.get("threadId"))
    post_raw = item.get("post_id", item.get("postId"))
    weight_raw = item.get("weight")
    weight: Optional[float] = None
    if (
        isinstance(weight_raw, (int, float))
        and not isinstance(weight_raw, bool)
        and math.isfinite(weight_raw)
        and weight_raw > 0
    ):
        weight = float(weight_raw)
    return InteractionEvent(
        source=source,
        target=target,
        kind=kind,
        ts=ts if isinstance(ts, (str, datetime)) else None,
        thread_id=str(thread_raw).strip()
        if thread_raw is not None and str(thread_raw).strip()
        else None,
        post_id=str(post_raw).strip() if post_raw is not None and str(post_raw).strip() else None,
        weight=weight,
    )


@dataclass
class _PeerAccumulator:
    handle: str
    outbound_replies: int = 0
    inbound_replies: int = 0
    outbound_interactions: int = 0
    inbound_interactions: int = 0
    weighted_outbound: float = 0.0
    weighted_inbound: float = 0.0
    days: set[str] = field(default_factory=set)
    threads: set[str] = field(default_factory=set)
    first_seen: Optional[datetime] = None
    last_seen: Optional[datetime] = None
    kind_counts: dict[str, int] = field(default_factory=dict)


def analyze_audience_graph(
    self_handle: str,
    events: Sequence[InteractionInput],
    *,
    weights: Optional[InteractionWeights] = None,
    cohort_thresholds: Optional[CohortThresholds] = None,
    window_days: Optional[int] = None,
    now: Optional[str | datetime] = None,
    period_granularity: PeriodGranularity = "week",
    top_n: int = 10,
) -> AudienceGraphReport:
    """Analyze offline interaction logs to compute reciprocity, cohorts, and top peers."""
    focal = normalize_handle(self_handle)
    if not focal:
        raise ValueError("self_handle must be a non-empty handle")

    active_weights = weights if weights is not None else InteractionWeights()
    thresholds = cohort_thresholds if cohort_thresholds is not None else CohortThresholds()
    top_limit = max(1, int(top_n))

    cutoff_dt: Optional[datetime] = None
    if window_days is not None:
        if window_days <= 0:
            raise ValueError("window_days must be a positive integer when provided")
        ref_dt = _parse_utc_dt(now)
        if ref_dt is None:
            parsed_dts = []
            for raw in events:
                coerced = _coerce_event(raw)
                if coerced is not None:
                    dt = _parse_utc_dt(coerced.ts)
                    if dt is not None:
                        parsed_dts.append(dt)
            ref_dt = max(parsed_dts) if parsed_dts else datetime(1970, 1, 1, tzinfo=timezone.utc)
        cutoff_dt = ref_dt - timedelta(days=int(window_days))

    accumulators: dict[str, _PeerAccumulator] = {}
    accepted_events = 0
    ignored_events = 0
    total_replies = 0

    for raw in events:
        event = _coerce_event(raw)
        if event is None:
            ignored_events += 1
            continue

        src = normalize_handle(event.source)
        dst = normalize_handle(event.target)
        if not src or not dst or src == dst:
            ignored_events += 1
            continue

        if src != focal and dst != focal:
            ignored_events += 1
            continue

        event_dt = _parse_utc_dt(event.ts)
        if cutoff_dt is not None and (event_dt is None or event_dt < cutoff_dt):
            ignored_events += 1
            continue

        is_outbound = src == focal
        peer_handle = dst if is_outbound else src
        acc = accumulators.get(peer_handle)
        if acc is None:
            acc = _PeerAccumulator(handle=peer_handle)
            accumulators[peer_handle] = acc

        w = event.weight if event.weight is not None else active_weights.weight_for(event.kind)
        if is_outbound:
            acc.outbound_interactions += 1
            acc.weighted_outbound += w
            if event.kind == "reply":
                acc.outbound_replies += 1
                total_replies += 1
        else:
            acc.inbound_interactions += 1
            acc.weighted_inbound += w
            if event.kind == "reply":
                acc.inbound_replies += 1
                total_replies += 1

        acc.kind_counts[event.kind] = acc.kind_counts.get(event.kind, 0) + 1
        if event.thread_id:
            acc.threads.add(event.thread_id)
        if event_dt is not None:
            acc.days.add(event_dt.strftime("%Y-%m-%d"))
            if acc.first_seen is None or event_dt < acc.first_seen:
                acc.first_seen = event_dt
            if acc.last_seen is None or event_dt > acc.last_seen:
                acc.last_seen = event_dt

        accepted_events += 1

    peers: list[PeerReciprocityMetrics] = []
    for handle in sorted(accumulators.keys()):
        acc = accumulators[handle]
        peer_total_replies = acc.outbound_replies + acc.inbound_replies
        peer_total_interactions = acc.outbound_interactions + acc.inbound_interactions
        total_weight = _round4(acc.weighted_outbound + acc.weighted_inbound)
        reply_reciprocity = compute_reciprocity_score(
            float(acc.outbound_replies),
            float(acc.inbound_replies),
        )
        overall_reciprocity = compute_reciprocity_score(
            acc.weighted_outbound,
            acc.weighted_inbound,
        )

        if acc.outbound_interactions > 0 and acc.inbound_interactions > 0:
            direction: PeerDirection = "mutual"
        elif acc.inbound_interactions > 0:
            direction = "inbound_only"
        else:
            direction = "outbound_only"

        if acc.outbound_replies > 0 and acc.inbound_replies > 0:
            reply_direction: ReplyDirection = "mutual"
        elif acc.inbound_replies > 0:
            reply_direction = "inbound_only"
        elif acc.outbound_replies > 0:
            reply_direction = "outbound_only"
        else:
            reply_direction = "none"

        active_days = len(acc.days)
        distinct_threads = len(acc.threads)
        cohort = classify_cohort_tier(
            total_interactions=peer_total_interactions,
            active_days=active_days,
            has_mutual_replies=(reply_direction == "mutual"),
            thresholds=thresholds,
        )

        conversation_score = _round4(
            peer_total_replies * (1.0 + reply_reciprocity) * 2.0
            + distinct_threads * 1.5
            + active_days * 1.0
            + total_weight * 0.25
        )

        first_seen_ts = _format_utc_iso(acc.first_seen) if acc.first_seen is not None else None
        last_seen_ts = _format_utc_iso(acc.last_seen) if acc.last_seen is not None else None
        first_seen_period = (
            _format_period_bucket(acc.first_seen, period_granularity)
            if acc.first_seen is not None
            else None
        )

        peers.append(
            PeerReciprocityMetrics(
                handle=handle,
                outbound_replies=acc.outbound_replies,
                inbound_replies=acc.inbound_replies,
                total_replies=peer_total_replies,
                outbound_interactions=acc.outbound_interactions,
                inbound_interactions=acc.inbound_interactions,
                total_interactions=peer_total_interactions,
                weighted_outbound=_round4(acc.weighted_outbound),
                weighted_inbound=_round4(acc.weighted_inbound),
                total_weight=total_weight,
                reply_reciprocity_score=reply_reciprocity,
                overall_reciprocity_score=overall_reciprocity,
                direction=direction,
                reply_direction=reply_direction,
                cohort=cohort,
                conversation_score=conversation_score,
                active_days=active_days,
                distinct_threads=distinct_threads,
                first_seen_ts=first_seen_ts,
                last_seen_ts=last_seen_ts,
                first_seen_period=first_seen_period,
                kind_counts=dict(sorted(acc.kind_counts.items())),
            )
        )

    # Sort peers deterministically by conversation_score desc, total_replies desc,
    # total_interactions desc, handle asc.
    peers.sort(
        key=lambda p: (
            -p.conversation_score,
            -p.total_replies,
            -p.total_interactions,
            p.handle,
        )
    )

    unique_peers = len(peers)
    mutual_peers = sum(1 for p in peers if p.direction == "mutual")
    mutual_reply_peers = sum(1 for p in peers if p.reply_direction == "mutual")
    one_way_in_replies = sum(1 for p in peers if p.reply_direction == "inbound_only")
    one_way_out_replies = sum(1 for p in peers if p.reply_direction == "outbound_only")
    reply_active_peers = [p for p in peers if p.total_replies > 0]
    network_reply_reciprocity_rate = (
        _round4(mutual_reply_peers / len(reply_active_peers)) if reply_active_peers else 0.0
    )
    mean_reply_reciprocity_score = (
        _round4(
            sum(p.reply_reciprocity_score for p in reply_active_peers) / len(reply_active_peers)
        )
        if reply_active_peers
        else 0.0
    )
    repeat_engager_count = sum(1 for p in peers if p.cohort != "one_time")
    repeat_engager_rate = _round4(repeat_engager_count / unique_peers) if unique_peers > 0 else 0.0

    summary = ReciprocitySummary(
        self_handle=focal,
        total_events=accepted_events,
        ignored_events=ignored_events,
        unique_peers=unique_peers,
        total_replies=total_replies,
        mutual_peers=mutual_peers,
        mutual_reply_peers=mutual_reply_peers,
        one_way_inbound_reply_peers=one_way_in_replies,
        one_way_outbound_reply_peers=one_way_out_replies,
        network_reply_reciprocity_rate=network_reply_reciprocity_rate,
        mean_reply_reciprocity_score=mean_reply_reciprocity_score,
        repeat_engager_count=repeat_engager_count,
        repeat_engager_rate=repeat_engager_rate,
    )

    # Engagement tier cohorts
    cohorts: list[EngagementCohortSummary] = []
    for tier in COHORT_TIER_ORDER:
        members = [p for p in peers if p.cohort == tier]
        tier_interactions = sum(p.total_interactions for p in members)
        tier_reply_members = [p for p in members if p.total_replies > 0]
        mean_rec = (
            _round4(
                sum(p.reply_reciprocity_score for p in tier_reply_members) / len(tier_reply_members)
            )
            if tier_reply_members
            else 0.0
        )
        cohorts.append(
            EngagementCohortSummary(
                tier=tier,
                peer_count=len(members),
                share_of_peers=_round4(len(members) / unique_peers) if unique_peers > 0 else 0.0,
                total_interactions=tier_interactions,
                share_of_interactions=(
                    _round4(tier_interactions / accepted_events) if accepted_events > 0 else 0.0
                ),
                mean_reply_reciprocity=mean_rec,
                handles=[p.handle for p in members],
            )
        )

    # First-seen retention cohort buckets
    buckets_map: dict[str, list[PeerReciprocityMetrics]] = {}
    for peer in peers:
        if peer.first_seen_period is None:
            continue
        buckets_map.setdefault(peer.first_seen_period, []).append(peer)

    retention_buckets: list[RetentionCohortBucket] = []
    for period in sorted(buckets_map.keys()):
        members = buckets_map[period]
        cohort_size = len(members)
        repeat_peers = sum(1 for p in members if p.total_interactions >= 2 or p.active_days >= 2)
        multi_day_peers = sum(1 for p in members if p.active_days >= 2)
        mutual_replies = sum(1 for p in members if p.reply_direction == "mutual")
        retention_buckets.append(
            RetentionCohortBucket(
                period=period,
                cohort_size=cohort_size,
                repeat_peers=repeat_peers,
                multi_day_peers=multi_day_peers,
                mutual_reply_peers=mutual_replies,
                repeat_rate=_round4(repeat_peers / cohort_size) if cohort_size > 0 else 0.0,
                multi_day_retention_rate=(
                    _round4(multi_day_peers / cohort_size) if cohort_size > 0 else 0.0
                ),
            )
        )

    top_conversation_peers = peers[:top_limit]

    unreciprocated_in = [p for p in peers if p.reply_direction == "inbound_only"]
    unreciprocated_in.sort(
        key=lambda p: (-p.inbound_replies, -p.total_interactions, -p.active_days, p.handle)
    )
    top_unreciprocated_inbound = unreciprocated_in[:top_limit]

    unreciprocated_out = [p for p in peers if p.reply_direction == "outbound_only"]
    unreciprocated_out.sort(
        key=lambda p: (-p.outbound_replies, -p.total_interactions, -p.active_days, p.handle)
    )
    top_unreciprocated_outbound = unreciprocated_out[:top_limit]

    return AudienceGraphReport(
        summary=summary,
        peers=peers,
        cohorts=cohorts,
        retention_buckets=retention_buckets,
        top_conversation_peers=top_conversation_peers,
        top_unreciprocated_inbound=top_unreciprocated_inbound,
        top_unreciprocated_outbound=top_unreciprocated_outbound,
    )


def format_audience_graph_markdown(report: AudienceGraphReport) -> str:
    """Format an AudienceGraphReport as deterministic Markdown."""
    s = report.summary
    lines: list[str] = [
        f"# Audience Reciprocity Report (@{s.self_handle})",
        "",
        "## Summary",
        f"- Total interactions analyzed: {s.total_events} (ignored: {s.ignored_events})",
        f"- Unique peers: {s.unique_peers} (mutual: {s.mutual_peers}, mutual replies: {s.mutual_reply_peers})",
        f"- Reply reciprocity rate: {s.network_reply_reciprocity_rate:.2%} (mean score: {s.mean_reply_reciprocity_score:.4f})",
        f"- Repeat engagers: {s.repeat_engager_count} ({s.repeat_engager_rate:.2%})",
        "",
        "## Repeat Interaction Cohorts",
        "| Cohort | Peers | Peer Share | Interactions | Mean Reply Reciprocity |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for cohort in report.cohorts:
        lines.append(
            f"| {cohort.tier} | {cohort.peer_count} | {cohort.share_of_peers:.2%} | "
            f"{cohort.total_interactions} | {cohort.mean_reply_reciprocity:.4f} |"
        )

    lines.extend(["", "## Top Conversation Peers"])
    if not report.top_conversation_peers:
        lines.append("No conversation peers recorded.")
    else:
        lines.extend(
            [
                "| Peer | Cohort | Replies (Out/In) | Reply Reciprocity | Active Days | Score |",
                "| --- | --- | --- | ---: | ---: | ---: |",
            ]
        )
        for peer in report.top_conversation_peers:
            lines.append(
                f"| @{peer.handle} | {peer.cohort} | "
                f"{peer.outbound_replies}/{peer.inbound_replies} | "
                f"{peer.reply_reciprocity_score:.4f} | {peer.active_days} | "
                f"{peer.conversation_score:.2f} |"
            )

    if report.top_unreciprocated_inbound:
        lines.extend(["", "## Unreciprocated Inbound Replies"])
        for peer in report.top_unreciprocated_inbound:
            lines.append(
                f"- @{peer.handle}: {peer.inbound_replies} inbound replies, "
                f"{peer.total_interactions} total interactions"
            )

    return "\n".join(lines) + "\n"
