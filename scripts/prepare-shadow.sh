#!/usr/bin/env bash
set -euo pipefail

LEGACY_DIR="$HOME/wechat-group-bot"
TS_DIR="$HOME/wechat-group-bot-ts"
FORCE_DB=0
SKIP_CURSOR_SEED=0

usage() {
  cat <<'EOF'
Usage: scripts/prepare-shadow.sh [options]

Idempotently prepares config.shadow.yaml and data/bot-ts-shadow.db without
touching or restarting bot-core.service, wechat-box, or magpie.service.

Options:
  --legacy-dir <path>   Legacy Python bot directory (default: $HOME/wechat-group-bot)
  --ts-dir <path>       TypeScript v2 bot directory (default: $HOME/wechat-group-bot-ts)
  --force-db            Refresh data/bot-ts-shadow.db via SQLite Online Backup API
  --skip-cursor-seed    Skip querying driver.sock to seed driver_cursor
  -h, --help            Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --legacy-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: --legacy-dir requires a value" >&2; exit 1; }
      LEGACY_DIR="$2"
      shift 2
      ;;
    --legacy-dir=*)
      LEGACY_DIR="${1#--legacy-dir=}"
      shift
      ;;
    --ts-dir)
      [[ $# -ge 2 ]] || { echo "ERROR: --ts-dir requires a value" >&2; exit 1; }
      TS_DIR="$2"
      shift 2
      ;;
    --ts-dir=*)
      TS_DIR="${1#--ts-dir=}"
      shift
      ;;
    --force-db)
      FORCE_DB=1
      shift
      ;;
    --skip-cursor-seed)
      SKIP_CURSOR_SEED=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -x "$LEGACY_DIR/.venv/bin/python" ]]; then
  PY_BIN="$LEGACY_DIR/.venv/bin/python"
elif command -v python3 >/dev/null 2>&1; then
  PY_BIN="$(command -v python3)"
else
  echo "ERROR: python3 not found and $LEGACY_DIR/.venv/bin/python is not executable" >&2
  exit 1
fi

if [[ -x "$HOME/.local/node/bin/node" ]]; then
  NODE_BIN="$HOME/.local/node/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  echo "ERROR: node binary not found" >&2
  exit 1
fi

LEGACY_CONFIG="$LEGACY_DIR/config.yaml"
LEGACY_DB="$LEGACY_DIR/data/bot.db"
DRIVER_SOCKET="$LEGACY_DIR/run/driver.sock"
SHADOW_CONFIG="$TS_DIR/config.shadow.yaml"
SHADOW_DATA_DIR="$TS_DIR/data"
SHADOW_DB="$SHADOW_DATA_DIR/bot-ts-shadow.db"
TMP_DB=""

cleanup() {
  if [[ -n "$TMP_DB" && -e "$TMP_DB" ]]; then
    rm -f "$TMP_DB" "${TMP_DB}-wal" "${TMP_DB}-shm"
  fi
}
trap cleanup EXIT

[[ -f "$LEGACY_CONFIG" ]] || { echo "ERROR: legacy config not found at $LEGACY_CONFIG" >&2; exit 1; }
[[ -f "$TS_DIR/dist/index.js" ]] || { echo "ERROR: dist/index.js not found in $TS_DIR (run pnpm build)" >&2; exit 1; }
[[ -f "$TS_DIR/dist/store/db.js" ]] || { echo "ERROR: dist/store/db.js not found in $TS_DIR (run pnpm build)" >&2; exit 1; }

mkdir -p "$SHADOW_DATA_DIR" "$SHADOW_DATA_DIR/shadow-avatars" "$SHADOW_DATA_DIR/shadow-media"

echo "[1/4] Generating sanitized config.shadow.yaml"
LEGACY_CONFIG="$LEGACY_CONFIG" \
SHADOW_CONFIG="$SHADOW_CONFIG" \
LEGACY_DIR="$LEGACY_DIR" \
"$PY_BIN" - <<'PYEOF'
import os
import sys
import tempfile

try:
    import yaml
except Exception:
    sys.stderr.write("ERROR: PyYAML is required to map config.yaml\n")
    sys.exit(1)

legacy_config = os.environ["LEGACY_CONFIG"]
shadow_config = os.environ["SHADOW_CONFIG"]
legacy_dir = os.environ["LEGACY_DIR"]

TZ_ALIASES = {
    "PRC": "Asia/Shanghai",
    "Asia/Chongqing": "Asia/Shanghai",
    "Asia/Harbin": "Asia/Shanghai",
    "Etc/UTC": "UTC",
    "UCT": "UTC",
}

BOT_KEYS = (
    "name",
    "persona",
    "mention_names",
    "owner_wxids",
    "allowed_groups",
    "max_reply_chars",
    "max_reply_chunks",
    "max_search_reply_chars",
)

LLM_KEYS = (
    "base_url",
    "api_key_env",
    "fast_model",
    "smart_model",
    "timeout_sec",
    "daily_call_cap",
)

LIMITS_KEYS = (
    "min_send_gap_sec",
    "max_send_gap_sec",
    "read_delay_min_sec",
    "read_delay_max_sec",
    "per_user_cooldown_sec",
    "per_group_cooldown_sec",
    "per_group_hour",
    "per_group_day",
    "quiet_hours",
    "timezone",
    "breaker_failures",
    "breaker_cooldown_sec",
)

SCHEDULE_KEYS = (
    "magpie_usage_path",
    "magpie_web_url",
    "magpie_bin",
    "usd_to_cny",
)

ONE_OFF_KEYS = (
    "id",
    "date",
    "time",
    "text",
    "mention_names",
    "groups",
)

def as_dict(value):
    return value if isinstance(value, dict) else {}

def copy_allowed(src, keys):
    out = {}
    for key in keys:
        if key in src and src[key] is not None:
            out[key] = src[key]
    return out

try:
    with open(legacy_config, "r", encoding="utf-8") as fh:
        raw = yaml.safe_load(fh)
except Exception as exc:
    sys.stderr.write(f"ERROR: failed to read legacy config ({type(exc).__name__})\n")
    sys.exit(1)

root = as_dict(raw)
result = {}

bot_out = copy_allowed(as_dict(root.get("bot")), BOT_KEYS)
if "persona" in bot_out and (not isinstance(bot_out["persona"], str) or not bot_out["persona"].strip()):
    del bot_out["persona"]
if "name" in bot_out and (not isinstance(bot_out["name"], str) or not bot_out["name"].strip()):
    del bot_out["name"]
if bot_out:
    result["bot"] = bot_out

llm_out = copy_allowed(as_dict(root.get("llm")), LLM_KEYS)
if "smart_model" in llm_out and isinstance(llm_out["smart_model"], str) and llm_out["smart_model"].strip():
    llm_out["t3_model"] = llm_out["smart_model"]
if llm_out:
    result["llm"] = llm_out

limits_out = copy_allowed(as_dict(root.get("limits")), LIMITS_KEYS)
if "timezone" in limits_out and isinstance(limits_out["timezone"], str):
    tz_val = limits_out["timezone"].strip()
    limits_out["timezone"] = TZ_ALIASES.get(tz_val, tz_val)
if "quiet_hours" in limits_out and isinstance(limits_out["quiet_hours"], tuple):
    limits_out["quiet_hours"] = list(limits_out["quiet_hours"])
if limits_out:
    result["limits"] = limits_out

src_sched = as_dict(root.get("schedule"))
sched_out = copy_allowed(src_sched, SCHEDULE_KEYS)
if isinstance(src_sched.get("one_off_messages"), list):
    sanitized_one_off = []
    for entry in src_sched["one_off_messages"]:
        if isinstance(entry, dict):
            item = copy_allowed(entry, ONE_OFF_KEYS)
            if item:
                sanitized_one_off.append(item)
    sched_out["one_off_messages"] = sanitized_one_off
sched_out["enabled"] = False
result["schedule"] = sched_out

# Hard-forced shadow safety settings (never overridden from legacy config).
result["driver"] = {
    "mode": "shadow",
    "socket_path": os.path.join(legacy_dir, "run", "driver.sock"),
    "apply_settings_on_start": False,
}
result["render"] = {
    "mode": "satori",
}
result["swarm"] = {
    "enabled": False,
}
result["storage"] = {
    "db_path": "data/bot-ts-shadow.db",
    "avatar_dir": "data/shadow-avatars",
    "media_dir": "data/shadow-media",
    "memory_mirror_path": "data/MEMORY.shadow.md",
}

target_dir = os.path.dirname(os.path.abspath(shadow_config))
tmp_path = None
try:
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        dir=target_dir,
        prefix=".config.shadow.",
        suffix=".tmp",
        delete=False,
    ) as tmp_fh:
        tmp_path = tmp_fh.name
        os.chmod(tmp_path, 0o600)
        yaml.safe_dump(result, tmp_fh, allow_unicode=True, sort_keys=False)
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, shadow_config)
    tmp_path = None
except Exception as exc:
    if tmp_path and os.path.exists(tmp_path):
        os.unlink(tmp_path)
    sys.stderr.write(f"ERROR: failed to write shadow config ({type(exc).__name__})\n")
    sys.exit(1)
PYEOF
chmod 600 "$SHADOW_CONFIG"

echo "[2/4] Validating config.shadow.yaml"
if ! (cd "$TS_DIR" && "$NODE_BIN" dist/index.js --check-config --config config.shadow.yaml >/dev/null 2>&1); then
  echo "ERROR: config.shadow.yaml failed --check-config validation (inspect locally without sharing secrets)" >&2
  exit 1
fi
echo "config.shadow.yaml validated OK"

echo "[3/4] Ensuring shadow SQLite snapshot"
if [[ ! -f "$SHADOW_DB" || "$FORCE_DB" -eq 1 ]]; then
  [[ -f "$LEGACY_DB" ]] || { echo "ERROR: legacy database not found at $LEGACY_DB" >&2; exit 1; }
  if command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet bot-core-ts-shadow.service 2>/dev/null; then
    echo "ERROR: stop bot-core-ts-shadow.service before using --force-db" >&2
    exit 1
  fi
  TMP_DB="$SHADOW_DATA_DIR/.bot-ts-shadow.db.tmp.$$"
  SRC_DB="$LEGACY_DB" DST_DB="$TMP_DB" "$PY_BIN" - <<'PYEOF'
import os
import sqlite3
import sys

src_path = os.environ["SRC_DB"]
dst_path = os.environ["DST_DB"]

src = None
dst = None
try:
    src = sqlite3.connect(src_path, timeout=10.0)
    dst = sqlite3.connect(dst_path, timeout=10.0)
    src.backup(dst)
    os.chmod(dst_path, 0o600)
except Exception as exc:
    sys.stderr.write(f"ERROR: SQLite online backup failed ({type(exc).__name__})\n")
    sys.exit(1)
finally:
    if dst is not None:
        dst.close()
    if src is not None:
        src.close()
PYEOF
  rm -f "${SHADOW_DB}-wal" "${SHADOW_DB}-shm"
  mv -f "$TMP_DB" "$SHADOW_DB"
  TMP_DB=""
  chmod 600 "$SHADOW_DB"
  echo "Shadow DB backup created via SQLite Online Backup API"
else
  echo "Shadow DB already exists (use --force-db to refresh)"
fi

echo "[4/4] Running TS v2 migrations and seeding driver_cursor"
if [[ "$SKIP_CURSOR_SEED" -eq 0 && -f "$SHADOW_DB" ]] && command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet bot-core-ts-shadow.service 2>/dev/null; then
  echo "ERROR: stop bot-core-ts-shadow.service before reseeding driver_cursor (or pass --skip-cursor-seed)" >&2
  exit 1
fi
(
  cd "$TS_DIR"
  DB_PATH="$SHADOW_DB" \
  DRIVER_SOCKET="$DRIVER_SOCKET" \
  SKIP_CURSOR_SEED="$SKIP_CURSOR_SEED" \
  "$NODE_BIN" --input-type=module -e '
import http from "node:http";
import { getSchemaVersion, openDatabase } from "./dist/store/db.js";

const dbPath = process.env.DB_PATH;
const socketPath = process.env.DRIVER_SOCKET;
const skipSeed = process.env.SKIP_CURSOR_SEED === "1";

function pollTail(sock) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: sock,
        path: "/poll?since_seq=999999999&wait_ms=0",
        method: "GET",
        timeout: 5000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            reject(new Error(`driver poll returned HTTP ${res.statusCode ?? "unknown"}`));
            return;
          }
          let parsed;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          } catch {
            reject(new Error("driver poll returned invalid JSON"));
            return;
          }
          const epoch = typeof parsed?.epoch === "string" ? parsed.epoch : "";
          const seq = typeof parsed?.seq === "number" && Number.isFinite(parsed.seq) && parsed.seq >= 0
            ? Math.trunc(parsed.seq)
            : -1;
          if (!epoch || seq < 0) {
            reject(new Error("driver poll response missing valid epoch/seq"));
            return;
          }
          resolve({ epoch, seq });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("driver poll timed out")));
    req.on("error", (err) => reject(err));
    req.end();
  });
}

const db = openDatabase(dbPath);
try {
  const schemaVersion = getSchemaVersion(db);
  if (skipSeed) {
    console.log(JSON.stringify({ schemaVersion, cursorSeeded: false, epoch: null, seq: null }));
  } else {
    let tail = null;
    try {
      tail = await pollTail(socketPath);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "error";
      const detail = err instanceof Error ? err.message : code;
      console.error(`ERROR: failed to seed driver_cursor from driver.sock (${detail}); pass --skip-cursor-seed to skip`);
      process.exitCode = 1;
    }
    if (tail !== null) {
      db.prepare(
        `INSERT INTO driver_cursor (id, epoch, seq, updated_at)
         VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           epoch = excluded.epoch,
           seq = excluded.seq,
           updated_at = excluded.updated_at`
      ).run(tail.epoch, tail.seq, Date.now());
      console.log(JSON.stringify({ schemaVersion, cursorSeeded: true, epoch: tail.epoch, seq: tail.seq }));
    }
  }
} finally {
  db.close();
}
'
)

echo "Shadow environment prepared successfully"
