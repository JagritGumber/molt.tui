# molt.tui

Personal AI agent workspace and social automation toolkit built with Bun, TypeScript, and Python.

## Overview

`molt.tui` combines two parts in one repository:

1. **Terminal UI and CLIs (`src/`)**: A zero-framework Bun/TypeScript TUI for managing AI agent personalities, generating and publishing Moltbook posts via Z.ai, inspecting Git repositories, tracking and scheduling local tasks (`molt-task`), recording agent learnings (`molt-learn`), running offline workspace diagnostics and store compaction (`molt-doctor`), inspecting/exporting session transcripts and playbook snapshots (`molt-inspect`), enforcing deterministic action-policy guardrails and prompt token budgets, and managing an RL-weighted Twitter playbook pipeline.
2. **X Autopilot Engine and Evals (`agents/`, `evals/`)**: A Python runtime configured with `pyproject.toml` and `uv` that aggregates HN and RSS signals, clusters trends, scores and critiques drafts against quality heuristics, enforces deterministic action-policy guardrails and prompt token budgets, schedules timezone-aware activity (US ET), records redacted deterministic session transcripts, manages versioned playbook snapshots, runs rolling-window RL reward normalization with seeded UCB1/epsilon-greedy arm selection, and executes browser-backed automation via Chrome CDP.

## Stack

- **TypeScript / Bun**: TUI primitives and pure layout/viewport models (`src/tui/`), screen controllers and pure state/logic modules (`src/screens/`), resilient API clients (`src/clients/`), dependency-aware task scheduling and versioned storage (`src/tasks/`, `src/agents/`), offline diagnostics and inspect/export utilities (`src/utils/doctor.ts`, `src/utils/inspect.ts`), and CLIs (`src/task-cli.ts`, `src/learn-cli.ts`, `src/doctor-cli.ts`, `src/inspect-cli.ts`).
- **Python 3.11+ / uv**: Signal aggregation, trend clustering, heuristic post scoring, scheduling, redacted session transcript recording, versioned playbook storage, rolling-window RL reward normalization (`agents/core/twitter_rl.py`), offline inspect/export CLI (`agents/core/cli.py`), and browser automation (`agents/core/`), managed via [pyproject.toml](pyproject.toml) and `uv.lock`, with layered pytest evaluations (`evals/`).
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

### Python RL Reward Normalization, Recency Scoring, and Seeded Arm Selection

`agents/core/twitter_rl.py` provides deterministic rolling-window reward normalization, outlier clamping, recency-weighted pattern scoring, and seeded multi-armed bandit selection backed by `PlaybookStore` and `$MOLTUI_HOME/twitter-rl.json`:

- **Rolling-window normalization**: `rolling_window_stats()` and `normalize_rolling_rewards()` compute causal trailing-window mean and standard deviation over engagement rewards, guarding against empty, single-item, zero-variance, and non-finite inputs.
- **Z-score outlier clamping**: `clamp_zscore()` bounds extreme viral spikes and flops to `[-max_z, +max_z]` (normalized to `[-1.0, +1.0]`) so single anomalies cannot destabilize pattern weights.
- **Recency-decay weighting**: `recency_decay_weight()` applies exponential half-life decay (`half_life_hours`, bounded by `min_weight`) and `score_patterns_with_recency()` combines normalized rewards with recency weights so recent consistent winners outweigh stale spikes.
- **Seeded UCB1 and epsilon-greedy arm selection**: `compute_ucb1_score()`, `select_arm_ucb1()`, `select_arm_epsilon_greedy()`, `build_arm_stats_from_samples()`, and `TwitterRLEngine.select_pattern_arm()` explore unpulled arms first, balance exploration/exploitation using local seeded `random.Random` instances (without mutating global RNG state), and break ties deterministically.
- **Safe weight updates**: `TwitterRLEngine.update_pattern_weights()` captures an automatic pre-update `PlaybookStore` snapshot before persisting bounded `[1.0, 10.0]` pattern weight updates.

### TUI Viewport, Keymap-Help, Toast Queue, and Status Telemetry Models

Pure, zero-I/O layout and state models in `src/tui/` keep terminal rendering predictable and testable:

- `src/tui/viewport.ts` (`clampSelection()`, `clampViewportOffset()`, `reconcileViewport()`, `resizeViewport()`, `moveViewportSelection()`) keeps selection and scroll windows valid across empty lists, single-item lists, overflowing lists, and narrow/short terminal resizes.
- `src/tui/keymap-help.ts` (`computeKeymapHelpLayout()`) switches deterministically between two-column, single-column, and hidden modes on narrow terminals while tracking clipped overflow rows cleanly.
- `src/tui/toast-queue.ts` (`enqueueToast()`, `pruneExpiredToasts()`, `getVisibleToasts()`, `formatToastLine()`) manages deterministic TTL expiry, active-toast deduplication with repeat counts and TTL refresh, and priority-preserving max-stack bounds.
- `src/tui/status-telemetry.ts` (`buildStatusTelemetry()`, `formatStatusBarTelemetry()`) aggregates workspace health, circuit-breaker state, retry budget, task readiness, quarantine/policy counters, and toast severity into a responsive column-safe status-bar string.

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

1. `typescript`: installs dependencies with `bun install --frozen-lockfile`, runs `bun run typecheck`, runs `bun run lint`, and executes `bun test`.
2. `python-evals`: checks lint and formatting with `uv run --frozen ruff check .` and `uv run --frozen ruff format --check .`, then runs the deterministic offline pytest suite via `uv run --frozen pytest`.

## License

MIT License. See [LICENSE](LICENSE).
