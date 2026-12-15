"""
CLI for operator interaction with the X agent.

Usage:
  # Tell the agent something (direction, correction, preference)
  python -m agents.core.cli note "posts should be more controversial"
  python -m agents.core.cli note "never mention competitor X by name"
  python -m agents.core.cli note "focus on Rust content this week"

  # See what the agent suggests you do manually
  python -m agents.core.cli suggestions

  # See current profile
  python -m agents.core.cli profile

  # See post history
  python -m agents.core.cli history

  # Inspect or export session transcripts and playbook snapshots offline
  python -m agents.core.cli inspect sessions [--session ID] [--agent NAME] [--status STATUS] [--limit N] [--json] [--home DIR]
  python -m agents.core.cli inspect snapshots [--agent ID] [--status valid|invalid|all] [--limit N] [--json] [--home DIR]
  python -m agents.core.cli export sessions [--session ID] [--agent NAME] [--status STATUS] [--limit N] [--format jsonl|markdown|json] [--out PATH] [--home DIR]
  python -m agents.core.cli export snapshots [--agent ID] [--status valid|invalid|all] [--limit N] [--format json|markdown] [--out PATH] [--home DIR]
"""

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Optional
from zoneinfo import ZoneInfo

from agents.core.config import (
    DRAFTS_FILE,
    HOME,
    POST_HISTORY,
    load_json,
)
from agents.core.playbook_store import verify_playbook_snapshot
from agents.core.profile import (
    PROFILE_FILE,
    add_operator_note,
    get_pending_suggestions,
    load_profile,
)
from agents.core.session_recorder import (
    VALID_EVENT_KINDS,
    _atomic_write_text,
    export_session_jsonl,
    export_session_markdown,
    is_valid_session_id,
    parse_session_jsonl,
    redact_session_event,
)

ET = ZoneInfo("America/New_York")


def cmd_note(text: str):
    add_operator_note(text)
    print("Saved. The agent will use this in future drafts.")
    print(f"  > {text}")


def cmd_suggestions():
    pending = get_pending_suggestions()
    if not pending:
        print("No pending suggestions.")
        return
    print(f"{len(pending)} pending suggestions:\n")
    for i, s in enumerate(pending, 1):
        ts = datetime.fromtimestamp(s["created_at"], ET).strftime("%b %d %H:%M")
        print(f"  {i}. [{s['category']}] {s['suggestion']}")
        print(f"     ({ts})")


def cmd_profile():
    profile = load_profile()
    print(json.dumps(profile, indent=2))
    print(f"\nEdit directly: {PROFILE_FILE}")


def cmd_history():
    history = load_json(POST_HISTORY, [])
    if not history:
        print("No post history.")
        return
    print(f"{len(history)} posts:\n")
    for h in history[-10:]:
        ts = datetime.fromtimestamp(h.get("posted_at", 0), ET).strftime("%b %d %H:%M ET")
        text = h.get("text", "")[:80]
        print(f"  [{ts}] {text}")


def cmd_queue():
    queue = load_json(DRAFTS_FILE, [])
    queued = [d for d in queue if d.get("status") == "queued"]
    print(f"{len(queued)} queued drafts:\n")
    for d in queued[:10]:
        print(f"  - {d['text'][:80]}")
        print(
            f"    trend={d.get('trend_key', '?')} quality={d.get('quality', {}).get('overall', '?')}"
        )


def _resolve_cli_home(home: Optional[str]) -> Path:
    return Path(home) if home else HOME


def _event_matches_status(event: dict[str, Any], status: str) -> bool:
    if status in ("all", "corrupt"):
        return True
    if status in ("ok", "success"):
        return event.get("kind") != "error"
    if status in ("error", "failed"):
        return event.get("kind") == "error"
    return event.get("kind") == status


def inspect_sessions_offline(
    *,
    home_dir: Optional[Path] = None,
    session_id: Optional[str] = None,
    agent: Optional[str] = None,
    status: str = "all",
    limit: Optional[int] = None,
    redact: bool = True,
) -> dict[str, Any]:
    root = Path(home_dir) if home_dir is not None else HOME
    sessions_dir = root / "sessions"
    norm_status = status.strip().lower() if status else "all"
    valid_statuses = {"all", "ok", "success", "error", "failed", "corrupt", *VALID_EVENT_KINDS}
    if norm_status not in valid_statuses:
        raise ValueError(f"Invalid session status filter: {status}")
    if limit is not None and (isinstance(limit, bool) or not isinstance(limit, int) or limit < 1):
        raise ValueError(f"Invalid limit: {limit}. Must be a positive integer.")
    if session_id is not None and not is_valid_session_id(session_id.strip()):
        raise ValueError(f"Invalid session ID: {session_id}")

    if not sessions_dir.exists():
        return {
            "homeDir": str(root),
            "totalSessions": 0,
            "matchedSessions": 0,
            "returnedSessions": 0,
            "sessions": [],
        }

    all_files = sorted(p for p in sessions_dir.iterdir() if p.is_file() and p.suffix == ".jsonl")
    req_id = session_id.strip() if session_id else None
    target_files = [p for p in all_files if p.stem == req_id] if req_id else all_files
    agent_filter = agent.strip().lower() if agent else ""

    matched: list[dict[str, Any]] = []
    for path in target_files:
        sid = path.stem
        if not is_valid_session_id(sid):
            continue
        parsed = parse_session_jsonl(path.read_text(encoding="utf-8"))
        raw_events = parsed["events"]
        skipped = parsed["skipped_lines"]
        safe_events = [redact_session_event(ev) for ev in raw_events] if redact else raw_events

        if skipped > 0:
            sess_status = "corrupt"
        elif not safe_events:
            sess_status = "empty"
        elif any(ev.get("kind") == "error" for ev in safe_events):
            sess_status = "error"
        else:
            sess_status = "ok"

        if norm_status == "corrupt" and skipped == 0:
            continue

        filtered_events = [
            ev
            for ev in safe_events
            if (not agent_filter or str(ev.get("actor", "")).lower() == agent_filter)
            and _event_matches_status(ev, norm_status)
        ]

        if agent_filter and not filtered_events:
            continue
        if norm_status not in ("all", "corrupt") and not filtered_events:
            continue

        limited_events = (
            filtered_events[:limit] if (limit is not None and req_id) else filtered_events
        )
        matched.append(
            {
                "sessionId": sid,
                "filePath": str(path),
                "totalEvents": len(safe_events),
                "matchedEvents": len(filtered_events),
                "skippedLines": skipped,
                "errorCount": sum(1 for ev in safe_events if ev.get("kind") == "error"),
                "status": sess_status,
                "actors": sorted({str(ev.get("actor", "")) for ev in filtered_events}),
                "events": limited_events,
            }
        )

    returned = matched[:limit] if (limit is not None and not req_id) else matched
    return {
        "homeDir": str(root),
        "totalSessions": len(all_files),
        "matchedSessions": len(matched),
        "returnedSessions": len(returned),
        "sessions": returned,
    }


def inspect_snapshots_offline(
    *,
    home_dir: Optional[Path] = None,
    agent: Optional[str] = None,
    status: str = "all",
    limit: Optional[int] = None,
) -> dict[str, Any]:
    root = Path(home_dir) if home_dir is not None else HOME
    snap_dir = root / "playbook-snapshots"
    raw_status = status.strip().lower() if status else "all"
    if raw_status not in ("all", "valid", "invalid", "corrupt"):
        raise ValueError(f"Invalid snapshot status filter: {status}")
    norm_status = "invalid" if raw_status == "corrupt" else raw_status
    if limit is not None and (isinstance(limit, bool) or not isinstance(limit, int) or limit < 1):
        raise ValueError(f"Invalid limit: {limit}. Must be a positive integer.")

    if not snap_dir.exists():
        return {
            "homeDir": str(root),
            "totalSnapshots": 0,
            "matchedSnapshots": 0,
            "returnedSnapshots": 0,
            "snapshots": [],
        }

    files = sorted(p for p in snap_dir.iterdir() if p.is_file() and p.suffix == ".json")
    inspected: list[dict[str, Any]] = []
    for path in files:
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            inspected.append(
                {
                    "fileName": path.name,
                    "filePath": str(path),
                    "status": "invalid",
                    "error": f"Invalid JSON: {exc}",
                    "agents": [],
                }
            )
            continue

        ok, err = verify_playbook_snapshot(parsed)
        raw_obj = parsed if isinstance(parsed, dict) else {}
        learnings = raw_obj.get("learnings")
        agents = sorted(learnings.keys()) if isinstance(learnings, dict) else []

        if not ok:
            entry: dict[str, Any] = {
                "fileName": path.name,
                "filePath": str(path),
                "status": "invalid",
                "error": err or "Snapshot integrity check failed",
                "agents": agents,
            }
            if isinstance(raw_obj.get("version"), int) and not isinstance(
                raw_obj.get("version"), bool
            ):
                entry["version"] = raw_obj["version"]
            if isinstance(raw_obj.get("id"), str):
                entry["id"] = raw_obj["id"]
            inspected.append(entry)
            continue

        inspected.append(
            {
                "fileName": path.name,
                "filePath": str(path),
                "status": "valid",
                "version": raw_obj["version"],
                "id": raw_obj["id"],
                "createdAt": raw_obj.get("createdAt", ""),
                "reason": raw_obj.get("reason", "manual"),
                "checksum": raw_obj["checksum"],
                "patternCount": len(raw_obj["playbook"]["patterns"]),
                "agents": agents,
                "snapshot": raw_obj,
            }
        )

    inspected.sort(key=lambda item: (item.get("version", sys.maxsize), item["fileName"]))
    agent_filter = agent.strip().lower() if agent else ""
    filtered = [
        item
        for item in inspected
        if (norm_status == "all" or item["status"] == norm_status)
        and (not agent_filter or any(a.lower() == agent_filter for a in item["agents"]))
    ]
    returned = filtered[:limit] if limit is not None else filtered
    return {
        "homeDir": str(root),
        "totalSnapshots": len(files),
        "matchedSnapshots": len(filtered),
        "returnedSnapshots": len(returned),
        "snapshots": returned,
    }


def _cmd_inspect_or_export(mode: str, argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog=f"agents.core.cli {mode}")
    parser.add_argument("target", choices=["sessions", "snapshots"])
    parser.add_argument("--session", dest="session_id", default=None)
    parser.add_argument("--agent", default=None)
    parser.add_argument("--status", default="all")
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--format", dest="fmt", default=None)
    parser.add_argument("--out", default=None)
    parser.add_argument("--home", default=None)
    parser.add_argument("--json", dest="as_json", action="store_true")
    parser.add_argument("--no-redact", dest="no_redact", action="store_true")
    ns = parser.parse_args(argv)

    home = _resolve_cli_home(ns.home)
    redact = not ns.no_redact

    if ns.target == "sessions":
        result = inspect_sessions_offline(
            home_dir=home,
            session_id=ns.session_id,
            agent=ns.agent,
            status=ns.status,
            limit=ns.limit,
            redact=redact,
        )
        if mode == "inspect":
            if ns.as_json:
                print(json.dumps(result, indent=2, ensure_ascii=False))
            else:
                if not result["sessions"]:
                    print(f"No matching sessions found under {result['homeDir']}.")
                else:
                    print(
                        f"Sessions ({result['returnedSessions']}/{result['matchedSessions']} matched, "
                        f"{result['totalSessions']} total):"
                    )
                    for s in result["sessions"]:
                        actors = ",".join(s["actors"]) if s["actors"] else "none"
                        print(
                            f"  [{s['status'].upper()}] {s['sessionId']} "
                            f"events={len(s['events'])}/{s['totalEvents']} errors={s['errorCount']} "
                            f"actors=[{actors}]"
                        )
            return 0

        fmt = (ns.fmt or "jsonl").lower()
        if fmt not in ("jsonl", "markdown", "json"):
            print(f"Invalid format for sessions export: {fmt}", file=sys.stderr)
            return 1
        events = [ev for s in result["sessions"] for ev in s["events"]]
        if fmt == "jsonl":
            content = export_session_jsonl(events, redact=redact)
        elif fmt == "markdown":
            content = export_session_markdown(events, redact=redact)
        else:
            content = json.dumps(result, indent=2, ensure_ascii=False) + "\n"
        if ns.out:
            _atomic_write_text(Path(ns.out), content)
            print(f"Exported {result['returnedSessions']} session(s) ({fmt}) to {ns.out}")
        else:
            sys.stdout.write(content)
        return 0

    result = inspect_snapshots_offline(
        home_dir=home,
        agent=ns.agent,
        status=ns.status,
        limit=ns.limit,
    )
    if mode == "inspect":
        if ns.as_json:
            print(json.dumps(result, indent=2, ensure_ascii=False))
        else:
            if not result["snapshots"]:
                print(f"No matching playbook snapshots found under {result['homeDir']}.")
            else:
                print(
                    f"Playbook Snapshots ({result['returnedSnapshots']}/{result['matchedSnapshots']} matched, "
                    f"{result['totalSnapshots']} total):"
                )
                for snap in result["snapshots"]:
                    if snap["status"] == "valid":
                        print(
                            f"  [VALID] v{snap['version']} {snap['id']} "
                            f"reason={snap['reason']} patterns={snap['patternCount']}"
                        )
                    else:
                        print(f"  [INVALID] {snap['fileName']} error={snap['error']}")
        return 0

    fmt = (ns.fmt or "json").lower()
    if fmt not in ("json", "markdown"):
        print(f"Invalid format for snapshots export: {fmt}", file=sys.stderr)
        return 1
    if fmt == "json":
        content = json.dumps(result, indent=2, ensure_ascii=False) + "\n"
    else:
        lines = [
            "# Playbook Snapshots Export",
            "",
            f"- Home: `{result['homeDir']}`",
            f"- Snapshots: {result['returnedSnapshots']} returned ({result['matchedSnapshots']} matched)",
            "",
            "| Version | ID | Status | Reason | Patterns |",
            "| --- | --- | --- | --- | --- |",
        ]
        for snap in result["snapshots"]:
            ver = f"v{snap['version']}" if "version" in snap else "-"
            sid = snap.get("id", snap["fileName"])
            reason = str(snap.get("reason", snap.get("error", "-"))).replace("|", "\\|")
            pats = str(snap.get("patternCount", "-"))
            lines.append(f"| {ver} | `{sid}` | `{snap['status']}` | {reason} | {pats} |")
        lines.append("")
        content = "\n".join(lines)
    if ns.out:
        _atomic_write_text(Path(ns.out), content)
        print(f"Exported {result['returnedSnapshots']} snapshot(s) ({fmt}) to {ns.out}")
    else:
        sys.stdout.write(content)
    return 0


def main(argv: Optional[list[str]] = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if not args:
        print(__doc__)
        return 0

    cmd = args[0]
    if cmd == "note" and len(args) >= 2:
        cmd_note(" ".join(args[1:]))
    elif cmd == "suggestions":
        cmd_suggestions()
    elif cmd == "profile":
        cmd_profile()
    elif cmd == "history":
        cmd_history()
    elif cmd == "queue":
        cmd_queue()
    elif cmd in ("inspect", "export"):
        try:
            return _cmd_inspect_or_export(cmd, args[1:])
        except ValueError as exc:
            print(str(exc), file=sys.stderr)
            return 1
    else:
        print(__doc__)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
