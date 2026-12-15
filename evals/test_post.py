"""
Layer 1: Posting Evals

Tests the compose -> type -> post flow.
Runs deterministically offline against mock CDP fixtures by default; pass
--live-browser to target a real CDP browser.
"""

import asyncio
import time
from pathlib import Path

import pytest

from agents.core.config import load_json, save_json


def _run(coro):
    return asyncio.run(coro)


# ==============================================================
# EVAL-010: Compose box opens
# ==============================================================


class TestComposeBox:
    def test_compose_opens(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()
            opened = await tw.open_compose()
            assert opened, "Compose box did not open"
            has_textarea = await tw.page.evaluate(
                "!!document.querySelector('[data-testid=\"tweetTextarea_0\"]')"
            )
            assert has_textarea, "tweetTextarea_0 not found after opening compose"
            await tw.close_compose()
            await mgr.close()

        _run(_test())


# ==============================================================
# EVAL-011: Text entry via DraftJS
# ==============================================================


class TestTextEntry:
    def test_insert_text(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()
            await tw.open_compose()

            test_text = f"eval test {int(time.time())}"
            inserted = await tw.fill_compose(test_text)
            assert inserted, "fill_compose returned False"

            content = await tw.page.evaluate("""
                (() => {
                    const el = document.querySelector(
                        '[data-testid="tweetTextarea_0"] [contenteditable]'
                    );
                    return el ? el.textContent : null;
                })()
            """)
            assert content is not None, "Could not read compose box content"
            assert test_text in content, f"Text mismatch: expected '{test_text}' in '{content}'"

            await tw.close_compose()
            await mgr.close()

        _run(_test())


# ==============================================================
# EVAL-012: Post button becomes active
# ==============================================================


class TestPostButton:
    def test_button_enabled_after_text(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()
            await tw.open_compose()
            await tw.fill_compose("eval test button check")

            enabled = await tw.is_post_button_enabled()
            assert enabled, "Post button not enabled after entering text"

            await tw.close_compose()
            await mgr.close()

        _run(_test())

    def test_button_disabled_when_empty(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()
            await tw.open_compose()
            enabled = await tw.is_post_button_enabled()
            assert not enabled, "Post button should be disabled when compose is empty"
            await tw.close_compose()
            await mgr.close()

        _run(_test())


# ==============================================================
# EVAL-013: Post & Verify (DESTRUCTIVE on live browser)
# ==============================================================


class TestPostAndVerify:
    @pytest.mark.destructive
    def test_post_appears_on_profile(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()

            marker = f"__eval_{int(time.time())}__"
            test_text = f"testing automation {marker}"

            posted = await tw.compose_and_post(test_text)
            assert posted, "compose_and_post returned False"

            await asyncio.sleep(5)
            found = await tw.verify_post_on_profile(marker)
            assert found, f"Post with marker '{marker}' not found on profile"

            deleted = await tw.delete_latest_post()
            assert deleted, "Failed to delete test post"

            await mgr.close()

        _run(_test())


# ==============================================================
# EVAL-014: Cancel compose without posting
# ==============================================================


class TestComposeCancel:
    def test_close_without_posting(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()
            await tw.open_compose()
            await tw.fill_compose("this should NOT be posted")
            closed = await tw.close_compose()
            assert closed, "Failed to close compose modal"

            has_textarea = await tw.page.evaluate(
                "!!document.querySelector('[data-testid=\"tweetTextarea_0\"]')"
            )
            assert not has_textarea, "Compose box still open after close"
            await mgr.close()

        _run(_test())


# ==============================================================
# Offline mock CDP full posting path coverage
# ==============================================================


class TestOfflinePostingFlows:
    def test_compose_post_verify_and_delete_offline(self, mock_twitter_session):
        mgr, TwitterPage, _ = mock_twitter_session()

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()

            marker = "__offline_eval_post__"
            posted = await tw.compose_and_post(f"offline posting test {marker}")
            assert posted is True

            assert await tw.verify_post_on_profile(marker) is True
            assert await tw.delete_latest_post() is True
            assert await tw.verify_post_on_profile(marker) is False
            await mgr.close()

        _run(_test())

    def test_open_compose_falls_back_to_compose_url(self, mock_twitter_session):
        mgr, TwitterPage, _ = mock_twitter_session(has_compose_button=False)

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()
            assert await tw.open_compose() is True
            assert browser.visited_urls[-1] == "https://x.com/compose/post"
            await mgr.close()

        _run(_test())

    def test_upload_media_handles_existing_and_missing_files(
        self, mock_twitter_session, tmp_path: Path
    ):
        mgr, TwitterPage, _ = mock_twitter_session()
        img = tmp_path / "chart.png"
        img.write_bytes(b"png-bytes")

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()
            await tw.open_compose()

            assert await tw.upload_media("") is True
            assert await tw.upload_media(str(tmp_path / "missing.png")) is False
            assert await tw.upload_media(str(img)) is True
            assert str(img) in browser.page.uploaded_files
            await mgr.close()

        _run(_test())

    def test_compose_and_post_returns_false_when_button_disabled(self, mock_twitter_session):
        mgr, TwitterPage, _ = mock_twitter_session(force_post_disabled=True)

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()
            assert await tw.compose_and_post("blocked by disabled button") is False
            await mgr.close()

        _run(_test())

    def test_post_from_queue_posts_and_marks_done(
        self, mock_twitter_session, isolated_moltui_home: Path
    ):
        mgr, TwitterPage, _ = mock_twitter_session()
        drafts_file = isolated_moltui_home / "tweet-drafts.json"
        save_json(
            drafts_file,
            [
                {"draft_id": "d-done", "text": "already posted", "status": "done"},
                {"draft_id": "d-next", "text": "queued offline test tweet", "status": "queued"},
            ],
        )

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            assert await tw.post_from_queue() is True

            updated = load_json(drafts_file, [])
            assert updated[1]["status"] == "done"
            assert updated[1]["posted_at"] > 0
            assert await tw.verify_post_on_profile("queued offline test tweet") is True

            # No remaining queued drafts returns False cleanly.
            assert await tw.post_from_queue() is False
            await mgr.close()

        _run(_test())
