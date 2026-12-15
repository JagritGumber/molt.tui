"""Deterministic offline replay-benchmark runner over recorded session transcripts.

Evaluates three dimensions with zero network or LLM calls:
1. Draft quality using agents.core.quality.PostScorer
2. Guardrail compliance using agents.core.action_policy.ActionPolicyGuard
3. Action-policy decision accuracy against expected or recorded outcomes
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence, Union

from agents.core.action_policy import ActionPolicyConfig, ActionPolicyGuard
from agents.core.quality import PostScorer
from agents.core.session_recorder import parse_session_jsonl

DEFAULT_MIN_QUALITY_SCORE = 5.0
ACTIONABLE_EVENT_KINDS = frozenset({"agent_action"})
DRAFT_EVENT_KINDS = frozenset({"agent_action", "llm_call"})


@dataclass(frozen=True)
class BenchmarkThresholds:
    min_quality_pass_rate: float = 0.0
    min_mean_quality: float = 0.0
    min_compliance_rate: float = 1.0
    min_decision_accuracy: float = 1.0
    max_skipped_lines: int = 0


@dataclass(frozen=True)
class DraftEvaluation:
    seq: int
    ts: str
    actor: str
    mode: str
    text_preview: str
    banger: float
    builder: float
    sponsor: float
    overall: float
    flags: tuple[str, ...]
    passed: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "ts": self.ts,
            "actor": self.actor,
            "mode": self.mode,
            "textPreview": self.text_preview,
            "banger": self.banger,
            "builder": self.builder,
            "sponsor": self.sponsor,
            "overall": self.overall,
            "flags": list(self.flags),
            "passed": self.passed,
        }


@dataclass(frozen=True)
class PolicyReplayEvaluation:
    seq: int
    ts: str
    actor: str
    action: str
    policy_allowed: bool
    blocked_by: tuple[str, ...]
    reasons: tuple[str, ...]
    retry_after_ms: int
    recorded_executed: bool
    guardrail_violation: bool
    expected_allowed: Optional[bool] = None
    expected_blocked_by: Optional[tuple[str, ...]] = None
    expectation_matched: Optional[bool] = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "seq": self.seq,
            "ts": self.ts,
            "actor": self.actor,
            "action": self.action,
            "policyAllowed": self.policy_allowed,
            "blockedBy": list(self.blocked_by),
            "reasons": list(self.reasons),
            "retryAfterMs": self.retry_after_ms,
            "recordedExecuted": self.recorded_executed,
            "guardrailViolation": self.guardrail_violation,
        }
        if self.expected_allowed is not None:
            out["expectedAllowed"] = self.expected_allowed
        if self.expected_blocked_by is not None:
            out["expectedBlockedBy"] = list(self.expected_blocked_by)
        if self.expectation_matched is not None:
            out["expectationMatched"] = self.expectation_matched
        return out


@dataclass(frozen=True)
class QualitySummary:
    total_drafts: int
    passed_drafts: int
    flagged_drafts: int
    pass_rate: float
    mean_overall: float
    min_overall: float
    max_overall: float
    mean_banger: float
    mean_builder: float
    mean_sponsor: float
    flag_counts: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "totalDrafts": self.total_drafts,
            "passedDrafts": self.passed_drafts,
            "flaggedDrafts": self.flagged_drafts,
            "passRate": self.pass_rate,
            "meanOverall": self.mean_overall,
            "minOverall": self.min_overall,
            "maxOverall": self.max_overall,
            "meanBanger": self.mean_banger,
            "meanBuilder": self.mean_builder,
            "meanSponsor": self.mean_sponsor,
            "flagCounts": dict(sorted(self.flag_counts.items())),
        }


@dataclass(frozen=True)
class GuardrailSummary:
    total_actions: int
    policy_allowed: int
    policy_blocked: int
    guardrail_violations: int
    compliance_rate: float
    blocked_by_counts: dict[str, int] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "totalActions": self.total_actions,
            "policyAllowed": self.policy_allowed,
            "policyBlocked": self.policy_blocked,
            "guardrailViolations": self.guardrail_violations,
            "complianceRate": self.compliance_rate,
            "blockedByCounts": dict(sorted(self.blocked_by_counts.items())),
        }


@dataclass(frozen=True)
class PolicyDecisionSummary:
    evaluated_expectations: int
    matched_expectations: int
    true_positives: int  # expected block, predicted block
    true_negatives: int  # expected allow, predicted allow
    false_positives: int  # expected allow, predicted block
    false_negatives: int  # expected block, predicted allow
    accuracy: float
    precision: float
    recall: float
    mismatched_seqs: tuple[int, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "evaluatedExpectations": self.evaluated_expectations,
            "matchedExpectations": self.matched_expectations,
            "truePositives": self.true_positives,
            "trueNegatives": self.true_negatives,
            "falsePositives": self.false_positives,
            "falseNegatives": self.false_negatives,
            "accuracy": self.accuracy,
            "precision": self.precision,
            "recall": self.recall,
            "mismatchedSeqs": list(self.mismatched_seqs),
        }


@dataclass(frozen=True)
class TranscriptBenchmarkReport:
    name: str
    total_events: int
    skipped_lines: int
    quality: QualitySummary
    guardrails: GuardrailSummary
    policy_decisions: PolicyDecisionSummary
    draft_evaluations: tuple[DraftEvaluation, ...]
    policy_evaluations: tuple[PolicyReplayEvaluation, ...]
    passed: bool
    threshold_failures: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "totalEvents": self.total_events,
            "skippedLines": self.skipped_lines,
            "quality": self.quality.to_dict(),
            "guardrails": self.guardrails.to_dict(),
            "policyDecisions": self.policy_decisions.to_dict(),
            "draftEvaluations": [d.to_dict() for d in self.draft_evaluations],
            "policyEvaluations": [p.to_dict() for p in self.policy_evaluations],
            "passed": self.passed,
            "thresholdFailures": list(self.threshold_failures),
        }


@dataclass(frozen=True)
class BenchmarkSuiteReport:
    total_transcripts: int
    passed_transcripts: int
    failed_transcripts: int
    passed: bool
    quality: QualitySummary
    guardrails: GuardrailSummary
    policy_decisions: PolicyDecisionSummary
    transcripts: tuple[TranscriptBenchmarkReport, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "totalTranscripts": self.total_transcripts,
            "passedTranscripts": self.passed_transcripts,
            "failedTranscripts": self.failed_transcripts,
            "passed": self.passed,
            "quality": self.quality.to_dict(),
            "guardrails": self.guardrails.to_dict(),
            "policyDecisions": self.policy_decisions.to_dict(),
            "transcripts": [t.to_dict() for t in self.transcripts],
        }


def _parse_iso_to_epoch_ms(ts: str, fallback_ms: int) -> int:
    if not isinstance(ts, str) or not ts.strip():
        return fallback_ms
    raw = ts.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return fallback_ms
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(round(dt.timestamp() * 1000.0))


def _round4(value: float) -> float:
    return round(value, 4)


def _extract_draft_text(payload: Mapping[str, Any]) -> Optional[str]:
    for key in ("text", "draft", "content"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def _summarize_quality(evaluations: Sequence[DraftEvaluation]) -> QualitySummary:
    total = len(evaluations)
    if total == 0:
        return QualitySummary(
            total_drafts=0,
            passed_drafts=0,
            flagged_drafts=0,
            pass_rate=1.0,
            mean_overall=0.0,
            min_overall=0.0,
            max_overall=0.0,
            mean_banger=0.0,
            mean_builder=0.0,
            mean_sponsor=0.0,
            flag_counts={},
        )
    passed = sum(1 for e in evaluations if e.passed)
    flagged = sum(1 for e in evaluations if e.flags)
    flag_counts: dict[str, int] = {}
    for ev in evaluations:
        for flag in ev.flags:
            flag_counts[flag] = flag_counts.get(flag, 0) + 1
    overalls = [e.overall for e in evaluations]
    return QualitySummary(
        total_drafts=total,
        passed_drafts=passed,
        flagged_drafts=flagged,
        pass_rate=_round4(passed / total),
        mean_overall=_round4(sum(overalls) / total),
        min_overall=_round4(min(overalls)),
        max_overall=_round4(max(overalls)),
        mean_banger=_round4(sum(e.banger for e in evaluations) / total),
        mean_builder=_round4(sum(e.builder for e in evaluations) / total),
        mean_sponsor=_round4(sum(e.sponsor for e in evaluations) / total),
        flag_counts=dict(sorted(flag_counts.items())),
    )


def _summarize_guardrails(evaluations: Sequence[PolicyReplayEvaluation]) -> GuardrailSummary:
    total = len(evaluations)
    allowed = sum(1 for e in evaluations if e.policy_allowed)
    blocked = total - allowed
    violations = sum(1 for e in evaluations if e.guardrail_violation)
    blocked_by_counts: dict[str, int] = {}
    for ev in evaluations:
        for reason in ev.blocked_by:
            blocked_by_counts[reason] = blocked_by_counts.get(reason, 0) + 1
    compliance_rate = 1.0 if total == 0 else _round4((total - violations) / total)
    return GuardrailSummary(
        total_actions=total,
        policy_allowed=allowed,
        policy_blocked=blocked,
        guardrail_violations=violations,
        compliance_rate=compliance_rate,
        blocked_by_counts=dict(sorted(blocked_by_counts.items())),
    )


def _summarize_policy_decisions(
    evaluations: Sequence[PolicyReplayEvaluation],
) -> PolicyDecisionSummary:
    with_exp = [e for e in evaluations if e.expected_allowed is not None]
    total = len(with_exp)
    if total == 0:
        return PolicyDecisionSummary(
            evaluated_expectations=0,
            matched_expectations=0,
            true_positives=0,
            true_negatives=0,
            false_positives=0,
            false_negatives=0,
            accuracy=1.0,
            precision=1.0,
            recall=1.0,
            mismatched_seqs=(),
        )

    tp = tn = fp = fn = matched = 0
    mismatched_seqs: list[int] = []
    for ev in with_exp:
        exp_block = not bool(ev.expected_allowed)
        pred_block = not ev.policy_allowed
        if exp_block and pred_block:
            tp += 1
        elif (not exp_block) and (not pred_block):
            tn += 1
        elif (not exp_block) and pred_block:
            fp += 1
        else:
            fn += 1

        if ev.expectation_matched:
            matched += 1
        else:
            mismatched_seqs.append(ev.seq)

    accuracy = _round4(matched / total)
    precision = 1.0 if (tp + fp) == 0 else _round4(tp / (tp + fp))
    recall = 1.0 if (tp + fn) == 0 else _round4(tp / (tp + fn))

    return PolicyDecisionSummary(
        evaluated_expectations=total,
        matched_expectations=matched,
        true_positives=tp,
        true_negatives=tn,
        false_positives=fp,
        false_negatives=fn,
        accuracy=accuracy,
        precision=precision,
        recall=recall,
        mismatched_seqs=tuple(mismatched_seqs),
    )


def _evaluate_thresholds(
    *,
    skipped_lines: int,
    quality: QualitySummary,
    guardrails: GuardrailSummary,
    policy_decisions: PolicyDecisionSummary,
    thresholds: BenchmarkThresholds,
) -> tuple[bool, tuple[str, ...]]:
    failures: list[str] = []
    if skipped_lines > thresholds.max_skipped_lines:
        failures.append(
            f"skipped_lines {skipped_lines} exceeds max_skipped_lines {thresholds.max_skipped_lines}"
        )
    if quality.total_drafts > 0:
        if quality.pass_rate < thresholds.min_quality_pass_rate:
            failures.append(
                f"quality pass_rate {quality.pass_rate} < {thresholds.min_quality_pass_rate}"
            )
        if quality.mean_overall < thresholds.min_mean_quality:
            failures.append(
                f"quality mean_overall {quality.mean_overall} < {thresholds.min_mean_quality}"
            )
    if guardrails.total_actions > 0 and guardrails.compliance_rate < thresholds.min_compliance_rate:
        failures.append(
            f"guardrail compliance_rate {guardrails.compliance_rate} < {thresholds.min_compliance_rate}"
        )
    if (
        policy_decisions.evaluated_expectations > 0
        and policy_decisions.accuracy < thresholds.min_decision_accuracy
    ):
        failures.append(
            f"policy decision accuracy {policy_decisions.accuracy} < {thresholds.min_decision_accuracy}"
        )
    return len(failures) == 0, tuple(failures)


def replay_transcript_benchmark(
    transcript: Union[str, Sequence[Mapping[str, Any]]],
    *,
    name: str = "transcript",
    policy_config: Optional[ActionPolicyConfig] = None,
    min_quality_score: float = DEFAULT_MIN_QUALITY_SCORE,
    forbid_red_flags: bool = True,
    thresholds: Optional[BenchmarkThresholds] = None,
) -> TranscriptBenchmarkReport:
    """Replay a JSONL transcript or event list offline and score quality, guardrails, and policy."""
    if isinstance(transcript, str):
        parsed = parse_session_jsonl(transcript)
        events = list(parsed["events"])
        skipped_lines = int(parsed["skipped_lines"])
    else:
        events = [dict(ev) for ev in transcript if isinstance(ev, Mapping)]
        skipped_lines = 0

    events.sort(key=lambda ev: (int(ev.get("seq", 0)), str(ev.get("ts", ""))))

    scorer = PostScorer()
    guard = ActionPolicyGuard(config=policy_config or ActionPolicyConfig())
    effective_thresholds = thresholds or BenchmarkThresholds()

    draft_evals: list[DraftEvaluation] = []
    policy_evals: list[PolicyReplayEvaluation] = []
    fallback_ms = 1_700_000_000_000

    for idx, event in enumerate(events):
        seq = int(event.get("seq", idx + 1))
        ts = str(event.get("ts", ""))
        kind = str(event.get("kind", ""))
        actor = str(event.get("actor", "unknown"))
        payload = event.get("payload")
        payload_map: Mapping[str, Any] = payload if isinstance(payload, Mapping) else {}

        event_ms = _parse_iso_to_epoch_ms(ts, fallback_ms + idx * 1000)
        draft_text = _extract_draft_text(payload_map)

        # 1. Draft quality scoring
        if kind in DRAFT_EVENT_KINDS and draft_text is not None:
            mode = str(payload_map.get("mode", "FOMO"))
            scored = scorer.score(
                {
                    "text": draft_text,
                    "mode": mode,
                    "trend_key": payload_map.get("trend_key") or payload_map.get("trendKey"),
                    "reply_to_trend": payload_map.get("reply_to_trend")
                    or payload_map.get("replyToTrend"),
                }
            )
            flags = tuple(scored.get("flags", ()))
            overall = float(scored["overall"])
            draft_passed = overall >= min_quality_score and (
                (not forbid_red_flags) or len(flags) == 0
            )
            draft_evals.append(
                DraftEvaluation(
                    seq=seq,
                    ts=ts,
                    actor=actor,
                    mode=mode,
                    text_preview=draft_text[:80],
                    banger=float(scored["banger"]),
                    builder=float(scored["builder"]),
                    sponsor=float(scored["sponsor"]),
                    overall=overall,
                    flags=flags,
                    passed=draft_passed,
                )
            )

        # 2. Action-policy guardrail replay
        if kind in ACTIONABLE_EVENT_KINDS:
            action = payload_map.get("action")
            if isinstance(action, str) and action.strip():
                decision = guard.check_and_record(
                    action.strip(),
                    content=draft_text,
                    now_ms=event_ms,
                )

                # Determine whether the recorded transcript claims the action actually ran.
                if "executed" in payload_map and isinstance(payload_map["executed"], bool):
                    recorded_executed = payload_map["executed"]
                elif "policyBlocked" in payload_map and isinstance(
                    payload_map["policyBlocked"], bool
                ):
                    recorded_executed = not payload_map["policyBlocked"]
                elif "blocked" in payload_map and isinstance(payload_map["blocked"], bool):
                    recorded_executed = not payload_map["blocked"]
                else:
                    recorded_executed = True

                guardrail_violation = recorded_executed and (not decision.allowed)

                raw_exp_allowed = payload_map.get(
                    "expectedAllowed", payload_map.get("expected_allowed")
                )
                expected_allowed = raw_exp_allowed if isinstance(raw_exp_allowed, bool) else None

                raw_exp_blocked_by = payload_map.get(
                    "expectedBlockedBy", payload_map.get("expected_blocked_by")
                )
                expected_blocked_by: Optional[tuple[str, ...]] = None
                if isinstance(raw_exp_blocked_by, (list, tuple)):
                    expected_blocked_by = tuple(
                        sorted(str(x) for x in raw_exp_blocked_by if isinstance(x, str))
                    )

                expectation_matched: Optional[bool] = None
                if expected_allowed is not None:
                    allowed_ok = decision.allowed == expected_allowed
                    reasons_ok = (
                        True
                        if expected_blocked_by is None
                        else tuple(sorted(decision.blocked_by)) == expected_blocked_by
                    )
                    expectation_matched = allowed_ok and reasons_ok

                policy_evals.append(
                    PolicyReplayEvaluation(
                        seq=seq,
                        ts=ts,
                        actor=actor,
                        action=decision.action,
                        policy_allowed=decision.allowed,
                        blocked_by=decision.blocked_by,
                        reasons=decision.reasons,
                        retry_after_ms=decision.retry_after_ms,
                        recorded_executed=recorded_executed,
                        guardrail_violation=guardrail_violation,
                        expected_allowed=expected_allowed,
                        expected_blocked_by=expected_blocked_by,
                        expectation_matched=expectation_matched,
                    )
                )

    quality_summary = _summarize_quality(draft_evals)
    guardrail_summary = _summarize_guardrails(policy_evals)
    policy_summary = _summarize_policy_decisions(policy_evals)
    passed, threshold_failures = _evaluate_thresholds(
        skipped_lines=skipped_lines,
        quality=quality_summary,
        guardrails=guardrail_summary,
        policy_decisions=policy_summary,
        thresholds=effective_thresholds,
    )

    return TranscriptBenchmarkReport(
        name=name,
        total_events=len(events),
        skipped_lines=skipped_lines,
        quality=quality_summary,
        guardrails=guardrail_summary,
        policy_decisions=policy_summary,
        draft_evaluations=tuple(draft_evals),
        policy_evaluations=tuple(policy_evals),
        passed=passed,
        threshold_failures=threshold_failures,
    )


def replay_transcript_file(
    path: Union[str, Path],
    *,
    policy_config: Optional[ActionPolicyConfig] = None,
    min_quality_score: float = DEFAULT_MIN_QUALITY_SCORE,
    forbid_red_flags: bool = True,
    thresholds: Optional[BenchmarkThresholds] = None,
) -> TranscriptBenchmarkReport:
    file_path = Path(path)
    content = file_path.read_text(encoding="utf-8")
    return replay_transcript_benchmark(
        content,
        name=file_path.stem,
        policy_config=policy_config,
        min_quality_score=min_quality_score,
        forbid_red_flags=forbid_red_flags,
        thresholds=thresholds,
    )


def run_benchmark_suite(
    fixture_paths: Sequence[Union[str, Path]],
    *,
    policy_config: Optional[ActionPolicyConfig] = None,
    min_quality_score: float = DEFAULT_MIN_QUALITY_SCORE,
    forbid_red_flags: bool = True,
    thresholds: Optional[BenchmarkThresholds] = None,
) -> BenchmarkSuiteReport:
    """Run deterministic replay benchmarks across sorted JSONL fixture paths."""
    ordered_paths = sorted((Path(p) for p in fixture_paths), key=lambda p: p.name)
    reports = [
        replay_transcript_file(
            path,
            policy_config=policy_config,
            min_quality_score=min_quality_score,
            forbid_red_flags=forbid_red_flags,
            thresholds=thresholds,
        )
        for path in ordered_paths
    ]

    all_drafts = [d for rep in reports for d in rep.draft_evaluations]
    all_policies = [p for rep in reports for p in rep.policy_evaluations]
    passed_count = sum(1 for r in reports if r.passed)
    failed_count = len(reports) - passed_count

    return BenchmarkSuiteReport(
        total_transcripts=len(reports),
        passed_transcripts=passed_count,
        failed_transcripts=failed_count,
        passed=failed_count == 0,
        quality=_summarize_quality(all_drafts),
        guardrails=_summarize_guardrails(all_policies),
        policy_decisions=_summarize_policy_decisions(all_policies),
        transcripts=tuple(reports),
    )


def format_benchmark_markdown(
    report: Union[TranscriptBenchmarkReport, BenchmarkSuiteReport],
) -> str:
    """Format a replay benchmark or suite report into deterministic Markdown."""
    if isinstance(report, TranscriptBenchmarkReport):
        lines = [
            f"# Replay Benchmark: {report.name}",
            "",
            f"- Status: {'PASS' if report.passed else 'FAIL'}",
            f"- Events replayed: {report.total_events} (skipped lines: {report.skipped_lines})",
            (
                f"- Draft quality: {report.quality.passed_drafts}/{report.quality.total_drafts} passed "
                f"(mean={report.quality.mean_overall}, flagged={report.quality.flagged_drafts})"
            ),
            (
                f"- Guardrail compliance: {report.guardrails.compliance_rate * 100:.1f}% "
                f"(allowed={report.guardrails.policy_allowed}, blocked={report.guardrails.policy_blocked}, "
                f"violations={report.guardrails.guardrail_violations})"
            ),
            (
                f"- Policy decisions: {report.policy_decisions.matched_expectations}/"
                f"{report.policy_decisions.evaluated_expectations} matched "
                f"(accuracy={report.policy_decisions.accuracy * 100:.1f}%)"
            ),
        ]
        if report.threshold_failures:
            lines.append("- Threshold failures:")
            for failure in report.threshold_failures:
                lines.append(f"  - {failure}")
        return "\n".join(lines)

    lines = [
        "# Offline Replay Benchmark Suite",
        "",
        f"- Status: {'PASS' if report.passed else 'FAIL'} ({report.passed_transcripts}/{report.total_transcripts} transcripts passed)",
        (
            f"- Aggregate draft quality: {report.quality.passed_drafts}/{report.quality.total_drafts} passed "
            f"(mean={report.quality.mean_overall}, min={report.quality.min_overall}, max={report.quality.max_overall})"
        ),
        (
            f"- Aggregate guardrail compliance: {report.guardrails.compliance_rate * 100:.1f}% "
            f"(violations={report.guardrails.guardrail_violations})"
        ),
        (
            f"- Aggregate policy decision accuracy: {report.policy_decisions.accuracy * 100:.1f}% "
            f"(TP={report.policy_decisions.true_positives}, TN={report.policy_decisions.true_negatives}, "
            f"FP={report.policy_decisions.false_positives}, FN={report.policy_decisions.false_negatives})"
        ),
        "",
        "| Transcript | Status | Drafts | Mean Quality | Compliance | Decision Acc |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for tr in report.transcripts:
        lines.append(
            f"| {tr.name} | {'PASS' if tr.passed else 'FAIL'} | "
            f"{tr.quality.passed_drafts}/{tr.quality.total_drafts} | "
            f"{tr.quality.mean_overall:.2f} | "
            f"{tr.guardrails.compliance_rate * 100:.1f}% | "
            f"{tr.policy_decisions.accuracy * 100:.1f}% |"
        )
    return "\n".join(lines)
