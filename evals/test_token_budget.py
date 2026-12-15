"""Deterministic unit tests for Python token-budget estimator and safe truncation."""

from __future__ import annotations

from agents.core.token_budget import (
    CONVERSATION_OVERHEAD_TOKENS,
    MESSAGE_OVERHEAD_TOKENS,
    estimate_message_tokens,
    estimate_messages_tokens,
    estimate_tokens,
    fit_messages_to_token_budget,
    truncate_text_to_token_budget,
)


class TestTokenBudgetEstimatorAndTruncation:
    def test_estimates_tokens_deterministically_with_ts_parity(self):
        assert estimate_tokens("") == 0
        assert estimate_tokens("   \n\t  ") == 0
        assert estimate_tokens("hi there") == 3
        assert estimate_tokens("deterministic_scheduler") == 6
        assert estimate_tokens("東京大阪") == 4
        assert estimate_tokens("ship 🚀 now") == 3

        msg = {"role": "user", "content": "hi there"}
        assert estimate_message_tokens(msg) == MESSAGE_OVERHEAD_TOKENS + 3
        assert (
            estimate_messages_tokens([msg])
            == CONVERSATION_OVERHEAD_TOKENS + MESSAGE_OVERHEAD_TOKENS + 3
        )
        assert estimate_messages_tokens([]) == 0

    def test_truncates_text_safely_for_end_start_middle_and_unicode(self):
        sample = "alpha beta gamma delta epsilon zeta eta theta iota kappa"

        end_res = truncate_text_to_token_budget(sample, 10, strategy="end")
        assert end_res.truncated is True
        assert end_res.estimated_tokens <= 10
        assert "alpha" in end_res.text
        assert "[truncated]" in end_res.text

        start_res = truncate_text_to_token_budget(sample, 10, strategy="start")
        assert start_res.truncated is True
        assert start_res.estimated_tokens <= 10
        assert "kappa" in start_res.text
        assert "[truncated]" in start_res.text

        mid_res = truncate_text_to_token_budget(sample, 12, strategy="middle")
        assert mid_res.truncated is True
        assert mid_res.estimated_tokens <= 12
        assert "alpha" in mid_res.text
        assert "kappa" in mid_res.text

        emojis = "🚀🔥✨🧪📦⚡" * 5
        emoji_res = truncate_text_to_token_budget(emojis, 6, strategy="end", marker="")
        assert emoji_res.estimated_tokens <= 6
        assert len(emoji_res.text) == 6

        zero_res = truncate_text_to_token_budget("hello", 0)
        assert zero_res.text == ""
        assert zero_res.estimated_tokens == 0
        assert zero_res.truncated is True

    def test_preserves_system_headers_and_newest_entries(self):
        messages = [
            {
                "role": "system",
                "content": "You are a concise engineering agent. Follow safety rules.",
            },
            {"role": "user", "content": "Old turn one asking about legacy cron migration details."},
            {
                "role": "assistant",
                "content": "Old reply one explaining legacy cron steps in detail.",
            },
            {"role": "user", "content": "Middle turn two asking about SQLite cache eviction."},
            {"role": "assistant", "content": "Middle reply two covering WAL mode and cache sizes."},
            {"role": "user", "content": "Newest turn: summarize today's RL weight changes."},
        ]

        sys_cost = estimate_message_tokens(messages[0])
        tail_two_cost = estimate_message_tokens(messages[4]) + estimate_message_tokens(messages[5])
        budget = CONVERSATION_OVERHEAD_TOKENS + sys_cost + tail_two_cost + 50

        fitted = fit_messages_to_token_budget(
            messages,
            max_total_tokens=budget,
            reserve_output_tokens=50,
        )
        assert fitted.within_budget is True
        assert fitted.system_truncated is False
        assert fitted.estimated_tokens <= fitted.available_input_tokens
        assert fitted.messages[0] == messages[0]
        assert fitted.messages[-2:] == [messages[4], messages[5]]
        assert fitted.dropped_indices == [1, 2, 3]
        assert fitted.dropped_count == 3

    def test_truncates_oversized_newest_message_and_oversized_system_header(self):
        long_prompt = " ".join(["word"] * 300)
        fitted = fit_messages_to_token_budget(
            [
                {"role": "system", "content": "Always answer concisely."},
                {"role": "user", "content": long_prompt},
            ],
            max_total_tokens=60,
            reserve_output_tokens=10,
        )
        assert fitted.within_budget is True
        assert fitted.estimated_tokens <= 50
        assert len(fitted.messages) == 2
        assert fitted.messages[0]["role"] == "system"
        assert "[truncated]" in fitted.messages[1]["content"]
        assert fitted.truncated_count == 1
        assert fitted.system_truncated is False

        sys_only = fit_messages_to_token_budget(
            [{"role": "system", "content": " ".join(["rule"] * 200)}],
            max_total_tokens=35,
            reserve_output_tokens=5,
        )
        assert sys_only.within_budget is True
        assert sys_only.system_truncated is True
        assert sys_only.estimated_tokens <= 30
        assert len(sys_only.messages) == 1
        assert "[truncated]" in sys_only.messages[0]["content"]
