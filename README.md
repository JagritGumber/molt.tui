# molt.tui

Personal AI agent workspace and social automation toolkit built with Bun, TypeScript, and Python.

## Overview

`molt.tui` combines two parts in one repository:

1. **Terminal UI and CLIs (`src/`)**: A zero-framework Bun/TypeScript TUI for managing AI agent personalities, generating and publishing Moltbook posts via Z.ai, inspecting Git repositories, tracking and scheduling local tasks (`molt-task`), recording and retrieving indexed agent learnings (`molt-learn`), running offline workspace diagnostics and store compaction (`molt-doctor`), inspecting/exporting session transcripts and playbook snapshots (`molt-inspect`), summarizing workspace throughput and RL metrics offline (`molt-stats`), generating deterministic daily digests (`molt-digest`), running offline draft preflight checks (`molt-check`), auditing hash-chained action logs, cost ledgers, and snapshot bundles offline (`molt-audit`), generating multi-day posting plans over approved queue items (`molt-plan`), inspecting, dry-run replaying, and pruning quarantined retry-queue dead letters (`molt-dlq`), exporting and verifying SHA-256 snapshot bundles (`molt-bundle`), managing persistent JSONL retry queues with exponential backoff and dead-letter quarantine, validating multi-platform prompt-variable and tone-constraint matrices, caching with deterministic LRU + TTL expiry and snapshots, extracting URLs, `@mentions`, and `#hashtags` with exact spans and domain policy checks, reconstructing cycle-safe conversation thread trees with token-bounded context pruning, accounting LLM token costs with daily spend caps, canonicalizing and deduplicating feed URLs and headlines, searching session transcripts with highlighted snippets, planning deterministic per-platform posting cadences, splitting bounded threads with URL weighting, linting draft quality and voice offline, managing draft approval queues, validating prompt templates, enforcing deterministic action-policy guardrails and prompt token budgets, and managing an RL-weighted Twitter playbook pipeline.
2. **X Autopilot Engine and Evals (`agents/`, `evals/`)**: A Python runtime configured with `pyproject.toml` and `uv` that aggregates HN and RSS signals, canonicalizes feed URLs and filters near-duplicate stories, persists JSONL retry queues and dead-letter stores with exponential backoff and replay helpers, validates multi-platform prompt-variable and tone-constraint matrices, computes deterministic median/p90 reply response latency and 7-day/30-day peer retention cohorts, caches deterministically with LRU + TTL expiry and snapshot serialization, extracts URLs, `@mentions`, and `#hashtags` with exact spans and domain policies, analyzes offline audience reply reciprocity and recurring-engager cohorts, clusters trends, scores and critiques drafts against quality heuristics and an offline voice linter, splits bounded threads with URL weighting, reconstructs cycle-safe conversation thread trees with token-bounded context pruning, records and verifies SHA-256 hash-chained agent action audit logs, computes per-minute engagement velocity curves and breakout classifications, tracks offline A/B draft engagement experiments, analyzes topic-cluster and hook-style engagement metrics, accounts LLM token costs with daily spend-cap guards, manages draft approval-queue transitions, validates prompt templates, indexes and retrieves memory notes with recency decay, searches recorded session transcripts with highlighted snippets, enforces deterministic action-policy guardrails, per-platform posting cadence schedules, and prompt token budgets, replays recorded transcripts through an offline benchmark runner, schedules timezone-aware activity (US ET), records redacted deterministic session transcripts, manages versioned playbook snapshots, runs rolling-window RL reward normalization with seeded UCB1/epsilon-greedy arm selection, and executes browser-backed automation via Chrome CDP.

## Stack

- **TypeScript / Bun**: TUI primitives and pure layout/split-pane/metrics/table-diff/tree-log/modal-input/viewport/filter/command-palette models (`src/tui/`), screen controllers and pure state/logic modules (`src/screens/`), resilient API clients (`src/clients/`), dependency-aware task scheduling, indexed memory retrieval, transcript search, posting cadence scheduling, thread formatting, conversation thread-tree pruning, draft linting, prompt-matrix validation, approval-queue state machine, and versioned storage (`src/tasks/`, `src/agents/`), offline diagnostics, JSONL retry-queue and dead-letter store, DLQ CLI helpers, LRU + TTL cache, entity extractor, multi-day posting planner, SHA-256 audit chain, integrity audit verifier, cost ledger, feed deduplication, draft preflight, prompt templates, stats, daily digest, snapshot bundling, and inspect/export utilities (`src/utils/`), and CLIs (`src/task-cli.ts`, `src/learn-cli.ts`, `src/doctor-cli.ts`, `src/inspect-cli.ts`, `src/stats-cli.ts`, `src/bundle-cli.ts`, `src/digest-cli.ts`, `src/check-cli.ts`, `src/audit-cli.ts`, `src/plan-cli.ts`, `src/dlq-cli.ts`).
- **Python 3.11+ / uv**: Signal aggregation, feed URL canonicalization and near-duplicate filtering (`agents/core/feed_dedupe.py`), JSONL retry-queue and dead-letter store (`agents/core/retry_queue.py`), prompt-variable and tone-constraint matrix validator (`agents/core/prompt_matrix.py`), offline reply-latency and peer cohort-retention analyzer (`agents/core/response_metrics.py`), deterministic LRU + TTL cache (`agents/core/ttl_cache.py`), text entity extraction with domain policy filtering (`agents/core/entities.py`), offline audience reciprocity and recurring-engager analytics (`agents/core/audience_graph.py`), trend clustering, heuristic post scoring, thread splitting (`agents/core/thread_formatter.py`), conversation thread-tree builder and context pruner (`agents/core/thread_tree.py`), SHA-256 hash-chained audit log (`agents/core/audit_chain.py`), engagement-velocity and breakout classification (`agents/core/velocity.py`), offline A/B draft experiment tracking (`agents/core/experiments.py`), topic-cluster and hook-style engagement analytics (`agents/core/topic_analytics.py`), deterministic token cost ledger and spend-cap guards (`agents/core/cost_ledger.py`), draft approval-queue state machine (`agents/core/approval_queue.py`), offline draft voice linting (`agents/core/draft_linter.py`), prompt templates (`agents/core/prompt_templates.py`), indexed memory retrieval (`agents/core/memory_store.py`), session transcript search (`agents/core/transcript_search.py`), per-platform posting cadence scheduling (`agents/core/posting_scheduler.py`), offline replay benchmarks (`agents/core/replay_benchmark.py`), scheduling, redacted session transcript recording, versioned playbook storage, rolling-window RL reward normalization (`agents/core/twitter_rl.py`), offline inspect/export CLI (`agents/core/cli.py`), and browser automation (`agents/core/`), managed via [pyproject.toml](pyproject.toml) and `uv.lock`, with layered pytest evaluations (`evals/`).
- **LLM & Platform Clients**: Z.ai OpenAI-compatible streaming API (`src/clients/zai.ts`, `agents/core/llm.py`), OpenAI Codex token fallback (`agents/core/llm.py`), Moltbook API v1 (`src/clients/moltbook.ts`), shared client resilience guards (`src/clients/resilience.ts`), and `bird` CLI wrapper (`src/clients/bird.ts`).

## Setup

### TypeScript / Bun

```bash
bun install
```

### Python / uv

Core offline pipelines and evals use Python 3.11+ with dev test dependencies managed by `uv`:

```bash
uv sync
```

Optional extras are available for browser automation and media generation:

```bash
uv sync --extra browser
uv sync --extra media
uv sync --extra all
```

## Quick Start

### Launch the TUI

```bash
bun run start
# or
bun run index.ts
```

On first launch, onboarding prompts for your Z.ai and Moltbook API keys and stores local state under `~/.moltui` (overridable via `MOLTUI_HOME`).

### Task CLI

```bash
bun run task --help
bun run task add "Ship eval suite" --priority high --tag qa --due 2026-12-31
bun run task list
bun run task wip
bun run task done
bun run task delete <task-id>
```

### Agent Learnings CLI

```bash
bun run learn --help
bun run learn add "Never use hashtags" --type avoid --strength 5 --agent <agent-id>
bun run learn list --agent <agent-id>
bun run learn remove <learning-id> --agent <agent-id>
```

### Offline Doctor Diagnostics and Store Compaction

Run read-only offline checks across config schema validity, storage file integrity (agents, tasks, learnings, playbook, RL history, playbook snapshot SHA-256 checksums, session JSONL transcripts, Python state files, orphaned `.tmp` files, store size limits, and quarantine backlog), and local environment readiness with zero network calls:

```bash
bun run doctor
bun run doctor --json
bun run doctor --strict
bun run doctor --home /path/to/moltui-home
bun run doctor --compact --dry-run
bun run doctor --compact --max-records 500 --max-bytes 1048576
```

- Default mode exits `0` when no checks fail (even if warnings exist, such as unconfigured API keys).
- `--strict` exits `1` on any warning or failure.
- `--compact` runs deterministic JSONL compaction (`src/utils/store-maintenance.ts`), deduplicates session records, trims old tail entries to optional `--max-records` / `--max-bytes` bounds, quarantines corrupt JSONL lines under `$MOLTUI_HOME/quarantine/` for forensic recovery (`recoverQuarantinedRecords()`), and removes orphaned `.tmp` files. Combine with `--dry-run` to preview changes without modifying disk.
- Secret fields (`zaiApiKey`, `moltbookApiKey`) are checked for presence and never printed.

### Offline Inspect and Export CLI

Filter and export local session transcripts and playbook snapshots offline by agent, status, or limit (zero network calls; transcript outputs are redacted by default):

```bash
# TypeScript CLI (molt-inspect)
bun run inspect sessions --agent roboki --status error --limit 10
bun run inspect sessions --session run-alpha --json
bun run inspect snapshots --agent roboki --status valid --limit 5
bun run inspect export sessions --session run-alpha --format markdown --out ./transcript.md
bun run inspect export snapshots --status valid --format json --out ./snapshots.json

# Python CLI parity
uv run python -m agents.core.cli inspect sessions --agent engine --status error --limit 10 --json
uv run python -m agents.core.cli inspect snapshots --status valid --limit 5
uv run python -m agents.core.cli export sessions --session py-run --format markdown --out ./transcript.md
uv run python -m agents.core.cli export snapshots --status valid --format markdown --out ./snapshots.md
```

- `--agent <name>` filters session events by `actor` or playbook snapshots by captured agent ID.
- `--status <status>` filters sessions (`all`, `ok`, `error`, `corrupt`, or any event kind such as `rl_track`) or snapshots (`all`, `valid`, `invalid`).
- `--limit <n>` caps returned sessions/snapshots (or returned events when `--session <id>` is specified).
- `--out <path>` writes exports atomically; `--no-redact` explicitly opts out of default transcript redaction.

### Offline Workspace Stats CLI

Aggregate task throughput (status counts, completion rate, DAG readiness, overdue count, 7-day completions), session and event error rates, guardrail block counts by reason, and RL pattern arm performance offline from local `$MOLTUI_HOME` stores (zero network calls):

```bash
bun run stats
bun run stats --json
bun run stats --format markdown
bun run stats --agent roboki --home /path/to/moltui-home
bun run stats --now 2026-12-16T12:00:00.000Z --json
```

- `--agent <name>` scopes session error rates and guardrail block statistics to a single actor.
- `--format <text|markdown|json>` selects output formatting (`--json` is shorthand for `--format json`).
- `--now <iso>` fixes the reference UTC timestamp for reproducible completion-window and overdue calculations.

### Offline Daily Digest CLI

Summarize local tasks, draft approval-queue state, redacted session transcripts, and RL topic metrics over a UTC date or lookback window into deterministic Markdown or JSON (`src/utils/digest.ts`, `src/digest-cli.ts`, zero network calls):

```bash
bun run digest
bun run digest --date 2026-12-16 --days 1 --format markdown
bun run digest --home /path/to/moltui-home --agent roboki --json
bun run digest --date 2026-12-16 --out ./daily-digest.md --now 2026-12-16T12:00:00.000Z
```

- Redacts secrets in recent transcript error summaries automatically before rendering.
- Reports task readiness and scheduled highlights, approval-queue counts and items expiring within 24 hours, active session error rates, and top-performing vs saturated RL topics.

### Offline Draft Preflight CLI

Run deterministic draft voice linting, thread-split preview, and token budget/cost estimation on one or more local files (`src/utils/preflight.ts`, `src/check-cli.ts`, zero network calls):

```bash
bun run check ./draft.md --platform x
bun run check ./thread.md --platform x --thread --numbering suffix
bun run check ./draft.md --max-tokens 80 --model glm-4.7-flashx --strict --json
bun run check ./a.md ./b.md --recent ./recent-posts.json --strict
```

- Exits `0` when all drafts pass, `1` on lint errors, thread validation failures, token budget overflows, or any warning under `--strict`, and `2` on CLI argument or missing-file errors.
- Supports `--thread` mode to lint prose across manual breaks (`---` / `///`) while validating per-post platform character limits.

### Offline Snapshot Bundle Export and Verification CLI

Bundle local tasks, agent learnings, playbooks (including versioned snapshots), and redacted session transcripts into a portable directory or single-file JSON archive with canonical SHA-256 manifest checksums (`src/utils/bundle.ts`, `src/bundle-cli.ts`, zero network calls):

```bash
bun run bundle export --out ./workspace-snapshot.json
bun run bundle export --home /path/to/moltui-home --out ./bundle-dir --format dir --now 2026-12-16T00:00:00.000Z
bun run bundle verify ./workspace-snapshot.json
bun run bundle verify ./bundle-dir --json
bun run bundle inspect ./workspace-snapshot.json
```

- Excludes `config.json` and `.env` files automatically and redacts secrets in session transcripts before computing checksums.
- `verify` recomputes both per-file SHA-256 digests and `manifestSha256`, failing with exit code `1` on tampered contents, byte-size mismatches, missing entries, manifest edits, or unexpected extra files.

### Offline Integrity Verification CLI (molt-audit)

Verify SHA-256 hash-chained agent action audit logs, JSONL cost ledgers (with optional daily spend-cap checks), and snapshot bundles in one offline command (`src/utils/audit-verify.ts`, `src/audit-cli.ts`, zero network calls):

```bash
bun run audit --home /path/to/moltui-home --json
bun run audit --audit-log ./audit-chain.jsonl --cost-ledger ./cost-ledger.jsonl --bundle ./workspace-snapshot.json --strict
bun run audit --cost-ledger ./cost-ledger.jsonl --daily-cap 5.0 --day 2026-12-16 --json
```

- Exits `0` when all checked artifacts pass integrity verification, `1` on tampered audit records, broken hash links, corrupt JSONL lines, bundle checksum/manifest mismatches, exceeded daily spend caps, or warnings under `--strict`, and `2` on invalid CLI arguments.

### Offline Multi-Day Posting-Plan CLI (molt-plan)

Schedule approved queue items (`$MOLTUI_HOME/approval-queue.json` or `--queue <path>`) deterministically across multi-day posting cadences, daily caps, allowed windows, and quiet-hours policies into Markdown, text, or JSON (`src/utils/posting-plan.ts`, `src/plan-cli.ts`, zero network calls):

```bash
bun run plan --days 3 --start 2026-12-16T08:00:00.000Z --format markdown
bun run plan --home /path/to/moltui-home --platform x --timezone America/New_York --json
bun run plan --queue ./approval-queue.json --quiet 23:00-07:00 --window 08:00-22:00 --daily-cap 3 --strict --out ./posting-plan.md
```

- Automatically skips drafts expired by `--start`, prioritizes `high > med > low`, respects optional `--history <path>` recent post timestamps, and flags drafts that expire before their next open slot or overflow the horizon.
- Exits `0` on clean plan generation, `1` when unscheduled approved drafts remain under `--strict`, and `2` on invalid CLI flags or input files.

### Offline Dead-Letter Queue Inspector and Replay CLI (molt-dlq)

Inspect, filter, dry-run replay, and prune quarantined retry-queue items in `$MOLTUI_HOME/retry-queue.jsonl` (or `--file <path>`) cleanly offline (`src/utils/dlq.ts`, `src/dlq-cli.ts`, zero network calls):

```bash
bun run dlq list --home /path/to/moltui-home --json
bun run dlq list --platform x --error-code HTTP_429 --limit 20
bun run dlq summary --strict --json
bun run dlq replay --platform x --dry-run --max-attempts 4 --json
bun run dlq replay --id job-101 --schedule-at 2026-12-16T12:00:00.000Z
bun run dlq prune --older-than-hours 24 --dry-run --json
```

- Defaults `list` and `prune` to `dead_letter` status (override with `--status all|pending|retry|dead_letter|succeeded`), tolerates corrupt JSONL lines while reporting exact line numbers, and supports `--dry-run` on both `replay` and `prune` to preview changes without modifying disk.
- Exits `0` on clean execution, `1` when dead-letter backlog or corrupt lines exist under `--strict`, and `2` on invalid CLI arguments.

### Python Autopilot (Dry Run)

```bash
uv run python agents/core/engine.py --dry-run
```

## Reliability and Debugging Features

### Session Transcript Recording, Redaction, and Replay Export

Both TypeScript (`src/agents/session-recorder.ts`, `src/agents/redaction.ts`) and Python (`agents/core/session_recorder.py`, `agents/core/redaction.py`) share a deterministic JSONL event schema (`seq`, `ts`, `sessionId`, `kind`, `actor`, `summary`, `payload`) with canonical sorted JSON keys, injectable clocks, and built-in credential redaction middleware for reproducible offline debugging of agent loops, RL updates, and `Engine` dry-runs:

- **Default secret/token/cookie redaction**: `createRedactionMiddleware()` (TS) and `create_redaction_middleware()` (Python) automatically redact API keys (`zaiApiKey`, `moltbookApiKey`, `sk-...`, `ghp_...`, `xox...`, `AIza...`, `AKIA...`), `Authorization`/`Bearer`/`Basic` headers, `Cookie`/`Set-Cookie` headers and `auth_token`/`ct0`/`twid` assignments, JWTs, URL userinfo/query secrets, and PEM private keys across both recorded events and direct JSONL/Markdown exports while preserving safe telemetry fields (`sessionId`, `tokenCount`, `prompt_tokens`, `completion_tokens`).
- Persist transcripts atomically under `$MOLTUI_HOME/sessions/<sessionId>.jsonl`.
- Export human-readable timeline and payload reports to Markdown via `toMarkdown()` / `exportMarkdown()` (TS) or `to_markdown()` / `export_markdown()` (Python).
- Reload transcripts safely with `loadSessionTranscript()` / `load_session_transcript()`, which report and skip corrupt lines without crashing.
- Attach a Python `SessionRecorder` to `Engine(..., recorder=recorder)` to capture all logged trend, post, engagement, and error events.

### Session Transcript Search Index and Snippet Highlighter (TypeScript and Python)

Both TypeScript (`src/agents/transcript-search.ts`) and Python (`agents/core/transcript_search.py`) provide deterministic offline search across JSONL session transcripts with default secret redaction:

- **Inverted index and loaders**: `buildTranscriptSearchIndex()` / `build_transcript_search_index()`, `buildTranscriptIndexFromJsonl()` / `build_transcript_index_from_jsonl()`, and `loadTranscriptSearchIndex()` / `load_transcript_search_index()` index normalized tokens, roles, tags, kinds, and session IDs while tolerating corrupt JSONL lines.
- **Structured filtering and ranking**: `searchTranscripts()` / `search_transcripts()` filters by multi-term queries, exact quoted phrases, `role` / `roles` (`actor` and `payload.role`), inclusive `from` / `to` date or timestamp windows, event kinds, and `tags` (`any` or `all` match mode) with IDF-weighted scoring and deterministic tie-breakers.
- **Context snippet highlighter**: `extractHighlightedSnippet()` / `extract_highlighted_snippet()` selects the highest-density context window around matched terms, wraps matches with configurable delimiters while preserving original casing, merges overlapping spans, and returns structured character-offset spans for UI rendering.

### Deterministic Posting Cadence, Quiet-Hours, and Per-Platform Rate-Limit Scheduler (TypeScript and Python)

Both TypeScript (`src/agents/posting-scheduler.ts`) and Python (`agents/core/posting_scheduler.py`) compute allowed posting windows and exact next-available slot timestamps with zero randomness:

- **Per-platform policies**: Configure `minIntervalMs` (`min_interval_ms`), short-window `burstLimit` (`burst_limit`), rolling `rateLimits` (`rate_limits`), same-day or overnight `quietHours` (`quiet_hours`), optional `allowedWindows` (`allowed_windows`), and fixed UTC offsets or IANA timezones (including exact DST spring-forward and fall-back handling). Built-in presets cover `x`, `moltbook`, and `bluesky`.
- **Slot evaluation and planning**: `evaluatePostingSlot()` / `evaluate_posting_slot()` reports active block reasons, per-window usage, and exact `nextAvailableAtIso` (`next_available_at_iso`); `computeNextAvailableSlot()` / `compute_next_available_slot()` resolves chained rate-limit expirations and quiet-hours rollovers; `planPostingSchedule()` / `plan_posting_schedule()` projects the next `N` posting slots; `computeAllowedWindowsForDate()` / `compute_allowed_windows_for_date()` returns exact UTC allowed intervals for a local date.

### Offline Draft Quality and Voice Linter (TypeScript and Python)

Both TypeScript (`src/agents/draft-linter.ts`) and Python (`agents/core/draft_linter.py`) provide fast, deterministic pre-publish linting with zero LLM or network calls:

- **Voice and syntax checks**: `lintDraft()` / `lint_draft()` and `lintDraftBatch()` / `lint_draft_batch()` detect em-dashes (`U+2014` and `---`, plus optional en-dash checks), unexpanded template placeholders (`{{var}}`, `${VAR}`, `<PLACEHOLDER>`, `[INSERT ...]`, `%VAR%`) while preserving escaped `\{{` braces, platform character-limit overflows (with Unicode code-point counting and optional X 23-char URL weighting), hype filler clichés, and near-duplicate recent posts via token Jaccard similarity (`computeTokenJaccard()` / `compute_token_jaccard()`).
- **Structured reporting**: Returns `ok`, a `0-100` quality score, error/warning counts, nearest-duplicate metadata, and a readable text summary via `formatDraftLintReport()` / `format_draft_lint_report()`.

### Deterministic Thread Splitter and Post Formatter (TypeScript and Python)

Both TypeScript (`src/agents/thread-formatter.ts`) and Python (`agents/core/thread_formatter.py`) split long drafts into bounded X, Moltbook, Bluesky, or LinkedIn threads with exact cross-runtime parity:

- **Weighted length and URL preservation**: `measureWeightedLength()` / `measure_weighted_length()` and `extractUrls()` / `extract_urls()` count Unicode code points and apply X 23-character weighting for `http://` and `https://` links (stripping trailing sentence punctuation while keeping balanced parentheses inside URLs intact).
- **Boundary-aware splitting and numbering**: `splitIntoThread()` / `split_into_thread()` respects manual breaks (`---` / `///`), paragraph boundaries, sentence boundaries (preserving abbreviations and URLs), word boundaries, and code-point hard-split fallbacks. Optional `prefix` or `suffix` numbering (`1/N`, `(1/N)`, `[1/N]`) uses fixed-point convergence across digit boundaries so every post stays strictly within `maxChars`.
- **Single-post formatting and validation**: `formatSinglePost()` / `format_single_post()`, `validateThread()` / `validate_thread()`, and `formatThreadPreview()` / `format_thread_preview()` handle bounded truncation, validation, and readable previews.

### Topic-Cluster and Hook-Style Engagement Analyzer (Python)

`agents/core/topic_analytics.py` clusters measured posts offline by topic keyword taxonomy and opening hook pattern (`contrarian`, `number_list`, `how_to`, `question`, `story_build`, `stat_benchmark`, `callout`, `statement`):

- **Robust deterministic statistics**: `compute_median()`, `compute_p75()`, `compute_trimmed_mean()`, and `compute_engagement_stats()` quantify topic and hook performance without letting single viral outliers skew rankings.
- **Top-performing vs saturated detection**: `analyze_topic_engagement()` combines post share, recent-window share, chronological half-over-half momentum, and benchmark comparisons to classify topics as `top_performing`, `saturated`, `emerging`, `underperforming`, or `steady`, alongside top topic+hook combinations and `format_topic_analytics_markdown()` reports. Compatible with `$MOLTUI_HOME/twitter-rl.json` via `load_posts_from_rl_state()`.

### Deterministic Draft Approval-Queue State Machine (TypeScript and Python)

Both TypeScript (`src/agents/approval-queue.ts`) and Python (`agents/core/approval_queue.py`) share a canonical JSON schema (`$MOLTUI_HOME/approval-queue.json`) and strict state-transition machine:

- **Enforced transitions and audit trail**: Manages `pending`, `approved`, `revised`, `rejected`, and `expired` states via `createApprovalDraft()` / `create_approval_draft()` and `transitionApprovalDraft()` / `transition_approval_draft()`, blocking invalid transitions, non-monotonic timestamps, post-TTL approvals, and empty revisions while recording sequential audit entries with UTC timestamps and SHA-256 content hashes.
- **TTL expiry and deterministic filtering**: `expireStaleDrafts()` / `expire_stale_drafts()` sweeps elapsed drafts to terminal `expired` state; `filterApprovalQueue()` / `filter_approval_queue()` and `summarizeApprovalQueue()` / `summarize_approval_queue()` filter by status, agent, platform, priority, tags, search text, date range, and expiring-soon window with stable sorting and atomic disk persistence.

### Token and Cost Ledger with Daily Spend-Cap Guard (TypeScript and Python)

Both TypeScript (`src/utils/cost-ledger.ts`) and Python (`agents/core/cost_ledger.py`) share a deterministic model pricing table, canonical JSONL cost ledger (`$MOLTUI_HOME/cost-ledger.jsonl`), and daily spend-cap guard:

- **Deterministic pricing**: `resolveModelPricing()` / `resolve_model_pricing()` and `calculateTokenCost()` / `calculate_token_cost()` normalize provider-prefixed and date-versioned model names, apply per-1M token input/cached/output rates, and round deterministically to micro-dollar precision.
- **JSONL persistence and aggregation**: `appendCostLedgerEntry()` / `append_cost_ledger_entry()`, `loadCostLedger()` / `load_cost_ledger()`, and `aggregateCostLedger()` / `aggregate_cost_ledger()` tolerate corrupt lines while aggregating tokens and spend by model, UTC day, session, and agent.
- **Daily spend-cap guard**: `evaluateDailySpendCap()` / `evaluate_daily_spend_cap()` checks current daily spend plus an optional projected request cost against `dailyCapUsd` (`daily_cap_usd`) and `warnRatio` (`warn_ratio`), returning `ok`, `warning`, or `exceeded` decisions.

### Deterministic Feed URL Canonicalizer and Near-Duplicate Filter (TypeScript and Python)

Both TypeScript (`src/utils/feed-dedupe.ts`) and Python (`agents/core/feed_dedupe.py`) normalize incoming feed links and suppress exact and near-duplicate stories offline:

- **URL canonicalization**: `canonicalizeFeedUrl()` / `canonicalize_feed_url()` normalizes scheme/host casing, default ports, `www.` prefixes, dot segments, and trailing slashes while stripping tracking query parameters (`utm_*`, `fbclid`, `gclid`, `ref`, `ref_src`, `mc_cid`, etc.) and sorting remaining parameters deterministically.
- **Token shingles and deduplication**: `tokenizeFeedText()` / `tokenize_feed_text()`, `computeTokenShingles()` / `compute_token_shingles()`, and `dedupeFeedItems()` / `dedupe_feed_items()` deduplicate items by canonical URL, normalized text fingerprint, and shingle Jaccard similarity with `"first"` or `"highest_score"` keep policies.

### Offline A/B Draft Experiment Tracker (Python)

`agents/core/experiments.py` compares control vs variant draft engagement samples deterministically with zero network or LLM calls:

- **Deterministic statistics and guards**: `evaluate_ab_experiment()` computes per-arm sample size, mean, median, standard deviation, min/max, absolute delta, and delta % while enforcing a configurable `min_samples_per_arm` sample-size guard and optional `require_consistent_median` outlier protection to emit `insufficient_data`, `variant_wins`, `control_wins`, or `inconclusive` verdicts.
- **Persistence and reporting**: `ExperimentTracker` records scores or raw engagement metrics (`likes`, `replies`, `reposts`, `bookmarks`), persists atomically to JSON (`save()` / `load()`), and formats Markdown summaries via `format_experiment_markdown()`.

### Hash-Chained Agent Action Audit Log (TypeScript and Python)

Both TypeScript (`src/utils/audit-chain.ts`) and Python (`agents/core/audit_chain.py`) share a byte-identical canonical JSON SHA-256 hash-chain builder and tamper verifier (`$MOLTUI_HOME/audit-chain.jsonl`):

- **Deterministic hash chaining**: `createAuditRecord()` / `create_audit_record()`, `buildAuditChain()` / `build_audit_chain()`, and `appendAuditRecord()` / `append_audit_record()` chain each record to the previous record's SHA-256 digest starting from a 64-zero genesis hash, refusing to append to corrupted log files.
- **Tamper pinpointing**: `verifyAuditChain()` / `verify_audit_chain()` and `verifyAuditLogFile()` / `verify_audit_log_file()` validate sequence indices, digest formatting, `prevHash` links, recomputed content hashes, and JSONL line integrity, pinpointing exact `tamperedIndices`, `hashMismatchIndices`, and `brokenLinkIndices`.

### Conversation Thread-Tree Builder and Token-Bounded Context Pruner (TypeScript and Python)

Both TypeScript (`src/agents/thread-tree.ts`) and Python (`agents/core/thread_tree.py`) reconstruct flat reply lists into deterministic rooted forests and prune conversation context within strict token budgets:

- **Cycle-safe tree reconstruction**: `buildThreadTree()` / `build_thread_tree()` handles out-of-order replies, missing-parent orphan promotion, duplicate ID deduplication, and deterministic breaking of self-cycles and multi-node cycles regardless of input order.
- **Ancestry and bounded selection**: `getAncestryPath()` / `get_ancestry_path()`, `getDescendants()` / `get_descendants()`, and `selectBoundedThreadContext()` / `select_bounded_thread_context()` prioritize the target message, thread root, nearest ancestors, pinned notes, and high-score siblings using shared token estimators and safe truncation while returning selected messages in natural reading order.

### Offline Engagement-Velocity and Breakout Classifier (Python)

`agents/core/velocity.py` computes deterministic per-minute engagement velocity and acceleration curves from post metric snapshots with zero network or LLM calls:

- **Velocity curve math**: `compute_velocity_curve()` sorts and deduplicates snapshots, supports both minute offsets and ISO timestamps relative to `published_at`, interpolates the early-window boundary cleanly, and tracks peak velocity, early vs late velocity, decay ratio, and monotonicity.
- **Breakout classification and ranking**: `classify_post_velocity()` classifies posts as `breakout`, `steady`, or `flat` with confidence scores and human-readable reasons; `rank_posts_by_velocity()` and `format_velocity_report_markdown()` rank batches deterministically.

### Deterministic LRU + TTL Cache (TypeScript and Python)

Both TypeScript (`src/utils/ttl-cache.ts`) and Python (`agents/core/ttl_cache.py`) share a deterministic `TtlCache` with injectable millisecond clocks, exact LRU + TTL eviction semantics, telemetry, and cross-runtime JSON snapshot serialization:

- **Deterministic eviction and expiry**: Entries expire at `now >= expiresAtMs`, expired entries are swept before live capacity evictions, and `peek()`, `has()`, `touch()`, `getOrSet()` / `get_or_set()`, and `purgeExpired()` / `purge_expired()` keep recency ordering predictable.
- **Telemetry and snapshots**: `getStats()` / `get_stats()` tracks hits, misses, hit rate, overwrites, deletes, capacity evictions, and expirations; `serializeSnapshot()` / `serialize_snapshot()` and `deserializeTtlCache()` / `deserialize_ttl_cache()` preserve exact LRU-to-MRU order and drop expired entries on restore.

### Deterministic Text Entity Extractor (TypeScript and Python)

Both TypeScript (`src/utils/entities.ts`) and Python (`agents/core/entities.py`) extract URLs, `@mentions`, and `#hashtags` with exact character spans, clean trailing-punctuation stripping, and domain policy filtering:

- **Span-accurate extraction**: `extractEntities()` / `extract_entities()` strips trailing sentence punctuation and unmatched closing brackets while keeping balanced URL parentheses intact, prevents URL paths/fragments and email addresses from leaking as mentions or hashtags, and verifies exact `[start, end]` slices.
- **Domain policy enforcement**: `evaluateDomainPolicy()` / `evaluate_domain_policy()` and `redactBlockedUrls()` / `redact_blocked_urls()` enforce scheme allowlists, IP-literal blocks, denylist-over-allowlist precedence, and subdomain matching.

### Offline Audience Reciprocity and Recurring-Engager Analyzer (Python)

`agents/core/audience_graph.py` analyzes local interaction logs offline to measure two-way conversation health and audience retention with zero network or LLM calls:

- **Reciprocity scoring and rankings**: `compute_reciprocity_score()` and `analyze_audience_graph()` compute per-peer balanced reply and weighted interaction reciprocity scores, network reply reciprocity rates, top conversation peers, and actionable unreciprocated inbound/outbound reply queues.
- **Repeat interaction and retention cohorts**: Classifies peers into deterministic tiers (`core_advocate`, `recurring`, `occasional`, `one_time`), aggregates first-seen weekly or daily retention buckets, and exports canonical JSON (`.to_dict()`) and Markdown (`format_audience_graph_markdown()`).

### Structured JSONL Retry-Queue and Dead-Letter Store (TypeScript and Python)

Both TypeScript (`src/utils/retry-queue.ts`) and Python (`agents/core/retry_queue.py`) share a byte-identical canonical JSONL schema (`$MOLTUI_HOME/retry-queue.jsonl`), exponential backoff calculator, and dead-letter replay workflow:

- **Exponential backoff and quarantine**: `computeBackoffDelayMs()` / `compute_backoff_delay_ms()` supports bounded exponential backoff with optional SHA-256 deterministic jitter; `recordRetryFailure()` / `record_retry_failure()` respects explicit `retryAfterMs` delays, moves transient failures through `pending -> retry`, and quarantines items to `dead_letter` on `maxAttempts` exhaustion or `retryable: false`.
- **Replay, pruning, and atomic persistence**: `replayDeadLetterItem()` / `replay_dead_letter_item()`, `replayDeadLetterBatch()` / `replay_dead_letter_batch()`, and `pruneRetryItems()` / `prune_retry_items()` support non-destructive dry-run previews and targeted filtering; `RetryQueueStore` persists sorted canonical JSONL atomically, folds append-only duplicate IDs, tolerates corrupt lines, and processes due items via `processDue()` / `process_due()`.

### Deterministic Prompt-Variable and Tone-Constraint Matrix Validator (TypeScript and Python)

Both TypeScript (`src/agents/prompt-matrix.ts`) and Python (`agents/core/prompt_matrix.py`) validate multi-platform draft variants (`x`, `moltbook`, `bluesky`) across variable sets offline with exact cross-runtime parity:

- **Template, length, entity, and voice checks**: `validateMatrixCell()` / `validate_matrix_cell()` and `validatePromptMatrix()` / `validate_prompt_matrix()` check template syntax and missing/empty/unused variables, weighted platform character limits (including X 23-char URL weighting), URL/mention/hashtag counts and domain policies, em-dash/hype/near-duplicate rules, exclamation/emoji/ALL-CAPS/sentence-length caps across five tone profiles (`builder`, `concise`, `analytical`, `conversational`, `announcement`), and required/forbidden terms.
- **Structured reporting**: Aggregates per-platform pass rates and issue-category totals and exports Markdown tables via `formatPromptMatrixMarkdown()` / `format_prompt_matrix_markdown()`.

### Offline Reply-Latency and Peer Cohort-Retention Analyzer (Python)

`agents/core/response_metrics.py` computes deterministic reply latency distributions and peer retention cohorts from local interaction logs with zero network or LLM calls:

- **Reply latency statistics**: `analyze_response_metrics()` pairs explicit `in_reply_to` links and chronological opposite-direction conversation turns to compute `median`, `p75`, `p90`, `mean`, `min`/`max`, and 1-hour/24-hour SLA rates for both `self_to_peer` and `peer_to_self` replies.
- **7-day and 30-day peer retention cohorts**: Groups peers by daily or ISO-week first-seen cohort, separates mature eligible cohorts from recent immature cohorts relative to `as_of`, supports both `within_window` and `on_or_after` retention definitions, loads corrupt-tolerant JSONL via `load_interaction_events_jsonl()`, and exports JSON (`.to_dict()`) and Markdown (`format_response_metrics_markdown()`).

### Task-Queue Priority Scheduling and Dependency Validation

`src/tasks/scheduler.ts` (re-exported by `src/tasks/store.ts`) provides deterministic DAG validation, readiness classification, and priority scheduling over local tasks with optional `dependsOn` references:

- **Cycle and graph validation**: `validateTaskDependencies()` detects self-dependencies, missing/dangling task references, and multi-node cycles via deterministic Tarjan SCC traversal, and computes a deterministic dependency-first topological order when acyclic. `setTaskDependencies()` refuses invalid or cyclic updates before writing to disk.
- **Readiness tracking**: `evaluateTaskReadiness()`, `getReadyTasks()`, and `canStartTask()` separate completed, ready, and blocked tasks (reporting unmet dependencies, missing references, cycle membership, and transitive downstream unlock count).
- **Deterministic priority queue**: `scheduleTaskQueue(tasks, { now, includeInProgress, dueSoonDays, limit })` scores ready tasks using status (`in-progress` boost), priority tier (`high` > `med` > `low`), due-date urgency (`overdue` > `due-today` > `due-soon` > `scheduled`), downstream unlock impact, and deterministic tie-breakers (`dueDate`, `createdAt`, `id`).

### Agent Action-Policy Guardrails (TypeScript and Python)

Both TypeScript (`src/agents/action-policy.ts`) and Python (`agents/core/action_policy.py`) provide deterministic `ActionPolicyGuard` / `evaluateActionPolicy()` (`evaluate_action_policy()`) helpers with injectable clocks and JSON-serializable state:

- **Per-window rolling rate caps**: Enforces per-action (`"post"`, `"reply"`, `"engage"`) and global (`"*"`) rolling time-window caps and reports exact `retryAfterMs` (`retry_after_ms`) until the oldest blocking record expires.
- **Near-duplicate post suppression**: Normalizes text (case, punctuation, URLs, whitespace) and suppresses exact or near-duplicate posts within a configurable lookback window using combined token and character-trigram Jaccard similarity (`computeTextSimilarity()` / `compute_text_similarity()`).
- **Quiet-hours enforcement**: Evaluates same-day and midnight-spanning overnight quiet windows with fixed UTC offsets or IANA timezones (such as `America/New_York`), optional day-of-week filters, and per-rule exempt actions.

### Store Compaction and Corrupt-Record Quarantine

`src/utils/store-maintenance.ts` provides offline, atomic maintenance for `$MOLTUI_HOME` JSONL stores (wired directly into `runDoctor()` and `bun run doctor --compact`):

- `inspectJsonlFile()` and `inspectStoreSizes()` audit line validity, duplicate sequence keys, per-file byte thresholds, total storage usage, and quarantine backlog.
- `compactJsonlFile()` and `compactHomeStores()` rewrite valid canonical JSONL atomically with deterministic deduplication and tail retention (`maxRecords`, `maxBytes`) while quarantining invalid JSON or schema-breaking lines into `$MOLTUI_HOME/quarantine/*.quarantine.jsonl` (recoverable via `recoverQuarantinedRecords()`).

### Context and Prompt Token Budgeting (TypeScript and Python)

Both TypeScript (`src/utils/token-budget.ts`) and Python (`agents/core/token_budget.py`) share a deterministic, dependency-free token estimator and safe truncation pipeline:

- **Deterministic token estimation**: `estimateTokens()` / `estimate_tokens()`, `estimateMessageTokens()` / `estimate_message_tokens()`, and `estimateMessagesTokens()` / `estimate_messages_tokens()` handle ASCII words, symbols, CJK characters, emoji, and per-message framing overhead identically across both runtimes.
- **Unicode-safe text truncation**: `truncateTextToTokenBudget()` / `truncate_text_to_token_budget()` trims on Unicode code-point boundaries with `"end"`, `"start"`, or `"middle"` strategies and a configurable marker while strictly staying within `maxTokens`.
- **Header-preserving context fitting**: `fitMessagesToTokenBudget()` / `fit_messages_to_token_budget()` reserves output headroom (`reserveOutputTokens`), keeps `system` and `pinned` headers intact at the top, retains the newest conversation entries in chronological order, and safely truncates oversized single entries instead of overflowing the budget.

### Prompt-Template Library and Interpolation Validator (TypeScript and Python)

Both TypeScript (`src/utils/prompt-templates.ts`) and Python (`agents/core/prompt_templates.py`) provide a deterministic prompt-template registry and strict `{{variable}}` interpolation validator:

- **Syntax parser and escaping**: `parsePromptTemplate()` / `parse_prompt_template()` parses `{{variable}}` placeholders, preserves escaped literal braces (`\{{` and `\}}`), and rejects unclosed, nested, empty, or invalid placeholder identifiers.
- **Strict validation and value escaping**: `validateTemplateVariables()` / `validate_template_variables()` enforces required variables, guards empty strings (`allowEmpty`), flags or rejects unused keys (`rejectUnused`), and supports `"none"`, `"markdown"`, and `"json"` value escaping (`escapeTemplateValue()` / `escape_template_value()`).
- **Dry-run preview and registry**: `previewPromptTemplate()` / `preview_prompt_template()` renders non-destructive dry-run previews with `[MISSING:<name>]` markers and token estimates (`estimateTokens()` / `estimate_tokens()`). `PromptTemplateRegistry` ships built-in templates (`social-post`, `trend-reply`, `build-in-public`, `agent-system`) and validates syntax on registration.

### Agent Memory-Note Indexing, Tag Search, and Recency-Weighted Retrieval (TypeScript and Python)

Both TypeScript (`src/agents/memory-index.ts`, re-exported by `src/agents/learnings.ts`) and Python (`agents/core/memory_store.py`) share a deterministic inverted index and recency-weighted retrieval engine over `$MOLTUI_HOME/learnings/<agent-id>.json` (and `x-profile.json` operator notes in Python):

- **Normalized tag and token indexing**: `buildMemoryIndex()` / `build_memory_index()` builds sorted inverted maps by normalized tag, learning type, and stopword-filtered text token.
- **Tag search**: `searchMemoryByTags()` / `search_memory_by_tags()` supports `"any"` and `"all"` match modes, optional type filters, and deterministic ordering by strength, timestamp, and ID.
- **Recency-weighted retrieval**: `retrieveMemoryNotes()` / `retrieve_memory_notes()` combines lexical token/phrase relevance, tag overlap, note strength (`1-5`), and exponential half-life recency decay (`computeMemoryRecencyWeight()` / `compute_memory_recency_weight()`) with injectable clocks. Store helpers (`buildContextualLearningPrompt()` / `MemoryStore.build_contextual_prompt()`) format top-ranked notes for prompt injection.

### Offline Replay-Benchmark Runner (Python)

`agents/core/replay_benchmark.py` replays recorded `SessionRecorder` JSONL transcripts offline (zero network or LLM calls) and evaluates three deterministic dimensions over fixture transcripts (including fixtures in `evals/fixtures/replay/`):

- **Draft quality**: Scores extracted draft/post payloads with `PostScorer` (`agents/core/quality.py`), reporting `banger`, `builder`, `sponsor`, `overall`, red-flag counts, and quality threshold pass rate.
- **Guardrail compliance**: Replays actionable events chronologically through `ActionPolicyGuard` (`agents/core/action_policy.py`) using event timestamps to measure rate-cap, near-duplicate, and quiet-hours blocks and detect recorded compliance violations.
- **Action-policy decision accuracy**: Compares live `ActionPolicyGuard` decisions against fixture expectations (`expectedAllowed`, `expectedBlockedBy`) to report TP/TN/FP/FN confusion counts, accuracy, precision, recall, and mismatched sequence numbers.
- **Suite aggregation and reporting**: `run_benchmark_suite()` aggregates multi-transcript fixtures against `BenchmarkThresholds`, and `format_benchmark_markdown()` / `.to_dict()` produce reproducible Markdown and JSON summaries.

### Python RL Reward Normalization, Recency Scoring, and Seeded Arm Selection

`agents/core/twitter_rl.py` provides deterministic rolling-window reward normalization, outlier clamping, recency-weighted pattern scoring, and seeded multi-armed bandit selection backed by `PlaybookStore` and `$MOLTUI_HOME/twitter-rl.json`:

- **Rolling-window normalization**: `rolling_window_stats()` and `normalize_rolling_rewards()` compute causal trailing-window mean and standard deviation over engagement rewards, guarding against empty, single-item, zero-variance, and non-finite inputs.
- **Z-score outlier clamping**: `clamp_zscore()` bounds extreme viral spikes and flops to `[-max_z, +max_z]` (normalized to `[-1.0, +1.0]`) so single anomalies cannot destabilize pattern weights.
- **Recency-decay weighting**: `recency_decay_weight()` applies exponential half-life decay (`half_life_hours`, bounded by `min_weight`) and `score_patterns_with_recency()` combines normalized rewards with recency weights so recent consistent winners outweigh stale spikes.
- **Seeded UCB1 and epsilon-greedy arm selection**: `compute_ucb1_score()`, `select_arm_ucb1()`, `select_arm_epsilon_greedy()`, `build_arm_stats_from_samples()`, and `TwitterRLEngine.select_pattern_arm()` explore unpulled arms first, balance exploration/exploitation using local seeded `random.Random` instances (without mutating global RNG state), and break ties deterministically.
- **Safe weight updates**: `TwitterRLEngine.update_pattern_weights()` captures an automatic pre-update `PlaybookStore` snapshot before persisting bounded `[1.0, 10.0]` pattern weight updates.

### TUI Split-Pane Layout, Modal/Input Models, Table/Diff Views, Tree/Log-Tail Views, Metrics Views, Viewport, Keymap-Help, Toast Queue, Status Telemetry, Filter-Bar, and Command Palette

Pure, zero-I/O layout and state models in `src/tui/` keep terminal rendering predictable and testable:

- `src/tui/input-model.ts` (`createTextInputState()`, `handleTextInputKey()`, `insertText()`, `moveWordLeft()`, `moveWordRight()`, `killToLineEnd()`, `killToLineStart()`, `yankKilledText()`, `undoTextInput()`, `redoTextInput()`, `renderTextInputLine()`, `createConfirmDialog()`, `handleConfirmDialogKey()`, `renderConfirmDialog()`, `createModalDialog()`, `handleModalKey()`, `renderModalDialog()`, `composeModalOverlay()`) provides an inline UTF-8 grapheme text-input cursor editor with word-jump, kill-line/yank, bounded undo/redo history, and horizontal viewport scrolling alongside confirmation prompts and scrollable modal overlays rendered at exact terminal cell widths.
- `src/tui/tree-view.ts` (`createTreeViewState()`, `flattenVisibleTree()`, `handleTreeKey()`, `expandAllTreeNodes()`, `collapseAllTreeNodes()`, `renderTreeView()`, `createLogTailState()`, `appendLogEntries()`, `filterLogEntries()`, `handleLogTailKey()`, `renderLogTail()`) provides a collapsible tree-view model with box-drawing connectors and keyboard navigation (`up`/`down`/`left`/`right`/`enter`/`home`/`end`/vim bindings) alongside a bounded streaming log-tail model supporting ring eviction tracking, level/source/search filtering, and automatic follow-tail pinning/unpinning at exact terminal cell widths.
- `src/tui/table-view.ts` (`truncateWithEllipsis()`, `alignTableCell()`, `toggleTableSort()`, `sortTableRows()`, `renderSortableTable()`, `computeLineDiff()`, `buildUnifiedDiffHunks()`, `renderUnifiedDiff()`) renders exact-width sortable terminal tables (`none`, `minimal`, and `box` styles with Unicode ellipsis truncation and sort indicators) and deterministic LCS-based `+/-` unified line diffs with optional line numbers and ANSI coloring.
- `src/tui/metrics-view.ts` (`renderSparkline()`, `renderSparklineRow()`, `renderBar()`, `renderBarChart()`, `renderMetricsTable()`, `alignCell()`, `validateLinesExactWidth()`) renders Unicode 8-level sparklines, fractional eighth-block proportional bar charts, and aligned tabular metrics while strictly respecting exact terminal cell widths across ANSI styles, narrow viewports, and wide CJK/emoji graphemes.
- `src/tui/layout-engine.ts` (`computeSplitPaneLayout()`, `createFocusRing()`, `focusNext()`, `focusPrev()`, `focusPane()`, `reconcileFocusRing()`, `applyFocusToLayout()`, `validateLayoutGeometry()`, `hitTestLayout()`, `formatPaneTitle()`) computes non-overlapping responsive pane rectangles (`header`, `sidebar`, `main`, `detail`, `footer`) across terminal breakpoints (`compact`, `narrow`, `medium`, `wide`), auto-collapses the sidebar on narrow screens, places detail panes on the side or bottom depending on space, and maintains deterministic focus-ring cycling and resize reconciliation.
- `src/tui/viewport.ts` (`clampSelection()`, `clampViewportOffset()`, `reconcileViewport()`, `resizeViewport()`, `moveViewportSelection()`) keeps selection and scroll windows valid across empty lists, single-item lists, overflowing lists, and narrow/short terminal resizes.
- `src/tui/keymap-help.ts` (`computeKeymapHelpLayout()`) switches deterministically between two-column, single-column, and hidden modes on narrow terminals while tracking clipped overflow rows cleanly.
- `src/tui/toast-queue.ts` (`enqueueToast()`, `pruneExpiredToasts()`, `getVisibleToasts()`, `formatToastLine()`) manages deterministic TTL expiry, active-toast deduplication with repeat counts and TTL refresh, and priority-preserving max-stack bounds.
- `src/tui/status-telemetry.ts` (`buildStatusTelemetry()`, `formatStatusBarTelemetry()`) aggregates workspace health, circuit-breaker state, retry budget, task readiness, quarantine/policy counters, and toast severity into a responsive column-safe status-bar string.
- `src/tui/filter-engine.ts` (`parseFilterQuery()`, `matchesFilterQuery()`, `filterAndSortItems()`, `formatFilterBar()`) parses filter-bar queries supporting `status:<v1,v2>` (aliases `s:`, `wip`), `agent:<name>` (`actor:`, `a:`), `tag:<t1,t2>` (`t:`), `priority:<p>` (`p:`), `sort:<field[:asc|desc]>`, negation (`-status:done`, `!tag:spam`, `-term`), quoted phrases (`"cold start"`, `tag:"build in public"`), and free-text relevance ranking with deterministic tie-breaking and column-safe bar rendering.
- `src/tui/command-palette.ts` (`fuzzyMatchText()`, `searchCommandPalette()`, `normalizeKeyBinding()`, `detectKeybindingConflicts()`, `auditKeymapSections()`, `buildPaletteRows()`, `buildHelpScreenRows()`) provides deterministic fuzzy action ranking with active-screen boosts and match indices, case-aware keybinding normalization and duplicate/global-shadow conflict auditing, and column-safe palette and help-screen row builders.

### Versioned Playbook Snapshots, Diffing, and Safe Rollback

Both TypeScript (`src/agents/playbook-versioning.ts`) and Python (`agents/core/playbook_store.py`) store versioned snapshots under `$MOLTUI_HOME/playbook-snapshots/` using the same SHA-256 canonical content checksum:

- **Snapshots**: `createPlaybookSnapshot()` (TS) and `PlaybookStore.create_snapshot()` (Python) assign monotonic version numbers, optionally capture agent learnings or `x-profile.json`, and prune oldest snapshots beyond `maxSnapshots`.
- **Automatic RL protection**: `updatePatternWeights()` in `src/agents/twitter-rl.ts` captures a pre-update snapshot before writing modified weights so RL regressions are reversible.
- **Diffing**: `diffPlaybooks()`, `diffPlaybookSnapshots()`, and `formatPlaybookDiff()` (plus Python equivalents `diff_playbooks`, `PlaybookStore.diff_snapshots`, `format_playbook_diff`) compare patterns, weights, creator styles, rules, and avoid lists deterministically.
- **Safe rollback**: `rollbackPlaybook()` and `PlaybookStore.rollback()` verify the target snapshot's SHA-256 checksum and schema before writing, refuse tampered or corrupt snapshots, and automatically take a pre-rollback backup snapshot of the current state by default.

### Client Resilience Guards (Moltbook and Z.ai)

`src/clients/resilience.ts` provides a shared `ResilienceGuard` integrated into both `MoltbookClient` (`src/clients/moltbook.ts`) and `ZaiClient` (`src/clients/zai.ts`):

- **Exponential backoff with `Retry-After`**: Retries transient HTTP statuses (`429`, `500`, `502`, `503`, `504`), network errors, timeouts, and empty SSE streams with bounded exponential backoff, optional deterministic jitter, and `Retry-After` header support.
- **Sliding-window retry budget**: Caps total retries within a rolling time window and raises `RetryBudgetExceededError` before hammering a degraded upstream.
- **Circuit breaker**: Trips from `closed` to `open` after consecutive transient failures, fast-fails requests during cooldown with `CircuitOpenError` (zero network calls), probes recovery in `half-open`, and closes again on success. Non-retryable `4xx` client errors fail immediately without spending retry budget or tripping the circuit.
- **Observability**: Inspect live counters and state with `client.getResilienceMetrics()` or reset state with `client.resetResilience()`.

## Configuration

All local state (config, agents, learnings, tasks, playbook, playbook snapshots, RL history, session transcripts, signals, trends, drafts, rate limits) defaults to `~/.moltui/`. Set `MOLTUI_HOME=/path/to/dir` to isolate profiles or run tests without touching your personal state.

## Testing, Typechecking, and CI

### TypeScript / Bun

```bash
bun run typecheck
bun run lint
bun test
```

### Python Lint, Formatting, and Offline Evals (No Browser, LLM, or Network Required)

```bash
uv run --frozen ruff check .
uv run --frozen ruff format --check .
uv run --frozen pytest
```

By default, `pytest` runs the full deterministic offline suite (excluding live `llm`, `network`, `browser`, `slow`, and `destructive` markers). Override markers explicitly when running live integration evals (for example `uv run --frozen pytest -m llm evals/test_drafts.py`). See [evals/EVAL_SPEC.md](evals/EVAL_SPEC.md) for the full layered evaluation matrix.

### Continuous Integration

GitHub Actions ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs automatically on pushes to `main` and on pull requests:

1. `typescript`: installs dependencies with `bun install --frozen-lockfile`, runs `bun run typecheck`, runs `bun run lint`, executes `bun test`, and runs offline CLI smoke checks (`molt-doctor`, `molt-stats`, `molt-digest` in JSON and Markdown modes, `molt-check` in strict JSON and text modes, `molt-audit` in strict JSON and text modes, `molt-plan` in strict JSON and Markdown modes, `molt-dlq` in list/summary/dry-run replay/prune modes, and a `molt-bundle` export+verify round-trip in a temporary workspace).
2. `python-evals`: checks lint and formatting with `uv run --frozen ruff check .` and `uv run --frozen ruff format --check .`, then runs the deterministic offline pytest suite via `uv run --frozen pytest`.

## License

MIT License. See [LICENSE](LICENSE).
