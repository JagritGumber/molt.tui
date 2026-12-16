import { describe, expect, test } from "bun:test";
import {
  evaluateDomainPolicy,
  extractEntities,
  redactBlockedUrls,
  stripTrailingUrlPunctuation,
} from "../src/utils/entities.ts";

describe("Deterministic text entity extractor (TS)", () => {
  test("extracts URLs, @mentions, and #hashtags with exact spans", () => {
    const text =
      "Hey @Alice_Dev! Check (https://en.wikipedia.org/wiki/Rust_(programming_language)), " +
      "also https://docs.github.com/en/actions#workflows. #BuildInPublic #AI2026!";

    const result = extractEntities(text);

    expect(result.urls.map((u) => u.raw)).toEqual([
      "https://en.wikipedia.org/wiki/Rust_(programming_language)",
      "https://docs.github.com/en/actions#workflows",
    ]);
    expect(result.mentions.map((m) => m.raw)).toEqual(["@Alice_Dev"]);
    expect(result.hashtags.map((h) => h.raw)).toEqual(["#BuildInPublic", "#AI2026"]);

    // Verify every span slices back to the exact raw token.
    for (const entity of result.entities) {
      expect(text.slice(entity.start, entity.end)).toBe(entity.raw);
    }

    // URL fragment (#workflows) must not leak as a hashtag.
    expect(result.uniqueHashtags).toEqual(["ai2026", "buildinpublic"]);
    expect(result.uniqueMentions).toEqual(["alice_dev"]);
    expect(result.uniqueDomains).toEqual(["docs.github.com", "en.wikipedia.org"]);
  });

  test("strips trailing punctuation while preserving balanced brackets in URLs", () => {
    expect(stripTrailingUrlPunctuation("https://example.com/path?a=1&b=2.,;:!?")).toBe(
      "https://example.com/path?a=1&b=2",
    );
    expect(stripTrailingUrlPunctuation("https://example.com/wiki/Foo_(bar)).")).toBe(
      "https://example.com/wiki/Foo_(bar)",
    );
    expect(stripTrailingUrlPunctuation("https://example.com/a[0]]...")).toBe(
      "https://example.com/a[0]",
    );
  });

  test("ignores email addresses, URL handles, inline hashes, and numeric-only hashtags by default", () => {
    const text =
      "Contact team@example.com or visit https://x.com/@roboki/status/1#top. " +
      "Try C# and #12345 or @@double, but keep @RealUser and #LaunchDay.";

    const result = extractEntities(text);

    expect(result.urls.map((u) => u.raw)).toEqual(["https://x.com/@roboki/status/1#top"]);
    expect(result.mentions.map((m) => m.normalized)).toEqual(["realuser"]);
    expect(result.hashtags.map((h) => h.normalized)).toEqual(["launchday"]);

    const withNumeric = extractEntities(text, { allowNumericHashtags: true });
    expect(withNumeric.uniqueHashtags).toEqual(["12345", "launchday"]);
  });

  test("supports bare www URLs and optional disabling", () => {
    const text = "See www.github.com/JagritGumber/molt.tui! And not foo.www.bar.com.";
    const withWww = extractEntities(text);
    expect(withWww.urls.length).toBe(1);
    expect(withWww.urls[0]!.raw).toBe("www.github.com/JagritGumber/molt.tui");
    expect(withWww.urls[0]!.normalized).toBe("https://www.github.com/JagritGumber/molt.tui");
    expect(withWww.urls[0]!.domain).toBe("www.github.com");

    const withoutWww = extractEntities(text, { includeBareWww: false });
    expect(withoutWww.urls).toEqual([]);
  });

  test("enforces domain allowlist, denylist precedence, subdomain matching, IP blocking, and redaction", () => {
    const text =
      "Good https://docs.github.com/a, bad https://evil.github.com/x, " +
      "ip http://192.168.1.10/admin, other https://news.ycombinator.com/item?id=1";

    const policy = {
      allowlist: ["github.com"],
      denylist: ["evil.github.com"],
      allowSubdomains: true,
      blockIpLiterals: true,
      allowedSchemes: ["https"],
    };

    const result = extractEntities(text, { domainPolicy: policy });
    expect(result.allowedUrls.map((u) => u.domain)).toEqual(["docs.github.com"]);
    expect(result.blockedUrls.map((u) => [u.domain, u.blockedReason])).toEqual([
      ["evil.github.com", "denylisted"],
      ["192.168.1.10", "scheme_not_allowed"],
      ["news.ycombinator.com", "not_in_allowlist"],
    ]);

    expect(
      evaluateDomainPolicy("https://10.0.0.1/path", { blockIpLiterals: true }).reason,
    ).toBe("ip_literal_blocked");
    expect(
      evaluateDomainPolicy("https://sub.github.com", {
        allowlist: ["github.com"],
        allowSubdomains: false,
      }).reason,
    ).toBe("not_in_allowlist");

    const redacted = redactBlockedUrls(text, policy, "[REDACTED]");
    expect(redacted.redactedCount).toBe(3);
    expect(redacted.text).toBe(
      "Good https://docs.github.com/a, bad [REDACTED], ip [REDACTED], other [REDACTED]",
    );
  });
});
