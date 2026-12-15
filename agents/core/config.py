"""Centralized config and paths for the X agent."""

import json
import os
import tempfile
from pathlib import Path

_env_home = os.environ.get("MOLTUI_HOME", "").strip()
HOME = Path(_env_home) if _env_home else Path.home() / ".moltui"
HOME.mkdir(parents=True, exist_ok=True)

# ── File paths ──
CONFIG_FILE = HOME / "config.json"
ACCOUNT_FILE = HOME / "x-account.json"
SIGNALS_FILE = HOME / "x-signals.json"
TRENDS_FILE = HOME / "x-trends.json"
DRAFTS_FILE = HOME / "tweet-drafts.json"
POST_HISTORY = HOME / "x-post-history.json"
POLICY_FILE = HOME / "x-post-policy.json"
LOCK_FILE = HOME / "x-automation.lock"
SCHEDULER_LOG = HOME / "x-scheduler-log.json"

# ── LLM config ──
ZAI_URL = "https://api.z.ai/api/paas/v4/chat/completions"


def load_json(path: Path, default=None):
    fallback = default if default is not None else {}
    if not path.exists():
        return fallback
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return fallback


def save_json(path: Path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, indent=2, ensure_ascii=False)
    fd, tmp_name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            tmp_file.write(payload)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def get_zai_key() -> str:
    cfg = load_json(CONFIG_FILE)
    if not isinstance(cfg, dict):
        return ""
    val = cfg.get("zaiApiKey", "")
    return val if isinstance(val, str) else ""


def get_zai_model() -> str:
    cfg = load_json(CONFIG_FILE)
    if not isinstance(cfg, dict):
        return "GLM-4.7-FlashX"
    val = cfg.get("zaiModel")
    return val if isinstance(val, str) and val.strip() else "GLM-4.7-FlashX"


def get_account_handle() -> str:
    acc = load_json(ACCOUNT_FILE)
    if not isinstance(acc, dict):
        return ""
    val = acc.get("handle", "")
    return val if isinstance(val, str) else ""
