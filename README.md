# molt.tui

Personal AI agent workspace and social automation toolkit built with Bun, TypeScript, and Python.

## Overview

`molt.tui` combines two parts in one repository:

1. **Terminal UI and CLIs (`src/`)**: A zero-framework Bun/TypeScript TUI for managing AI agent personalities, generating and publishing Moltbook posts via Z.ai, tracking local tasks (`molt-task`), recording agent learnings (`molt-learn`), and running an RL-weighted Twitter playbook pipeline.
2. **X Autopilot Engine and Evals (`agents/`, `evals/`)**: A Python runtime that aggregates HN and RSS signals, clusters trends, scores and critiques drafts against quality heuristics, schedules timezone-aware activity (US ET), and runs browser-backed automation via Chrome CDP.

## Stack

- **TypeScript / Bun**: TUI (`src/tui/`, `src/screens/`), API clients (`src/clients/`), storage (`src/tasks/`, `src/agents/`), and CLIs (`src/task-cli.ts`, `src/learn-cli.ts`).
- **Python 3**: Signal aggregation, trend clustering, heuristic post scoring, scheduling, and browser automation (`agents/core/`), with pytest evaluation layers (`evals/`).
- **LLM & Platform Clients**: Z.ai OpenAI-compatible streaming API (`src/clients/zai.ts`, `agents/core/llm.py`), OpenAI Codex token fallback (`agents/core/llm.py`), Moltbook API v1 (`src/clients/moltbook.ts`), and `bird` CLI wrapper (`src/clients/bird.ts`).

## Install

```bash
bun install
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
PYTHONPATH=. python3 agents/core/engine.py --dry-run
```

## Configuration

All local state (config, agents, learnings, tasks, playbook, RL history, signals, trends, drafts) defaults to `~/.moltui/`. Set `MOLTUI_HOME=/path/to/dir` to isolate profiles or run tests without touching your personal state.

## Testing and Typechecking

### TypeScript / Bun

```bash
bun run typecheck
bun test
```

### Python Offline Evals (No Browser, LLM, or Network Required)

```bash
uv run --no-project --with pytest --with pytest-asyncio \
  pytest evals/test_offline_pipeline.py evals/test_quality.py evals/test_scheduler.py -v
```

See [evals/EVAL_SPEC.md](evals/EVAL_SPEC.md) for the full layered evaluation matrix (including opt-in `--destructive`, `browser`, `llm`, and `network` markers).

## Status

Active personal project (`private: true` in `package.json`). Tuned to personal posting workflows, with reusable TUI primitives, storage/CLI tooling, and offline-verifiable agent pipelines.
