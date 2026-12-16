"""Offline unit tests for agents.core.audit_chain."""

from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import pytest

from agents.core.audit_chain import (
    GENESIS_PREV_HASH,
    append_audit_record,
    build_audit_chain,
    canonical_audit_json,
    compute_audit_record_hash,
    create_audit_record,
    format_audit_verification_text,
    get_default_audit_log_path,
    load_audit_chain,
    parse_audit_chain_jsonl,
    serialize_audit_chain_jsonl,
    verify_audit_chain,
    verify_audit_chain_jsonl,
    verify_audit_log_file,
)


def test_canonical_json_and_cross_runtime_golden_hash_parity() -> None:
    """Matches exact SHA-256 digests computed by src/utils/audit-chain.ts."""
    a = canonical_audit_json({"b": 2, "a": {"z": True, "y": [1, {"d": 4, "c": 3}]}})
    b = canonical_audit_json({"a": {"y": [1, {"c": 3, "d": 4}], "z": True}, "b": 2})
    assert a == b
    assert a == '{"a":{"y":[1,{"c":3,"d":4}],"z":true},"b":2}'

    r0 = create_audit_record(
        ts="2026-12-16T01:00:00.000Z",
        actor="x-autopilot",
        action="publish_post",
        target="tweet:101",
        outcome="ok",
        payload={"likes": 0, "tags": ["ai", "tui"], "meta": {"b": 2, "a": 1}},
    )
    r1 = create_audit_record(
        ts="2026-12-16T01:01:00.000Z",
        actor="policy-guard",
        action="rate_check",
        outcome="denied",
        payload={"remaining": 0},
        prev_record=r0,
    )

    assert r0.prev_hash == GENESIS_PREV_HASH
    assert r0.hash == "150a2ce3e893550dd1226185e24a010a443c4ff8d06a0fa28cbf01159a1450c6"
    assert r1.prev_hash == r0.hash
    assert r1.hash == "5b928ba2e7b491b29f4bdb448656af0c2a71aba4d1c0aa42b5ced182d845bb6e"


def test_build_and_verify_clean_chain() -> None:
    chain = build_audit_chain(
        [
            {
                "ts": "2026-12-16T02:00:00Z",
                "actor": "agent-1",
                "action": "fetch_feed",
                "outcome": "ok",
                "payload": {"count": 10},
            },
            {
                "ts": "2026-12-16T02:01:00Z",
                "actor": "agent-1",
                "action": "score_draft",
                "target": "draft-7",
                "outcome": "ok",
                "payload": {"score": 8.5},
            },
            {
                "ts": "2026-12-16T02:02:00Z",
                "actor": "agent-1",
                "action": "publish_post",
                "target": "draft-7",
                "outcome": "skipped",
                "payload": {"dryRun": True},
            },
        ]
    )

    assert len(chain) == 3
    result = verify_audit_chain(chain)
    assert result.ok is True
    assert result.record_count == 3
    assert result.tampered_indices == []
    assert result.first_tampered_index is None
    assert result.genesis_hash == chain[0].hash
    assert result.head_hash == chain[-1].hash


def test_pinpoints_single_tampered_record_without_false_positives() -> None:
    chain = build_audit_chain(
        [
            {
                "ts": "2026-12-16T02:00:00Z",
                "actor": "a",
                "action": "step0",
                "payload": {"v": 0},
            },
            {
                "ts": "2026-12-16T02:01:00Z",
                "actor": "a",
                "action": "step1",
                "payload": {"v": 1},
            },
            {
                "ts": "2026-12-16T02:02:00Z",
                "actor": "a",
                "action": "step2",
                "payload": {"v": 2},
            },
        ]
    )

    tampered = [chain[0], replace(chain[1], payload={"v": 999}), chain[2]]
    result = verify_audit_chain(tampered)
    assert result.ok is False
    assert result.tampered_indices == [1]
    assert result.hash_mismatch_indices == [1]
    assert result.broken_link_indices == []
    assert result.first_tampered_index == 1
    assert result.issues[0].code == "hash_mismatch"


def test_detects_rehashed_record_via_downstream_broken_link() -> None:
    chain = build_audit_chain(
        [
            {"ts": "2026-12-16T02:00:00Z", "actor": "a", "action": "s0"},
            {"ts": "2026-12-16T02:01:00Z", "actor": "a", "action": "s1"},
            {"ts": "2026-12-16T02:02:00Z", "actor": "a", "action": "s2"},
        ]
    )

    new_hash = compute_audit_record_hash(
        index=chain[1].index,
        ts=chain[1].ts,
        actor=chain[1].actor,
        action="s1_forged",
        outcome=chain[1].outcome,
        payload=chain[1].payload,
        prev_hash=chain[1].prev_hash,
        target=chain[1].target,
    )
    forged = replace(chain[1], action="s1_forged", hash=new_hash)
    result = verify_audit_chain([chain[0], forged, chain[2]])

    assert result.ok is False
    assert result.hash_mismatch_indices == []
    assert result.broken_link_indices == [2]
    assert result.tampered_indices == [2]
    assert result.first_tampered_index == 2
    assert any(issue.code == "prev_hash_mismatch" and issue.index == 2 for issue in result.issues)


def test_detects_deleted_middle_record_and_corrupt_jsonl() -> None:
    chain = build_audit_chain(
        [
            {"ts": "2026-12-16T02:00:00Z", "actor": "a", "action": "s0"},
            {"ts": "2026-12-16T02:01:00Z", "actor": "a", "action": "s1"},
            {"ts": "2026-12-16T02:02:00Z", "actor": "a", "action": "s2"},
        ]
    )

    deleted_result = verify_audit_chain([chain[0], chain[2]])
    assert deleted_result.ok is False
    assert deleted_result.first_tampered_index == 1
    assert any(issue.code == "index_mismatch" for issue in deleted_result.issues)
    assert any(issue.code == "prev_hash_mismatch" for issue in deleted_result.issues)

    corrupt_jsonl = serialize_audit_chain_jsonl(chain[:2]) + "{not-json\n"
    parsed = parse_audit_chain_jsonl(corrupt_jsonl)
    assert len(parsed.records) == 2
    assert parsed.corrupt_lines == [3]

    jsonl_result = verify_audit_chain_jsonl(corrupt_jsonl)
    assert jsonl_result.ok is False
    assert jsonl_result.corrupt_lines == [3]
    assert jsonl_result.issues[0].code == "corrupt_line"
    assert jsonl_result.issues[0].line_number == 3


def test_file_append_load_and_tamper_detection(tmp_path: Path) -> None:
    log_path = get_default_audit_log_path(tmp_path)

    r0 = append_audit_record(
        log_path,
        ts="2026-12-16T03:00:00Z",
        actor="worker",
        action="export_bundle",
        target="bundle.json",
        payload={"files": 3},
    )
    r1 = append_audit_record(
        log_path,
        ts="2026-12-16T03:01:00Z",
        actor="worker",
        action="verify_bundle",
        target="bundle.json",
        payload={"ok": True},
    )

    assert r0.index == 0
    assert r1.index == 1
    assert r1.prev_hash == r0.hash

    loaded = load_audit_chain(log_path)
    assert loaded.exists is True
    assert len(loaded.records) == 2

    verified = verify_audit_log_file(log_path)
    assert verified.ok is True
    assert verified.exists is True
    assert verified.record_count == 2
    assert "Audit Chain Integrity [VERIFIED]" in format_audit_verification_text(verified)

    # Tamper line 2 on disk
    raw = log_path.read_text(encoding="utf-8").replace('"verify_bundle"', '"verify_tampered"')
    log_path.write_text(raw, encoding="utf-8")

    tampered = verify_audit_log_file(log_path)
    assert tampered.ok is False
    assert tampered.tampered_indices == [1]
    assert "Tampered indices: 1" in format_audit_verification_text(tampered)


def test_missing_file_and_validation_errors(tmp_path: Path) -> None:
    missing = tmp_path / "missing.jsonl"
    strict = verify_audit_log_file(missing)
    assert strict.ok is False
    assert strict.exists is False
    assert strict.issues[0].code == "missing_file"

    optional = verify_audit_log_file(missing, allow_missing=True)
    assert optional.ok is True
    assert optional.exists is False

    corrupt_path = tmp_path / "corrupt.jsonl"
    corrupt_path.write_text("bad-json\n", encoding="utf-8")
    with pytest.raises(ValueError, match="corrupt lines"):
        append_audit_record(corrupt_path, actor="bot", action="run")

    with pytest.raises(ValueError, match="actor"):
        create_audit_record(actor="  ", action="run")
    with pytest.raises(ValueError, match="action"):
        create_audit_record(actor="bot", action="")
    with pytest.raises(ValueError, match="Invalid audit outcome"):
        create_audit_record(actor="bot", action="run", outcome="unknown")
