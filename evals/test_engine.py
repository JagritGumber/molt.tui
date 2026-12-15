"""
Engine integration eval - tests dispatch and scoring in offline dry-run mode.

Zero browser, zero network, zero live LLM calls, and zero ~/.moltui mutation.
"""

import asyncio
import time
from datetime import datetime, timedelta
from pathlib import Path

import pytest

from agents.core.config import load_json, save_json
from agents.core.engine import MAX_QUEUE_SIZE
from agents.core.scheduler import ET


class TestEngineDryRun:
    def test_engine_starts_and_dispatches(self, offline_engine, isolated_moltui_home: Path):
        """Engine dispatches trend analysis and writes logs into isolated state dir."""

        async def _test():
            start = time.monotonic()
            await offline_engine.task_analyze_trends()
            elapsed = time.monotonic() - start

            assert elapsed < 5, f"Offline trend analysis took {elapsed:.2f}s"
            assert offline_engine.feeder.fetch_calls == 1

            log = load_json(isolated_moltui_home / "x-scheduler-log.json", [])
            trend_entries = [e for e in log if e.get("type") == "analyze_trends"]
            assert len(trend_entries) == 1
            assert trend_entries[0]["signal_count"] == 3
            assert trend_entries[0]["top_trend"] == "agents"

        asyncio.run(_test())

    def test_draft_generation_pipeline_queues_strong_draft(
        self, offline_engine, isolated_moltui_home: Path
    ):
        """Dual gate queues high-scoring draft with deterministic mock media."""

        async def _test():
            await offline_engine.task_analyze_trends()

            log = load_json(isolated_moltui_home / "x-scheduler-log.json", [])
            queued_events = [e for e in log if e.get("type") == "draft_queued"]
            assert len(queued_events) == 1
            assert queued_events[0]["trend_key"] == "agents"
            assert queued_events[0]["quality_score"] >= 5.0
            assert queued_events[0]["llm_score"] >= 6.0

            queue = load_json(isolated_moltui_home / "tweet-drafts.json", [])
            assert len(queue) == 1
            assert queue[0]["status"] == "queued"
            assert Path(queue[0]["media_path"]).exists()
            assert str(isolated_moltui_home) in queue[0]["media_path"]

        asyncio.run(_test())

    def test_draft_generation_pipeline_rejects_low_quality_drafts(
        self, offline_engine_factory, isolated_moltui_home: Path
    ):
        """Dual gate rejects flagged or low-LLM-scored drafts without queueing."""
        engine = offline_engine_factory(
            llm_texts=[
                "Working on cool stuff! Big things coming soon #AI #Tech #Dev #Startup",
                "Working on cool stuff! Stay tuned for updates #AI #Agents #LLM #Future",
                "Big things coming soon! Stay tuned for updates #AI #Coding #Dev #Tech",
            ],
            llm_json={
                "scores": [
                    {"overall": 3.0, "reason": "vague hype"},
                    {"overall": 2.5, "reason": "hashtag spam"},
                    {"overall": 2.0, "reason": "generic"},
                ]
            },
        )

        async def _test():
            await engine.task_analyze_trends()

            log = load_json(isolated_moltui_home / "x-scheduler-log.json", [])
            rejected_events = [e for e in log if e.get("type") == "draft_rejected"]
            assert len(rejected_events) == 1
            assert rejected_events[0]["flags"]

            queue = load_json(isolated_moltui_home / "tweet-drafts.json", [])
            assert queue == []

        asyncio.run(_test())

    def test_draft_generation_respects_max_queue_size(
        self, offline_engine, isolated_moltui_home: Path
    ):
        """Engine skips LLM generation when queue already has MAX_QUEUE_SIZE drafts."""
        existing = [
            {"text": f"queued post {i}", "status": "queued", "not_before": 0}
            for i in range(MAX_QUEUE_SIZE)
        ]
        save_json(isolated_moltui_home / "tweet-drafts.json", existing)

        async def _test():
            await offline_engine.task_analyze_trends()
            assert offline_engine.drafter.llm.generate_calls == 0

        asyncio.run(_test())

    def test_post_dry_run_handles_empty_and_eligible_queue(
        self, offline_engine, isolated_moltui_home: Path
    ):
        """Post in dry-run handles empty queue, then marks eligible draft dry-run."""

        async def _test():
            # Empty queue should be a clean no-op
            await offline_engine.task_post()
            log_empty = load_json(isolated_moltui_home / "x-scheduler-log.json", [])
            assert not any(e.get("type") == "post_dry" for e in log_empty)

            # Queue one eligible draft and dispatch post
            save_json(
                isolated_moltui_home / "tweet-drafts.json",
                [
                    {
                        "draft_id": "dry-1",
                        "text": "Rust 1.85 cuts CLI cold starts by 40% in production.",
                        "status": "queued",
                        "not_before": 0,
                    }
                ],
            )
            await offline_engine.task_post()

            queue = load_json(isolated_moltui_home / "tweet-drafts.json", [])
            assert queue[0]["status"] == "dry-run"
            log = load_json(isolated_moltui_home / "x-scheduler-log.json", [])
            post_entries = [e for e in log if e.get("type") == "post_dry"]
            assert len(post_entries) == 1
            assert offline_engine._browser is None

        asyncio.run(_test())

    def test_post_dry_run_respects_recent_post_cooldown(
        self, offline_engine, isolated_moltui_home: Path
    ):
        """Engine skips posting when a recent post exists within the 2.5h cooldown."""
        save_json(
            isolated_moltui_home / "x-post-history.json",
            [{"text": "recent post", "posted_at": int(time.time()) - 600}],
        )
        save_json(
            isolated_moltui_home / "tweet-drafts.json",
            [{"draft_id": "cool-1", "text": "waiting draft", "status": "queued", "not_before": 0}],
        )

        async def _test():
            await offline_engine.task_post()
            queue = load_json(isolated_moltui_home / "tweet-drafts.json", [])
            assert queue[0]["status"] == "queued"

        asyncio.run(_test())

    def test_engage_dry_run(self, offline_engine, isolated_moltui_home: Path):
        """Engage in dry-run logs engage_dry without touching browser."""

        async def _test():
            await offline_engine.task_engage()

            log = load_json(isolated_moltui_home / "x-scheduler-log.json", [])
            engage_entries = [e for e in log if e.get("type") == "engage_dry"]
            assert len(engage_entries) == 1
            assert 2 <= engage_entries[0]["duration_min"] <= 5
            assert offline_engine._browser is None

        asyncio.run(_test())

    def test_simulated_dispatch_cycle(self, offline_engine, isolated_moltui_home: Path):
        """Simulated-clock dispatch executes trends, post, and engage cleanly offline."""

        async def _test():
            base = datetime(2026, 3, 31, 9, 0, tzinfo=ET)
            dispatched = []

            for step in range(4):
                now = base + timedelta(hours=step * 3)
                assert offline_engine.scheduler.is_active(now)
                for task_type in ("analyze_trends", "post", "engage"):
                    if offline_engine.scheduler.can_run(task_type, now):
                        offline_engine.scheduler.record_task(task_type, now)
                        if task_type == "analyze_trends":
                            await offline_engine.task_analyze_trends()
                        elif task_type == "post":
                            await offline_engine.task_post()
                        elif task_type == "engage":
                            await offline_engine.task_engage()
                        dispatched.append(task_type)

            assert dispatched.count("analyze_trends") == 4
            assert dispatched.count("post") == 4
            assert dispatched.count("engage") == 4

            log = load_json(isolated_moltui_home / "x-scheduler-log.json", [])
            event_types = {e.get("type") for e in log}
            assert {"analyze_trends", "draft_queued", "post_dry", "engage_dry"}.issubset(
                event_types
            )

        asyncio.run(_test())

    @pytest.mark.slow
    def test_engine_5min_soak(self, offline_engine):
        """Engine runs for 5 minutes in offline dry-run without crashing."""

        async def _test():
            offline_engine.scheduler.is_active = lambda t: True

            start = time.monotonic()
            task_count = 0

            while (time.monotonic() - start) < 300:
                for task_type in ("analyze_trends", "post", "engage"):
                    now = datetime.now(ET)
                    if offline_engine.scheduler.can_run(task_type, now):
                        offline_engine.scheduler.record_task(task_type, now)
                        if task_type == "analyze_trends":
                            await offline_engine.task_analyze_trends()
                        elif task_type == "post":
                            await offline_engine.task_post()
                        elif task_type == "engage":
                            await offline_engine.task_engage()
                        task_count += 1
                await asyncio.sleep(10)

            assert task_count >= 5, f"Only {task_count} tasks in 5 min"

        asyncio.run(_test())
