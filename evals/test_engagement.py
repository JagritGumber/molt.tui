"""
Layer 5: Feed Engagement Evals

Tests tweet detection, liking, replying, scrolling, and human-like timing.
Runs deterministically offline against mock CDP fixtures by default; pass
--live-browser to target a real CDP browser.
"""

import asyncio
import time

import pytest


def _run(coro):
    return asyncio.run(coro)


# ==============================================================
# EVAL-050: Tweet detection in feed
# ==============================================================


class TestTweetDetection:
    def test_find_tweets(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()
            tweets = await tw.get_visible_tweets()
            assert len(tweets) >= 5, f"Expected >= 5 tweets in feed, got {len(tweets)}"
            for t in tweets[:5]:
                assert t.get("text"), f"Tweet has no text: {t}"
            await mgr.close()

        _run(_test())


# ==============================================================
# EVAL-051: Like action (DESTRUCTIVE on live browser)
# ==============================================================


class TestLikeAction:
    @pytest.mark.destructive
    def test_like_tweet(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()

            liked = await tw.like_first_unliked()
            assert liked, "Could not find or like an unliked tweet"
            await tw.unlike_last_liked()
            await mgr.close()

        _run(_test())


# ==============================================================
# EVAL-052: Reply action (DESTRUCTIVE on live browser)
# ==============================================================


class TestReplyAction:
    @pytest.mark.destructive
    def test_reply_to_tweet(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()

            marker = f"__eval_reply_{int(time.time())}__"
            replied = await tw.reply_to_first_tweet(f"test {marker}")
            assert replied, "Reply action failed"

            await asyncio.sleep(3)
            deleted = await tw.delete_latest_post()
            assert deleted, "Failed to delete test reply"
            await mgr.close()

        _run(_test())


# ==============================================================
# EVAL-053: Scroll loads new tweets
# ==============================================================


class TestScrollBehavior:
    def test_scroll_loads_new_content(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()

            before = await tw.get_visible_tweet_ids()
            await tw.human_scroll(times=3)
            after = await tw.get_visible_tweet_ids()

            new_tweets = set(after) - set(before)
            assert len(new_tweets) >= 1, "Scrolling didn't load any new tweets"
            await mgr.close()

        _run(_test())


# ==============================================================
# EVAL-054: Human-like timing
# ==============================================================


class TestHumanTiming:
    def test_action_delays_are_human(self, twitter_session):
        mgr, TwitterPage, _ = twitter_session

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()

            timestamps = []
            for _ in range(6):
                timestamps.append(time.monotonic())
                await tw.human_scroll(times=1)

            intervals = [timestamps[i + 1] - timestamps[i] for i in range(len(timestamps) - 1)]

            assert all(i >= 0.5 for i in intervals), (
                f"Action too fast: {min(intervals):.2f}s (min 0.5s)"
            )

            avg = sum(intervals) / len(intervals)
            assert avg >= 2.0, f"Average interval {avg:.1f}s too fast (min 2.0s)"

            rounded = [round(i, 1) for i in intervals]
            assert len(set(rounded)) > 1, f"All intervals identical: {rounded} - robotic timing"

            await mgr.close()

        _run(_test())


# ==============================================================
# Offline mock CDP full engagement path coverage
# ==============================================================


class TestOfflineEngagementFlows:
    def test_like_and_unlike_roundtrip_offline(self, mock_twitter_session):
        mgr, TwitterPage, _ = mock_twitter_session()

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()

            assert await tw.unlike_last_liked() is False
            assert await tw.like_first_unliked() is True
            assert browser.page.feed_tweets[0].liked is True

            assert await tw.unlike_last_liked() is True
            assert browser.page.feed_tweets[0].liked is False
            assert await tw.unlike_last_liked() is False
            await mgr.close()

        _run(_test())

    def test_reply_and_delete_offline(self, mock_twitter_session):
        mgr, TwitterPage, _ = mock_twitter_session()

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()

            first_tweet = browser.page.feed_tweets[0]
            assert await tw.reply_to_first_tweet("great benchmark breakdown") is True
            assert "great benchmark breakdown" in first_tweet.replies
            assert await tw.verify_post_on_profile("great benchmark breakdown") is True
            assert await tw.delete_latest_post() is True
            assert await tw.verify_post_on_profile("great benchmark breakdown") is False
            await mgr.close()

        _run(_test())

    def test_empty_feed_and_missing_caret_fail_gracefully(self, mock_twitter_session):
        mgr, TwitterPage, _ = mock_twitter_session(feed_tweets=[], allow_caret=False)

        async def _test():
            browser = await mgr.connect()
            tw = TwitterPage(browser)
            await tw.go_home()

            assert await tw.get_visible_tweets() == []
            assert await tw.get_visible_tweet_ids() == []
            assert await tw.like_first_unliked() is False
            assert await tw.reply_to_first_tweet("hello") is False
            assert await tw.delete_latest_post() is False
            await mgr.close()

        _run(_test())
