"""Deterministic offline tests for Python CLI inspect and export subcommands."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

from agents.core.cli import inspect_sessions_offline, inspect_snapshots_offline, main
from agents.core.playbook_store import PlaybookStore
from agents.core.session_recorder import SessionRecorder


def _clock(start_ms: float = 1_735_689_600_000.0):
    state = {"now": start_ms}

    def _tick() -> float:
        val = state["now"]
        state["now"] += 1_000.0
        return val

    return _tick


def _seed(root: Path) -> None:
    s1 = SessionRecorder(session_id="py-alpha", clock=_clock(), base_dir=root)
    s1.record("agent_action", "engine", "Drafted post", {"chars": 80})
    s1.record("note", "roboki", "Reviewed draft", {})
    s1.save_jsonl()

    s2 = SessionRecorder(session_id="py-beta", clock=_clock(), base_dir=root, redact=False)
    s2.record(
        "error",
        "engine",
        "Auth failed Bearer sk-live-secret999888777666",
        {"cookie": "auth_token=raw_cookie_py_99"},
    )
    s2.save_jsonl()

    store = PlaybookStore(state_dir=root, clock=lambda: datetime(2026, 6, 10, tzinfo=timezone.utc))
    store.load_playbook()
    snap1 = store.create_snapshot(reason="snap-one")
    snap2 = store.create_snapshot(reason="snap-two")

    # Attach learnings agent metadata to snap1 while keeping valid checksum, and tamper snap2
    snap1_path = next(store.snapshots_dir.glob(f"*{snap1['id']}*.json"))
    snap1_data = json.loads(snap1_path.read_text(encoding="utf-8"))
    snap1_data["learnings"] = {"roboki": []}
    snap1_path.write_text(json.dumps(snap1_data, indent=2), encoding="utf-8")

    snap2_path = next(store.snapshots_dir.glob(f"*{snap2['id']}*.json"))
    snap2_data = json.loads(snap2_path.read_text(encoding="utf-8"))
    snap2_data["playbook"]["patterns"][0]["avgEngagement"] = 9999
    snap2_path.write_text(json.dumps(snap2_data, indent=2), encoding="utf-8")


class TestPythonCliInspectExport:
    def test_inspect_sessions_and_snapshots_filtering(self, tmp_path: Path):
        _seed(tmp_path)

        by_agent = inspect_sessions_offline(home_dir=tmp_path, agent="roboki")
        assert by_agent["returnedSessions"] == 1
        assert by_agent["sessions"][0]["sessionId"] == "py-alpha"

        by_err = inspect_sessions_offline(home_dir=tmp_path, status="error")
        assert [s["sessionId"] for s in by_err["sessions"]] == ["py-beta"]
        ev = by_err["sessions"][0]["events"][0]
        assert "sk-live-secret999888777666" not in ev["summary"]
        assert ev["payload"]["cookie"] == "[REDACTED]"

        limited = inspect_sessions_offline(home_dir=tmp_path, limit=1)
        assert limited["totalSessions"] == 2
        assert limited["returnedSessions"] == 1

        valid_snaps = inspect_snapshots_offline(home_dir=tmp_path, status="valid", agent="roboki")
        assert valid_snaps["returnedSnapshots"] == 1
        assert valid_snaps["snapshots"][0]["reason"] == "snap-one"

        invalid_snaps = inspect_snapshots_offline(home_dir=tmp_path, status="invalid")
        assert invalid_snaps["returnedSnapshots"] == 1
        assert "checksum mismatch" in invalid_snaps["snapshots"][0]["error"]

    def test_cli_main_inspect_and_export_subcommands(self, tmp_path: Path, capsys):
        _seed(tmp_path)

        rc = main(
            [
                "inspect",
                "sessions",
                "--agent",
                "engine",
                "--status",
                "error",
                "--json",
                "--home",
                str(tmp_path),
            ]
        )
        assert rc == 0
        out = capsys.readouterr().out
        parsed = json.loads(out)
        assert parsed["returnedSessions"] == 1
        assert "sk-live-secret999888777666" not in out
        assert "raw_cookie_py_99" not in out

        md_path = tmp_path / "exports" / "py-beta.md"
        rc_exp = main(
            [
                "export",
                "sessions",
                "--session",
                "py-beta",
                "--format",
                "markdown",
                "--out",
                str(md_path),
                "--home",
                str(tmp_path),
            ]
        )
        assert rc_exp == 0
        md_text = md_path.read_text(encoding="utf-8")
        assert "py-beta" in md_text
        assert "sk-live-secret999888777666" not in md_text
        assert "raw_cookie_py_99" not in md_text
        assert "\u2014" not in md_text

        snap_md = tmp_path / "exports" / "snaps.md"
        rc_snap = main(
            [
                "export",
                "snapshots",
                "--status",
                "valid",
                "--limit",
                "1",
                "--format",
                "markdown",
                "--out",
                str(snap_md),
                "--home",
                str(tmp_path),
            ]
        )
        assert rc_snap == 0
        assert "snap-one" in snap_md.read_text(encoding="utf-8")

        assert main(["inspect", "sessions", "--limit", "0", "--home", str(tmp_path)]) == 1
        assert main(["inspect", "snapshots", "--status", "bogus", "--home", str(tmp_path)]) == 1
