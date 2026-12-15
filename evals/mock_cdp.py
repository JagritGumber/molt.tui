"""Deterministic offline mock CDP / zendriver simulator for TwitterPage evals.

Models enough of X/Twitter's DOM, compose modal, feed scrolling, likes,
replies, profile verification, and post deletion that agents.core.twitter.TwitterPage
runs end-to-end without Chromium or network access.
"""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Optional


class VirtualClock:
    """Deterministic monotonic clock driven by awaited asyncio.sleep() calls."""

    def __init__(self, start: float = 1000.0):
        self.now = float(start)
        self.sleeps: list[float] = []

    def monotonic(self) -> float:
        return self.now

    async def sleep(self, delay: float) -> None:
        safe_delay = max(0.0, float(delay))
        self.sleeps.append(safe_delay)
        self.now += safe_delay
        # Yield control once so event-loop scheduling stays realistic.
        await _REAL_ASYNCIO_SLEEP(0)


_REAL_ASYNCIO_SLEEP = asyncio.sleep


@dataclass
class MockTweet:
    tweet_id: str
    text: str
    author: str = "devbuilder"
    liked: bool = False
    is_own: bool = False
    replies: list[str] = field(default_factory=list)


class MockCDPElement:
    """Minimal zendriver Element double."""

    def __init__(
        self,
        *,
        text: str = "",
        attrs: Optional[dict[str, str]] = None,
        on_click: Optional[Callable[[], None]] = None,
        on_send_keys: Optional[Callable[[str], None]] = None,
        on_send_file: Optional[Callable[[str], None]] = None,
        children: Optional[dict[str, Optional["MockCDPElement"]]] = None,
    ):
        self.text = text
        self.attrs = dict(attrs or {})
        self._on_click = on_click
        self._on_send_keys = on_send_keys
        self._on_send_file = on_send_file
        self._children = dict(children or {})
        self.scrolled_into_view = False
        self.click_count = 0

    async def scroll_into_view(self) -> None:
        self.scrolled_into_view = True

    async def click(self) -> None:
        self.click_count += 1
        if self._on_click is not None:
            self._on_click()

    async def send_keys(self, keys: str) -> None:
        if self._on_send_keys is not None:
            self._on_send_keys(keys)

    async def send_file(self, path: str) -> None:
        if self._on_send_file is not None:
            self._on_send_file(path)

    async def query_selector(self, selector: str) -> Optional["MockCDPElement"]:
        child = self._children.get(selector)
        if callable(child):
            return child()
        return child


def _default_feed_tweets() -> list[MockTweet]:
    return [
        MockTweet("tw-1", "Rust 1.85 cuts CLI cold starts by 40% with the new linker."),
        MockTweet("tw-2", "Benchmarked SQLite WAL mode at 45k writes/sec on a single NVMe drive."),
        MockTweet("tw-3", "Small composable TUI apps beat bloated Electron dashboards every day."),
        MockTweet(
            "tw-4", "TypeScript strict mode with noUncheckedIndexedAccess caught 12 bugs today."
        ),
        MockTweet("tw-5", "Profiling our Python scheduler loop shaved 80% off idle CPU usage."),
        MockTweet(
            "tw-6", "Deterministic offline fixtures turned a 5-minute flaky suite into 300ms."
        ),
        MockTweet("tw-7", "Atomic temp-file renames eliminate corrupt JSON config files on crash."),
        MockTweet("tw-8", "Shipping v0.4 of our local agent runtime with zero external services."),
        MockTweet(
            "tw-9", "Testing backoff and cancellation paths catches the nastiest async bugs."
        ),
        MockTweet(
            "tw-10", "Good observability starts with structured logs and bounded ring buffers."
        ),
    ]


class MockCDPPage:
    """Stateful mock of an X/Twitter page for TwitterPage methods."""

    def __init__(
        self,
        *,
        handle: str = "mockbuilder",
        feed_tweets: Optional[list[MockTweet]] = None,
        initial_visible: int = 6,
        has_compose_button: bool = True,
        allow_file_input: bool = True,
        allow_caret: bool = True,
        post_button_selector: str = '[data-testid="tweetButton"]',
        force_post_disabled: bool = False,
    ):
        self.handle = handle
        self.url = "about:blank"
        self.title = "X"
        self.feed_tweets: list[MockTweet] = (
            list(feed_tweets) if feed_tweets is not None else _default_feed_tweets()
        )
        self.profile_tweets: list[MockTweet] = []
        self.initial_visible = initial_visible
        self.visible_count = min(initial_visible, len(self.feed_tweets))
        self.scroll_y = 0
        self.scroll_events: list[int] = []

        self.has_compose_button = has_compose_button
        self.allow_file_input = allow_file_input
        self.allow_caret = allow_caret
        self.post_button_selector = post_button_selector
        self.force_post_disabled = force_post_disabled

        # Compose / reply / deletion UI state
        self.compose_open = False
        self.compose_text = ""
        self.reply_target: Optional[MockTweet] = None
        self.uploaded_files: list[str] = []
        self.discard_confirm_open = False
        self.dropdown_open_for: Optional[MockTweet] = None
        self.delete_confirm_open = False
        self._next_post_id = 100

    def navigate(self, url: str) -> None:
        self.url = url
        self.dropdown_open_for = None
        self.delete_confirm_open = False
        self.discard_confirm_open = False
        if url.rstrip("/").endswith("/compose/post"):
            self._open_compose_modal()
        else:
            self.compose_open = False
            self.compose_text = ""
            self.reply_target = None
            self.uploaded_files.clear()
        if "/home" in url:
            self.title = "Home / X"
            self.visible_count = min(self.initial_visible, len(self.feed_tweets))
            self.scroll_y = 0
        elif f"/{self.handle}" in url:
            self.title = f"@{self.handle} / X"

    def _open_compose_modal(self, reply_target: Optional[MockTweet] = None) -> None:
        self.compose_open = True
        self.compose_text = ""
        self.reply_target = reply_target
        self.uploaded_files.clear()
        self.discard_confirm_open = False

    def _close_compose_via_escape(self) -> None:
        if not self.compose_open:
            return
        if self.compose_text.strip() or self.uploaded_files:
            # X shows a discard confirmation sheet when closing a non-empty draft.
            self.discard_confirm_open = True
        else:
            self._reset_compose()

    def _reset_compose(self) -> None:
        self.compose_open = False
        self.compose_text = ""
        self.reply_target = None
        self.uploaded_files.clear()
        self.discard_confirm_open = False

    def _submit_compose(self) -> None:
        if not self.compose_open:
            return
        text = self.compose_text.strip()
        if not text and not self.uploaded_files:
            return
        self._next_post_id += 1
        tw = MockTweet(
            tweet_id=f"own-{self._next_post_id}",
            text=text,
            author=self.handle,
            is_own=True,
        )
        if self.reply_target is not None:
            self.reply_target.replies.append(text)
        self.profile_tweets.insert(0, tw)
        self.feed_tweets.insert(0, tw)
        self.visible_count = min(len(self.feed_tweets), self.visible_count + 1)
        self._reset_compose()

    def _confirm_delete(self) -> None:
        target = self.dropdown_open_for
        if target is not None:
            if target in self.profile_tweets:
                self.profile_tweets.remove(target)
            if target in self.feed_tweets:
                self.feed_tweets.remove(target)
                self.visible_count = min(self.visible_count, len(self.feed_tweets))
        self.dropdown_open_for = None
        self.delete_confirm_open = False

    def _active_tweets(self) -> list[MockTweet]:
        if f"/{self.handle}" in self.url and "/home" not in self.url:
            return list(self.profile_tweets)
        return self.feed_tweets[: self.visible_count]

    def _make_tweet_element(self, tw: MockTweet) -> MockCDPElement:
        def _like_btn() -> Optional[MockCDPElement]:
            if tw.liked:
                return None

            def _do_like() -> None:
                tw.liked = True

            return MockCDPElement(text="Like", attrs={"data-testid": "like"}, on_click=_do_like)

        def _unlike_btn() -> Optional[MockCDPElement]:
            if not tw.liked:
                return None

            def _do_unlike() -> None:
                tw.liked = False

            return MockCDPElement(
                text="Unlike", attrs={"data-testid": "unlike"}, on_click=_do_unlike
            )

        def _reply_btn() -> MockCDPElement:
            return MockCDPElement(
                text="Reply",
                attrs={"data-testid": "reply"},
                on_click=lambda: self._open_compose_modal(reply_target=tw),
            )

        def _caret_btn() -> Optional[MockCDPElement]:
            if not self.allow_caret:
                return None

            def _open_menu() -> None:
                self.dropdown_open_for = tw
                self.delete_confirm_open = False

            return MockCDPElement(text="More", attrs={"data-testid": "caret"}, on_click=_open_menu)

        return MockCDPElement(
            text=tw.text,
            attrs={"data-testid": "tweet", "data-tweet-id": tw.tweet_id},
            children={
                '[data-testid="like"]': _like_btn,
                '[data-testid="unlike"]': _unlike_btn,
                '[data-testid="reply"]': _reply_btn,
                '[data-testid="caret"]': _caret_btn,
            },
        )

    async def query_selector(self, selector: str) -> Optional[MockCDPElement]:
        if selector == '[data-testid="primaryColumn"]':
            return MockCDPElement(text="primaryColumn", attrs={"data-testid": "primaryColumn"})

        if selector == '[data-testid="SideNav_NewTweet_Button"]':
            if not self.has_compose_button:
                return None
            return MockCDPElement(
                text="Post",
                attrs={"data-testid": "SideNav_NewTweet_Button"},
                on_click=self._open_compose_modal,
            )

        if selector == '[data-testid="tweetTextarea_0"]':
            if not self.compose_open:
                return None
            return MockCDPElement(
                text=self.compose_text,
                attrs={"data-testid": "tweetTextarea_0", "contenteditable": "true"},
            )

        if selector in ('[data-testid="tweetButton"]', '[data-testid="tweetButtonInline"]'):
            if not self.compose_open or selector != self.post_button_selector:
                return None
            has_content = bool(self.compose_text.strip() or self.uploaded_files)
            disabled = self.force_post_disabled or not has_content
            return MockCDPElement(
                text="Post",
                attrs={
                    "data-testid": selector.split('"')[1],
                    "aria-disabled": "true" if disabled else "false",
                },
                on_click=None if disabled else self._submit_compose,
            )

        if selector == "body":

            def _on_keys(keys: str) -> None:
                if "\x1b" in keys:
                    self._close_compose_via_escape()

            return MockCDPElement(text="body", on_send_keys=_on_keys)

        if selector == '[data-testid="confirmationSheetConfirm"]':
            if self.discard_confirm_open:
                return MockCDPElement(
                    text="Discard",
                    attrs={"data-testid": "confirmationSheetConfirm"},
                    on_click=self._reset_compose,
                )
            if self.delete_confirm_open:
                return MockCDPElement(
                    text="Delete",
                    attrs={"data-testid": "confirmationSheetConfirm"},
                    on_click=self._confirm_delete,
                )
            return None

        if selector == '[data-testid="Dropdown"] [role="menuitem"]':
            if self.dropdown_open_for is None:
                return None

            def _open_delete_confirm() -> None:
                self.delete_confirm_open = True

            return MockCDPElement(
                text="Delete",
                attrs={"role": "menuitem"},
                on_click=_open_delete_confirm,
            )

        if selector == 'input[type="file"]':
            if not self.compose_open or not self.allow_file_input:
                return None
            return MockCDPElement(
                attrs={"type": "file"},
                on_send_file=lambda path: self.uploaded_files.append(path),
            )

        if selector == 'article[data-testid="tweet"]':
            tweets = self._active_tweets()
            return self._make_tweet_element(tweets[0]) if tweets else None

        return None

    async def query_selector_all(self, selector: str) -> list[MockCDPElement]:
        if selector == 'article[data-testid="tweet"]':
            return [self._make_tweet_element(tw) for tw in self._active_tweets()]
        single = await self.query_selector(selector)
        return [single] if single is not None else []

    async def select(self, selector: str, timeout: int = 15) -> Optional[MockCDPElement]:
        return await self.query_selector(selector)

    async def wait_for(self, selector: str, timeout: int = 15) -> Optional[MockCDPElement]:
        return await self.query_selector(selector)

    async def select_all(self, selector: str, timeout: int = 10) -> list[MockCDPElement]:
        return await self.query_selector_all(selector)

    async def evaluate(self, js: str) -> Any:
        code = js.strip()

        # DraftJS text injection snippet from TwitterPage.fill_compose
        if "execCommand('insertText'" in code or 'execCommand("insertText"' in code:
            if not self.compose_open:
                return json.dumps({"ok": False, "reason": "not-found"})
            match = re.search(r"const text = (.*);", code)
            if not match:
                return json.dumps({"ok": False, "reason": "parse-error"})
            inserted = json.loads(match.group(1))
            self.compose_text = f"{self.compose_text}{inserted}"
            return json.dumps({"ok": True, "exec_ok": True, "text": self.compose_text.strip()})

        # Textarea existence check
        if "!!document.querySelector('[data-testid=\"tweetTextarea_0\"]')" in code:
            return self.compose_open

        # Textarea content readback
        if 'tweetTextarea_0"] [contenteditable]' in code:
            return self.compose_text if self.compose_open else None

        # Scroll handler
        scroll_match = re.match(r"window\.scrollBy\(\s*0\s*,\s*(-?\d+)\s*\)", code)
        if scroll_match:
            dist = int(scroll_match.group(1))
            self.scroll_events.append(dist)
            self.scroll_y = max(0, self.scroll_y + dist)
            if dist > 0 and self.visible_count < len(self.feed_tweets):
                self.visible_count = min(len(self.feed_tweets), self.visible_count + 2)
            return None

        if code == "document.body.innerText":
            parts = [tw.text for tw in self._active_tweets()]
            if self.uploaded_files:
                parts.append("Uploaded Alt")
            return "\n".join(parts)

        if code == "window.location.href":
            return self.url

        if code == "document.title":
            return self.title

        if "document.querySelectorAll('[data-testid=\"tweet\"]').length" in code:
            return len(self._active_tweets())

        return None


class MockCDPBrowser:
    """Minimal zendriver Browser double."""

    def __init__(self, page: Optional[MockCDPPage] = None):
        self.page = page or MockCDPPage()
        self.stopped = False
        self.visited_urls: list[str] = []

    async def get(self, url: str) -> MockCDPPage:
        self.visited_urls.append(url)
        self.page.navigate(url)
        return self.page

    async def stop(self) -> None:
        self.stopped = True


class MockBrowserManager:
    """Drop-in offline double for agents.core.browser.BrowserManager."""

    def __init__(
        self,
        cdp_port: int = 9222,
        cdp_host: str = "localhost",
        page: Optional[MockCDPPage] = None,
    ):
        self.cdp_port = cdp_port
        self.cdp_host = cdp_host
        self._page_instance = page or MockCDPPage()
        self.browser: Optional[MockCDPBrowser] = None
        self._page: Optional[MockCDPPage] = None
        self.connect_calls = 0
        self.close_calls = 0

    async def connect(self) -> MockCDPBrowser:
        self.connect_calls += 1
        self.browser = MockCDPBrowser(page=self._page_instance)
        return self.browser

    async def new_page(self) -> MockCDPPage:
        if not self.browser:
            await self.connect()
        assert self.browser is not None
        self._page = await self.browser.get("about:blank")
        return self._page

    async def close(self) -> None:
        self.close_calls += 1
        if self.browser:
            await self.browser.stop()
            self.browser = None
            self._page = None
