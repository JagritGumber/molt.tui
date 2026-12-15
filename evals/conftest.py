"""Shared fixtures, mock adapters, and config for X agent evals."""

import time
from pathlib import Path
from typing import Optional

import pytest


def pytest_addoption(parser):
    parser.addoption(
        "--destructive",
        action="store_true",
        default=False,
        help="Run destructive evals (will post/delete real tweets)",
    )
    parser.addoption(
        "--cdp-port",
        default="9222",
        help="CDP port for Chrome connection (default: 9222)",
    )
    parser.addoption(
        "--live-browser",
        action="store_true",
        default=False,
        help="Use a live CDP browser instead of offline mock CDP fixtures",
    )


def pytest_configure(config):
    config.addinivalue_line("markers", "destructive: marks tests that post/delete real tweets")
    config.addinivalue_line("markers", "browser: marks tests that need a CDP browser connection")
    config.addinivalue_line("markers", "llm: marks tests that need Z.ai LLM access")
    config.addinivalue_line("markers", "network: marks tests that need internet (HN/RSS)")
    config.addinivalue_line("markers", "slow: marks slow soak tests")


def pytest_collection_modifyitems(config, items):
    if not config.getoption("--destructive"):
        skip_destructive = pytest.mark.skip(reason="need --destructive flag to run")
        for item in items:
            if "destructive" in item.keywords:
                item.add_marker(skip_destructive)


@pytest.fixture
def cdp_port(request):
    return int(request.config.getoption("--cdp-port"))


class FakeLLM:
    """Deterministic offline LLM adapter for draft generation and critique."""

    def __init__(
        self,
        text_responses: Optional[list[str]] = None,
        json_response: Optional[dict] = None,
    ):
        self._texts = list(text_responses or [])
        self._json = json_response
        self.generate_calls = 0
        self.json_calls = 0

    async def generate(self, prompt, timeout=15, max_tokens=300, temperature=0.9):
        self.generate_calls += 1
        if not self._texts:
            return None
        if len(self._texts) == 1:
            return self._texts[0]
        return self._texts.pop(0)

    async def generate_json(self, prompt, timeout=35, max_tokens=2800, temperature=0.9):
        self.json_calls += 1
        return self._json


class MockSignalFeeder:
    """Deterministic offline SignalFeeder that never hits network APIs."""

    def __init__(self, signals: list[dict], signals_file: Optional[Path] = None):
        self._signals = list(signals)
        self._signals_file = signals_file
        self.fetch_calls = 0

    async def fetch_all(self) -> list[dict]:
        self.fetch_calls += 1
        if self._signals_file is not None:
            from agents.core.config import save_json

            save_json(
                self._signals_file,
                {
                    "generated_at": int(time.time()),
                    "count": len(self._signals),
                    "signals": self._signals,
                },
            )
        return list(self._signals)


@pytest.fixture
def isolated_moltui_home(tmp_path: Path, monkeypatch) -> Path:
    """Redirect all agent core storage paths to a temp directory so ~/.moltui is untouched."""
    from agents.core import config as core_config
    from agents.core import drafts as core_drafts
    from agents.core import engine as core_engine
    from agents.core import profile as core_profile
    from agents.core import signals as core_signals
    from agents.core import trends as core_trends

    home = tmp_path / "moltui-home"
    home.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("MOLTUI_HOME", str(home))

    paths = {
        "HOME": home,
        "CONFIG_FILE": home / "config.json",
        "ACCOUNT_FILE": home / "x-account.json",
        "SIGNALS_FILE": home / "x-signals.json",
        "TRENDS_FILE": home / "x-trends.json",
        "DRAFTS_FILE": home / "tweet-drafts.json",
        "POST_HISTORY": home / "x-post-history.json",
        "POLICY_FILE": home / "x-post-policy.json",
        "LOCK_FILE": home / "x-automation.lock",
        "SCHEDULER_LOG": home / "x-scheduler-log.json",
    }

    for attr, val in paths.items():
        monkeypatch.setattr(core_config, attr, val)

    monkeypatch.setattr(core_signals, "SIGNALS_FILE", paths["SIGNALS_FILE"])
    monkeypatch.setattr(core_trends, "TRENDS_FILE", paths["TRENDS_FILE"])
    monkeypatch.setattr(core_drafts, "DRAFTS_FILE", paths["DRAFTS_FILE"])
    monkeypatch.setattr(core_profile, "PROFILE_FILE", home / "x-profile.json")
    monkeypatch.setattr(core_profile, "SUGGESTIONS_FILE", home / "x-suggestions.json")
    monkeypatch.setattr(core_engine, "HOME", home)
    monkeypatch.setattr(core_engine, "DRAFTS_FILE", paths["DRAFTS_FILE"])
    monkeypatch.setattr(core_engine, "SCHEDULER_LOG", paths["SCHEDULER_LOG"])
    monkeypatch.setattr(core_engine, "POST_HISTORY", paths["POST_HISTORY"])

    return home


@pytest.fixture
def sample_signals() -> list[dict]:
    """Deterministic multi-source tech/builder signals with high freshness."""
    now = int(time.time())
    return [
        {
            "id": "hacker-news-001",
            "source": "hacker-news",
            "source_type": "news",
            "author": "rustdev",
            "title": "Rust 1.85 cuts CLI cold starts by 40% with new linker",
            "text": "Rust 1.85 cuts CLI cold starts by 40% with new linker",
            "url": "https://example.com/rust-185",
            "timestamp": now - 600,
            "freshness_hours": 0.2,
            "tags": ["agents", "rust", "tools", "performance"],
            "growth_hint": 0.9,
            "raw": {},
        },
        {
            "id": "anthropic-blog-002",
            "source": "anthropic-blog",
            "source_type": "rss",
            "author": "anthropic-blog",
            "title": "Autonomous coding agent SDK benchmarks in production",
            "text": "Autonomous coding agent SDK benchmarks in production",
            "url": "https://example.com/agent-sdk",
            "timestamp": now - 1200,
            "freshness_hours": 0.3,
            "tags": ["agents", "tools", "performance"],
            "growth_hint": 0.85,
            "raw": {},
        },
        {
            "id": "vercel-blog-003",
            "source": "vercel-blog",
            "source_type": "blog",
            "author": "vercel-blog",
            "title": "Open-source infra for low-latency agent runtimes",
            "text": "Open-source infra for low-latency agent runtimes",
            "url": "https://example.com/agent-infra",
            "timestamp": now - 1800,
            "freshness_hours": 0.5,
            "tags": ["agents", "infra", "open-source"],
            "growth_hint": 0.8,
            "raw": {},
        },
    ]


@pytest.fixture
def offline_engine_factory(isolated_moltui_home: Path, sample_signals: list[dict]):
    """Factory that builds an offline dry-run Engine with injectable mocks."""
    from agents.core.drafts import DraftGenerator
    from agents.core.engine import Engine
    from agents.core.trends import TrendAnalyzer

    default_texts = [
        "Rust 1.85 cuts CLI compile times by 40% and cold starts to 180ms.",
        "Shipped v0.4 of our Rust CLI parser: went from 3.2s cold start to 150ms.",
        "Benchmarked 3 agent SDKs today: cold start dropped from 900ms to 120ms in Rust.",
    ]
    default_json = {
        "scores": [
            {"overall": 8.4, "reason": "specific data"},
            {"overall": 8.8, "reason": "concrete builder win"},
            {"overall": 7.9, "reason": "clear benchmark"},
        ]
    }

    def _build(
        *,
        signals: Optional[list[dict]] = None,
        llm_texts: Optional[list[str]] = None,
        llm_json: Optional[dict] = None,
        media_picker=None,
    ):
        llm = FakeLLM(
            text_responses=default_texts if llm_texts is None else llm_texts,
            json_response=default_json if llm_json is None else llm_json,
        )
        feeder = MockSignalFeeder(
            sample_signals if signals is None else signals,
            signals_file=isolated_moltui_home / "x-signals.json",
        )
        analyzer = TrendAnalyzer(trends_file=isolated_moltui_home / "x-trends.json")
        drafter = DraftGenerator(llm=llm, drafts_file=isolated_moltui_home / "tweet-drafts.json")

        def _default_media_picker(draft: dict) -> str:
            media_dir = isolated_moltui_home / "media"
            media_dir.mkdir(parents=True, exist_ok=True)
            img = media_dir / f"{draft.get('draft_id', 'draft')}.png"
            img.write_bytes(b"fake-png")
            return str(img)

        return Engine(
            dry_run=True,
            feeder=feeder,
            analyzer=analyzer,
            drafter=drafter,
            media_picker=media_picker or _default_media_picker,
            state_dir=isolated_moltui_home,
        )

    return _build


@pytest.fixture
def offline_engine(offline_engine_factory):
    """Default deterministic offline dry-run Engine instance."""
    return offline_engine_factory()


@pytest.fixture
def mock_twitter_session(isolated_moltui_home: Path, monkeypatch):
    """Factory that builds an offline mock BrowserManager + TwitterPage with a virtual clock."""
    import asyncio
    import random

    from agents.core import twitter as core_twitter
    from agents.core.config import save_json
    from evals.mock_cdp import MockBrowserManager, MockCDPPage, VirtualClock

    def _build(
        *,
        handle: str = "mockbuilder",
        seed: int = 42,
        **page_kwargs,
    ):
        clock = VirtualClock()
        rng = random.Random(seed)

        monkeypatch.setattr(asyncio, "sleep", clock.sleep)
        monkeypatch.setattr(time, "monotonic", clock.monotonic)
        monkeypatch.setattr(core_twitter.random, "uniform", rng.uniform)
        monkeypatch.setattr(core_twitter.random, "randint", rng.randint)
        monkeypatch.setattr(core_twitter.random, "random", rng.random)

        save_json(isolated_moltui_home / "x-account.json", {"handle": handle})
        page = MockCDPPage(handle=handle, **page_kwargs)
        mgr = MockBrowserManager(page=page)
        return mgr, core_twitter.TwitterPage, clock

    return _build


@pytest.fixture
def twitter_session(request, cdp_port, mock_twitter_session):
    """Return a (BrowserManager, TwitterPage_cls, clock_or_none) session.

    Uses deterministic offline mock CDP fixtures by default so posting and
    engagement evals run cleanly in CI; pass --live-browser to hit a real CDP port.
    """
    if request.config.getoption("--live-browser"):
        try:
            from agents.core.browser import BrowserManager
            from agents.core.twitter import TwitterPage
        except ImportError:
            pytest.skip("agents.core.browser or agents.core.twitter unavailable for live browser")
        return BrowserManager(cdp_port=cdp_port), TwitterPage, None

    return mock_twitter_session()
