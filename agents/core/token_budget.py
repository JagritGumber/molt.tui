"""Deterministic context/prompt token-budget estimator and safe truncation helpers.

Cross-runtime parity with src/utils/token-budget.ts.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Mapping, Sequence

MESSAGE_OVERHEAD_TOKENS = 4
CONVERSATION_OVERHEAD_TOKENS = 3
DEFAULT_TRUNCATION_MARKER = " ... [truncated]"


@dataclass(frozen=True)
class TextTruncationResult:
    text: str
    estimated_tokens: int
    truncated: bool


@dataclass(frozen=True)
class MessageBudgetResult:
    messages: list[dict[str, Any]]
    estimated_tokens: int
    max_total_tokens: int
    reserve_output_tokens: int
    available_input_tokens: int
    dropped_count: int
    truncated_count: int
    system_truncated: bool
    dropped_indices: list[int]
    within_budget: bool


def _is_ascii_word_cp(cp: int) -> bool:
    return (0x30 <= cp <= 0x39) or (0x41 <= cp <= 0x5A) or (0x61 <= cp <= 0x7A) or cp == 0x5F


def _is_whitespace_cp(cp: int) -> bool:
    return cp in (0x20, 0x09, 0x0A, 0x0D, 0x0B, 0x0C, 0xA0)


def _is_wide_single_token_cp(cp: int) -> bool:
    return cp >= 0x2E80 or cp >= 0x1F000


def estimate_tokens(text: str) -> int:
    """Deterministic, dependency-free token estimator matching TS estimateTokens."""
    if not isinstance(text, str) or not text:
        return 0

    tokens = 0
    word_len = 0
    symbol_len = 0

    for ch in text:
        cp = ord(ch)
        if _is_whitespace_cp(cp):
            if word_len > 0:
                tokens += max(1, math.ceil(word_len / 4))
                word_len = 0
            if symbol_len > 0:
                tokens += math.ceil(symbol_len / 2)
                symbol_len = 0
        elif _is_wide_single_token_cp(cp):
            if word_len > 0:
                tokens += max(1, math.ceil(word_len / 4))
                word_len = 0
            if symbol_len > 0:
                tokens += math.ceil(symbol_len / 2)
                symbol_len = 0
            tokens += 1
        elif _is_ascii_word_cp(cp):
            if symbol_len > 0:
                tokens += math.ceil(symbol_len / 2)
                symbol_len = 0
            word_len += 1
        else:
            if word_len > 0:
                tokens += max(1, math.ceil(word_len / 4))
                word_len = 0
            symbol_len += 1

    if word_len > 0:
        tokens += max(1, math.ceil(word_len / 4))
    if symbol_len > 0:
        tokens += math.ceil(symbol_len / 2)
    return tokens


def estimate_message_overhead(message: Mapping[str, Any]) -> int:
    name = message.get("name")
    name_tokens = estimate_tokens(name) + 1 if isinstance(name, str) and name else 0
    return MESSAGE_OVERHEAD_TOKENS + name_tokens


def estimate_message_tokens(message: Mapping[str, Any]) -> int:
    content = message.get("content", "")
    text = content if isinstance(content, str) else str(content)
    return estimate_message_overhead(message) + estimate_tokens(text)


def estimate_messages_tokens(messages: Sequence[Mapping[str, Any]]) -> int:
    if not messages:
        return 0
    return CONVERSATION_OVERHEAD_TOKENS + sum(estimate_message_tokens(m) for m in messages)


def _build_truncated_candidate(
    chars: list[str],
    keep_count: int,
    strategy: str,
    marker: str,
) -> str:
    if keep_count <= 0:
        return marker.strip()
    if strategy == "start":
        tail = "".join(chars[len(chars) - keep_count :]).lstrip()
        return f"{marker.strip()} {tail}".strip() if marker else tail
    if strategy == "middle":
        head_count = math.ceil(keep_count / 2)
        tail_count = keep_count - head_count
        head = "".join(chars[:head_count]).rstrip()
        tail = "".join(chars[len(chars) - tail_count :]).lstrip() if tail_count > 0 else ""
        sep = f" {marker.strip()} " if marker else ""
        return f"{head}{sep}{tail}".strip()
    head = "".join(chars[:keep_count]).rstrip()
    return f"{head}{marker}" if marker else head


def truncate_text_to_token_budget(
    text: str,
    max_tokens: int,
    *,
    strategy: str = "end",
    marker: str = DEFAULT_TRUNCATION_MARKER,
) -> TextTruncationResult:
    """Safely truncate text on Unicode code-point boundaries within max_tokens."""
    safe_text = text if isinstance(text, str) else str(text)
    limit = (
        max(0, int(max_tokens))
        if isinstance(max_tokens, (int, float))
        and not isinstance(max_tokens, bool)
        and math.isfinite(max_tokens)
        else 0
    )
    original_tokens = estimate_tokens(safe_text)

    if limit == 0:
        return TextTruncationResult(text="", estimated_tokens=0, truncated=len(safe_text) > 0)
    if original_tokens <= limit:
        return TextTruncationResult(
            text=safe_text, estimated_tokens=original_tokens, truncated=False
        )

    effective_marker = marker if marker and estimate_tokens(marker) < limit else ""
    chars = list(safe_text)
    low = 0
    high = len(chars)
    best_text = ""
    best_tokens = 0

    while low <= high:
        mid = (low + high) // 2
        candidate = _build_truncated_candidate(chars, mid, strategy, effective_marker)
        candidate_tokens = estimate_tokens(candidate)
        if candidate_tokens <= limit:
            best_text = candidate
            best_tokens = candidate_tokens
            low = mid + 1
        else:
            high = mid - 1

    return TextTruncationResult(
        text=best_text,
        estimated_tokens=best_tokens,
        truncated=True,
    )


def fit_messages_to_token_budget(
    messages: Sequence[Mapping[str, Any]],
    *,
    max_total_tokens: int,
    reserve_output_tokens: int = 0,
    truncate_oversized_messages: bool = True,
    truncation_marker: str = DEFAULT_TRUNCATION_MARKER,
    system_truncation_strategy: str = "end",
    entry_truncation_strategy: str = "end",
) -> MessageBudgetResult:
    """Fit messages into a token budget while preserving system headers and newest entries."""
    max_total = max(0, int(max_total_tokens)) if math.isfinite(max_total_tokens) else 0
    reserve_out = max(0, int(reserve_output_tokens)) if math.isfinite(reserve_output_tokens) else 0
    available_input = max(0, max_total - reserve_out)

    if not messages or available_input <= CONVERSATION_OVERHEAD_TOKENS:
        return MessageBudgetResult(
            messages=[],
            estimated_tokens=0,
            max_total_tokens=max_total,
            reserve_output_tokens=reserve_out,
            available_input_tokens=available_input,
            dropped_count=len(messages),
            truncated_count=0,
            system_truncated=False,
            dropped_indices=list(range(len(messages))),
            within_budget=True,
        )

    protected_indices: list[int] = []
    regular_indices: list[int] = []
    for idx, msg in enumerate(messages):
        if msg.get("role") == "system" or msg.get("pinned") is True:
            protected_indices.append(idx)
        else:
            regular_indices.append(idx)

    kept_map: dict[int, dict[str, Any]] = {}
    remaining = available_input - CONVERSATION_OVERHEAD_TOKENS
    truncated_count = 0
    system_truncated = False

    # 1. Preserve system headers and pinned entries first
    for idx in protected_indices:
        msg = dict(messages[idx])
        cost = estimate_message_tokens(msg)
        if cost <= remaining:
            kept_map[idx] = msg
            remaining -= cost
            continue

        overhead = estimate_message_overhead(msg)
        if truncate_oversized_messages and remaining > overhead:
            content_budget = remaining - overhead
            res = truncate_text_to_token_budget(
                str(msg.get("content", "")),
                content_budget,
                strategy=system_truncation_strategy,
                marker=truncation_marker,
            )
            msg["content"] = res.text
            kept_map[idx] = msg
            remaining -= estimate_message_tokens(msg)
            truncated_count += 1
            system_truncated = True
        else:
            system_truncated = True

    # 2. Keep newest non-system entries from tail backwards
    kept_regular = 0
    for idx in reversed(regular_indices):
        msg = dict(messages[idx])
        cost = estimate_message_tokens(msg)
        if cost <= remaining:
            kept_map[idx] = msg
            remaining -= cost
            kept_regular += 1
            continue

        overhead = estimate_message_overhead(msg)
        if kept_regular == 0 and truncate_oversized_messages and remaining > overhead:
            content_budget = remaining - overhead
            res = truncate_text_to_token_budget(
                str(msg.get("content", "")),
                content_budget,
                strategy=entry_truncation_strategy,
                marker=truncation_marker,
            )
            msg["content"] = res.text
            kept_map[idx] = msg
            remaining -= estimate_message_tokens(msg)
            truncated_count += 1
            kept_regular += 1
        break

    kept_messages: list[dict[str, Any]] = []
    dropped_indices: list[int] = []
    for idx in range(len(messages)):
        if idx in kept_map:
            kept_messages.append(kept_map[idx])
        else:
            dropped_indices.append(idx)

    estimated = estimate_messages_tokens(kept_messages)
    return MessageBudgetResult(
        messages=kept_messages,
        estimated_tokens=estimated,
        max_total_tokens=max_total,
        reserve_output_tokens=reserve_out,
        available_input_tokens=available_input,
        dropped_count=len(dropped_indices),
        truncated_count=truncated_count,
        system_truncated=system_truncated,
        dropped_indices=dropped_indices,
        within_budget=estimated <= available_input,
    )
