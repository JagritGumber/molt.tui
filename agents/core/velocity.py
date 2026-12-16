"""Offline engagement-velocity curve computation and breakout classifier.

Computes deterministic per-minute engagement velocity and acceleration curves
from post metric snapshots and classifies posts as breakout, steady, or flat
with zero network or LLM calls.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Mapping, Optional, Sequence, Union

VALID_VELOCITY_LABELS = ("breakout", "steady", "flat")
_LABEL_PRIORITY = {"breakout": 0, "steady": 1, "flat": 2}


def _round4(value: float) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return 0.0
    rounded = round(float(value), 4)
    return 0.0 if rounded == 0.0 else rounded


def _safe_non_negative(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return 0.0
    return max(0.0, float(value))


def _parse_iso_dt(value: str | datetime) -> datetime:
    if isinstance(value, datetime):
        return (
            value.replace(tzinfo=timezone.utc)
            if value.tzinfo is None
            else value.astimezone(timezone.utc)
        )
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    dt = datetime.fromisoformat(raw)
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


@dataclass(frozen=True)
class VelocityWeights:
    like: float = 1.0
    reply: float = 5.0
    repost: float = 3.0
    bookmark: float = 2.0


@dataclass(frozen=True)
class VelocityThresholds:
    early_window_minutes: float = 30.0
    breakout_early_velocity: float = 2.0
    breakout_peak_velocity: float = 3.0
    breakout_min_total: float = 25.0
    steady_min_velocity: float = 0.25
    steady_min_total: float = 5.0


@dataclass(frozen=True)
class EngagementSnapshot:
    minutes_since_post: Optional[float] = None
    ts: Optional[str | datetime] = None
    likes: int = 0
    replies: int = 0
    reposts: int = 0
    bookmarks: int = 0
    impressions: int = 0
    weighted_override: Optional[float] = None


SnapshotInput = Union[EngagementSnapshot, Mapping[str, Any]]


@dataclass(frozen=True)
class VelocityPoint:
    minute: float
    cumulative_engagement: float
    delta_engagement: float
    interval_minutes: float
    velocity_per_min: float
    cumulative_velocity_per_min: float
    acceleration_per_min2: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "minute": self.minute,
            "cumulativeEngagement": self.cumulative_engagement,
            "deltaEngagement": self.delta_engagement,
            "intervalMinutes": self.interval_minutes,
            "velocityPerMin": self.velocity_per_min,
            "cumulativeVelocityPerMin": self.cumulative_velocity_per_min,
            "accelerationPerMin2": self.acceleration_per_min2,
        }


@dataclass(frozen=True)
class VelocityCurve:
    post_id: str
    points: list[VelocityPoint]
    duration_minutes: float
    total_engagement: float
    peak_velocity_per_min: float
    peak_minute: float
    early_window_minutes: float
    early_velocity_per_min: float
    late_velocity_per_min: Optional[float]
    average_velocity_per_min: float
    velocity_decay_ratio: Optional[float]
    is_monotonic: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "postId": self.post_id,
            "points": [p.to_dict() for p in self.points],
            "durationMinutes": self.duration_minutes,
            "totalEngagement": self.total_engagement,
            "peakVelocityPerMin": self.peak_velocity_per_min,
            "peakMinute": self.peak_minute,
            "earlyWindowMinutes": self.early_window_minutes,
            "earlyVelocityPerMin": self.early_velocity_per_min,
            "lateVelocityPerMin": self.late_velocity_per_min,
            "averageVelocityPerMin": self.average_velocity_per_min,
            "velocityDecayRatio": self.velocity_decay_ratio,
            "isMonotonic": self.is_monotonic,
        }


@dataclass(frozen=True)
class VelocityClassification:
    post_id: str
    label: str
    confidence: float
    early_velocity_per_min: float
    peak_velocity_per_min: float
    average_velocity_per_min: float
    total_engagement: float
    reasons: list[str]
    curve: VelocityCurve

    def to_dict(self) -> dict[str, Any]:
        return {
            "postId": self.post_id,
            "label": self.label,
            "confidence": self.confidence,
            "earlyVelocityPerMin": self.early_velocity_per_min,
            "peakVelocityPerMin": self.peak_velocity_per_min,
            "averageVelocityPerMin": self.average_velocity_per_min,
            "totalEngagement": self.total_engagement,
            "reasons": list(self.reasons),
            "curve": self.curve.to_dict(),
        }


@dataclass(frozen=True)
class VelocityBatchReport:
    total_posts: int
    breakout_count: int
    steady_count: int
    flat_count: int
    classifications: list[VelocityClassification]

    def to_dict(self) -> dict[str, Any]:
        return {
            "totalPosts": self.total_posts,
            "breakoutCount": self.breakout_count,
            "steadyCount": self.steady_count,
            "flatCount": self.flat_count,
            "classifications": [c.to_dict() for c in self.classifications],
        }


def compute_weighted_engagement(
    snapshot: SnapshotInput,
    weights: VelocityWeights = VelocityWeights(),
) -> float:
    if isinstance(snapshot, EngagementSnapshot):
        if snapshot.weighted_override is not None:
            return _round4(_safe_non_negative(snapshot.weighted_override))
        likes = _safe_non_negative(snapshot.likes)
        replies = _safe_non_negative(snapshot.replies)
        reposts = _safe_non_negative(snapshot.reposts)
        bookmarks = _safe_non_negative(snapshot.bookmarks)
    else:
        override = snapshot.get("weighted_override", snapshot.get("weightedOverride"))
        if override is not None:
            return _round4(_safe_non_negative(override))
        likes = _safe_non_negative(snapshot.get("likes", 0))
        replies = _safe_non_negative(snapshot.get("replies", 0))
        reposts = _safe_non_negative(snapshot.get("reposts", snapshot.get("retweets", 0)))
        bookmarks = _safe_non_negative(snapshot.get("bookmarks", 0))

    total = (
        likes * _safe_non_negative(weights.like)
        + replies * _safe_non_negative(weights.reply)
        + reposts * _safe_non_negative(weights.repost)
        + bookmarks * _safe_non_negative(weights.bookmark)
    )
    return _round4(total)


def _resolve_snapshot_minute(
    snapshot: SnapshotInput,
    published_dt: Optional[datetime],
) -> Optional[float]:
    if isinstance(snapshot, EngagementSnapshot):
        minutes = snapshot.minutes_since_post
        ts = snapshot.ts
    else:
        minutes = snapshot.get(
            "minutes_since_post",
            snapshot.get("minutesSincePost", snapshot.get("minute")),
        )
        ts = snapshot.get("ts", snapshot.get("timestamp"))

    if (
        minutes is not None
        and not isinstance(minutes, bool)
        and isinstance(minutes, (int, float))
        and math.isfinite(minutes)
    ):
        return float(minutes)

    if ts is not None and published_dt is not None:
        snap_dt = _parse_iso_dt(ts)
        return (snap_dt - published_dt).total_seconds() / 60.0

    return None


def _interpolate_engagement_at(
    samples: Sequence[tuple[float, float]],
    target_minute: float,
) -> float:
    """Linearly interpolate cumulative engagement at target_minute from (0,0) + sorted samples."""
    if not samples or target_minute <= 0.0:
        return 0.0

    prev_t = 0.0
    prev_val = 0.0
    for t, val in samples:
        if t == target_minute:
            return val
        if t > target_minute:
            span = t - prev_t
            if span <= 0.0:
                return val
            ratio = (target_minute - prev_t) / span
            return prev_val + (val - prev_val) * ratio
        prev_t = t
        prev_val = val
    return samples[-1][1]


def compute_velocity_curve(
    post_id: str,
    snapshots: Sequence[SnapshotInput],
    *,
    published_at: Optional[str | datetime] = None,
    weights: VelocityWeights = VelocityWeights(),
    early_window_minutes: float = 30.0,
) -> VelocityCurve:
    """Compute a deterministic per-minute engagement velocity curve for one post."""
    clean_id = post_id.strip() if isinstance(post_id, str) and post_id.strip() else "unknown"
    early_window = max(1.0, float(early_window_minutes))
    published_dt = _parse_iso_dt(published_at) if published_at is not None else None

    # Deduplicate by minute (later entry in input wins for identical timestamp) and ignore < 0.
    by_minute: dict[float, float] = {}
    for snap in snapshots:
        minute = _resolve_snapshot_minute(snap, published_dt)
        if minute is None or minute < 0.0:
            continue
        norm_min = _round4(minute)
        by_minute[norm_min] = compute_weighted_engagement(snap, weights)

    if not by_minute:
        return VelocityCurve(
            post_id=clean_id,
            points=[],
            duration_minutes=0.0,
            total_engagement=0.0,
            peak_velocity_per_min=0.0,
            peak_minute=0.0,
            early_window_minutes=_round4(early_window),
            early_velocity_per_min=0.0,
            late_velocity_per_min=None,
            average_velocity_per_min=0.0,
            velocity_decay_ratio=None,
            is_monotonic=True,
        )

    sorted_samples = sorted(by_minute.items(), key=lambda pair: pair[0])

    points: list[VelocityPoint] = []
    prev_minute = 0.0
    prev_cumulative = 0.0
    prev_velocity = 0.0
    peak_velocity = 0.0
    peak_minute = 0.0
    is_monotonic = True

    for minute, cumulative in sorted_samples:
        if minute == 0.0:
            prev_minute = 0.0
            prev_cumulative = cumulative
            points.append(
                VelocityPoint(
                    minute=0.0,
                    cumulative_engagement=_round4(cumulative),
                    delta_engagement=_round4(cumulative),
                    interval_minutes=0.0,
                    velocity_per_min=0.0,
                    cumulative_velocity_per_min=0.0,
                    acceleration_per_min2=0.0,
                )
            )
            continue

        dt = minute - prev_minute
        delta = cumulative - prev_cumulative
        if delta < -1e-9:
            is_monotonic = False

        safe_delta = max(0.0, delta)
        inst_vel = safe_delta / dt if dt > 0.0 else 0.0
        cum_vel = cumulative / minute if minute > 0.0 else 0.0
        accel = (inst_vel - prev_velocity) / dt if dt > 0.0 else 0.0

        if inst_vel > peak_velocity:
            peak_velocity = inst_vel
            peak_minute = minute

        points.append(
            VelocityPoint(
                minute=_round4(minute),
                cumulative_engagement=_round4(cumulative),
                delta_engagement=_round4(delta),
                interval_minutes=_round4(dt),
                velocity_per_min=_round4(inst_vel),
                cumulative_velocity_per_min=_round4(cum_vel),
                acceleration_per_min2=_round4(accel),
            )
        )
        prev_minute = minute
        prev_cumulative = cumulative
        prev_velocity = inst_vel

    duration = sorted_samples[-1][0]
    total_engagement = sorted_samples[-1][1]
    avg_velocity = total_engagement / duration if duration > 0.0 else 0.0

    early_span = min(duration, early_window)
    if early_span > 0.0:
        early_eng = _interpolate_engagement_at(sorted_samples, early_span)
        early_velocity = max(0.0, early_eng) / early_span
    else:
        early_eng = 0.0
        early_velocity = 0.0

    late_velocity: Optional[float] = None
    decay_ratio: Optional[float] = None
    if duration > early_window:
        late_span = duration - early_window
        late_gain = max(0.0, total_engagement - early_eng)
        late_velocity = late_gain / late_span
        if early_velocity > 0.0:
            decay_ratio = late_velocity / early_velocity
        else:
            decay_ratio = 0.0

    return VelocityCurve(
        post_id=clean_id,
        points=points,
        duration_minutes=_round4(duration),
        total_engagement=_round4(total_engagement),
        peak_velocity_per_min=_round4(peak_velocity),
        peak_minute=_round4(peak_minute),
        early_window_minutes=_round4(early_window),
        early_velocity_per_min=_round4(early_velocity),
        late_velocity_per_min=_round4(late_velocity) if late_velocity is not None else None,
        average_velocity_per_min=_round4(avg_velocity),
        velocity_decay_ratio=_round4(decay_ratio) if decay_ratio is not None else None,
        is_monotonic=is_monotonic,
    )


def classify_post_velocity(
    post_id: str,
    snapshots: Sequence[SnapshotInput],
    *,
    published_at: Optional[str | datetime] = None,
    weights: VelocityWeights = VelocityWeights(),
    thresholds: VelocityThresholds = VelocityThresholds(),
) -> VelocityClassification:
    """Classify a post as breakout, steady, or flat based on deterministic velocity thresholds."""
    curve = compute_velocity_curve(
        post_id,
        snapshots,
        published_at=published_at,
        weights=weights,
        early_window_minutes=thresholds.early_window_minutes,
    )

    if not curve.points or curve.duration_minutes <= 0.0:
        return VelocityClassification(
            post_id=curve.post_id,
            label="flat",
            confidence=0.2,
            early_velocity_per_min=0.0,
            peak_velocity_per_min=0.0,
            average_velocity_per_min=0.0,
            total_engagement=curve.total_engagement,
            reasons=["no positive-duration engagement snapshots available"],
            curve=curve,
        )

    reasons: list[str] = []
    sample_factor = min(1.0, len(curve.points) / 3.0)

    is_breakout = curve.total_engagement >= thresholds.breakout_min_total and (
        (
            curve.early_velocity_per_min >= thresholds.breakout_early_velocity
            and curve.peak_velocity_per_min >= thresholds.breakout_peak_velocity
        )
        or curve.early_velocity_per_min >= thresholds.breakout_early_velocity * 1.25
    )

    is_steady = (
        not is_breakout
        and curve.total_engagement >= thresholds.steady_min_total
        and (
            curve.average_velocity_per_min >= thresholds.steady_min_velocity
            or curve.early_velocity_per_min >= thresholds.steady_min_velocity
        )
    )

    if is_breakout:
        label = "breakout"
        early_ratio = (
            curve.early_velocity_per_min / thresholds.breakout_early_velocity
            if thresholds.breakout_early_velocity > 0
            else 2.0
        )
        peak_ratio = (
            curve.peak_velocity_per_min / thresholds.breakout_peak_velocity
            if thresholds.breakout_peak_velocity > 0
            else 2.0
        )
        margin = min(1.0, ((early_ratio + peak_ratio) / 2.0 - 1.0) * 0.35 + 0.65)
        confidence = max(0.5, min(0.99, margin * (0.75 + 0.25 * sample_factor)))
        reasons.append(
            f"early velocity {curve.early_velocity_per_min}/min and peak "
            f"{curve.peak_velocity_per_min}/min exceeded breakout threshold"
        )
        if curve.velocity_decay_ratio is not None and curve.velocity_decay_ratio >= 0.4:
            reasons.append(
                f"sustained momentum after early window (decay ratio {curve.velocity_decay_ratio})"
            )
    elif is_steady:
        label = "steady"
        vel_ref = max(curve.average_velocity_per_min, curve.early_velocity_per_min)
        steady_ratio = (
            vel_ref / thresholds.steady_min_velocity if thresholds.steady_min_velocity > 0 else 1.0
        )
        margin = min(0.95, 0.55 + min(0.35, (steady_ratio - 1.0) * 0.15))
        confidence = max(0.45, min(0.95, margin * (0.75 + 0.25 * sample_factor)))
        reasons.append(
            f"consistent velocity (avg {curve.average_velocity_per_min}/min, "
            f"total {curve.total_engagement}) within steady band"
        )
    else:
        label = "flat"
        vel_ref = max(curve.average_velocity_per_min, curve.early_velocity_per_min)
        flat_gap = (
            1.0 - min(1.0, vel_ref / thresholds.steady_min_velocity)
            if thresholds.steady_min_velocity > 0
            else 1.0
        )
        confidence = max(0.4, min(0.95, (0.55 + 0.35 * flat_gap) * (0.75 + 0.25 * sample_factor)))
        reasons.append(
            f"low engagement velocity (early {curve.early_velocity_per_min}/min, "
            f"avg {curve.average_velocity_per_min}/min, total {curve.total_engagement})"
        )

    if not curve.is_monotonic:
        reasons.append("non-monotonic snapshot dip detected and clamped")

    return VelocityClassification(
        post_id=curve.post_id,
        label=label,
        confidence=_round4(confidence),
        early_velocity_per_min=curve.early_velocity_per_min,
        peak_velocity_per_min=curve.peak_velocity_per_min,
        average_velocity_per_min=curve.average_velocity_per_min,
        total_engagement=curve.total_engagement,
        reasons=reasons,
        curve=curve,
    )


def rank_posts_by_velocity(
    posts: Sequence[Mapping[str, Any]],
    *,
    weights: VelocityWeights = VelocityWeights(),
    thresholds: VelocityThresholds = VelocityThresholds(),
) -> VelocityBatchReport:
    """Classify and deterministically rank a batch of posts (breakout first, then steady, then flat)."""
    classifications: list[VelocityClassification] = []
    for item in posts:
        post_id = str(item.get("post_id", item.get("postId", item.get("id", "unknown"))))
        snaps = item.get("snapshots", [])
        published_at = item.get("published_at", item.get("publishedAt"))
        classifications.append(
            classify_post_velocity(
                post_id,
                snaps,
                published_at=published_at,
                weights=weights,
                thresholds=thresholds,
            )
        )

    classifications.sort(
        key=lambda c: (
            _LABEL_PRIORITY.get(c.label, 99),
            -c.early_velocity_per_min,
            -c.peak_velocity_per_min,
            -c.total_engagement,
            c.post_id,
        )
    )

    breakout_count = sum(1 for c in classifications if c.label == "breakout")
    steady_count = sum(1 for c in classifications if c.label == "steady")
    flat_count = sum(1 for c in classifications if c.label == "flat")

    return VelocityBatchReport(
        total_posts=len(classifications),
        breakout_count=breakout_count,
        steady_count=steady_count,
        flat_count=flat_count,
        classifications=classifications,
    )


def format_velocity_report_markdown(report: VelocityBatchReport) -> str:
    lines = [
        "# Engagement Velocity Report",
        "",
        f"- Total posts: {report.total_posts}",
        f"- Breakout: {report.breakout_count}",
        f"- Steady: {report.steady_count}",
        f"- Flat: {report.flat_count}",
        "",
    ]
    if not report.classifications:
        lines.append("No posts analyzed.")
        return "\n".join(lines)

    lines.append("| Post | Label | Early/min | Peak/min | Avg/min | Total | Confidence |")
    lines.append("| --- | --- | ---: | ---: | ---: | ---: | ---: |")
    for c in report.classifications:
        lines.append(
            f"| {c.post_id} | {c.label} | {c.early_velocity_per_min:.2f} | "
            f"{c.peak_velocity_per_min:.2f} | {c.average_velocity_per_min:.2f} | "
            f"{c.total_engagement:.1f} | {c.confidence:.2f} |"
        )
    return "\n".join(lines)
