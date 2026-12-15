"""Versioned playbook and learning-profile snapshots, diffing, and safe rollback.

Uses the same canonical JSON SHA-256 checksum format as src/agents/playbook-versioning.ts
so snapshots created in TypeScript or Python can be verified, diffed, and rolled back
interchangeably under MOLTUI_HOME/playbook-snapshots/.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Optional, Union

from agents.core.config import HOME, load_json, save_json
from agents.core.session_recorder import canonical_json_dumps

DEFAULT_PLAYBOOK: dict[str, Any] = {
    "patterns": [
        {
            "name": "bold-claim",
            "template": "[Bold controversial statement about tech]\n\n[1-2 lines of reasoning]",
            "example": "TypeScript strict mode should be the default.",
            "avgEngagement": 9,
            "bestFor": ["opinions", "tech", "hot-takes"],
        },
        {
            "name": "build-in-public",
            "template": "[What you built]\n\n[Specific numbers]\n\n[Reflection]",
            "example": "shipped a parser that cuts cold starts 10x",
            "avgEngagement": 8,
            "bestFor": ["projects", "progress", "results"],
        },
    ],
    "styles": [],
    "rules": [
        "Keep tweets concise and specific",
        "No hashtags",
    ],
    "avoid": [
        "External links",
        "Vague claims without specifics",
    ],
    "updatedAt": "",
}


def _canonical_playbook_content(playbook: dict[str, Any]) -> dict[str, Any]:
    return {
        "patterns": playbook.get("patterns", []),
        "styles": playbook.get("styles", []),
        "rules": playbook.get("rules", []),
        "avoid": playbook.get("avoid", []),
    }


def compute_playbook_checksum(playbook: dict[str, Any]) -> str:
    canonical = canonical_json_dumps(_canonical_playbook_content(playbook))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def is_valid_playbook_schema(raw: Any) -> bool:
    if not isinstance(raw, dict):
        return False
    patterns = raw.get("patterns")
    if not isinstance(patterns, list) or len(patterns) == 0:
        return False
    for key in ("styles", "rules", "avoid"):
        if not isinstance(raw.get(key), list):
            return False
    for pat in patterns:
        if not isinstance(pat, dict):
            return False
        name = pat.get("name")
        weight = pat.get("avgEngagement")
        if not isinstance(name, str) or not name.strip():
            return False
        if (
            isinstance(weight, bool)
            or not isinstance(weight, (int, float))
            or not math.isfinite(weight)
        ):
            return False
    return True


def verify_playbook_snapshot(raw: Any) -> tuple[bool, Optional[str]]:
    if not isinstance(raw, dict):
        return False, "Snapshot must be a JSON object"
    version = raw.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version < 1:
        return False, "Snapshot version must be a positive integer"
    snap_id = raw.get("id")
    if not isinstance(snap_id, str) or not snap_id.strip():
        return False, "Snapshot id must be a non-empty string"
    checksum = raw.get("checksum")
    if (
        not isinstance(checksum, str)
        or len(checksum) != 64
        or any(ch not in "0123456789abcdef" for ch in checksum)
    ):
        return False, "Snapshot checksum must be a 64-char hex SHA-256 digest"
    playbook = raw.get("playbook")
    if not is_valid_playbook_schema(playbook):
        return False, "Snapshot playbook failed schema validation"
    expected = compute_playbook_checksum(playbook)
    if expected != checksum:
        return (
            False,
            f"Snapshot checksum mismatch: expected {expected[:12]}, got {checksum[:12]}",
        )
    return True, None


def _diff_string_sets(before: list[Any], after: list[Any]) -> tuple[list[str], list[str]]:
    b_set = {str(item) for item in before}
    a_set = {str(item) for item in after}
    return sorted(a_set - b_set), sorted(b_set - a_set)


def _diff_fields(
    before: dict[str, Any], after: dict[str, Any], fields: tuple[str, ...]
) -> list[dict[str, Any]]:
    changes: list[dict[str, Any]] = []
    for field in fields:
        a = before.get(field)
        b = after.get(field)
        if canonical_json_dumps(a) != canonical_json_dumps(b):
            changes.append({"field": field, "before": a, "after": b})
    return changes


def diff_playbooks(
    before: dict[str, Any],
    after: dict[str, Any],
    *,
    from_version: Optional[int] = None,
    to_version: Optional[int] = None,
) -> dict[str, Any]:
    before_patterns = {
        p["name"]: p for p in before.get("patterns", []) if isinstance(p, dict) and "name" in p
    }
    after_patterns = {
        p["name"]: p for p in after.get("patterns", []) if isinstance(p, dict) and "name" in p
    }

    patterns_added = sorted(name for name in after_patterns if name not in before_patterns)
    patterns_removed = sorted(name for name in before_patterns if name not in after_patterns)
    patterns_changed: list[dict[str, Any]] = []
    for name in sorted(name for name in before_patterns if name in after_patterns):
        changes = _diff_fields(
            before_patterns[name],
            after_patterns[name],
            ("avgEngagement", "template", "example", "bestFor"),
        )
        if changes:
            patterns_changed.append({"key": name, "changes": changes})

    before_styles = {
        s["handle"]: s for s in before.get("styles", []) if isinstance(s, dict) and "handle" in s
    }
    after_styles = {
        s["handle"]: s for s in after.get("styles", []) if isinstance(s, dict) and "handle" in s
    }

    styles_added = sorted(h for h in after_styles if h not in before_styles)
    styles_removed = sorted(h for h in before_styles if h not in after_styles)
    styles_changed: list[dict[str, Any]] = []
    for handle in sorted(h for h in before_styles if h in after_styles):
        changes = _diff_fields(
            before_styles[handle],
            after_styles[handle],
            ("avgLength", "useEmoji", "toneWords", "hookStyle", "signature"),
        )
        if changes:
            styles_changed.append({"key": handle, "changes": changes})

    rules_added, rules_removed = _diff_string_sets(before.get("rules", []), after.get("rules", []))
    avoid_added, avoid_removed = _diff_string_sets(before.get("avoid", []), after.get("avoid", []))

    has_changes = any(
        [
            patterns_added,
            patterns_removed,
            patterns_changed,
            styles_added,
            styles_removed,
            styles_changed,
            rules_added,
            rules_removed,
            avoid_added,
            avoid_removed,
        ]
    )

    diff: dict[str, Any] = {
        "patternsAdded": patterns_added,
        "patternsRemoved": patterns_removed,
        "patternsChanged": patterns_changed,
        "stylesAdded": styles_added,
        "stylesRemoved": styles_removed,
        "stylesChanged": styles_changed,
        "rulesAdded": rules_added,
        "rulesRemoved": rules_removed,
        "avoidAdded": avoid_added,
        "avoidRemoved": avoid_removed,
        "hasChanges": has_changes,
    }
    if from_version is not None:
        diff["fromVersion"] = from_version
    if to_version is not None:
        diff["toVersion"] = to_version
    return diff


def format_playbook_diff(diff: dict[str, Any]) -> str:
    if "fromVersion" in diff and "toVersion" in diff:
        header = f"Playbook diff v{diff['fromVersion']} -> v{diff['toVersion']}"
    else:
        header = "Playbook diff"
    if not diff.get("hasChanges"):
        return f"{header}: no changes"
    lines = [header]
    for name in diff.get("patternsAdded", []):
        lines.append(f"+ pattern {name}")
    for name in diff.get("patternsRemoved", []):
        lines.append(f"- pattern {name}")
    for entry in diff.get("patternsChanged", []):
        for ch in entry["changes"]:
            lines.append(
                f"~ pattern {entry['key']}.{ch['field']}: "
                f"{json.dumps(ch['before'])} -> {json.dumps(ch['after'])}"
            )
    for handle in diff.get("stylesAdded", []):
        lines.append(f"+ style {handle}")
    for handle in diff.get("stylesRemoved", []):
        lines.append(f"- style {handle}")
    for entry in diff.get("stylesChanged", []):
        for ch in entry["changes"]:
            lines.append(
                f"~ style {entry['key']}.{ch['field']}: "
                f"{json.dumps(ch['before'])} -> {json.dumps(ch['after'])}"
            )
    for rule in diff.get("rulesAdded", []):
        lines.append(f"+ rule: {rule}")
    for rule in diff.get("rulesRemoved", []):
        lines.append(f"- rule: {rule}")
    for avoid in diff.get("avoidAdded", []):
        lines.append(f"+ avoid: {avoid}")
    for avoid in diff.get("avoidRemoved", []):
        lines.append(f"- avoid: {avoid}")
    return "\n".join(lines)


def _format_utc_iso(dt: datetime) -> str:
    aware = dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
    utc = aware.astimezone(timezone.utc)
    ms = utc.microsecond // 1000
    return utc.strftime("%Y-%m-%dT%H:%M:%S") + f".{ms:03d}Z"


class PlaybookStore:
    """Versioned playbook & learning-profile store with safe rollback."""

    def __init__(
        self,
        state_dir: Optional[Path] = None,
        *,
        clock: Optional[Callable[[], datetime]] = None,
    ):
        self.state_dir = Path(state_dir) if state_dir is not None else HOME
        self._clock = clock or (lambda: datetime.now(timezone.utc))

    @property
    def playbook_file(self) -> Path:
        return self.state_dir / "twitter-playbook.json"

    @property
    def profile_file(self) -> Path:
        return self.state_dir / "x-profile.json"

    @property
    def snapshots_dir(self) -> Path:
        return self.state_dir / "playbook-snapshots"

    def load_playbook(self) -> dict[str, Any]:
        if self.playbook_file.exists():
            loaded = load_json(self.playbook_file, None)
            if is_valid_playbook_schema(loaded):
                return copy.deepcopy(loaded)
        fresh = copy.deepcopy(DEFAULT_PLAYBOOK)
        fresh["updatedAt"] = _format_utc_iso(self._clock())
        self.save_playbook(fresh)
        return fresh

    def save_playbook(self, playbook: dict[str, Any]) -> None:
        if not is_valid_playbook_schema(playbook):
            raise ValueError("Refusing to save invalid playbook schema")
        payload = copy.deepcopy(playbook)
        payload["updatedAt"] = _format_utc_iso(self._clock())
        save_json(self.playbook_file, payload)

    def _read_snapshot_entries(self) -> list[tuple[Path, dict[str, Any]]]:
        if not self.snapshots_dir.exists():
            return []
        entries: list[tuple[Path, dict[str, Any]]] = []
        for path in sorted(self.snapshots_dir.glob("*.json")):
            loaded = load_json(path, None)
            ok, _ = verify_playbook_snapshot(loaded)
            if ok and isinstance(loaded, dict):
                entries.append((path, loaded))
        entries.sort(key=lambda item: (item[1]["version"], item[1]["id"]))
        return entries

    def list_snapshots(self) -> list[dict[str, Any]]:
        return [copy.deepcopy(snap) for _, snap in self._read_snapshot_entries()]

    def get_snapshot(self, version_or_id: Union[int, str]) -> Optional[dict[str, Any]]:
        if not self.snapshots_dir.exists():
            return None
        for path in sorted(self.snapshots_dir.glob("*.json")):
            loaded = load_json(path, None)
            if not isinstance(loaded, dict):
                continue
            matched = (
                loaded.get("version") == version_or_id
                if isinstance(version_or_id, int) and not isinstance(version_or_id, bool)
                else loaded.get("id") == version_or_id
            )
            if not matched:
                continue
            ok, _ = verify_playbook_snapshot(loaded)
            return copy.deepcopy(loaded) if ok else None
        return None

    def create_snapshot(
        self,
        *,
        reason: str = "manual",
        playbook: Optional[dict[str, Any]] = None,
        include_profile: bool = False,
        max_snapshots: int = 50,
    ) -> dict[str, Any]:
        self.snapshots_dir.mkdir(parents=True, exist_ok=True)
        existing = self._read_snapshot_entries()
        next_version = existing[-1][1]["version"] + 1 if existing else 1

        target_playbook = copy.deepcopy(playbook) if playbook is not None else self.load_playbook()
        if not is_valid_playbook_schema(target_playbook):
            raise ValueError("Cannot snapshot invalid playbook")

        checksum = compute_playbook_checksum(target_playbook)
        snap_id = f"v{next_version}-{checksum[:8]}"
        snapshot: dict[str, Any] = {
            "version": next_version,
            "id": snap_id,
            "createdAt": _format_utc_iso(self._clock()),
            "reason": reason.strip() if isinstance(reason, str) and reason.strip() else "manual",
            "checksum": checksum,
            "playbook": target_playbook,
        }

        if include_profile and self.profile_file.exists():
            profile_data = load_json(self.profile_file, None)
            if isinstance(profile_data, dict):
                snapshot["profile"] = copy.deepcopy(profile_data)

        file_path = self.snapshots_dir / f"v{next_version:04d}-{snap_id}.json"
        save_json(file_path, snapshot)

        limit = max_snapshots if isinstance(max_snapshots, int) and max_snapshots > 0 else 50
        updated = self._read_snapshot_entries()
        if len(updated) > limit:
            for old_path, _ in updated[: len(updated) - limit]:
                try:
                    old_path.unlink(missing_ok=True)
                except OSError:
                    pass

        return copy.deepcopy(snapshot)

    def diff_snapshots(
        self, from_ref: Union[int, str], to_ref: Union[int, str]
    ) -> Optional[dict[str, Any]]:
        snap_a = self.get_snapshot(from_ref)
        snap_b = self.get_snapshot(to_ref)
        if snap_a is None or snap_b is None:
            return None
        return diff_playbooks(
            snap_a["playbook"],
            snap_b["playbook"],
            from_version=snap_a["version"],
            to_version=snap_b["version"],
        )

    def rollback(
        self,
        version_or_id: Union[int, str],
        *,
        backup_current: bool = True,
        restore_profile: bool = False,
        reason: Optional[str] = None,
        max_snapshots: int = 50,
    ) -> dict[str, Any]:
        if not self.snapshots_dir.exists():
            return {"ok": False, "error": f"Snapshot {version_or_id} not found"}

        raw_match: Optional[dict[str, Any]] = None
        for path in sorted(self.snapshots_dir.glob("*.json")):
            loaded = load_json(path, None)
            if not isinstance(loaded, dict):
                continue
            matched = (
                loaded.get("version") == version_or_id
                if isinstance(version_or_id, int) and not isinstance(version_or_id, bool)
                else loaded.get("id") == version_or_id
            )
            if matched:
                raw_match = loaded
                break

        if raw_match is None:
            return {"ok": False, "error": f"Snapshot {version_or_id} not found"}

        ok, err = verify_playbook_snapshot(raw_match)
        if not ok:
            return {"ok": False, "error": err or "Snapshot integrity check failed"}

        current_playbook = self.load_playbook()
        diff = diff_playbooks(
            current_playbook,
            raw_match["playbook"],
            to_version=raw_match["version"],
        )

        backup_snapshot: Optional[dict[str, Any]] = None
        if backup_current:
            backup_reason = (
                reason.strip()
                if isinstance(reason, str) and reason.strip()
                else f"pre-rollback-to-v{raw_match['version']}"
            )
            backup_snapshot = self.create_snapshot(
                reason=backup_reason,
                playbook=current_playbook,
                include_profile=restore_profile and "profile" in raw_match,
                max_snapshots=max_snapshots,
            )

        self.save_playbook(raw_match["playbook"])

        if restore_profile and isinstance(raw_match.get("profile"), dict):
            save_json(self.profile_file, raw_match["profile"])

        result: dict[str, Any] = {
            "ok": True,
            "restored_version": raw_match["version"],
            "restored_id": raw_match["id"],
            "diff": diff,
        }
        if backup_snapshot is not None:
            result["backup_snapshot"] = backup_snapshot
        return result
