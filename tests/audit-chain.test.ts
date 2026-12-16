import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  GENESIS_PREV_HASH,
  appendAuditRecord,
  buildAuditChain,
  canonicalAuditJson,
  computeAuditRecordHash,
  createAuditRecord,
  formatAuditVerificationText,
  getDefaultAuditLogPath,
  loadAuditChain,
  parseAuditChainJsonl,
  serializeAuditChainJsonl,
  verifyAuditChain,
  verifyAuditChainJsonl,
  verifyAuditLogFile,
  type AuditRecord,
} from "../src/utils/audit-chain.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "moltui-audit-chain-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("audit-chain deterministic hashing and canonicalization", () => {
  test("canonicalAuditJson sorts nested object keys deterministically", () => {
    const a = canonicalAuditJson({ b: 2, a: { z: true, y: [1, { d: 4, c: 3 }] } });
    const b = canonicalAuditJson({ a: { y: [1, { c: 3, d: 4 }], z: true }, b: 2 });
    expect(a).toBe(b);
    expect(a).toBe('{"a":{"y":[1,{"c":3,"d":4}],"z":true},"b":2}');
  });

  test("computeAuditRecordHash is deterministic regardless of payload key order", () => {
    const r1 = createAuditRecord({
      ts: "2026-12-16T01:00:00.000Z",
      actor: "x-autopilot",
      action: "publish_post",
      target: "tweet:101",
      outcome: "ok",
      payload: { likes: 0, tags: ["ai", "tui"], meta: { b: 2, a: 1 } },
    });
    const r2 = createAuditRecord({
      ts: "2026-12-16T01:00:00Z",
      actor: "x-autopilot",
      action: "publish_post",
      target: "tweet:101",
      outcome: "ok",
      payload: { meta: { a: 1, b: 2 }, tags: ["ai", "tui"], likes: 0 },
    });
    expect(r1.hash).toBe(r2.hash);
    expect(r1.prevHash).toBe(GENESIS_PREV_HASH);
    expect(r1.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("buildAuditChain links consecutive records cleanly", () => {
    const chain = buildAuditChain([
      {
        ts: "2026-12-16T01:00:00.000Z",
        actor: "agent-a",
        action: "draft_create",
        target: "draft-1",
        outcome: "ok",
        payload: { tokens: 42 },
      },
      {
        ts: "2026-12-16T01:01:00.000Z",
        actor: "policy-guard",
        action: "policy_check",
        target: "draft-1",
        outcome: "denied",
        payload: { rule: "daily_limit" },
      },
      {
        ts: "2026-12-16T01:02:00.000Z",
        actor: "agent-a",
        action: "draft_archive",
        target: "draft-1",
        outcome: "skipped",
        payload: {},
      },
    ]);

    expect(chain).toHaveLength(3);
    expect(chain[0]!.index).toBe(0);
    expect(chain[0]!.prevHash).toBe(GENESIS_PREV_HASH);
    expect(chain[1]!.index).toBe(1);
    expect(chain[1]!.prevHash).toBe(chain[0]!.hash);
    expect(chain[2]!.index).toBe(2);
    expect(chain[2]!.prevHash).toBe(chain[1]!.hash);

    const verified = verifyAuditChain(chain);
    expect(verified.ok).toBe(true);
    expect(verified.recordCount).toBe(3);
    expect(verified.tamperedIndices).toEqual([]);
    expect(verified.firstTamperedIndex).toBeNull();
    expect(verified.genesisHash).toBe(chain[0]!.hash);
    expect(verified.headHash).toBe(chain[2]!.hash);
  });

  test("empty chain verifies cleanly", () => {
    const verified = verifyAuditChain([]);
    expect(verified.ok).toBe(true);
    expect(verified.recordCount).toBe(0);
    expect(verified.genesisHash).toBeNull();
    expect(verified.headHash).toBeNull();
  });
});

describe("audit-chain tamper detection and index pinpointing", () => {
  const sampleInputs = [
    {
      ts: "2026-12-16T02:00:00.000Z",
      actor: "agent-1",
      action: "fetch_feed",
      outcome: "ok" as const,
      payload: { count: 10 },
    },
    {
      ts: "2026-12-16T02:01:00.000Z",
      actor: "agent-1",
      action: "score_draft",
      target: "draft-7",
      outcome: "ok" as const,
      payload: { score: 8.5 },
    },
    {
      ts: "2026-12-16T02:02:00.000Z",
      actor: "agent-1",
      action: "publish_post",
      target: "draft-7",
      outcome: "ok" as const,
      payload: { dryRun: false },
    },
    {
      ts: "2026-12-16T02:03:00.000Z",
      actor: "agent-1",
      action: "record_cost",
      outcome: "ok" as const,
      payload: { usd: 0.0042 },
    },
  ];

  test("pinpoints single payload modification without false positives on downstream records", () => {
    const chain = buildAuditChain(sampleInputs);
    const tampered: AuditRecord[] = chain.map((r, idx) =>
      idx === 1 ? { ...r, payload: { score: 9.9 } } : r,
    );

    const res = verifyAuditChain(tampered);
    expect(res.ok).toBe(false);
    expect(res.tamperedIndices).toEqual([1]);
    expect(res.hashMismatchIndices).toEqual([1]);
    expect(res.brokenLinkIndices).toEqual([]);
    expect(res.firstTamperedIndex).toBe(1);
    expect(res.issues[0]!.code).toBe("hash_mismatch");
  });

  test("detects rewritten hash at index 1 via broken prevHash link at index 2", () => {
    const chain = buildAuditChain(sampleInputs);
    const forgedRecord1Base = { ...chain[1]!, payload: { score: 9.9 } };
    const forgedRecord1: AuditRecord = {
      ...forgedRecord1Base,
      hash: computeAuditRecordHash(forgedRecord1Base),
    };
    const tampered = [chain[0]!, forgedRecord1, chain[2]!, chain[3]!];

    const res = verifyAuditChain(tampered);
    expect(res.ok).toBe(false);
    expect(res.hashMismatchIndices).toEqual([]);
    expect(res.brokenLinkIndices).toEqual([2]);
    expect(res.tamperedIndices).toEqual([2]);
    expect(res.firstTamperedIndex).toBe(2);
    expect(res.issues.some((i) => i.code === "prev_hash_mismatch" && i.index === 2)).toBe(true);
  });

  test("detects record deletion in the middle of the chain", () => {
    const chain = buildAuditChain(sampleInputs);
    const truncated = [chain[0]!, chain[2]!, chain[3]!];

    const res = verifyAuditChain(truncated);
    expect(res.ok).toBe(false);
    expect(res.firstTamperedIndex).toBe(1);
    expect(res.brokenLinkIndices).toContain(1);
    expect(res.issues.some((i) => i.code === "index_mismatch" && i.index === 1)).toBe(true);
    expect(res.issues.some((i) => i.code === "prev_hash_mismatch" && i.index === 1)).toBe(true);
  });

  test("detects multiple independently tampered records", () => {
    const chain = buildAuditChain(sampleInputs);
    const tampered = chain.map((r, idx) => {
      if (idx === 0) return { ...r, actor: "spoofed" };
      if (idx === 3) return { ...r, outcome: "error" as const };
      return r;
    });

    const res = verifyAuditChain(tampered);
    expect(res.ok).toBe(false);
    expect(res.tamperedIndices).toEqual([0, 3]);
    expect(res.hashMismatchIndices).toEqual([0, 3]);
    expect(res.firstTamperedIndex).toBe(0);
  });

  test("detects corrupt JSONL lines alongside valid lines", () => {
    const chain = buildAuditChain(sampleInputs.slice(0, 2));
    const jsonl = serializeAuditChainJsonl(chain) + "{broken-json\n";
    const parsed = parseAuditChainJsonl(jsonl);
    expect(parsed.records).toHaveLength(2);
    expect(parsed.corruptLines).toEqual([3]);

    const verified = verifyAuditChainJsonl(jsonl);
    expect(verified.ok).toBe(false);
    expect(verified.corruptLines).toEqual([3]);
    expect(verified.issues[0]!.code).toBe("corrupt_line");
    expect(verified.issues[0]!.lineNumber).toBe(3);
  });
});

describe("audit-chain file persistence and verification", () => {
  test("appendAuditRecord creates file, chains across appends, and verifies on disk", () => {
    const dir = makeTempDir();
    const logPath = getDefaultAuditLogPath(dir);

    const r0 = appendAuditRecord(logPath, {
      ts: "2026-12-16T03:00:00.000Z",
      actor: "cli",
      action: "bundle_export",
      target: "snapshot.json",
      payload: { files: 4 },
    });
    const r1 = appendAuditRecord(logPath, {
      ts: "2026-12-16T03:01:00.000Z",
      actor: "cli",
      action: "bundle_verify",
      target: "snapshot.json",
      payload: { ok: true },
    });

    expect(r0.index).toBe(0);
    expect(r1.index).toBe(1);
    expect(r1.prevHash).toBe(r0.hash);

    const loaded = loadAuditChain(logPath);
    expect(loaded.exists).toBe(true);
    expect(loaded.records).toHaveLength(2);
    expect(loaded.corruptLines).toEqual([]);

    const verified = verifyAuditLogFile(logPath);
    expect(verified.ok).toBe(true);
    expect(verified.exists).toBe(true);
    expect(verified.recordCount).toBe(2);
    expect(verified.headHash).toBe(r1.hash);

    const text = formatAuditVerificationText(verified);
    expect(text).toContain("Audit Chain Integrity [VERIFIED]");
    expect(text).toContain("Records: 2");
  });

  test("appendAuditRecord refuses to append to a corrupted log file", () => {
    const dir = makeTempDir();
    const logPath = join(dir, "audit-chain.jsonl");
    writeFileSync(logPath, "not-valid-json\n", "utf-8");

    expect(() =>
      appendAuditRecord(logPath, {
        ts: "2026-12-16T03:05:00.000Z",
        actor: "cli",
        action: "test",
      }),
    ).toThrow(/corrupt lines/);
  });

  test("verifyAuditLogFile handles missing file according to allowMissing", () => {
    const dir = makeTempDir();
    const missing = join(dir, "missing.jsonl");

    const strict = verifyAuditLogFile(missing);
    expect(strict.ok).toBe(false);
    expect(strict.exists).toBe(false);
    expect(strict.issues[0]!.code).toBe("missing_file");

    const optional = verifyAuditLogFile(missing, { allowMissing: true });
    expect(optional.ok).toBe(true);
    expect(optional.exists).toBe(false);
  });

  test("on-disk tampering is pinpointed by verifyAuditLogFile", () => {
    const dir = makeTempDir();
    const logPath = join(dir, "audit-chain.jsonl");
    appendAuditRecord(logPath, {
      ts: "2026-12-16T04:00:00.000Z",
      actor: "agent",
      action: "step_1",
      payload: { ok: true },
    });
    appendAuditRecord(logPath, {
      ts: "2026-12-16T04:01:00.000Z",
      actor: "agent",
      action: "step_2",
      payload: { ok: true },
    });

    const raw = readFileSync(logPath, "utf-8").replace('"step_2"', '"step_2_tampered"');
    writeFileSync(logPath, raw, "utf-8");

    const res = verifyAuditLogFile(logPath);
    expect(res.ok).toBe(false);
    expect(res.tamperedIndices).toEqual([1]);
    expect(formatAuditVerificationText(res)).toContain("Tampered indices: 1");
  });

  test("rejects invalid inputs cleanly", () => {
    expect(() => createAuditRecord({ actor: "  ", action: "run" })).toThrow(/actor/);
    expect(() => createAuditRecord({ actor: "bot", action: "" })).toThrow(/action/);
    expect(() =>
      createAuditRecord({ actor: "bot", action: "run", ts: "not-a-timestamp" }),
    ).toThrow(/Invalid ISO timestamp/);
  });
});
