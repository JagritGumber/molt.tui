"""Signal Feeder — aggregates signals from HN, RSS feeds, and X artifacts."""

import hashlib
import html
import json
import re
import time
import urllib.request
from pathlib import Path
from typing import Optional

from agents.core.config import SIGNALS_FILE, save_json

# ── RSS sources ──
RSS_FEEDS = {
    "openai-blog": "https://openai.com/blog/rss.xml",
    "anthropic-blog": "https://www.anthropic.com/rss.xml",
    "huggingface-blog": "https://huggingface.co/blog/feed.xml",
    "vercel-blog": "https://vercel.com/atom",
}

# ── Tag inference patterns ──
TAG_PATTERNS = {
    "agents": r"\b(?:agents?|agentic|autonomous)\b",
    "llm": r"\b(?:llms?|language models?|gpt|claude|gemini)\b",
    "video": r"\b(?:videos?|clips?|streams?)\b",
    "research": r"\b(?:research|papers?|arxiv|findings)\b",
    "demo": r"\b(?:demos?|showcase|prototypes?|proof)\b",
    "infra": r"\b(?:infra|infrastructure|deploy|kubernetes|docker)\b",
    "rust": r"\b(?:rust|cargo|crates?)\b",
    "open-source": r"\b(?:open.?source|oss|github|apache|mit license)\b",
    "ai-models": r"\b(?:models?|fine.?tun\w*|train\w*|weights|checkpoints?)\b",
    "tools": r"\b(?:tools?|sdks?|cli|frameworks?|library|libraries)\b",
    "performance": r"\b(?:performance|benchmarks?|latency|throughput|speed)\b",
}


def _sig_id(source: str, title: str) -> str:
    h = hashlib.sha256(f"{source}:{title[:120]}".encode()).hexdigest()[:12]
    return f"{source}-{h}"


def _infer_tags(text: str) -> list[str]:
    tags = []
    lower = text.lower()
    for tag, pattern in TAG_PATTERNS.items():
        if re.search(pattern, lower):
            tags.append(tag)
    return tags


def _fetch_json(url: str, timeout: int = 15) -> Optional[dict]:
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "MoltSignalBot/1.0"})
        resp = urllib.request.urlopen(req, timeout=timeout)
        return json.loads(resp.read())
    except Exception:
        return None


def _fetch_text(url: str, timeout: int = 15) -> Optional[str]:
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "MoltSignalBot/1.0"})
        resp = urllib.request.urlopen(req, timeout=timeout)
        return resp.read().decode("utf-8", errors="replace")
    except Exception:
        return None


def _parse_rss_items(xml: str, source: str) -> list[dict]:
    """Minimal RSS/Atom parser — extracts title + link from items."""
    items = []
    # Try Atom <entry> first, then RSS <item>
    for tag in ("entry", "item"):
        pattern = re.compile(rf"<{tag}[^>]*>(.*?)</{tag}>", re.DOTALL)
        for match in pattern.findall(xml):
            title_m = re.search(r"<title[^>]*>(.*?)</title>", match, re.DOTALL)
            link_m = re.search(r'<link[^>]*href="([^"]*)"', match) or re.search(
                r"<link[^>]*>(.*?)</link>", match, re.DOTALL
            )
            title = (title_m.group(1) if title_m else "").strip()
            title = re.sub(r"<!\[CDATA\[|\]\]>", "", title).strip()
            title = html.unescape(title)
            url = ""
            if link_m:
                url = html.unescape(link_m.group(1).strip())
            if title:
                text = title
                desc_m = re.search(
                    r"<(?:description|summary|content)[^>]*>(.*?)</(?:description|summary|content)>",
                    match,
                    re.DOTALL,
                )
                if desc_m:
                    desc = re.sub(r"<!\[CDATA\[|\]\]>", "", desc_m.group(1))
                    desc = re.sub(r"<[^>]+>", " ", desc)
                    desc = re.sub(r"\s+", " ", html.unescape(desc)).strip()
                    if desc:
                        text = f"{title}. {desc[:500]}"

                items.append(
                    {
                        "id": _sig_id(source, title),
                        "source": source,
                        "source_type": "rss",
                        "author": source,
                        "title": title[:220],
                        "text": text[:1400],
                        "url": url,
                        "timestamp": int(time.time()),
                        "freshness_hours": 0,
                        "tags": _infer_tags(text),
                        "growth_hint": 0.3,
                        "raw": {},
                    }
                )
    return items[:8]  # Max 8 per feed


class SignalFeeder:
    def __init__(self, signals_file: Optional[Path] = None):
        self._signals_file = signals_file

    async def fetch_all(self) -> list[dict]:
        """Fetch and normalize signals from all sources."""
        signals = []

        # ── Hacker News ──
        hn_data = _fetch_json("https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=15")
        if hn_data and "hits" in hn_data:
            now = time.time()
            for hit in hn_data["hits"][:15]:
                title = hit.get("title", "")
                if not title:
                    continue
                ts = hit.get("created_at_i") or int(now)
                story_text = (hit.get("story_text") or "")[:500]
                text = f"{title}. {story_text}" if story_text else title
                item_url = (
                    hit.get("url")
                    or f"https://news.ycombinator.com/item?id={hit.get('objectID', '')}"
                )
                signals.append(
                    {
                        "id": _sig_id("hacker-news", title),
                        "source": "hacker-news",
                        "source_type": "news",
                        "author": hit.get("author") or "",
                        "title": title[:220],
                        "text": text[:1400],
                        "url": item_url,
                        "timestamp": ts,
                        "freshness_hours": round((now - ts) / 3600, 1),
                        "tags": _infer_tags(text),
                        "growth_hint": min(1.0, (hit.get("points", 0) or 0) / 500),
                        "raw": {},
                    }
                )

        # ── RSS feeds ──
        for source, url in RSS_FEEDS.items():
            xml = _fetch_text(url, timeout=10)
            if xml:
                items = _parse_rss_items(xml, source)
                signals.extend(items)

        # ── Deduplicate by ID ──
        seen = set()
        deduped = []
        for s in signals:
            if s["id"] not in seen:
                seen.add(s["id"])
                deduped.append(s)

        # Save to disk
        save_json(
            self._signals_file or SIGNALS_FILE,
            {
                "generated_at": int(time.time()),
                "count": len(deduped),
                "signals": deduped[:200],
            },
        )

        return deduped[:200]
