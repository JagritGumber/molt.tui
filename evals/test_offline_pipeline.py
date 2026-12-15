"""
Deterministic offline evals for the Python autopilot core pipeline.

Zero network, zero browser, zero live LLM calls. Runs fast anywhere.
"""

import asyncio
import time
from pathlib import Path

from agents.core import config as core_config
from agents.core import drafts as core_drafts
from agents.core import profile as core_profile
from agents.core import signals as core_signals
from agents.core import trends as core_trends


class _FakeLLM:
    def __init__(self, text_responses=None, json_response=None):
        self._texts = list(text_responses or [])
        self._json = json_response

    async def generate(self, prompt, timeout=15, max_tokens=300, temperature=0.9):
        if not self._texts:
            return None
        return self._texts.pop(0)

    async def generate_json(self, prompt, timeout=35, max_tokens=2800, temperature=0.9):
        return self._json


class TestConfigPersistence:
    def test_load_json_recovers_from_corrupted_file(self, tmp_path: Path):
        target = tmp_path / "broken.json"
        target.write_text("{not valid json", encoding="utf-8")
        assert core_config.load_json(target, default=[]) == []
        assert core_config.load_json(target) == {}

    def test_save_json_creates_parent_dirs_atomically(self, tmp_path: Path):
        target = tmp_path / "nested" / "state.json"
        core_config.save_json(target, {"ok": True, "count": 3})
        assert core_config.load_json(target) == {"ok": True, "count": 3}
        # No leftover .tmp files
        leftovers = [p for p in target.parent.iterdir() if p.suffix == ".tmp"]
        assert leftovers == []

    def test_load_profile_initializes_default_in_isolated_home(self, isolated_moltui_home: Path):
        profile = core_profile.load_profile()
        assert profile["identity"]["who"]
        assert (isolated_moltui_home / "x-profile.json").exists()
        # Mutating returned profile must not corrupt module default
        profile["operator_notes"].append({"note": "temp", "added_at": 1})
        assert core_profile.DEFAULT_PROFILE["operator_notes"] == []


class TestSignalParsingOffline:
    def test_tag_inference_respects_word_boundaries(self):
        # "client" must not match "cli" -> tools; "escargot" must not match "cargo" -> rust
        assert "tools" not in core_signals._infer_tags("new web client for email")
        assert "rust" not in core_signals._infer_tags("best escargot recipe in paris")

        tags = core_signals._infer_tags("Shipping a Rust CLI agent with fast latency")
        assert {"rust", "tools", "agents", "performance"}.issubset(set(tags))

    def test_parse_rss_and_atom_with_cdata_and_html_entities(self):
        rss_xml = """
        <rss><channel>
          <item>
            <title><![CDATA[Rust &amp; WASM: 10x faster CLI]]></title>
            <link>https://example.com/rust-wasm?a=1&amp;b=2</link>
            <description><![CDATA[<p>Benchmarks &amp; <b>latency</b> notes</p>]]></description>
          </item>
        </channel></rss>
        """
        items = core_signals._parse_rss_items(rss_xml, "demo-feed")
        assert len(items) == 1
        item = items[0]
        assert item["title"] == "Rust & WASM: 10x faster CLI"
        assert item["url"] == "https://example.com/rust-wasm?a=1&b=2"
        assert "<p>" not in item["text"]
        assert "]]>" not in item["text"]
        assert "Benchmarks & latency notes" in item["text"]
        assert "rust" in item["tags"]
        assert "tools" in item["tags"]

    def test_fetch_all_handles_hn_null_story_text_and_null_url(self, monkeypatch, tmp_path: Path):
        fake_hn = {
            "hits": [
                {
                    "objectID": "4242",
                    "title": "Ask HN: Fast local LLM tooling",
                    "story_text": None,
                    "url": None,
                    "author": "builder",
                    "points": 250,
                    "created_at_i": int(time.time()),
                },
                {
                    "objectID": "4242-dup",
                    "title": "Ask HN: Fast local LLM tooling",
                    "story_text": None,
                    "url": None,
                    "author": "builder",
                    "points": 250,
                    "created_at_i": int(time.time()),
                },
            ]
        }
        monkeypatch.setattr(core_signals, "_fetch_json", lambda url, timeout=15: fake_hn)
        monkeypatch.setattr(core_signals, "_fetch_text", lambda url, timeout=10: None)
        monkeypatch.setattr(core_signals, "SIGNALS_FILE", tmp_path / "signals.json")

        feeder = core_signals.SignalFeeder()
        sigs = asyncio.run(feeder.fetch_all())
        assert len(sigs) == 1  # deduplicated
        assert sigs[0]["url"] == "https://news.ycombinator.com/item?id=4242"
        assert sigs[0]["text"] == "Ask HN: Fast local LLM tooling"


class TestTrendClusteringOffline:
    def test_clusters_and_scores_signals_within_bounds(self, monkeypatch, tmp_path: Path):
        monkeypatch.setattr(core_trends, "TRENDS_FILE", tmp_path / "trends.json")
        now = time.time()
        signals = [
            {
                "id": "s1",
                "source": "hacker-news",
                "source_type": "news",
                "title": "Rust agent CLI hits 50ms cold start",
                "timestamp": now - 600,
                "tags": ["agents", "rust"],
                "growth_hint": 0.9,
            },
            {
                "id": "s2",
                "source": "anthropic-blog",
                "source_type": "rss",
                "title": "Autonomous coding agent SDK release",
                "timestamp": now - 1200,
                "tags": ["agents", "tools"],
                "growth_hint": 0.7,
            },
            {
                "id": "s3",
                "source": "misc-blog",
                "source_type": "rss",
                "title": "Old gardening tips from last week",
                "timestamp": now - 48 * 3600,
                "tags": ["garden"],
                "growth_hint": 0.1,
            },
        ]
        analyzer = core_trends.TrendAnalyzer()
        trends = analyzer.analyze(signals)
        assert len(trends) == 2
        assert trends[0]["key"] == "agents"
        assert trends[0]["score"] > trends[1]["score"]
        for t in trends:
            assert 0.0 <= t["score"] <= 1.0
            assert t["creator_angle"]


class TestDraftPipelineOffline:
    def test_generate_retries_short_response_and_sanitizes_output(self, isolated_moltui_home: Path):
        llm = _FakeLLM(
            text_responses=[
                "short",
                '"rust cold starts dropped 40% in v1.85\nsecond line should be dropped"',
            ]
        )
        gen = core_drafts.DraftGenerator(llm=llm)
        trend = {"key": "rust", "signals": [{"title": "Rust 1.85 released"}], "mode": "FOMO"}
        draft = asyncio.run(gen.generate(trend))
        assert draft is not None
        assert draft["text"] == "rust cold starts dropped 40% in v1.85"
        assert "quality" in draft
        assert (isolated_moltui_home / "x-profile.json").exists()

    def test_critique_falls_back_cleanly_on_malformed_or_partial_llm_scores(self):
        drafts_in = [
            {"text": "rust compile latency dropped 40% after switching linkers in v1.85"},
            {"text": "big things coming stay tuned #ai #tech #dev #future"},
        ]

        # Empty scores list falls back to heuristic scorer for all drafts
        gen_empty = core_drafts.DraftGenerator(llm=_FakeLLM(json_response={"scores": []}))
        scored_empty = asyncio.run(gen_empty.critique(drafts_in))
        assert len(scored_empty) == 2
        assert scored_empty[0]["overall"] > scored_empty[1]["overall"]

        # Partial + non-numeric LLM score entry preserves valid score and falls back for invalid one
        gen_partial = core_drafts.DraftGenerator(
            llm=_FakeLLM(
                json_response={
                    "scores": [{"overall": 8.5, "reason": "sharp"}, {"overall": "invalid"}]
                }
            )
        )
        scored_partial = asyncio.run(gen_partial.critique(drafts_in))
        assert len(scored_partial) == 2
        assert scored_partial[0]["overall"] == 8.5
        assert 0.0 <= scored_partial[1]["overall"] <= 10.0

    def test_queue_draft_and_lookup(self, monkeypatch, tmp_path: Path):
        monkeypatch.setattr(core_drafts, "DRAFTS_FILE", tmp_path / "drafts.json")
        gen = core_drafts.DraftGenerator(llm=_FakeLLM())
        queued = gen.queue_draft(
            {
                "text": "sqlite wal mode handles more write QPS than most teams think",
                "draft_id": "d-1",
            },
            trend={"key": "sqlite"},
        )
        assert queued["status"] == "queued"
        found = gen.get_queue_entry("d-1")
        assert found["trend_key"] == "sqlite"
        assert gen.get_queue_entry("missing") == {}

    def test_critique_handles_empty_list_and_nan_scores(self):
        llm = _FakeLLM(
            json_response={"scores": [{"overall": float("nan")}, {"overall": float("inf")}]}
        )
        gen = core_drafts.DraftGenerator(llm=llm)
        assert asyncio.run(gen.critique([])) == []

        drafts = [
            {"text": "rust compile times dropped 40% in v1.85 with new linker"},
            {"text": "sqlite wal mode benchmarks on nvme hardware"},
        ]
        scored = asyncio.run(gen.critique(drafts))
        assert len(scored) == 2
        for entry in scored:
            assert 0.0 <= entry["overall"] <= 10.0

    def test_queue_recovers_from_non_list_drafts_file(self, monkeypatch, tmp_path: Path):
        target = tmp_path / "drafts.json"
        target.write_text('{"corrupt": true}', encoding="utf-8")
        monkeypatch.setattr(core_drafts, "DRAFTS_FILE", target)
        gen = core_drafts.DraftGenerator(llm=_FakeLLM())
        assert gen.get_queue_entry("missing") == {}
        queued = gen.queue_draft({"text": "recovered queue entry", "draft_id": "d-rec"})
        assert queued["status"] == "queued"
        assert gen.get_queue_entry("d-rec")["text"] == "recovered queue entry"


class TestCoreEdgeCaseHardening:
    def test_config_accessors_survive_null_and_non_dict_json(self, isolated_moltui_home: Path):
        (isolated_moltui_home / "config.json").write_text("null", encoding="utf-8")
        (isolated_moltui_home / "x-account.json").write_text("[]", encoding="utf-8")
        assert core_config.get_zai_key() == ""
        assert core_config.get_zai_model() == "GLM-4.7-FlashX"
        assert core_config.get_account_handle() == ""

        (isolated_moltui_home / "config.json").write_text(
            '{"zaiApiKey": 123, "zaiModel": "   "}', encoding="utf-8"
        )
        assert core_config.get_zai_key() == ""
        assert core_config.get_zai_model() == "GLM-4.7-FlashX"

    def test_profile_and_suggestions_survive_corrupt_types(self, isolated_moltui_home: Path):
        (isolated_moltui_home / "x-profile.json").write_text(
            '{"handle": "test", "operator_notes": "broken", "identity": null}',
            encoding="utf-8",
        )
        (isolated_moltui_home / "x-suggestions.json").write_text('{"wrong": 1}', encoding="utf-8")

        assert core_profile.get_operator_notes() == []
        core_profile.add_operator_note("   ")
        assert core_profile.get_operator_notes() == []

        core_profile.add_operator_note("keep posts sharp")
        assert core_profile.get_operator_notes() == ["keep posts sharp"]

        # Mutating returned defaults must not corrupt module constants
        ident = core_profile.get_identity()
        ident["topics"].append("mutated")
        assert "mutated" not in core_profile.DEFAULT_PROFILE["identity"]["topics"]

        assert core_profile.get_pending_suggestions() == []
        core_profile.add_suggestion("bio", "mention rust and cli")
        pending = core_profile.get_pending_suggestions()
        assert len(pending) == 1
        assert pending[0]["category"] == "bio"

    def test_trends_handles_null_tags_future_timestamps_and_missing_fields(
        self, monkeypatch, tmp_path: Path
    ):
        monkeypatch.setattr(core_trends, "TRENDS_FILE", tmp_path / "trends.json")
        now = time.time()
        malformed_signals = [
            "not-a-dict",
            {
                "id": None,
                "title": None,
                "tags": None,
                "timestamp": now + 7200,  # future clock skew
                "growth_hint": 99.0,
            },
            {
                "id": "s-ok",
                "title": "Rust CLI agent benchmark",
                "tags": ["rust", None, "  "],
                "timestamp": None,
                "growth_hint": -5.0,
            },
        ]
        analyzer = core_trends.TrendAnalyzer()
        trends = analyzer.analyze(malformed_signals)
        assert len(trends) == 2
        for t in trends:
            assert 0.0 <= t["score"] <= 1.0
            assert 0.0 <= t["freshness"] <= 1.0
            assert 0.0 <= t["growth"] <= 1.0
            assert t["creator_angle"]

    def test_llm_extract_json_object_strips_markdown_fences(self):
        from agents.core.llm import _extract_json_object

        fenced = '```json\n{"scores": [{"overall": 8.5}]}\n```'
        assert _extract_json_object(fenced) == {"scores": [{"overall": 8.5}]}
        assert _extract_json_object("[1, 2, 3]") is None
