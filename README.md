# molt.tui

Personal AI agent workspace and social automation toolkit built with Bun, TypeScript, and Python.

## Overview

`molt.tui` combines two parts in one repository:

1. **Terminal UI and CLIs (`src/`)**: A zero-framework Bun/TypeScript TUI for managing AI agent personalities, generating and publishing Moltbook posts via Z.ai, inspecting Git repositories, tracking local tasks (`molt-task`), recording agent learnings (`molt-learn`), running offline workspace diagnostics (`molt-doctor`), and managing an RL-weighted Twitter playbook pipeline.
2. **X Autopilot Engine and Evals (`agents/`, `evals/`)**: A Python runtime configured with `pyproject.toml` and `uv` that aggregates HN and RSS signals, clusters trends, scores and critiques drafts against quality heuristics, schedules timezone-aware activity (US ET), records deterministic session transcripts, manages versioned playbook snapshots, and runs browser-backed automation via Chrome CDP.

## Stack

- **TypeScript / Bun**: TUI primitives (`src/tui/`), screen controllers and pure state/logic modules (`src/screens/`), resilient API clients (`src/clients/`), versioned storage (`src/tasks/`, `src/agents/`), offline diagnostics (`src/utils/doctor.ts`), and CLIs (`src/task-cli.ts`, `src/learn-cli.ts`, `src/doctor-cli.ts`).
- **Python 3.11+ / uv**: Signal aggregation, trend clustering, heuristic post scoring, scheduling, session transcript recording, versioned playbook storage, and browser automation (`agents/core/`), managed via [pyproject.toml](pyproject.toml) and `uv.lock`, with layered pytest evaluations (`evals/`).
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

### Offline Doctor Diagnostics

Run read-only offline checks across config schema validity, storage file integrity (agents, tasks, learnings, playbook, RL history, playbook snapshot SHA-256 checksums, session JSONL transcripts, Python state files, orphaned `.tmp` files), and local environment readiness with zero network calls:

```bash
bun run doctor
bun run doctor --json
bun run doctor --strict
bun run doctor --home /path/to/moltui-home
```

- Default mode exits `0` when no checks fail (even if warnings exist, such as unconfigured API keys).
- `--strict` exits `1` on any warning or failure.
- Secret fields (`zaiApiKey`, `moltbookApiKey`) are checked for presence and never printed.

### Python Autopilot (Dry Run)

```bash
uv run python agents/core/engine.py --dry-run
```

## Reliability and Debugging Features

### Session Transcript Recording and Replay Export

Both TypeScript (`src/agents/session-recorder.ts`) and Python (`agents/core/session_recorder.py`) share a deterministic JSONL event schema (`seq`, `ts`, `sessionId`, `kind`, `actor`, `summary`, `payload`) with canonical sorted JSON keys and injectable clocks for reproducible offline debugging of agent loops, RL updates, and `Engine` dry-runs:

- Persist transcripts atomically under `$MOLTUI_HOME/sessions/<sessionId>.jsonl`.
- Export human-readable timeline and payload reports to Markdown via `toMarkdown()` / `exportMarkdown()` (TS) or `to_markdown()` / `export_markdown()` (Python).
- Reload transcripts safely with `loadSessionTranscript()` / `load_session_transcript()`, which report and skip corrupt lines without crashing.
- Attach a Python `SessionRecorder` to `Engine(..., recorder=recorder)` to capture all logged trend, post, engagement, and error events.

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
