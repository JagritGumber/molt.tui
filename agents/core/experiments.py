"""Offline A/B draft experiment tracker and deterministic engagement comparator.

Compares control vs variant engagement samples deterministically (mean, median,
std dev, delta %, sample-size guard, and status verdict) with atomic JSON
persistence and zero network or LLM calls.
"""

from __future__ import annotations

import json
import math
import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence, Union

from agents.core.twitter_rl import compute_raw_reward

DEFAULT_MIN_SAMPLES_PER_ARM = 5
DEFAULT_MIN_DELTA_PCT = 5.0
VALID_ARMS = ("control", "variant")
VALID_PRIMARY_METRICS = ("mean", "median")

SampleInput = Union[int, float, "ExperimentSample", Mapping[str, Any]]


def _round4(value: float) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return 0.0
    rounded = round(float(value), 4)
    return 0.0 if rounded == 0.0 else rounded


def _round2(value: float) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return 0.0
    rounded = round(float(value), 2)
    return 0.0 if rounded == 0.0 else rounded


@dataclass(frozen=True)
class ExperimentSample:
    sample_id: str
    arm: str
    score: float
    created_at: Optional[str] = None
    label: Optional[str] = None
    metrics: Optional[dict[str, float]] = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "sampleId": self.sample_id,
            "arm": self.arm,
            "score": _round4(self.score),
        }
        if self.created_at:
            out["createdAt"] = self.created_at
        if self.label:
            out["label"] = self.label
        if self.metrics:
            out["metrics"] = {k: _round4(v) for k, v in sorted(self.metrics.items())}
        return out


@dataclass(frozen=True)
class ArmStats:
    arm: str
    sample_size: int
    mean: float
    median: float
    std_dev: float
    min_score: float
    max_score: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "arm": self.arm,
            "sampleSize": self.sample_size,
            "mean": self.mean,
            "median": self.median,
            "stdDev": self.std_dev,
            "minScore": self.min_score,
            "maxScore": self.max_score,
        }


@dataclass(frozen=True)
class ExperimentConfig:
    min_samples_per_arm: int = DEFAULT_MIN_SAMPLES_PER_ARM
    min_delta_pct: float = DEFAULT_MIN_DELTA_PCT
    primary_metric: str = "mean"
    require_consistent_median: bool = False

    def __post_init__(self) -> None:
        if self.primary_metric not in VALID_PRIMARY_METRICS:
            raise ValueError(
                f"Invalid primary_metric '{self.primary_metric}'. "
                f"Expected one of {VALID_PRIMARY_METRICS}."
            )


@dataclass(frozen=True)
class ExperimentEvaluation:
    experiment_id: str
    name: str
    control: ArmStats
    variant: ArmStats
    mean_delta: float
    mean_delta_pct: Optional[float]
    median_delta: float
    median_delta_pct: Optional[float]
    primary_metric: str
    primary_delta: float
    primary_delta_pct: Optional[float]
    sample_size_guard_passed: bool
    min_samples_per_arm: int
    samples_needed_control: int
    samples_needed_variant: int
    status: str
    winner: Optional[str]
    reason: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "experimentId": self.experiment_id,
            "name": self.name,
            "control": self.control.to_dict(),
            "variant": self.variant.to_dict(),
            "meanDelta": self.mean_delta,
            "meanDeltaPct": self.mean_delta_pct,
            "medianDelta": self.median_delta,
            "medianDeltaPct": self.median_delta_pct,
            "primaryMetric": self.primary_metric,
            "primaryDelta": self.primary_delta,
            "primaryDeltaPct": self.primary_delta_pct,
            "sampleSizeGuardPassed": self.sample_size_guard_passed,
            "minSamplesPerArm": self.min_samples_per_arm,
            "samplesNeededControl": self.samples_needed_control,
            "samplesNeededVariant": self.samples_needed_variant,
            "status": self.status,
            "winner": self.winner,
            "reason": self.reason,
        }


@dataclass
class ExperimentRecord:
    experiment_id: str
    name: str
    hypothesis: str = ""
    config: ExperimentConfig = field(default_factory=ExperimentConfig)
    samples: list[ExperimentSample] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "experimentId": self.experiment_id,
            "name": self.name,
            "hypothesis": self.hypothesis,
            "config": {
                "minSamplesPerArm": self.config.min_samples_per_arm,
                "minDeltaPct": self.config.min_delta_pct,
                "primaryMetric": self.config.primary_metric,
                "requireConsistentMedian": self.config.require_consistent_median,
            },
            "samples": [s.to_dict() for s in self.samples],
        }


def compute_median(values: Sequence[float]) -> float:
    clean = sorted(
        float(v)
        for v in values
        if not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)
    )
    n = len(clean)
    if n == 0:
        return 0.0
    mid = n // 2
    if n % 2 == 1:
        return _round4(clean[mid])
    return _round4((clean[mid - 1] + clean[mid]) / 2.0)


def compute_arm_stats(arm: str, scores: Sequence[float]) -> ArmStats:
    clean = [
        float(v)
        for v in scores
        if not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)
    ]
    n = len(clean)
    if n == 0:
        return ArmStats(
            arm=arm,
            sample_size=0,
            mean=0.0,
            median=0.0,
            std_dev=0.0,
            min_score=0.0,
            max_score=0.0,
        )

    mean_val = sum(clean) / n
    variance = sum((v - mean_val) ** 2 for v in clean) / n
    return ArmStats(
        arm=arm,
        sample_size=n,
        mean=_round4(mean_val),
        median=compute_median(clean),
        std_dev=_round4(math.sqrt(variance)),
        min_score=_round4(min(clean)),
        max_score=_round4(max(clean)),
    )


def compute_delta_pct(control_value: float, variant_value: float) -> Optional[float]:
    if not (math.isfinite(control_value) and math.isfinite(variant_value)):
        return None
    if control_value == 0.0:
        return 0.0 if variant_value == 0.0 else None
    return _round2(((variant_value - control_value) / abs(control_value)) * 100.0)


def _extract_score(item: SampleInput) -> Optional[float]:
    if isinstance(item, ExperimentSample):
        return float(item.score) if math.isfinite(item.score) else None
    if isinstance(item, bool):
        return None
    if isinstance(item, (int, float)):
        return float(item) if math.isfinite(item) else None
    if isinstance(item, Mapping):
        raw_score = item.get("score")
        if (
            not isinstance(raw_score, bool)
            and isinstance(raw_score, (int, float))
            and math.isfinite(raw_score)
        ):
            return float(raw_score)
        metrics = item.get("metrics")
        source = metrics if isinstance(metrics, Mapping) else item
        metric_keys = ("likes", "replies", "reposts", "retweets", "bookmarks", "impressions")
        if any(k in source for k in metric_keys):
            return float(
                compute_raw_reward(
                    likes=source.get("likes", 0),
                    replies=source.get("replies", 0),
                    retweets=source.get("reposts", source.get("retweets", 0)),
                    bookmarks=source.get("bookmarks", 0),
                )
            )
    return None


def evaluate_ab_experiment(
    control_samples: Sequence[SampleInput],
    variant_samples: Sequence[SampleInput],
    *,
    experiment_id: str = "exp-1",
    name: str = "",
    config: Optional[ExperimentConfig] = None,
) -> ExperimentEvaluation:
    """Compare control vs variant samples deterministically with sample-size guard."""
    cfg = config or ExperimentConfig()
    min_n = max(1, int(cfg.min_samples_per_arm))
    min_delta_pct = max(0.0, float(cfg.min_delta_pct)) if math.isfinite(cfg.min_delta_pct) else 5.0

    control_scores = [s for item in control_samples if (s := _extract_score(item)) is not None]
    variant_scores = [s for item in variant_samples if (s := _extract_score(item)) is not None]

    control_stats = compute_arm_stats("control", control_scores)
    variant_stats = compute_arm_stats("variant", variant_scores)

    mean_delta = _round4(variant_stats.mean - control_stats.mean)
    mean_delta_pct = compute_delta_pct(control_stats.mean, variant_stats.mean)
    median_delta = _round4(variant_stats.median - control_stats.median)
    median_delta_pct = compute_delta_pct(control_stats.median, variant_stats.median)

    if cfg.primary_metric == "median":
        primary_delta = median_delta
        primary_delta_pct = median_delta_pct
    else:
        primary_delta = mean_delta
        primary_delta_pct = mean_delta_pct

    needed_control = max(0, min_n - control_stats.sample_size)
    needed_variant = max(0, min_n - variant_stats.sample_size)
    guard_passed = needed_control == 0 and needed_variant == 0

    if not guard_passed:
        status = "insufficient_data"
        winner = None
        reason = (
            f"Sample-size guard requires at least {min_n} samples per arm "
            f"(control={control_stats.sample_size}, variant={variant_stats.sample_size})."
        )
    elif (
        cfg.require_consistent_median
        and cfg.primary_metric == "mean"
        and ((mean_delta > 0 and median_delta < 0) or (mean_delta < 0 and median_delta > 0))
    ):
        status = "inconclusive"
        winner = None
        reason = (
            f"Mean delta ({mean_delta:+.4f}) and median delta ({median_delta:+.4f}) "
            "disagree in direction."
        )
    elif primary_delta == 0.0:
        status = "inconclusive"
        winner = None
        reason = f"No difference in {cfg.primary_metric} between control and variant."
    elif primary_delta_pct is None:
        if primary_delta > 0:
            status = "variant_wins"
            winner = "variant"
            reason = (
                f"Variant outperformed zero control {cfg.primary_metric} baseline "
                f"({primary_delta:+.4f})."
            )
        else:
            status = "control_wins"
            winner = "control"
            reason = (
                f"Control outperformed variant relative to zero {cfg.primary_metric} baseline "
                f"({primary_delta:+.4f})."
            )
    elif primary_delta_pct >= min_delta_pct and primary_delta > 0:
        status = "variant_wins"
        winner = "variant"
        reason = (
            f"Variant {cfg.primary_metric} improved by {primary_delta_pct:+.2f}% "
            f"(threshold >= {min_delta_pct:.2f}%)."
        )
    elif primary_delta_pct <= -min_delta_pct and primary_delta < 0:
        status = "control_wins"
        winner = "control"
        reason = (
            f"Variant {cfg.primary_metric} regressed by {primary_delta_pct:+.2f}% "
            f"(threshold <= -{min_delta_pct:.2f}%)."
        )
    else:
        status = "inconclusive"
        winner = None
        reason = (
            f"Observed {cfg.primary_metric} delta ({primary_delta_pct:+.2f}%) is within "
            f"+/-{min_delta_pct:.2f}% threshold."
        )

    return ExperimentEvaluation(
        experiment_id=experiment_id,
        name=name or experiment_id,
        control=control_stats,
        variant=variant_stats,
        mean_delta=mean_delta,
        mean_delta_pct=mean_delta_pct,
        median_delta=median_delta,
        median_delta_pct=median_delta_pct,
        primary_metric=cfg.primary_metric,
        primary_delta=primary_delta,
        primary_delta_pct=primary_delta_pct,
        sample_size_guard_passed=guard_passed,
        min_samples_per_arm=min_n,
        samples_needed_control=needed_control,
        samples_needed_variant=needed_variant,
        status=status,
        winner=winner,
        reason=reason,
    )


class ExperimentTracker:
    """In-memory and JSON-backed offline A/B draft experiment store."""

    def __init__(self) -> None:
        self._experiments: dict[str, ExperimentRecord] = {}

    def create_experiment(
        self,
        experiment_id: str,
        *,
        name: str = "",
        hypothesis: str = "",
        config: Optional[ExperimentConfig] = None,
    ) -> ExperimentRecord:
        clean_id = experiment_id.strip()
        if not clean_id:
            raise ValueError("experiment_id must be non-empty")
        if clean_id in self._experiments:
            raise ValueError(f"Experiment '{clean_id}' already exists")
        record = ExperimentRecord(
            experiment_id=clean_id,
            name=name.strip() or clean_id,
            hypothesis=hypothesis.strip(),
            config=config or ExperimentConfig(),
        )
        self._experiments[clean_id] = record
        return record

    def get_experiment(self, experiment_id: str) -> ExperimentRecord:
        if experiment_id not in self._experiments:
            raise KeyError(f"Unknown experiment '{experiment_id}'")
        return self._experiments[experiment_id]

    def list_experiment_ids(self) -> list[str]:
        return sorted(self._experiments.keys())

    def record_sample(
        self,
        experiment_id: str,
        *,
        arm: str,
        score: Optional[float] = None,
        metrics: Optional[Mapping[str, Any]] = None,
        sample_id: Optional[str] = None,
        created_at: Optional[str] = None,
        label: Optional[str] = None,
    ) -> ExperimentSample:
        record = self.get_experiment(experiment_id)
        normalized_arm = arm.strip().lower()
        if normalized_arm not in VALID_ARMS:
            raise ValueError(f"Invalid arm '{arm}'. Expected one of {VALID_ARMS}.")

        resolved_score: Optional[float] = None
        if score is not None:
            resolved_score = _extract_score(score)
        elif metrics is not None:
            resolved_score = _extract_score(metrics)

        if resolved_score is None:
            raise ValueError("Either a finite score or engagement metrics must be provided")

        sid = (
            sample_id.strip()
            if isinstance(sample_id, str) and sample_id.strip()
            else f"{experiment_id}-{normalized_arm}-{len(record.samples) + 1}"
        )
        clean_metrics: Optional[dict[str, float]] = None
        if isinstance(metrics, Mapping):
            clean_metrics = {
                str(k): float(v)
                for k, v in metrics.items()
                if not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)
            }

        sample = ExperimentSample(
            sample_id=sid,
            arm=normalized_arm,
            score=_round4(resolved_score),
            created_at=created_at,
            label=label,
            metrics=clean_metrics,
        )
        record.samples.append(sample)
        return sample

    def evaluate(self, experiment_id: str) -> ExperimentEvaluation:
        record = self.get_experiment(experiment_id)
        control = [s for s in record.samples if s.arm == "control"]
        variant = [s for s in record.samples if s.arm == "variant"]
        return evaluate_ab_experiment(
            control,
            variant,
            experiment_id=record.experiment_id,
            name=record.name,
            config=record.config,
        )

    def evaluate_all(self) -> list[ExperimentEvaluation]:
        return [self.evaluate(exp_id) for exp_id in self.list_experiment_ids()]

    def to_dict(self) -> dict[str, Any]:
        return {
            "version": 1,
            "experiments": [
                self._experiments[exp_id].to_dict() for exp_id in self.list_experiment_ids()
            ],
        }

    def save(self, file_path: str | Path) -> Path:
        path = Path(file_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(self.to_dict(), indent=2, sort_keys=True) + "\n"
        fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".experiments.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
            os.replace(tmp_name, path)
        except Exception:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)
            raise
        return path

    @classmethod
    def load(cls, file_path: str | Path) -> ExperimentTracker:
        tracker = cls()
        path = Path(file_path)
        if not path.exists():
            return tracker

        raw = json.loads(path.read_text(encoding="utf-8"))
        experiments = raw.get("experiments", []) if isinstance(raw, dict) else []
        for item in experiments:
            if not isinstance(item, dict):
                continue
            exp_id = str(item.get("experimentId", "")).strip()
            if not exp_id:
                continue
            cfg_raw = item.get("config", {})
            cfg_map = cfg_raw if isinstance(cfg_raw, dict) else {}
            cfg = ExperimentConfig(
                min_samples_per_arm=int(
                    cfg_map.get("minSamplesPerArm", DEFAULT_MIN_SAMPLES_PER_ARM)
                ),
                min_delta_pct=float(cfg_map.get("minDeltaPct", DEFAULT_MIN_DELTA_PCT)),
                primary_metric=str(cfg_map.get("primaryMetric", "mean")),
                require_consistent_median=bool(cfg_map.get("requireConsistentMedian", False)),
            )
            tracker.create_experiment(
                exp_id,
                name=str(item.get("name", exp_id)),
                hypothesis=str(item.get("hypothesis", "")),
                config=cfg,
            )
            for s_raw in item.get("samples", []):
                if not isinstance(s_raw, dict):
                    continue
                arm = str(s_raw.get("arm", "")).strip().lower()
                if arm not in VALID_ARMS:
                    continue
                score = s_raw.get("score")
                metrics = s_raw.get("metrics")
                if score is None and not isinstance(metrics, Mapping):
                    continue
                tracker.record_sample(
                    exp_id,
                    arm=arm,
                    score=score,
                    metrics=metrics if isinstance(metrics, Mapping) else None,
                    sample_id=s_raw.get("sampleId"),
                    created_at=s_raw.get("createdAt"),
                    label=s_raw.get("label"),
                )
        return tracker


def format_experiment_markdown(evaluation: ExperimentEvaluation) -> str:
    def _fmt_pct(val: Optional[float]) -> str:
        return "n/a" if val is None else f"{val:+.2f}%"

    lines = [
        f"## Experiment: {evaluation.name} (`{evaluation.experiment_id}`)",
        "",
        f"- Status: **{evaluation.status}** (winner: `{evaluation.winner or 'none'}`)",
        f"- Sample-size guard: {'PASS' if evaluation.sample_size_guard_passed else 'HOLD'} (min {evaluation.min_samples_per_arm} per arm)",
        f"- Reason: {evaluation.reason}",
        "",
        "| Arm | N | Mean | Median | Std Dev | Min | Max |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        (
            f"| control | {evaluation.control.sample_size} | {evaluation.control.mean:.4f} | "
            f"{evaluation.control.median:.4f} | {evaluation.control.std_dev:.4f} | "
            f"{evaluation.control.min_score:.4f} | {evaluation.control.max_score:.4f} |"
        ),
        (
            f"| variant | {evaluation.variant.sample_size} | {evaluation.variant.mean:.4f} | "
            f"{evaluation.variant.median:.4f} | {evaluation.variant.std_dev:.4f} | "
            f"{evaluation.variant.min_score:.4f} | {evaluation.variant.max_score:.4f} |"
        ),
        "",
        (f"- Mean delta: `{evaluation.mean_delta:+.4f}` ({_fmt_pct(evaluation.mean_delta_pct)})"),
        (
            f"- Median delta: `{evaluation.median_delta:+.4f}` ({_fmt_pct(evaluation.median_delta_pct)})"
        ),
    ]
    return "\n".join(lines)
