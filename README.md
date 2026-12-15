# molt.tui

Personal AI agent workspace and social automation toolkit built with Bun, TypeScript, and Python.

## Overview

`molt.tui` combines two parts in one repository:

1. **Terminal UI and CLIs (`src/`)**: A zero-framework Bun/TypeScript TUI for managing AI agent personalities, generating and publishing Moltbook posts via Z.ai, inspecting Git repositories, tracking local tasks (`molt-task`), recording agent learnings (`molt-learn`), and running an RL-weighted Twitter playbook pipeline.
2. **X Autopilot Engine and Evals (`agents/`, `evals/`)**: A Python runtime configured with `pyproject.toml` and `uv` that aggregates HN and RSS signals, clusters trends, scores and critiques drafts against quality heuristics, schedules timezone-aware activity (US ET), and runs browser-backed automation via Chrome CDP.

## Stack

- **TypeScript / Bun**: TUI primitives (`src/tui/`), screen controllers and pure state/logic modules (`src/screens/`), API clients (`src/clients/`), storage (`src/tasks/`, `src/agents/`), and CLIs (`src/task-cli.ts`, `src/learn-cli.ts`).
- **Python 3.11+ / uv**: Signal aggregation, trend clustering, heuristic post scoring, scheduling, and browser automation (`agents/core/`), managed via [pyproject.toml](pyproject.toml) and `uv.lock`, with layered pytest evaluations (`evals/`).
- **LLM & Platform Clients**: Z.ai OpenAI-compatible streaming API (`src/clients/zai.ts`, `agents/core/llm.py`), OpenAI Codex token fallback (`agents/core/llm.py`), Moltbook API v1 (`src/clients/moltbook.ts`), and `bird` CLI wrapper (`src/clients/bird.ts`).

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

### Python Autopilot (Dry Run)

```bash
uv run python agents/core/engine.py --dry-run
```

## Configuration

All local state (config, agents, learnings, tasks, playbook, RL history, signals, trends, drafts, rate limits) defaults to `~/.moltui/`. Set `MOLTUI_HOME=/path/to/dir` to isolate profiles or run tests without touching your personal state.

## Testing, Typechecking, and CI

### TypeScript / Bun

```bash
bun run typecheck
bun test
```

### Python Offline Evals (No Browser, LLM, or Network Required)

```bash
uv run --frozen pytest evals/test_offline_pipeline.py evals/test_quality.py evals/test_scheduler.py -v
```

See [evals/EVAL_SPEC.md](evals/EVAL_SPEC.md) for the full layered evaluation matrix (including opt-in `--destructive`, `browser`, `llm`, and `network` markers).

### Continuous Integration

GitHub Actions ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs automatically on pushes to `main` and on pull requests:

1. `typescript`: installs dependencies with `bun install --frozen-lockfile`, runs `bun run typecheck`, and executes `bun test`.
2. `python-evals`: runs the deterministic offline pytest suite via `uv run --frozen pytest`.

## License

MIT License. See [LICENSE](LICENSE).
