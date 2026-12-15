"""Deterministic tests for Python PlaybookStore versioning, diffing, and rollback."""

import json
from datetime import datetime, timezone
from pathlib import Path

from agents.core.config import save_json
from agents.core.playbook_store import (
    PlaybookStore,
    compute_playbook_checksum,
    diff_playbooks,
    format_playbook_diff,
    verify_playbook_snapshot,
)


def _fixed_clock():
    return datetime(2026, 2, 1, 12, 0, 0, tzinfo=timezone.utc)


class TestPlaybookStore:
    def test_snapshot_checksum_diff_and_format(self, tmp_path: Path):
        store = PlaybookStore(state_dir=tmp_path, clock=_fixed_clock)
        pb1 = store.load_playbook()
        s1 = store.create_snapshot(reason="baseline", playbook=pb1)

        assert s1["version"] == 1
        assert s1["checksum"] == compute_playbook_checksum(pb1)
        assert verify_playbook_snapshot(s1) == (True, None)

        pb2 = store.load_playbook()
        pb2["patterns"][0]["avgEngagement"] = 5.5
        pb2["patterns"].append(
            {
                "name": "numbers-hook",
                "template": "[Number]\n\n[Why]",
                "example": "10x less RAM",
                "avgEngagement": 8.5,
                "bestFor": ["data"],
            }
        )
        pb2["rules"].append("Lead with concrete numbers")
        pb2["avoid"].pop()
        store.save_playbook(pb2)

        s2 = store.create_snapshot(reason="after-tuning", playbook=pb2)
        assert s2["version"] == 2
        assert s2["checksum"] != s1["checksum"]
        assert [s["version"] for s in store.list_snapshots()] == [1, 2]

        diff = store.diff_snapshots(1, 2)
        assert diff is not None
        assert diff["hasChanges"] is True
        assert diff["patternsAdded"] == ["numbers-hook"]
        assert len(diff["patternsChanged"]) == 1
        assert diff["rulesAdded"] == ["Lead with concrete numbers"]
        assert len(diff["avoidRemoved"]) == 1

        rendered = format_playbook_diff(diff)
        assert "Playbook diff v1 -> v2" in rendered
        assert "+ pattern numbers-hook" in rendered
        assert "\u2014" not in rendered
        assert diff_playbooks(pb1, pb1)["hasChanges"] is False

    def test_safe_rollback_with_backup_and_profile_restore(self, tmp_path: Path):
        store = PlaybookStore(state_dir=tmp_path, clock=_fixed_clock)
        save_json(
            store.profile_file,
            {
                "handle": "builder",
                "operator_notes": [{"note": "Keep posts punchy", "added_at": 100}],
            },
        )

        pb1 = store.load_playbook()
        original_weight = pb1["patterns"][0]["avgEngagement"]
        s1 = store.create_snapshot(reason="v1-good", include_profile=True)

        pb_bad = store.load_playbook()
        pb_bad["patterns"][0]["avgEngagement"] = 1.0
        store.save_playbook(pb_bad)
        save_json(
            store.profile_file,
            {
                "handle": "builder",
                "operator_notes": [
                    {"note": "Keep posts punchy", "added_at": 100},
                    {"note": "Bad experimental note", "added_at": 200},
                ],
            },
        )

        result = store.rollback(s1["id"], backup_current=True, restore_profile=True)
        assert result["ok"] is True
        assert result["restored_version"] == 1
        assert result["backup_snapshot"]["version"] == 2
        assert store.load_playbook()["patterns"][0]["avgEngagement"] == original_weight

        restored_profile = json.loads(store.profile_file.read_text(encoding="utf-8"))
        assert len(restored_profile["operator_notes"]) == 1
        assert restored_profile["operator_notes"][0]["note"] == "Keep posts punchy"

    def test_tampered_snapshot_checksum_blocks_rollback(self, tmp_path: Path):
        store = PlaybookStore(state_dir=tmp_path, clock=_fixed_clock)
        s1 = store.create_snapshot(reason="integrity-check")

        snap_files = list(store.snapshots_dir.glob("*.json"))
        assert len(snap_files) == 1
        data = json.loads(snap_files[0].read_text(encoding="utf-8"))
        data["playbook"]["patterns"][0]["avgEngagement"] = 999
        snap_files[0].write_text(json.dumps(data, indent=2), encoding="utf-8")

        assert store.get_snapshot(s1["version"]) is None
        res = store.rollback(s1["version"])
        assert res["ok"] is False
        assert "checksum mismatch" in res["error"]

        missing = store.rollback(404)
        assert missing["ok"] is False
        assert "not found" in missing["error"]

    def test_pruning_preserves_monotonic_versions(self, tmp_path: Path):
        store = PlaybookStore(state_dir=tmp_path, clock=_fixed_clock)
        for idx in range(4):
            pb = store.load_playbook()
            pb["patterns"][0]["avgEngagement"] = 4 + idx
            store.save_playbook(pb)
            store.create_snapshot(reason=f"step-{idx}", max_snapshots=2)

        snaps = store.list_snapshots()
        assert [s["version"] for s in snaps] == [3, 4]
