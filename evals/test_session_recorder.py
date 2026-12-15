"""Deterministic tests for Python SessionRecorder and Engine transcript integration."""

import asyncio
from pathlib import Path

import pytest

from agents.core.session_recorder import (
    SessionRecorder,
    canonical_json_dumps,
    export_session_jsonl,
    export_session_markdown,
    is_valid_session_id,
    list_sessions,
    load_session_transcript,
    parse_session_jsonl,
)


def _step_clock(start_ms: float = 1_735_689_600_000.0, step_ms: float = 1_000.0):
    state = {"now": start_ms}

    def _tick() -> float:
        val = state["now"]
        state["now"] += step_ms
        return val

    return _tick


class TestSessionRecorder:
    def test_deterministic_jsonl_and_markdown_export(self, tmp_path: Path):
        def _build() -> SessionRecorder:
            rec = SessionRecorder(
                session_id="py-rl-01",
                clock=_step_clock(),
                metadata={"mode": "offline", "seed": 42},
                base_dir=tmp_path,
            )
            rec.record(
                "rl_track",
                "rl-loop",
                "Tracked tweet t1",
                {"z": 2, "a": 1, "nan_val": float("nan")},
            )
            rec.record("rl_weight_update", "rl-loop", "Updated weights", {"delta": 0.4})
            return rec

        r1 = _build()
        r2 = _build()

        assert r1.count() == 3
        assert r1.to_jsonl() == r2.to_jsonl()
        assert r1.to_markdown() == r2.to_markdown()

        lines = r1.to_jsonl().strip().splitlines()
        assert len(lines) == 3
        assert '"a":1,"nan_val":null,"z":2' in lines[1]

        jsonl_path = r1.save_jsonl()
        assert jsonl_path == tmp_path / "sessions" / "py-rl-01.jsonl"
        assert list_sessions(tmp_path) == ["py-rl-01"]

        loaded = load_session_transcript(jsonl_path)
        assert loaded["skipped_lines"] == 0
        assert len(loaded["events"]) == 3

        md_path = tmp_path / "exports" / "py-rl-01.md"
        r1.export_markdown(md_path, title="Python RL Replay")
        md_text = md_path.read_text(encoding="utf-8")
        assert "# Python RL Replay" in md_text
        assert "- Session ID: `py-rl-01`" in md_text
        assert "## Event Payloads" in md_text
        assert "\u2014" not in md_text

    def test_parse_tolerates_corrupt_lines_and_validates_session_id(self):
        assert is_valid_session_id("run-2026_01.a")
        assert not is_valid_session_id("../escape")
        with pytest.raises(ValueError):
            SessionRecorder(session_id="../bad")

        valid_line = canonical_json_dumps(
            {
                "seq": 1,
                "ts": "2025-01-01T00:00:00.000Z",
                "sessionId": "s1",
                "kind": "note",
                "actor": "tester",
                "summary": "hello",
                "payload": {},
            }
        )
        parsed = parse_session_jsonl(
            "\n".join(
                [
                    "",
                    valid_line,
                    "not-json",
                    '{"seq": true, "ts": "2025-01-01T00:00:00.000Z", "sessionId": "s1", "kind": "note", "actor": "a", "summary": "bool seq"}',
                    '{"seq": 2, "ts": "2025-01-01T00:00:00.000Z", "sessionId": "s1", "kind": "bogus", "actor": "a", "summary": "bad kind"}',
                ]
            )
        )
        assert len(parsed["events"]) == 1
        assert parsed["skipped_lines"] == 3
        assert export_session_jsonl([]) == ""
        assert "No events recorded." in export_session_markdown([])

    def test_engine_records_events_into_session_recorder(
        self, isolated_moltui_home: Path, offline_engine_factory
    ):
        rec = SessionRecorder(
            session_id="engine-dry-run",
            clock=_step_clock(),
            base_dir=isolated_moltui_home,
        )
        engine = offline_engine_factory()
        engine.recorder = rec

        asyncio.run(engine.task_analyze_trends())
        asyncio.run(engine.task_engage())

        events = rec.get_events(actor="engine")
        assert len(events) >= 2
        summaries = [e["summary"] for e in events]
        assert "analyze_trends" in summaries
        assert "engage_dry" in summaries

        saved = rec.save_jsonl()
        reloaded = load_session_transcript(saved)
        assert reloaded["skipped_lines"] == 0
        assert len(reloaded["events"]) == rec.count()
