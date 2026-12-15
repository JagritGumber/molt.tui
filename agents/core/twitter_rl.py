"""Twitter RL engine with rolling-window reward normalization, z-score clamping, and recency decay.

Compatible with MOLTUI_HOME/twitter-rl.json and PlaybookStore so pattern weights
adapt smoothly without being destabilized by single viral outliers or stale posts.
"""

from __future__ import annotations

import math
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional, Sequence

from agents.core.config import HOME, load_json, save_json
from agents.core.playbook_store import PlaybookStore

DEFAULT_WINDOW_SIZE = 20
DEFAULT_MAX_Z = 3.0
DEFAULT_HALF_LIFE_HOURS = 72.0
DEFAULT_MIN_RECENCY_WEIGHT = 0.05
MAX_TRACKED_TWEETS = 100


def safe_non_negative_metric(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0.0
    if not math.isfinite(value):
        return 0.0
    return max(0.0, float(value))


def _safe_finite(value: Any, default: float = 0.0) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    if not math.isfinite(value):
        return default
    return float(value)


def _to_epoch_seconds(ts: Any) -> float:
    raw = _safe_finite(ts, 0.0)
    if raw <= 0.0:
        return 0.0
    # Timestamps >= 1e11 are epoch milliseconds (as used by TypeScript Date.now()).
    return raw / 1000.0 if raw >= 1e11 else raw


def compute_raw_reward(
    likes: Any = 0,
    retweets: Any = 0,
    replies: Any = 0,
    *,
    bookmarks: Any = 0,
    impressions: Any = 0,
    follower_delta: Any = 0,
    manual_score: Any = 0,
) -> float:
    """Compute a deterministic engagement reward from tweet metrics."""
    safe_likes = safe_non_negative_metric(likes)
    safe_retweets = safe_non_negative_metric(retweets)
    safe_replies = safe_non_negative_metric(replies)
    safe_bookmarks = safe_non_negative_metric(bookmarks)
    safe_impressions = safe_non_negative_metric(impressions)
    safe_followers = _safe_finite(follower_delta, 0.0)
    safe_manual = _safe_finite(manual_score, 0.0)

    base = (safe_replies * 5.0) + (safe_retweets * 3.0) + safe_likes + (safe_bookmarks * 2.0)
    if safe_impressions > 0.0:
        # Gentle rate bonus capped so tiny-impression posts cannot dominate.
        eng_rate = min(0.25, (safe_likes + safe_retweets + safe_replies) / safe_impressions)
        base += eng_rate * 20.0
    base += safe_followers * 4.0 + safe_manual
    return round(base, 6)


def rolling_window_stats(
    values: Sequence[Any],
    window_size: int = DEFAULT_WINDOW_SIZE,
) -> list[dict[str, float]]:
    """Compute causal rolling mean and population std for a numeric sequence."""
    win = window_size if isinstance(window_size, int) and window_size >= 1 else DEFAULT_WINDOW_SIZE
    sanitized = [_safe_finite(v, 0.0) for v in values]
    stats: list[dict[str, float]] = []

    for idx, val in enumerate(sanitized):
        start = max(0, idx - win + 1)
        window = sanitized[start : idx + 1]
        count = len(window)
        mean = sum(window) / count
        variance = sum((x - mean) ** 2 for x in window) / count
        std = math.sqrt(variance) if variance > 0.0 else 0.0
        stats.append(
            {
                "value": val,
                "window_count": float(count),
                "mean": mean,
                "std": std,
            }
        )
    return stats


def clamp_zscore(
    value: Any,
    mean: Any,
    std: Any,
    *,
    max_z: float = DEFAULT_MAX_Z,
    eps: float = 1e-9,
) -> tuple[float, float, bool]:
    """Compute z-score and clamp extreme outliers to [-max_z, +max_z]."""
    bound = abs(_safe_finite(max_z, DEFAULT_MAX_Z))
    if bound <= 0.0:
        bound = DEFAULT_MAX_Z

    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
        or isinstance(mean, bool)
        or not isinstance(mean, (int, float))
        or not math.isfinite(mean)
        or isinstance(std, bool)
        or not isinstance(std, (int, float))
        or not math.isfinite(std)
        or std <= eps
    ):
        return 0.0, 0.0, False

    raw_z = (float(value) - float(mean)) / float(std)
    clamped_z = max(-bound, min(bound, raw_z))
    was_clamped = clamped_z != raw_z
    return raw_z, clamped_z, was_clamped


def normalize_rolling_rewards(
    rewards: Sequence[Any],
    *,
    window_size: int = DEFAULT_WINDOW_SIZE,
    max_z: float = DEFAULT_MAX_Z,
    min_samples: int = 2,
    eps: float = 1e-9,
) -> list[dict[str, Any]]:
    """Normalize a reward stream using a rolling window with z-score outlier clamping."""
    bound = abs(_safe_finite(max_z, DEFAULT_MAX_Z))
    if bound <= 0.0:
        bound = DEFAULT_MAX_Z
    min_n = min_samples if isinstance(min_samples, int) and min_samples >= 1 else 2

    stats = rolling_window_stats(rewards, window_size=window_size)
    out: list[dict[str, Any]] = []
    for entry in stats:
        count = int(entry["window_count"])
        mean = entry["mean"]
        std = entry["std"]
        val = entry["value"]

        if count < min_n or std <= eps:
            raw_z, clamped_z, was_clamped = 0.0, 0.0, False
        else:
            raw_z, clamped_z, was_clamped = clamp_zscore(val, mean, std, max_z=bound, eps=eps)

        normalized = clamped_z / bound if bound > 0.0 else 0.0
        out.append(
            {
                "raw": val,
                "window_count": count,
                "mean": round(mean, 6),
                "std": round(std, 6),
                "raw_z": round(raw_z, 6),
                "clamped_z": round(clamped_z, 6),
                "normalized": round(normalized, 6),
                "clamped": was_clamped,
            }
        )
    return out


def recency_decay_weight(
    age_hours: Any,
    *,
    half_life_hours: float = DEFAULT_HALF_LIFE_HOURS,
    min_weight: float = DEFAULT_MIN_RECENCY_WEIGHT,
) -> float:
    """Compute exponential half-life recency decay clamped to [min_weight, 1.0]."""
    floor = max(0.0, min(1.0, _safe_finite(min_weight, DEFAULT_MIN_RECENCY_WEIGHT)))
    if (
        isinstance(age_hours, bool)
        or not isinstance(age_hours, (int, float))
        or not math.isfinite(age_hours)
    ):
        return floor
    age = float(age_hours)
    if age <= 0.0:
        return 1.0
    half_life = _safe_finite(half_life_hours, DEFAULT_HALF_LIFE_HOURS)
    if half_life <= 0.0:
        return floor
    decayed = 0.5 ** (age / half_life)
    return max(floor, min(1.0, decayed))


def _sample_reward(sample: dict[str, Any]) -> float:
    if "score" in sample and not isinstance(sample["score"], bool):
        val = sample["score"]
        if isinstance(val, (int, float)) and math.isfinite(val):
            return float(val)
    if "reward" in sample and not isinstance(sample["reward"], bool):
        val = sample["reward"]
        if isinstance(val, (int, float)) and math.isfinite(val):
            return float(val)
    return compute_raw_reward(
        likes=sample.get("likes", 0),
        retweets=sample.get("retweets", sample.get("reposts", 0)),
        replies=sample.get("replies", 0),
        bookmarks=sample.get("bookmarks", 0),
        impressions=sample.get("impressions", 0),
        follower_delta=sample.get("follower_delta", 0),
        manual_score=sample.get("manual_score", 0),
    )


def score_patterns_with_recency(
    samples: Sequence[dict[str, Any]],
    *,
    now_ts: float,
    window_size: int = DEFAULT_WINDOW_SIZE,
    max_z: float = DEFAULT_MAX_Z,
    half_life_hours: float = DEFAULT_HALF_LIFE_HOURS,
    min_weight: float = DEFAULT_MIN_RECENCY_WEIGHT,
    min_samples: int = 2,
) -> dict[str, dict[str, Any]]:
    """Combine rolling normalization, z-score clamping, and recency decay per pattern."""
    now_sec = _to_epoch_seconds(now_ts)
    measured = [
        s
        for s in samples
        if isinstance(s, dict)
        and isinstance(s.get("pattern"), str)
        and s["pattern"].strip()
        and s.get("measured", True) is not False
    ]
    if not measured:
        return {}

    ordered = sorted(
        measured,
        key=lambda item: (
            _to_epoch_seconds(item.get("postedAt", item.get("posted_at", 0))),
            str(item.get("tweetId", item.get("tweet_id", ""))),
            str(item.get("pattern", "")),
        ),
    )

    raw_rewards = [_sample_reward(item) for item in ordered]
    normalized_series = normalize_rolling_rewards(
        raw_rewards,
        window_size=window_size,
        max_z=max_z,
        min_samples=min_samples,
    )

    buckets: dict[str, dict[str, Any]] = {}
    for item, norm in zip(ordered, normalized_series):
        pattern = item["pattern"].strip()
        posted_sec = _to_epoch_seconds(item.get("postedAt", item.get("posted_at", now_sec)))
        age_hours = max(0.0, (now_sec - posted_sec) / 3600.0) if posted_sec > 0.0 else 0.0
        recency_w = recency_decay_weight(
            age_hours,
            half_life_hours=half_life_hours,
            min_weight=min_weight,
        )

        acc = buckets.setdefault(
            pattern,
            {
                "sample_count": 0,
                "weight_sum": 0.0,
                "raw_sum": 0.0,
                "weighted_z_sum": 0.0,
                "weighted_norm_sum": 0.0,
                "clamped_outliers": 0,
                "latest_age_hours": age_hours,
            },
        )
        acc["sample_count"] += 1
        acc["weight_sum"] += recency_w
        acc["raw_sum"] += norm["raw"]
        acc["weighted_z_sum"] += norm["clamped_z"] * recency_w
        acc["weighted_norm_sum"] += norm["normalized"] * recency_w
        if norm["clamped"]:
            acc["clamped_outliers"] += 1
        acc["latest_age_hours"] = min(acc["latest_age_hours"], age_hours)

    summary: dict[str, dict[str, Any]] = {}
    for pattern in sorted(buckets.keys()):
        acc = buckets[pattern]
        w_sum = acc["weight_sum"]
        count = acc["sample_count"]
        summary[pattern] = {
            "sample_count": count,
            "weight_sum": round(w_sum, 6),
            "raw_mean": round(acc["raw_sum"] / count, 6),
            "weighted_zscore": round(acc["weighted_z_sum"] / w_sum, 6) if w_sum > 0.0 else 0.0,
            "weighted_normalized": (
                round(acc["weighted_norm_sum"] / w_sum, 6) if w_sum > 0.0 else 0.0
            ),
            "clamped_outliers": acc["clamped_outliers"],
            "latest_age_hours": round(acc["latest_age_hours"], 3),
        }
    return summary


class TwitterRLEngine:
    """Persistent Python twitter-rl engine with normalized recency-weighted weight updates."""

    def __init__(
        self,
        state_dir: Optional[Path] = None,
        *,
        clock: Optional[Callable[[], datetime]] = None,
        window_size: int = DEFAULT_WINDOW_SIZE,
        max_z: float = DEFAULT_MAX_Z,
        half_life_hours: float = DEFAULT_HALF_LIFE_HOURS,
        min_weight: float = DEFAULT_MIN_RECENCY_WEIGHT,
    ):
        self.state_dir = Path(state_dir) if state_dir is not None else HOME
        self._clock = clock or (lambda: datetime.now(timezone.utc))
        self.window_size = window_size
        self.max_z = max_z
        self.half_life_hours = half_life_hours
        self.min_weight = min_weight
        self.playbook_store = PlaybookStore(state_dir=self.state_dir, clock=self._clock)

    @property
    def rl_file(self) -> Path:
        return self.state_dir / "twitter-rl.json"

    def _now_ms(self) -> int:
        dt = self._clock()
        aware = dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
        return int(aware.timestamp() * 1000)

    def load_tracked(self) -> list[dict[str, Any]]:
        raw = load_json(self.rl_file, [])
        if not isinstance(raw, list):
            return []
        return [item for item in raw if isinstance(item, dict)]

    def save_tracked(self, tweets: list[dict[str, Any]]) -> None:
        trimmed = tweets[-MAX_TRACKED_TWEETS:] if len(tweets) > MAX_TRACKED_TWEETS else list(tweets)
        save_json(self.rl_file, trimmed)

    def track_tweet(
        self,
        tweet_id: str,
        pattern: str,
        content: str,
        posted_at_ms: Optional[int] = None,
    ) -> dict[str, Any]:
        clean_id = tweet_id.strip()
        if not clean_id:
            raise ValueError("tweet_id must be a non-empty string")
        posted = posted_at_ms if isinstance(posted_at_ms, int) else self._now_ms()
        tweets = self.load_tracked()
        for existing in tweets:
            if existing.get("tweetId") == clean_id:
                existing["pattern"] = pattern
                existing["content"] = content
                existing["postedAt"] = posted
                self.save_tracked(tweets)
                return dict(existing)

        record = {
            "tweetId": clean_id,
            "pattern": pattern,
            "content": content,
            "postedAt": posted,
            "measured": False,
            "likes": 0,
            "retweets": 0,
            "replies": 0,
            "impressions": 0,
            "score": 0.0,
        }
        tweets.append(record)
        self.save_tracked(tweets)
        return dict(record)

    def record_metrics(
        self,
        tweet_id: str,
        likes: Any,
        retweets: Any,
        replies: Any,
        impressions: Any = 0,
    ) -> bool:
        tweets = self.load_tracked()
        for tweet in tweets:
            if tweet.get("tweetId") == tweet_id:
                safe_likes = safe_non_negative_metric(likes)
                safe_retweets = safe_non_negative_metric(retweets)
                safe_replies = safe_non_negative_metric(replies)
                safe_impressions = safe_non_negative_metric(impressions)
                tweet["likes"] = safe_likes
                tweet["retweets"] = safe_retweets
                tweet["replies"] = safe_replies
                tweet["impressions"] = safe_impressions
                tweet["score"] = compute_raw_reward(
                    safe_likes,
                    safe_retweets,
                    safe_replies,
                    impressions=safe_impressions,
                )
                tweet["measured"] = True
                self.save_tracked(tweets)
                return True
        return False

    def score_patterns(self, now_ts: Optional[float] = None) -> dict[str, dict[str, Any]]:
        effective_now = now_ts if now_ts is not None else (self._now_ms() / 1000.0)
        return score_patterns_with_recency(
            self.load_tracked(),
            now_ts=effective_now,
            window_size=self.window_size,
            max_z=self.max_z,
            half_life_hours=self.half_life_hours,
            min_weight=self.min_weight,
        )

    def update_pattern_weights(
        self,
        *,
        now_ts: Optional[float] = None,
        snapshot_before_update: bool = True,
        min_measured: int = 3,
        boost_threshold: float = 0.2,
        penalty_threshold: float = -0.2,
        weight_decay: float = 0.95,
        boost_step: float = 0.8,
        penalty_step: float = 0.6,
    ) -> dict[str, Any]:
        tweets = self.load_tracked()
        measured = [t for t in tweets if t.get("measured") is True]
        if len(measured) < min_measured:
            return {"updated": 0, "changes": [], "scores": {}}

        effective_now = (
            now_ts
            if now_ts is not None
            else (self._now_ms() / 1000.0 if self._clock is not None else time.time())
        )
        scores = score_patterns_with_recency(
            measured,
            now_ts=effective_now,
            window_size=self.window_size,
            max_z=self.max_z,
            half_life_hours=self.half_life_hours,
            min_weight=self.min_weight,
        )

        playbook = self.playbook_store.load_playbook()
        pre_update_copy = {
            "patterns": [dict(p) for p in playbook["patterns"]],
            "styles": [dict(s) for s in playbook["styles"]],
            "rules": list(playbook["rules"]),
            "avoid": list(playbook["avoid"]),
            "updatedAt": playbook.get("updatedAt", ""),
        }

        changes: list[str] = []
        updated = 0

        for pat in playbook["patterns"]:
            name = pat.get("name")
            if name not in scores:
                continue
            metric = scores[name]
            norm_score = metric["weighted_normalized"]
            old_weight = float(pat["avgEngagement"])
            new_weight = old_weight

            if norm_score >= boost_threshold:
                new_weight = min(10.0, old_weight * weight_decay + boost_step * (1.0 + norm_score))
            elif norm_score <= penalty_threshold:
                new_weight = max(
                    1.0, old_weight * weight_decay - penalty_step * (1.0 + abs(norm_score))
                )

            new_weight = round(new_weight, 3)
            if new_weight != round(old_weight, 3):
                pat["avgEngagement"] = new_weight
                direction = "boosted" if new_weight > old_weight else "penalized"
                changes.append(
                    f"{name}: {old_weight:.2f} -> {new_weight:.2f} "
                    f"({direction}, norm={norm_score:.2f}, z={metric['weighted_zscore']:.2f})"
                )
                updated += 1

        result: dict[str, Any] = {"updated": updated, "changes": changes, "scores": scores}
        if updated > 0:
            if snapshot_before_update:
                snap = self.playbook_store.create_snapshot(
                    reason="pre-rl-weight-update",
                    playbook=pre_update_copy,
                )
                result["snapshot_version"] = snap["version"]
            self.playbook_store.save_playbook(playbook)
        return result
