"""Deterministic LLM token pricing, JSONL cost ledger aggregation, and daily spend-cap guard.

Cross-runtime parity with src/utils/cost-ledger.ts.
"""

from __future__ import annotations

import json
import math
import os
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence

TOKENS_PER_MILLION = 1_000_000
USD_PRECISION_FACTOR = 1_000_000
RATIO_PRECISION_FACTOR = 10_000
DEFAULT_WARN_RATIO = 0.8
_DAY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


@dataclass(frozen=True)
class ModelPricing:
    input_per_million_usd: float
    output_per_million_usd: float
    cached_input_per_million_usd: float


@dataclass(frozen=True)
class ModelPricingMatch:
    requested_model: str
    normalized_model: str
    matched_model: str
    pricing: ModelPricing
    is_exact: bool


@dataclass(frozen=True)
class TokenCostBreakdown:
    model: str
    matched_model: Optional[str]
    pricing_found: bool
    input_tokens: int
    cached_input_tokens: int
    output_tokens: int
    total_tokens: int
    input_cost_usd: float
    cached_input_cost_usd: float
    output_cost_usd: float
    total_cost_usd: float


@dataclass(frozen=True)
class CostLedgerEntry:
    ts: str
    day: str
    session_id: str
    model: str
    input_tokens: int
    output_tokens: int
    cached_input_tokens: int
    cost_usd: float
    agent: Optional[str] = None
    operation: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        out: dict[str, Any] = {}
        if self.agent:
            out["agent"] = self.agent
        out["cachedInputTokens"] = self.cached_input_tokens
        out["costUsd"] = round_usd(self.cost_usd)
        out["day"] = self.day
        out["inputTokens"] = self.input_tokens
        out["model"] = self.model
        if self.operation:
            out["operation"] = self.operation
        out["outputTokens"] = self.output_tokens
        out["sessionId"] = self.session_id
        out["ts"] = self.ts
        return out


@dataclass(frozen=True)
class CostLedgerParseResult:
    entries: list[CostLedgerEntry]
    corrupt_lines: list[int]
    total_lines: int


@dataclass(frozen=True)
class CostLedgerLoadResult:
    file_path: str
    exists: bool
    entries: list[CostLedgerEntry]
    corrupt_lines: list[int]
    total_lines: int


@dataclass
class CostBucket:
    key: str
    entries: int
    input_tokens: int
    cached_input_tokens: int
    output_tokens: int
    total_tokens: int
    total_cost_usd: float


@dataclass(frozen=True)
class CostLedgerAggregation:
    total_entries: int
    input_tokens: int
    cached_input_tokens: int
    output_tokens: int
    total_tokens: int
    total_cost_usd: float
    by_model: list[CostBucket]
    by_day: list[CostBucket]
    by_session: list[CostBucket]
    by_agent: list[CostBucket]


@dataclass(frozen=True)
class DailySpendCapDecision:
    allowed: bool
    status: str
    day: str
    cap_usd: float
    spent_usd: float
    projected_cost_usd: float
    projected_total_usd: float
    remaining_usd: float
    remaining_after_projected_usd: float
    utilization_ratio: float
    entries_count: int
    reason: str


DEFAULT_MODEL_PRICING: dict[str, ModelPricing] = {
    "glm-4.7-flashx": ModelPricing(0.10, 0.40, 0.025),
    "glm-4.7-flash": ModelPricing(0.05, 0.20, 0.0125),
    "glm-4.7": ModelPricing(0.60, 2.20, 0.15),
    "glm-4.5-air": ModelPricing(0.20, 1.10, 0.05),
    "glm-4-plus": ModelPricing(0.70, 2.80, 0.175),
    "gpt-4o": ModelPricing(2.50, 10.00, 1.25),
    "gpt-4o-mini": ModelPricing(0.15, 0.60, 0.075),
    "gpt-4.1": ModelPricing(2.00, 8.00, 0.50),
    "gpt-4.1-mini": ModelPricing(0.40, 1.60, 0.10),
    "claude-sonnet-4": ModelPricing(3.00, 15.00, 0.30),
    "claude-3-5-sonnet": ModelPricing(3.00, 15.00, 0.30),
    "claude-3-5-haiku": ModelPricing(0.80, 4.00, 0.08),
    "gemini-2.5-pro": ModelPricing(1.25, 10.00, 0.3125),
    "gemini-2.5-flash": ModelPricing(0.15, 0.60, 0.0375),
}


def _js_round(value: float, factor: int) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return 0.0
    if value == 0:
        return 0.0
    scaled = value * factor
    rounded = math.floor(scaled + 0.5) / factor
    return 0.0 if rounded == 0 else rounded


def round_usd(value: float) -> float:
    return _js_round(value, USD_PRECISION_FACTOR)


def _round_ratio(value: float) -> float:
    return _js_round(value, RATIO_PRECISION_FACTOR)


def _safe_non_negative_int(value: Any) -> int:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
        or value <= 0
    ):
        return 0
    return int(math.floor(value))


def _safe_non_negative_float(value: Any) -> float:
    if (
        isinstance(value, bool)
        or not isinstance(value, (int, float))
        or not math.isfinite(value)
        or value <= 0
    ):
        return 0.0
    return float(value)


def normalize_model_name(model: str) -> str:
    if not isinstance(model, str):
        return ""
    trimmed = model.strip().lower()
    if not trimmed:
        return ""
    slash_idx = trimmed.rfind("/")
    return trimmed[slash_idx + 1 :].strip() if slash_idx >= 0 else trimmed


def _lookup_pricing_in_table(
    normalized: str,
    table: Mapping[str, ModelPricing],
) -> Optional[tuple[str, ModelPricing, bool]]:
    entries = [(normalize_model_name(k), v) for k, v in table.items()]
    for key, pricing in entries:
        if key and key == normalized:
            return (key, pricing, True)

    best_key = ""
    best_pricing: Optional[ModelPricing] = None
    for key, pricing in entries:
        if not key:
            continue
        is_prefix = normalized.startswith(f"{key}-") or normalized.startswith(f"{key}:")
        if is_prefix and len(key) > len(best_key):
            best_key = key
            best_pricing = pricing

    if best_pricing is not None:
        return (best_key, best_pricing, False)
    return None


def resolve_model_pricing(
    model: str,
    custom_pricing: Optional[Mapping[str, ModelPricing]] = None,
) -> Optional[ModelPricingMatch]:
    normalized = normalize_model_name(model)
    if not normalized:
        return None

    if custom_pricing:
        custom_match = _lookup_pricing_in_table(normalized, custom_pricing)
        if custom_match is not None:
            key, pricing, is_exact = custom_match
            return ModelPricingMatch(
                requested_model=model,
                normalized_model=normalized,
                matched_model=key,
                pricing=pricing,
                is_exact=is_exact,
            )

    default_match = _lookup_pricing_in_table(normalized, DEFAULT_MODEL_PRICING)
    if default_match is not None:
        key, pricing, is_exact = default_match
        return ModelPricingMatch(
            requested_model=model,
            normalized_model=normalized,
            matched_model=key,
            pricing=pricing,
            is_exact=is_exact,
        )

    return None


def calculate_token_cost(
    *,
    model: str,
    input_tokens: int,
    output_tokens: int,
    cached_input_tokens: int = 0,
    custom_pricing: Optional[Mapping[str, ModelPricing]] = None,
    fallback_pricing: Optional[ModelPricing] = None,
    strict_model: bool = False,
) -> TokenCostBreakdown:
    in_tok = _safe_non_negative_int(input_tokens)
    cached_tok = _safe_non_negative_int(cached_input_tokens)
    out_tok = _safe_non_negative_int(output_tokens)
    total_tok = in_tok + cached_tok + out_tok

    match = resolve_model_pricing(model, custom_pricing)
    pricing = match.pricing if match is not None else fallback_pricing

    if pricing is None:
        if strict_model:
            raise ValueError(f'Unknown model pricing for "{model}"')
        return TokenCostBreakdown(
            model=normalize_model_name(model) or model.strip(),
            matched_model=None,
            pricing_found=False,
            input_tokens=in_tok,
            cached_input_tokens=cached_tok,
            output_tokens=out_tok,
            total_tokens=total_tok,
            input_cost_usd=0.0,
            cached_input_cost_usd=0.0,
            output_cost_usd=0.0,
            total_cost_usd=0.0,
        )

    raw_in = (in_tok / TOKENS_PER_MILLION) * _safe_non_negative_float(pricing.input_per_million_usd)
    raw_cached = (cached_tok / TOKENS_PER_MILLION) * _safe_non_negative_float(
        pricing.cached_input_per_million_usd
    )
    raw_out = (out_tok / TOKENS_PER_MILLION) * _safe_non_negative_float(
        pricing.output_per_million_usd
    )

    return TokenCostBreakdown(
        model=normalize_model_name(model) or model.strip(),
        matched_model=match.matched_model if match is not None else "fallback",
        pricing_found=True,
        input_tokens=in_tok,
        cached_input_tokens=cached_tok,
        output_tokens=out_tok,
        total_tokens=total_tok,
        input_cost_usd=round_usd(raw_in),
        cached_input_cost_usd=round_usd(raw_cached),
        output_cost_usd=round_usd(raw_out),
        total_cost_usd=round_usd(raw_in + raw_cached + raw_out),
    )


def normalize_utc_timestamp(value: Optional[str | datetime] = None) -> str:
    if isinstance(value, datetime):
        dt = value
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        else:
            dt = dt.astimezone(timezone.utc)
        ms = dt.microsecond // 1000
        return dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"

    if isinstance(value, str) and value.strip():
        raw = value.strip()
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(raw)
        except ValueError as exc:
            raise ValueError(f"Invalid ISO timestamp: {value}") from exc
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        else:
            dt = dt.astimezone(timezone.utc)
        ms = dt.microsecond // 1000
        return dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"

    now = datetime.now(timezone.utc)
    ms = now.microsecond // 1000
    return now.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


def extract_utc_day(ts_iso: str) -> str:
    return ts_iso[:10]


def create_cost_ledger_entry(
    *,
    session_id: str,
    model: str,
    input_tokens: int,
    output_tokens: int,
    cached_input_tokens: int = 0,
    ts: Optional[str | datetime] = None,
    cost_usd: Optional[float] = None,
    agent: Optional[str] = None,
    operation: Optional[str] = None,
    custom_pricing: Optional[Mapping[str, ModelPricing]] = None,
    fallback_pricing: Optional[ModelPricing] = None,
    strict_model: bool = False,
) -> CostLedgerEntry:
    ts_iso = normalize_utc_timestamp(ts)
    day = extract_utc_day(ts_iso)

    clean_session = session_id.strip() if isinstance(session_id, str) else ""
    if not clean_session:
        raise ValueError("session_id is required for a cost ledger entry")

    normalized_model = normalize_model_name(model)
    if not normalized_model:
        raise ValueError("model is required for a cost ledger entry")

    in_tok = _safe_non_negative_int(input_tokens)
    cached_tok = _safe_non_negative_int(cached_input_tokens)
    out_tok = _safe_non_negative_int(output_tokens)

    if (
        cost_usd is not None
        and not isinstance(cost_usd, bool)
        and isinstance(cost_usd, (int, float))
        and math.isfinite(cost_usd)
        and cost_usd >= 0
    ):
        computed_cost = round_usd(float(cost_usd))
    else:
        breakdown = calculate_token_cost(
            model=normalized_model,
            input_tokens=in_tok,
            cached_input_tokens=cached_tok,
            output_tokens=out_tok,
            custom_pricing=custom_pricing,
            fallback_pricing=fallback_pricing,
            strict_model=strict_model,
        )
        computed_cost = breakdown.total_cost_usd

    clean_agent = agent.strip() if isinstance(agent, str) and agent.strip() else None
    clean_op = operation.strip() if isinstance(operation, str) and operation.strip() else None

    return CostLedgerEntry(
        ts=ts_iso,
        day=day,
        session_id=clean_session,
        model=normalized_model,
        input_tokens=in_tok,
        output_tokens=out_tok,
        cached_input_tokens=cached_tok,
        cost_usd=computed_cost,
        agent=clean_agent,
        operation=clean_op,
    )


def serialize_cost_ledger_entry(entry: CostLedgerEntry) -> str:
    return json.dumps(entry.to_dict(), sort_keys=True, separators=(",", ":"))


def _read_str(obj: Mapping[str, Any], keys: Sequence[str]) -> str:
    for key in keys:
        val = obj.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _read_num(obj: Mapping[str, Any], keys: Sequence[str]) -> Optional[float]:
    for key in keys:
        val = obj.get(key)
        if not isinstance(val, bool) and isinstance(val, (int, float)) and math.isfinite(val):
            return float(val)
    return None


def _parse_entry_record(raw: Any) -> Optional[CostLedgerEntry]:
    if not isinstance(raw, dict):
        return None

    raw_ts = _read_str(raw, ("ts", "timestamp"))
    session_id = _read_str(raw, ("sessionId", "session_id"))
    raw_model = _read_str(raw, ("model",))
    input_tokens = _read_num(raw, ("inputTokens", "input_tokens"))
    output_tokens = _read_num(raw, ("outputTokens", "output_tokens"))
    cached_tokens = _read_num(raw, ("cachedInputTokens", "cached_input_tokens"))
    if cached_tokens is None:
        cached_tokens = 0.0
    raw_cost = _read_num(raw, ("costUsd", "cost_usd"))

    if (
        not raw_ts
        or not session_id
        or not raw_model
        or input_tokens is None
        or output_tokens is None
        or input_tokens < 0
        or output_tokens < 0
        or cached_tokens < 0
    ):
        return None

    try:
        ts_iso = normalize_utc_timestamp(raw_ts)
    except ValueError:
        return None

    raw_day = _read_str(raw, ("day",))
    day = raw_day if _DAY_RE.match(raw_day) else extract_utc_day(ts_iso)
    model = normalize_model_name(raw_model)
    if not model:
        return None

    in_int = int(math.floor(input_tokens))
    out_int = int(math.floor(output_tokens))
    cached_int = int(math.floor(cached_tokens))

    if raw_cost is not None and raw_cost >= 0:
        cost_usd = round_usd(raw_cost)
    else:
        cost_usd = calculate_token_cost(
            model=model,
            input_tokens=in_int,
            output_tokens=out_int,
            cached_input_tokens=cached_int,
        ).total_cost_usd

    agent = _read_str(raw, ("agent",)) or None
    operation = _read_str(raw, ("operation",)) or None

    return CostLedgerEntry(
        ts=ts_iso,
        day=day,
        session_id=session_id,
        model=model,
        input_tokens=in_int,
        output_tokens=out_int,
        cached_input_tokens=cached_int,
        cost_usd=cost_usd,
        agent=agent,
        operation=operation,
    )


def parse_cost_ledger_jsonl(content: str) -> CostLedgerParseResult:
    if not content:
        return CostLedgerParseResult(entries=[], corrupt_lines=[], total_lines=0)

    entries: list[CostLedgerEntry] = []
    corrupt_lines: list[int] = []
    total_lines = 0

    for idx, raw_line in enumerate(content.splitlines(), start=1):
        trimmed = raw_line.strip()
        if not trimmed:
            continue
        total_lines += 1
        try:
            parsed = json.loads(trimmed)
        except json.JSONDecodeError:
            corrupt_lines.append(idx)
            continue
        entry = _parse_entry_record(parsed)
        if entry is None:
            corrupt_lines.append(idx)
        else:
            entries.append(entry)

    return CostLedgerParseResult(
        entries=entries,
        corrupt_lines=corrupt_lines,
        total_lines=total_lines,
    )


def get_default_cost_ledger_path(home_dir: Optional[str | Path] = None) -> Path:
    if home_dir is not None and str(home_dir).strip():
        return Path(str(home_dir).strip()) / "cost-ledger.jsonl"
    env_home = os.environ.get("MOLTUI_HOME", "").strip()
    base = Path(env_home) if env_home else Path.home() / ".moltui"
    return base / "cost-ledger.jsonl"


def append_cost_ledger_entry(
    file_path: str | Path,
    *,
    session_id: str,
    model: str,
    input_tokens: int,
    output_tokens: int,
    cached_input_tokens: int = 0,
    ts: Optional[str | datetime] = None,
    cost_usd: Optional[float] = None,
    agent: Optional[str] = None,
    operation: Optional[str] = None,
    custom_pricing: Optional[Mapping[str, ModelPricing]] = None,
    fallback_pricing: Optional[ModelPricing] = None,
    strict_model: bool = False,
) -> CostLedgerEntry:
    entry = create_cost_ledger_entry(
        session_id=session_id,
        model=model,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cached_input_tokens=cached_input_tokens,
        ts=ts,
        cost_usd=cost_usd,
        agent=agent,
        operation=operation,
        custom_pricing=custom_pricing,
        fallback_pricing=fallback_pricing,
        strict_model=strict_model,
    )
    path = Path(file_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(f"{serialize_cost_ledger_entry(entry)}\n")
    return entry


def load_cost_ledger(file_path: str | Path) -> CostLedgerLoadResult:
    path = Path(file_path)
    if not path.exists():
        return CostLedgerLoadResult(
            file_path=str(path),
            exists=False,
            entries=[],
            corrupt_lines=[],
            total_lines=0,
        )
    parsed = parse_cost_ledger_jsonl(path.read_text(encoding="utf-8"))
    return CostLedgerLoadResult(
        file_path=str(path),
        exists=True,
        entries=parsed.entries,
        corrupt_lines=parsed.corrupt_lines,
        total_lines=parsed.total_lines,
    )


def filter_cost_ledger_entries(
    entries: Sequence[CostLedgerEntry],
    *,
    day: Optional[str] = None,
    from_day: Optional[str] = None,
    to_day: Optional[str] = None,
    model: Optional[str] = None,
    session_id: Optional[str] = None,
    agent: Optional[str] = None,
) -> list[CostLedgerEntry]:
    target_model = normalize_model_name(model) if model else None
    target_session = (
        session_id.strip() if isinstance(session_id, str) and session_id.strip() else None
    )
    target_agent = agent.strip().lower() if isinstance(agent, str) and agent.strip() else None
    target_day = day.strip() if isinstance(day, str) and day.strip() else None
    from_d = from_day.strip() if isinstance(from_day, str) and from_day.strip() else None
    to_d = to_day.strip() if isinstance(to_day, str) and to_day.strip() else None

    result: list[CostLedgerEntry] = []
    for entry in entries:
        if target_day and entry.day != target_day:
            continue
        if from_d and entry.day < from_d:
            continue
        if to_d and entry.day > to_d:
            continue
        if target_model and normalize_model_name(entry.model) != target_model:
            continue
        if target_session and entry.session_id != target_session:
            continue
        if target_agent and (entry.agent or "").strip().lower() != target_agent:
            continue
        result.append(entry)
    return result


def _add_to_bucket(buckets: dict[str, CostBucket], key: str, entry: CostLedgerEntry) -> None:
    entry_total = entry.input_tokens + entry.cached_input_tokens + entry.output_tokens
    existing = buckets.get(key)
    if existing is None:
        buckets[key] = CostBucket(
            key=key,
            entries=1,
            input_tokens=entry.input_tokens,
            cached_input_tokens=entry.cached_input_tokens,
            output_tokens=entry.output_tokens,
            total_tokens=entry_total,
            total_cost_usd=round_usd(entry.cost_usd),
        )
        return
    existing.entries += 1
    existing.input_tokens += entry.input_tokens
    existing.cached_input_tokens += entry.cached_input_tokens
    existing.output_tokens += entry.output_tokens
    existing.total_tokens += entry_total
    existing.total_cost_usd = round_usd(existing.total_cost_usd + entry.cost_usd)


def _sort_by_cost_desc(buckets: Mapping[str, CostBucket]) -> list[CostBucket]:
    return sorted(buckets.values(), key=lambda b: (-b.total_cost_usd, b.key))


def _sort_by_key_asc(buckets: Mapping[str, CostBucket]) -> list[CostBucket]:
    return sorted(buckets.values(), key=lambda b: b.key)


def aggregate_cost_ledger(
    entries: Sequence[CostLedgerEntry],
    *,
    day: Optional[str] = None,
    from_day: Optional[str] = None,
    to_day: Optional[str] = None,
    model: Optional[str] = None,
    session_id: Optional[str] = None,
    agent: Optional[str] = None,
) -> CostLedgerAggregation:
    filtered = filter_cost_ledger_entries(
        entries,
        day=day,
        from_day=from_day,
        to_day=to_day,
        model=model,
        session_id=session_id,
        agent=agent,
    )

    by_model: dict[str, CostBucket] = {}
    by_day: dict[str, CostBucket] = {}
    by_session: dict[str, CostBucket] = {}
    by_agent: dict[str, CostBucket] = {}

    input_tokens = 0
    cached_input_tokens = 0
    output_tokens = 0
    total_cost_usd = 0.0

    for entry in filtered:
        input_tokens += entry.input_tokens
        cached_input_tokens += entry.cached_input_tokens
        output_tokens += entry.output_tokens
        total_cost_usd = round_usd(total_cost_usd + entry.cost_usd)

        _add_to_bucket(by_model, normalize_model_name(entry.model) or entry.model, entry)
        _add_to_bucket(by_day, entry.day, entry)
        _add_to_bucket(by_session, entry.session_id, entry)
        _add_to_bucket(by_agent, (entry.agent or "").strip() or "unassigned", entry)

    return CostLedgerAggregation(
        total_entries=len(filtered),
        input_tokens=input_tokens,
        cached_input_tokens=cached_input_tokens,
        output_tokens=output_tokens,
        total_tokens=input_tokens + cached_input_tokens + output_tokens,
        total_cost_usd=total_cost_usd,
        by_model=_sort_by_cost_desc(by_model),
        by_day=_sort_by_key_asc(by_day),
        by_session=_sort_by_cost_desc(by_session),
        by_agent=_sort_by_cost_desc(by_agent),
    )


def evaluate_daily_spend_cap(
    entries: Sequence[CostLedgerEntry],
    *,
    daily_cap_usd: float,
    day: Optional[str] = None,
    now: Optional[str | datetime] = None,
    projected_cost_usd: Optional[float] = None,
    projected_request: Optional[Mapping[str, Any]] = None,
    warn_ratio: float = DEFAULT_WARN_RATIO,
    agent: Optional[str] = None,
    session_id: Optional[str] = None,
) -> DailySpendCapDecision:
    cap_usd = (
        round_usd(float(daily_cap_usd))
        if not isinstance(daily_cap_usd, bool)
        and isinstance(daily_cap_usd, (int, float))
        and math.isfinite(daily_cap_usd)
        and daily_cap_usd >= 0
        else 0.0
    )

    resolved_day = (
        day.strip()
        if isinstance(day, str) and day.strip()
        else extract_utc_day(normalize_utc_timestamp(now))
    )
    if not _DAY_RE.match(resolved_day):
        raise ValueError(f"Invalid UTC day format: {resolved_day}. Expected YYYY-MM-DD.")

    resolved_warn = (
        max(0.0, min(1.0, float(warn_ratio)))
        if not isinstance(warn_ratio, bool)
        and isinstance(warn_ratio, (int, float))
        and math.isfinite(warn_ratio)
        else DEFAULT_WARN_RATIO
    )

    projected = 0.0
    if (
        projected_cost_usd is not None
        and not isinstance(projected_cost_usd, bool)
        and isinstance(projected_cost_usd, (int, float))
        and math.isfinite(projected_cost_usd)
    ):
        projected = round_usd(max(0.0, float(projected_cost_usd)))
    elif projected_request is not None:
        projected = calculate_token_cost(
            model=str(projected_request.get("model", "")),
            input_tokens=int(
                projected_request.get("input_tokens", projected_request.get("inputTokens", 0))
            ),
            output_tokens=int(
                projected_request.get("output_tokens", projected_request.get("outputTokens", 0))
            ),
            cached_input_tokens=int(
                projected_request.get(
                    "cached_input_tokens", projected_request.get("cachedInputTokens", 0)
                )
            ),
            custom_pricing=projected_request.get("custom_pricing"),
            fallback_pricing=projected_request.get("fallback_pricing"),
            strict_model=bool(projected_request.get("strict_model", False)),
        ).total_cost_usd

    day_agg = aggregate_cost_ledger(
        entries,
        day=resolved_day,
        agent=agent,
        session_id=session_id,
    )

    spent_usd = day_agg.total_cost_usd
    projected_total_usd = round_usd(spent_usd + projected)
    remaining_usd = round_usd(max(0.0, cap_usd - spent_usd))
    remaining_after = round_usd(max(0.0, cap_usd - projected_total_usd))

    if cap_usd == 0.0:
        utilization = 1.0 if projected_total_usd > 0 else 0.0
    else:
        utilization = _round_ratio(projected_total_usd / cap_usd)

    exceeded = projected_total_usd > 0 if cap_usd == 0.0 else projected_total_usd > cap_usd

    if exceeded:
        status = "exceeded"
        reason = (
            f"Projected daily spend ${projected_total_usd:.6f} exceeds cap "
            f"${cap_usd:.6f} for {resolved_day}"
        )
    elif cap_usd > 0 and utilization >= resolved_warn:
        status = "warning"
        reason = (
            f"Projected daily spend ${projected_total_usd:.6f} reached "
            f"{utilization * 100:.1f}% of cap ${cap_usd:.6f} for {resolved_day}"
        )
    else:
        status = "ok"
        reason = (
            f"Projected daily spend ${projected_total_usd:.6f} is within cap "
            f"${cap_usd:.6f} for {resolved_day}"
        )

    return DailySpendCapDecision(
        allowed=not exceeded,
        status=status,
        day=resolved_day,
        cap_usd=cap_usd,
        spent_usd=spent_usd,
        projected_cost_usd=projected,
        projected_total_usd=projected_total_usd,
        remaining_usd=remaining_usd,
        remaining_after_projected_usd=remaining_after,
        utilization_ratio=utilization,
        entries_count=day_agg.total_entries,
        reason=reason,
    )


def format_cost_ledger_summary(
    aggregation: CostLedgerAggregation,
    cap_decision: Optional[DailySpendCapDecision] = None,
) -> str:
    lines = [
        f"Entries: {aggregation.total_entries}",
        (
            f"Tokens: {aggregation.total_tokens} "
            f"(in: {aggregation.input_tokens}, cached: {aggregation.cached_input_tokens}, "
            f"out: {aggregation.output_tokens})"
        ),
        f"Total Cost: ${aggregation.total_cost_usd:.6f}",
    ]

    if aggregation.by_model:
        lines.append("By Model:")
        for bucket in aggregation.by_model:
            lines.append(
                f"  - {bucket.key}: ${bucket.total_cost_usd:.6f} "
                f"({bucket.entries} calls, {bucket.total_tokens} tokens)"
            )

    if aggregation.by_day:
        lines.append("By Day:")
        for bucket in aggregation.by_day:
            lines.append(
                f"  - {bucket.key}: ${bucket.total_cost_usd:.6f} "
                f"({bucket.entries} calls, {bucket.total_tokens} tokens)"
            )

    if cap_decision is not None:
        lines.append(
            f"Spend Cap ({cap_decision.day}): {cap_decision.status.upper()} "
            f"(${cap_decision.projected_total_usd:.6f} / ${cap_decision.cap_usd:.6f}, "
            f"allowed={str(cap_decision.allowed).lower()})"
        )

    return "\n".join(lines)
