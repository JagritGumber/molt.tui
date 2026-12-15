// Trend Scraper - watches HN, X trending, and tech news for tweet-worthy content
// Runs in background, surfaces trending topics for tweet generation

export interface TrendItem {
  source: "hn" | "x" | "tech";
  title: string;
  url?: string;
  score: number;      // engagement/points
  fetchedAt: number;
}

export interface FetchHNTrendsOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export function parseBirdNewsOutput(out: string, now = Date.now()): TrendItem[] {
  return out
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\d+\.\s*/, "").trim())
    .filter((title) => title.length > 10)
    .slice(0, 10)
    .map((title) => ({
      source: "x" as const,
      title: title.slice(0, 100),
      score: 0,
      fetchedAt: now,
    }));
}

export function dedupeTrends(items: readonly TrendItem[]): TrendItem[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const normalized = item.title.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 30);
    if (!normalized || seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

// Fetch HN front page (top stories with high engagement)
export async function fetchHNTrends(
  limit = 10,
  options: FetchHNTrendsOptions = {},
): Promise<TrendItem[]> {
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0) return [];

  try {
    const res = await fetchFn("https://hacker-news.firebaseio.com/v0/topstories.json", {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const ids = (await res.json()) as unknown;
    if (!Array.isArray(ids)) return [];

    const top = ids.slice(0, safeLimit).filter((id): id is number => typeof id === "number");

    const settled = await Promise.allSettled(
      top.map(async (id) => {
        const r = await fetchFn(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!r.ok) return null;
        const item = (await r.json()) as { title?: string; url?: string; score?: number } | null;
        if (!item || typeof item !== "object") return null;
        return {
          source: "hn" as const,
          title: typeof item.title === "string" ? item.title.trim() : "",
          url: typeof item.url === "string" && item.url ? item.url : `https://news.ycombinator.com/item?id=${id}`,
          score: typeof item.score === "number" ? item.score : 0,
          fetchedAt: Date.now(),
        };
      }),
    );

    const items: TrendItem[] = [];
    for (const entry of settled) {
      if (entry.status === "fulfilled" && entry.value && entry.value.title && entry.value.score > 50) {
        items.push(entry.value);
      }
    }
    return items;
  } catch {
    return [];
  }
}

// Fetch X/Twitter trending topics via bird CLI (if available)
export async function fetchXTrends(): Promise<TrendItem[]> {
  try {
    const { execFileSync } = await import("child_process");
    const out = execFileSync("bird", ["news", "-n", "10", "--plain"], {
      encoding: "utf-8",
      timeout: 15_000,
      env: { ...process.env },
    }).trim();

    return parseBirdNewsOutput(out);
  } catch {
    return [];
  }
}

// Combine all trend sources, dedupe, sort by relevance
export async function fetchAllTrends(): Promise<TrendItem[]> {
  const [hn, x] = await Promise.all([fetchHNTrends(), fetchXTrends()]);
  return dedupeTrends([...hn, ...x]);
}
