"""Deterministic topic-cluster and hook-style engagement analyzer.

Clusters posts by topic keywords and opening hook patterns, computes robust summary
statistics (median, p75, trimmed mean), and identifies top-performing vs saturated topics.
Zero network or LLM calls.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence

from agents.core.twitter_rl import compute_raw_reward, safe_non_negative_metric

DEFAULT_TRIM_RATIO = 0.2
DEFAULT_MIN_TOPIC_POSTS = 2
DEFAULT_MIN_SATURATION_POSTS = 3
DEFAULT_SATURATION_SHARE_THRESHOLD = 0.30
DEFAULT_TOP_MULTIPLIER = 1.15

DEFAULT_TOPIC_KEYWORDS: dict[str, tuple[str, ...]] = {
    "ai-agents": (
        "agent",
        "agents",
        "autonomy",
        "claude",
        "codex",
        "copilot",
        "eval",
        "evals",
        "gemini",
        "llm",
        "llms",
        "mcp",
        "openai",
        "prompt",
        "prompts",
        "rag",
        "tool-use",
    ),
    "devtools-cli": (
        "bun",
        "cargo",
        "cli",
        "debugger",
        "git",
        "linter",
        "neovim",
        "pytest",
        "ruff",
        "shell",
        "terminal",
        "tui",
        "uv",
        "vim",
        "workflow",
    ),
    "frontend-ui": (
        "browser",
        "css",
        "dom",
        "frontend",
        "hmr",
        "next.js",
        "nextjs",
        "react",
        "solid",
        "solidjs",
        "svelte",
        "tailwind",
        "typescript",
        "ui",
        "ux",
        "vite",
    ),
    "infra-devops": (
        "aws",
        "ci",
        "cloud",
        "container",
        "cron",
        "deploy",
        "docker",
        "k8s",
        "kubernetes",
        "linux",
        "monitoring",
        "pipeline",
        "queue",
    ),
    "startups-indie": (
        "customers",
        "founder",
        "founders",
        "growth",
        "indie",
        "launch",
        "mrr",
        "pricing",
        "revenue",
        "saas",
        "shipped",
        "shipping",
        "startup",
        "startups",
        "users",
    ),
    "systems-perf": (
        "async",
        "benchmark",
        "cache",
        "compiler",
        "go",
        "golang",
        "kernel",
        "latency",
        "memory",
        "postgres",
        "rust",
        "sqlite",
        "wasm",
        "zig",
    ),
}

_TOKEN_RE = re.compile(r"[a-z0-9][a-z0-9.+-]*")
_FIRST_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+|\n+")

_CONTRARIAN_RE = re.compile(
    r"^(?:unpopular opinion|hot take|stop\b|most people|everyone thinks|nobody talks about|"
    r"myth:|don'?t\b|actually,|controversial\b)",
    re.IGNORECASE,
)
_NUMBER_LIST_RE = re.compile(
    r"^(?:\d+\s+(?:things|lessons|ways|tips|rules|reasons|mistakes|steps|patterns|tools|habits)\b|"
    r"top\s+\d+\b|here are\s+\d+\b|\d+[\).:]\s+)",
    re.IGNORECASE,
)
_HOW_TO_RE = re.compile(
    r"^(?:how to\b|step-by-step\b|guide:|playbook:|framework:|checklist:|tutorial:)",
    re.IGNORECASE,
)
_QUESTION_START_RE = re.compile(
    r"^(?:why|how|what|when|who|where|which|is|are|do|does|did|should|can|could|would|have)\b",
    re.IGNORECASE,
)
_STAT_BENCHMARK_RE = re.compile(
    r"(?:\b\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?x\b|\b\d+(?:\.\d+)?\s*(?:ms|kb|mb|gb|sec|seconds|mins|minutes|hours|days)\b)",
    re.IGNORECASE,
)
_STORY_BUILD_RE = re.compile(
    r"^(?:i built\b|i spent\b|i tried\b|we built\b|we shipped\b|we rebuilt\b|today i\b|"
    r"yesterday i\b|last week\b|after \d+\b|just shipped\b|shipped\b)",
    re.IGNORECASE,
)
_CALLOUT_RE = re.compile(
    r"^(?:if you\b|builders\b|devs\b|engineers\b|founders\b|reminder:|psa:|pro tip:)",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class ClassifiedPost:
    post_id: str
    text: str
    topic: str
    matched_keywords: tuple[str, ...]
    hook_style: str
    score: float
    timestamp: float
    likes: float
    retweets: float
    replies: float


@dataclass(frozen=True)
class EngagementStats:
    count: int
    mean: float
    median: float
    p75: float
    trimmed_mean: float
    min_score: float
    max_score: float
    total_likes: float
    total_retweets: float
    total_replies: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "count": self.count,
            "mean": self.mean,
            "median": self.median,
            "p75": self.p75,
            "trimmedMean": self.trimmed_mean,
            "minScore": self.min_score,
            "maxScore": self.max_score,
            "totalLikes": self.total_likes,
            "totalRetweets": self.total_retweets,
            "totalReplies": self.total_replies,
        }


@dataclass(frozen=True)
class TopicClusterMetrics:
    topic: str
    status: str  # "top_performing" | "saturated" | "emerging" | "underperforming" | "steady"
    share: float
    recent_share: float
    momentum: float
    stats: EngagementStats
    top_hooks: tuple[str, ...]
    saturation_reasons: tuple[str, ...] = field(default_factory=tuple)

    def to_dict(self) -> dict[str, Any]:
        return {
            "topic": self.topic,
            "status": self.status,
            "share": self.share,
            "recentShare": self.recent_share,
            "momentum": self.momentum,
            "stats": self.stats.to_dict(),
            "topHooks": list(self.top_hooks),
            "saturationReasons": list(self.saturation_reasons),
        }


@dataclass(frozen=True)
class HookStyleMetrics:
    hook_style: str
    share: float
    stats: EngagementStats
    top_topics: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "hookStyle": self.hook_style,
            "share": self.share,
            "stats": self.stats.to_dict(),
            "topTopics": list(self.top_topics),
        }


@dataclass(frozen=True)
class TopicHookCombo:
    topic: str
    hook_style: str
    count: int
    median: float
    p75: float
    trimmed_mean: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "topic": self.topic,
            "hookStyle": self.hook_style,
            "count": self.count,
            "median": self.median,
            "p75": self.p75,
            "trimmedMean": self.trimmed_mean,
        }


@dataclass(frozen=True)
class TopicAnalyticsReport:
    total_posts: int
    overall: EngagementStats
    topics: tuple[TopicClusterMetrics, ...]
    hooks: tuple[HookStyleMetrics, ...]
    top_performing_topics: tuple[str, ...]
    saturated_topics: tuple[str, ...]
    underperforming_topics: tuple[str, ...]
    emerging_topics: tuple[str, ...]
    top_combos: tuple[TopicHookCombo, ...]
    recommendations: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "totalPosts": self.total_posts,
            "overall": self.overall.to_dict(),
            "topics": [t.to_dict() for t in self.topics],
            "hooks": [h.to_dict() for h in self.hooks],
            "topPerformingTopics": list(self.top_performing_topics),
            "saturatedTopics": list(self.saturated_topics),
            "underperformingTopics": list(self.underperforming_topics),
            "emergingTopics": list(self.emerging_topics),
            "topCombos": [c.to_dict() for c in self.top_combos],
            "recommendations": list(self.recommendations),
        }


def _round4(value: float) -> float:
    if not math.isfinite(value):
        return 0.0
    return round(float(value), 4)


def _safe_float(value: Any) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value):
        return None
    return float(value)


def _parse_timestamp(value: Any, fallback_index: int) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value):
        raw = float(value)
        return raw / 1000.0 if raw >= 1e11 else raw
    if isinstance(value, str) and value.strip():
        raw_str = value.strip()
        try:
            iso = raw_str[:-1] + "+00:00" if raw_str.endswith("Z") else raw_str
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            pass
    return float(fallback_index)


def compute_percentile(values: Sequence[float], quantile: float) -> float:
    """Compute deterministic linear-interpolation percentile for quantile in [0, 1]."""
    clean = sorted(v for v in values if math.isfinite(v))
    if not clean:
        return 0.0
    if len(clean) == 1:
        return _round4(clean[0])
    q = max(0.0, min(1.0, float(quantile)))
    pos = q * (len(clean) - 1)
    lower = int(math.floor(pos))
    upper = int(math.ceil(pos))
    if lower == upper:
        return _round4(clean[lower])
    frac = pos - lower
    return _round4(clean[lower] + (clean[upper] - clean[lower]) * frac)


def compute_median(values: Sequence[float]) -> float:
    return compute_percentile(values, 0.5)


def compute_p75(values: Sequence[float]) -> float:
    return compute_percentile(values, 0.75)


def compute_trimmed_mean(
    values: Sequence[float],
    *,
    trim_ratio: float = DEFAULT_TRIM_RATIO,
) -> float:
    """Compute symmetric trimmed mean dropping floor(n * trim_ratio) from each tail."""
    clean = sorted(v for v in values if math.isfinite(v))
    n = len(clean)
    if n == 0:
        return 0.0
    safe_ratio = max(0.0, min(0.49, float(trim_ratio)))
    trim_count = int(math.floor(n * safe_ratio))
    if trim_count > 0 and (n - 2 * trim_count) >= 1:
        sliced = clean[trim_count : n - trim_count]
    else:
        sliced = clean
    return _round4(sum(sliced) / len(sliced))


def compute_engagement_stats(
    posts: Sequence[ClassifiedPost],
    *,
    trim_ratio: float = DEFAULT_TRIM_RATIO,
) -> EngagementStats:
    if not posts:
        return EngagementStats(
            count=0,
            mean=0.0,
            median=0.0,
            p75=0.0,
            trimmed_mean=0.0,
            min_score=0.0,
            max_score=0.0,
            total_likes=0.0,
            total_retweets=0.0,
            total_replies=0.0,
        )

    scores = [p.score for p in posts]
    return EngagementStats(
        count=len(scores),
        mean=_round4(sum(scores) / len(scores)),
        median=compute_median(scores),
        p75=compute_p75(scores),
        trimmed_mean=compute_trimmed_mean(scores, trim_ratio=trim_ratio),
        min_score=_round4(min(scores)),
        max_score=_round4(max(scores)),
        total_likes=_round4(sum(p.likes for p in posts)),
        total_retweets=_round4(sum(p.retweets for p in posts)),
        total_replies=_round4(sum(p.replies for p in posts)),
    )


def _normalize_slug(value: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", value.strip().lower()).strip("-")
    return slug or "general"


def classify_topic(
    text: str,
    *,
    explicit_topic: Optional[str] = None,
    tags: Optional[Sequence[str]] = None,
    topic_keywords: Optional[Mapping[str, Sequence[str]]] = None,
) -> tuple[str, tuple[str, ...]]:
    """Assign a deterministic topic cluster using explicit metadata or keyword taxonomy."""
    if isinstance(explicit_topic, str) and explicit_topic.strip():
        return _normalize_slug(explicit_topic), ()

    taxonomy = topic_keywords if topic_keywords is not None else DEFAULT_TOPIC_KEYWORDS
    lowered = text.lower()
    tokens = set(_TOKEN_RE.findall(lowered))

    best_topic = ""
    best_score = 0
    best_matches: tuple[str, ...] = ()

    for topic_name in sorted(taxonomy.keys()):
        keywords = taxonomy[topic_name]
        matched: list[str] = []
        score = 0
        for raw_kw in keywords:
            kw = raw_kw.strip().lower()
            if not kw:
                continue
            if " " in kw:
                if kw in lowered:
                    matched.append(kw)
                    score += 2
            elif kw in tokens:
                matched.append(kw)
                score += 1

        if score > best_score:
            best_score = score
            best_topic = _normalize_slug(topic_name)
            best_matches = tuple(sorted(set(matched)))

    if best_score > 0:
        return best_topic, best_matches

    if tags:
        for tag in tags:
            if isinstance(tag, str) and tag.strip():
                return _normalize_slug(tag), ()

    return "general", ()


def classify_hook_style(
    text: str,
    *,
    explicit_hook: Optional[str] = None,
) -> str:
    """Classify the opening hook pattern of a post deterministically."""
    if isinstance(explicit_hook, str) and explicit_hook.strip():
        return _normalize_slug(explicit_hook).replace("-", "_")

    cleaned = text.strip()
    if not cleaned:
        return "statement"

    opening = _FIRST_SENTENCE_SPLIT_RE.split(cleaned, maxsplit=1)[0].strip()

    if _CONTRARIAN_RE.search(opening):
        return "contrarian"
    if _NUMBER_LIST_RE.search(opening):
        return "number_list"
    if _HOW_TO_RE.search(opening):
        return "how_to"
    if opening.endswith("?") or _QUESTION_START_RE.search(opening):
        return "question"
    if _STORY_BUILD_RE.search(opening):
        return "story_build"
    if _STAT_BENCHMARK_RE.search(opening):
        return "stat_benchmark"
    if _CALLOUT_RE.search(opening):
        return "callout"
    return "statement"


def _extract_post_record(
    raw: Mapping[str, Any],
    index: int,
    *,
    topic_keywords: Optional[Mapping[str, Sequence[str]]] = None,
) -> Optional[ClassifiedPost]:
    text_raw = raw.get("text") or raw.get("content") or raw.get("body") or ""
    text = str(text_raw).strip()
    if not text:
        return None

    post_id = str(raw.get("id") or raw.get("tweetId") or raw.get("tweet_id") or f"post-{index + 1}")

    metrics = raw.get("metrics") if isinstance(raw.get("metrics"), Mapping) else {}
    likes = safe_non_negative_metric(raw.get("likes", metrics.get("likes", 0)))
    retweets = safe_non_negative_metric(raw.get("retweets", metrics.get("retweets", 0)))
    replies = safe_non_negative_metric(raw.get("replies", metrics.get("replies", 0)))
    bookmarks = safe_non_negative_metric(raw.get("bookmarks", metrics.get("bookmarks", 0)))
    impressions = safe_non_negative_metric(raw.get("impressions", metrics.get("impressions", 0)))

    explicit_score = _safe_float(raw.get("score"))
    if explicit_score is None:
        explicit_score = _safe_float(metrics.get("score"))
    score = (
        _round4(explicit_score)
        if explicit_score is not None
        else _round4(
            compute_raw_reward(
                likes=likes,
                retweets=retweets,
                replies=replies,
                bookmarks=bookmarks,
                impressions=impressions,
            )
        )
    )

    explicit_topic = raw.get("topic")
    if not isinstance(explicit_topic, str):
        explicit_topic = None
    raw_tags = raw.get("tags")
    tags = (
        [t for t in raw_tags if isinstance(t, str)]
        if isinstance(raw_tags, Sequence) and not isinstance(raw_tags, str)
        else None
    )

    topic, matched_keywords = classify_topic(
        text,
        explicit_topic=explicit_topic,
        tags=tags,
        topic_keywords=topic_keywords,
    )

    explicit_hook = raw.get("hook_style") or raw.get("hookStyle") or raw.get("pattern")
    if not isinstance(explicit_hook, str):
        explicit_hook = None
    hook_style = classify_hook_style(text, explicit_hook=explicit_hook)

    ts = _parse_timestamp(
        raw.get("createdAt")
        or raw.get("created_at")
        or raw.get("postedAt")
        or raw.get("posted_at")
        or raw.get("ts"),
        index,
    )

    return ClassifiedPost(
        post_id=post_id,
        text=text,
        topic=topic,
        matched_keywords=matched_keywords,
        hook_style=hook_style,
        score=score,
        timestamp=ts,
        likes=likes,
        retweets=retweets,
        replies=replies,
    )


def load_posts_from_rl_state(rl_path: Path | str) -> list[dict[str, Any]]:
    """Load measured tracked posts from a local twitter-rl.json file."""
    path = Path(rl_path)
    if not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []

    tracked = data.get("tracked") if isinstance(data, Mapping) else None
    if not isinstance(tracked, list):
        return []

    records: list[dict[str, Any]] = []
    for entry in tracked:
        if not isinstance(entry, Mapping):
            continue
        if (
            not entry.get("measured")
            and entry.get("metrics") is None
            and entry.get("score") is None
        ):
            continue
        records.append(dict(entry))
    return records


def analyze_topic_engagement(
    posts: Sequence[Mapping[str, Any]],
    *,
    topic_keywords: Optional[Mapping[str, Sequence[str]]] = None,
    trim_ratio: float = DEFAULT_TRIM_RATIO,
    min_topic_posts: int = DEFAULT_MIN_TOPIC_POSTS,
    min_saturation_posts: int = DEFAULT_MIN_SATURATION_POSTS,
    saturation_share_threshold: float = DEFAULT_SATURATION_SHARE_THRESHOLD,
    top_multiplier: float = DEFAULT_TOP_MULTIPLIER,
) -> TopicAnalyticsReport:
    """Cluster posts by topic and hook style, compute robust stats, and classify topics."""
    classified: list[ClassifiedPost] = []
    for idx, raw in enumerate(posts):
        if not isinstance(raw, Mapping):
            continue
        rec = _extract_post_record(raw, idx, topic_keywords=topic_keywords)
        if rec is not None:
            classified.append(rec)

    if not classified:
        empty_stats = compute_engagement_stats([], trim_ratio=trim_ratio)
        return TopicAnalyticsReport(
            total_posts=0,
            overall=empty_stats,
            topics=(),
            hooks=(),
            top_performing_topics=(),
            saturated_topics=(),
            underperforming_topics=(),
            emerging_topics=(),
            top_combos=(),
            recommendations=("No measurable posts available for topic analysis.",),
        )

    # Sort chronologically with stable deterministic tie-breaker for momentum calculations.
    ordered = sorted(classified, key=lambda p: (p.timestamp, p.post_id))
    total_posts = len(ordered)
    overall = compute_engagement_stats(ordered, trim_ratio=trim_ratio)

    recent_window_size = max(1, math.ceil(total_posts / 2))
    recent_slice = ordered[-recent_window_size:]

    by_topic: dict[str, list[ClassifiedPost]] = {}
    by_hook: dict[str, list[ClassifiedPost]] = {}
    by_combo: dict[tuple[str, str], list[ClassifiedPost]] = {}
    recent_topic_counts: dict[str, int] = {}

    for post in ordered:
        by_topic.setdefault(post.topic, []).append(post)
        by_hook.setdefault(post.hook_style, []).append(post)
        by_combo.setdefault((post.topic, post.hook_style), []).append(post)

    for post in recent_slice:
        recent_topic_counts[post.topic] = recent_topic_counts.get(post.topic, 0) + 1

    topic_metrics: list[TopicClusterMetrics] = []
    for topic_name in sorted(by_topic.keys()):
        items = by_topic[topic_name]
        stats = compute_engagement_stats(items, trim_ratio=trim_ratio)
        share = _round4(len(items) / total_posts)
        recent_share = _round4(recent_topic_counts.get(topic_name, 0) / recent_window_size)

        # Chronological momentum: median of second half minus median of first half.
        if len(items) >= 4:
            mid = len(items) // 2
            first_med = compute_median([p.score for p in items[:mid]])
            second_med = compute_median([p.score for p in items[mid:]])
            momentum = _round4(second_med - first_med)
        elif len(items) >= 2:
            momentum = _round4(items[-1].score - items[0].score)
        else:
            momentum = 0.0

        # Rank hooks inside this topic by median then count then name.
        hook_groups: dict[str, list[ClassifiedPost]] = {}
        for item in items:
            hook_groups.setdefault(item.hook_style, []).append(item)
        ranked_hooks = sorted(
            hook_groups.keys(),
            key=lambda h: (
                -compute_median([p.score for p in hook_groups[h]]),
                -len(hook_groups[h]),
                h,
            ),
        )

        # Saturation detection: high share/volume with flat/declining or sub-benchmark returns.
        sat_reasons: list[str] = []
        if len(items) >= min_saturation_posts:
            high_volume = share >= saturation_share_threshold or recent_share >= (
                saturation_share_threshold + 0.1
            )
            declining = len(items) >= 4 and momentum < 0.0
            below_benchmark = (
                stats.median <= overall.median and stats.trimmed_mean <= overall.trimmed_mean
            )
            if high_volume and below_benchmark:
                sat_reasons.append(
                    f"high volume ({int(round(share * 100))}% share) with below-benchmark median ({stats.median} vs {overall.median})"
                )
            if high_volume and declining:
                sat_reasons.append(
                    f"high volume ({int(round(share * 100))}% share) with negative momentum ({momentum})"
                )
            if (
                not sat_reasons
                and len(items) >= (min_saturation_posts + 1)
                and declining
                and overall.median > 0
                and momentum <= -(overall.median * 0.15)
            ):
                sat_reasons.append(f"steep engagement decay ({momentum} median drop)")

        if sat_reasons:
            status = "saturated"
        elif len(items) >= min_topic_posts and (
            (
                stats.median >= (overall.median * top_multiplier)
                or stats.p75 >= (overall.p75 * top_multiplier)
            )
            and stats.trimmed_mean >= overall.trimmed_mean
            and stats.median > 0
        ):
            status = "top_performing"
        elif len(items) < min_topic_posts and stats.median > overall.median:
            status = "emerging"
        elif (
            len(items) >= min_topic_posts
            and stats.median < (overall.median * 0.85)
            and stats.trimmed_mean < overall.trimmed_mean
        ):
            status = "underperforming"
        else:
            status = "steady"

        topic_metrics.append(
            TopicClusterMetrics(
                topic=topic_name,
                status=status,
                share=share,
                recent_share=recent_share,
                momentum=momentum,
                stats=stats,
                top_hooks=tuple(ranked_hooks[:3]),
                saturation_reasons=tuple(sat_reasons),
            )
        )

    topic_metrics.sort(
        key=lambda t: (-t.stats.trimmed_mean, -t.stats.median, -t.stats.p75, t.topic)
    )

    hook_metrics: list[HookStyleMetrics] = []
    for hook_name in sorted(by_hook.keys()):
        items = by_hook[hook_name]
        stats = compute_engagement_stats(items, trim_ratio=trim_ratio)
        share = _round4(len(items) / total_posts)
        topic_groups: dict[str, list[ClassifiedPost]] = {}
        for item in items:
            topic_groups.setdefault(item.topic, []).append(item)
        ranked_topics = sorted(
            topic_groups.keys(),
            key=lambda t: (
                -compute_median([p.score for p in topic_groups[t]]),
                -len(topic_groups[t]),
                t,
            ),
        )
        hook_metrics.append(
            HookStyleMetrics(
                hook_style=hook_name,
                share=share,
                stats=stats,
                top_topics=tuple(ranked_topics[:3]),
            )
        )

    hook_metrics.sort(
        key=lambda h: (-h.stats.trimmed_mean, -h.stats.median, -h.stats.p75, h.hook_style)
    )

    combos: list[TopicHookCombo] = []
    for (topic_name, hook_name), items in by_combo.items():
        if len(items) < min_topic_posts:
            continue
        scores = [p.score for p in items]
        combos.append(
            TopicHookCombo(
                topic=topic_name,
                hook_style=hook_name,
                count=len(items),
                median=compute_median(scores),
                p75=compute_p75(scores),
                trimmed_mean=compute_trimmed_mean(scores, trim_ratio=trim_ratio),
            )
        )
    combos.sort(key=lambda c: (-c.trimmed_mean, -c.median, -c.count, c.topic, c.hook_style))

    top_performing = tuple(t.topic for t in topic_metrics if t.status == "top_performing")
    saturated = tuple(t.topic for t in topic_metrics if t.status == "saturated")
    underperforming = tuple(t.topic for t in topic_metrics if t.status == "underperforming")
    emerging = tuple(t.topic for t in topic_metrics if t.status == "emerging")

    recommendations: list[str] = []
    if top_performing:
        recommendations.append(
            f"Double down on top-performing topics: {', '.join(top_performing[:3])}."
        )
    if saturated:
        recommendations.append(
            f"Reduce frequency or refresh angles for saturated topics: {', '.join(saturated[:3])}."
        )
    if emerging:
        recommendations.append(
            f"Run follow-up tests on emerging high-signal topics: {', '.join(emerging[:3])}."
        )
    if hook_metrics:
        best_hook = hook_metrics[0]
        recommendations.append(
            f"Lead with '{best_hook.hook_style}' hooks (median={best_hook.stats.median}, p75={best_hook.stats.p75})."
        )

    return TopicAnalyticsReport(
        total_posts=total_posts,
        overall=overall,
        topics=tuple(topic_metrics),
        hooks=tuple(hook_metrics),
        top_performing_topics=top_performing,
        saturated_topics=saturated,
        underperforming_topics=underperforming,
        emerging_topics=emerging,
        top_combos=tuple(combos[:5]),
        recommendations=tuple(recommendations),
    )


def format_topic_analytics_markdown(report: TopicAnalyticsReport) -> str:
    """Render a deterministic Markdown summary of topic and hook analytics."""
    lines: list[str] = [
        "# Topic and Hook Engagement Analytics",
        "",
        f"- Total posts analyzed: {report.total_posts}",
        f"- Overall median: {report.overall.median} | p75: {report.overall.p75} | trimmed mean: {report.overall.trimmed_mean}",
        f"- Top-performing topics: {', '.join(report.top_performing_topics) or 'none'}",
        f"- Saturated topics: {', '.join(report.saturated_topics) or 'none'}",
        "",
        "## Topic Clusters",
        "",
        "| Topic | Status | Posts | Share | Median | P75 | Trimmed Mean | Momentum |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for t in report.topics:
        lines.append(
            f"| {t.topic} | {t.status} | {t.stats.count} | {int(round(t.share * 100))}% | "
            f"{t.stats.median} | {t.stats.p75} | {t.stats.trimmed_mean} | {t.momentum} |"
        )

    lines.extend(
        [
            "",
            "## Hook Styles",
            "",
            "| Hook Style | Posts | Share | Median | P75 | Trimmed Mean |",
            "| --- | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for h in report.hooks:
        lines.append(
            f"| {h.hook_style} | {h.stats.count} | {int(round(h.share * 100))}% | "
            f"{h.stats.median} | {h.stats.p75} | {h.stats.trimmed_mean} |"
        )

    if report.recommendations:
        lines.extend(["", "## Recommendations", ""])
        for rec in report.recommendations:
            lines.append(f"- {rec}")

    return "\n".join(lines)
