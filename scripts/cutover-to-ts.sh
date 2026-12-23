#!/usr/bin/env bash
set -euo pipefail

LEGACY_DIR="$HOME/wechat-group-bot"
TS_DIR="$HOME/wechat-group-bot-ts"
EXECUTE=0
FORCE_WINDOW=0
ALLOW_NO_SWARM=0

usage() {
  cat <<'EOF'
Usage: scripts/cutover-to-ts.sh [options]

Cuts over from legacy Python bot-core.service to TypeScript bot-core-ts.service.
Defaults to --dry-run and requires --execute to mutate services or databases.

Options:
  --legacy-dir <path>   Legacy Python bot directory (default: $HOME/wechat-group-bot)
  --ts-dir <path>       TypeScript v2 bot directory (default: $HOME/wechat-group-bot-ts)
  --dry-run             Validate preconditions and print plan without mutating (default)
  --execute             Perform the cutover
  --force-window        Allow cutover outside 03:00-03:30 Asia/Shanghai
  --allow-no-swarm      Allow cutover even if bwrap is not installed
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
    --execute)
      EXECUTE=1
      shift
      ;;
    --dry-run)
      EXECUTE=0
      shift
      ;;
    --force-window)
      FORCE_WINDOW=1
      shift
      ;;
    --allow-no-swarm)
      ALLOW_NO_SWARM=1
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

if [[ -x "$HOME/.local/node/bin/node" ]]; then
  NODE_BIN="$HOME/.local/node/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  echo "ERROR: node binary not found" >&2
  exit 1
fi

if [[ -x "$LEGACY_DIR/.venv/bin/python" ]]; then
  PY_BIN="$LEGACY_DIR/.venv/bin/python"
elif command -v python3 >/dev/null 2>&1; then
  PY_BIN="$(command -v python3)"
else
  PY_BIN=""
fi

PROD_CONFIG="$TS_DIR/config.yaml"
LEGACY_DB="$LEGACY_DIR/data/bot.db"
DRIVER_SOCKET="$LEGACY_DIR/run/driver.sock"
PROD_DB="$TS_DIR/data/bot.db"
UNIT_SRC="$TS_DIR/infra/systemd/bot-core-ts.service"
UNIT_DST="$HOME/.config/systemd/user/bot-core-ts.service"

TMP_LEGACY_BAK=""
TMP_TS_DB=""
POST_STOP_RECOVERY_HINT=0

cleanup() {
  local rc=$?
  if [[ -n "$TMP_LEGACY_BAK" && -e "$TMP_LEGACY_BAK" ]]; then
    rm -f "$TMP_LEGACY_BAK" "${TMP_LEGACY_BAK}-wal" "${TMP_LEGACY_BAK}-shm"
  fi
  if [[ -n "$TMP_TS_DB" && -e "$TMP_TS_DB" ]]; then
    rm -f "$TMP_TS_DB" "${TMP_TS_DB}-wal" "${TMP_TS_DB}-shm"
  fi
  if [[ "$rc" -ne 0 && "$POST_STOP_RECOVERY_HINT" -eq 1 ]]; then
    echo "RECOVERY: bot-core.service was stopped before cutover completed. Run scripts/rollback-to-py.sh --execute or 'systemctl --user enable --now bot-core.service' to restore legacy bot." >&2
  fi
}
trap cleanup EXIT

CHECK_FAILED=0

echo "[check 1/3] Checking bwrap availability"
if command -v bwrap >/dev/null 2>&1; then
  echo "  OK: bwrap is installed"
elif [[ "$ALLOW_NO_SWARM" -eq 1 ]]; then
  echo "  WARN: bwrap not found, continuing due to --allow-no-swarm"
else
  echo "  FAIL: bwrap not installed (install bubblewrap or pass --allow-no-swarm)" >&2
  CHECK_FAILED=1
fi

echo "[check 2/3] Checking config.yaml schema and driver.mode=unix"
if [[ ! -f "$PROD_CONFIG" ]]; then
  echo "  FAIL: config.yaml not found at $PROD_CONFIG" >&2
  CHECK_FAILED=1
elif [[ ! -f "$TS_DIR/dist/index.js" ]]; then
  echo "  FAIL: dist/index.js not found in $TS_DIR" >&2
  CHECK_FAILED=1
else
  if CHECK_JSON="$(cd "$TS_DIR" && "$NODE_BIN" dist/index.js --check-config --config config.yaml 2>/dev/null)"; then
    DRIVER_MODE="$(printf '%s' "$CHECK_JSON" | "$NODE_BIN" -e '
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.ok !== true || typeof parsed?.driverMode !== "string") {
      process.exit(1);
    }
    process.stdout.write(parsed.driverMode);
  } catch {
    process.exit(1);
  }
});
' || true)"
    if [[ "$DRIVER_MODE" == "unix" ]]; then
      echo "  OK: config.yaml passed validation with driver.mode=unix"
    else
      echo "  FAIL: config.yaml must have driver.mode=\"unix\" (got \"${DRIVER_MODE:-unknown}\")" >&2
      CHECK_FAILED=1
    fi
  else
    echo "  FAIL: config.yaml failed --check-config validation" >&2
    CHECK_FAILED=1
  fi
fi

echo "[check 3/3] Checking cutover window (03:00-03:30 Asia/Shanghai)"
NOW_CST_DISPLAY="$(TZ=Asia/Shanghai date +%H:%M)"
NOW_CST_NUM=$((10#$(TZ=Asia/Shanghai date +%H%M)))
if (( NOW_CST_NUM >= 300 && NOW_CST_NUM <= 330 )); then
  echo "  OK: current Asia/Shanghai time $NOW_CST_DISPLAY is within 03:00-03:30"
elif [[ "$FORCE_WINDOW" -eq 1 ]]; then
  echo "  WARN: current Asia/Shanghai time $NOW_CST_DISPLAY is outside 03:00-03:30, continuing due to --force-window"
else
  echo "  FAIL: current Asia/Shanghai time $NOW_CST_DISPLAY is outside 03:00-03:30 (pass --force-window to override)" >&2
  CHECK_FAILED=1
fi

if [[ "$CHECK_FAILED" -ne 0 ]]; then
  echo "ERROR: cutover preconditions failed; no changes made" >&2
  exit 1
fi

if [[ "$EXECUTE" -eq 0 ]]; then
  echo ""
  echo "DRY-RUN mode (no changes made). Re-run with --execute to perform:"
  echo "  1. systemctl --user stop && disable bot-core-ts-shadow.service and bot-core.service"
  echo "  2. Online Backup $LEGACY_DB -> $LEGACY_DB.pre-cutover.<UTC_TS> and $PROD_DB"
  echo "  3. Run TS v2 migrations on $PROD_DB and seed driver_cursor from $DRIVER_SOCKET"
  echo "  4. Install & enable --now bot-core-ts.service ($UNIT_SRC -> $UNIT_DST)"
  echo "  5. Verify bot-core-ts.service is active and driver /health returns ok=true"
  exit 0
fi

[[ -n "$PY_BIN" ]] || { echo "ERROR: python3 not found for SQLite Online Backup" >&2; exit 1; }
[[ -f "$LEGACY_DB" ]] || { echo "ERROR: legacy database not found at $LEGACY_DB" >&2; exit 1; }
[[ -f "$UNIT_SRC" ]] || { echo "ERROR: systemd unit not found at $UNIT_SRC" >&2; exit 1; }
[[ -f "$TS_DIR/dist/store/db.js" ]] || { echo "ERROR: dist/store/db.js not found in $TS_DIR" >&2; exit 1; }
command -v systemctl >/dev/null 2>&1 || { echo "ERROR: systemctl not found" >&2; exit 1; }

TS_UTC="$(date -u +%Y%m%dT%H%M%SZ)"
LEGACY_BAK="$LEGACY_DB.pre-cutover.$TS_UTC"

echo "[exec 1/5] Stopping and disabling bot-core-ts-shadow.service and bot-core.service"
systemctl --user stop bot-core-ts-shadow.service 2>/dev/null || true
systemctl --user disable bot-core-ts-shadow.service 2>/dev/null || true
if systemctl --user is-active --quiet bot-core-ts-shadow.service 2>/dev/null; then
  echo "ERROR: bot-core-ts-shadow.service is still active after stop" >&2
  exit 1
fi
systemctl --user stop bot-core.service
POST_STOP_RECOVERY_HINT=1
systemctl --user disable bot-core.service
if systemctl --user is-active --quiet bot-core.service 2>/dev/null; then
  echo "ERROR: bot-core.service is still active after stop" >&2
  exit 1
fi
systemctl --user stop bot-core-ts.service 2>/dev/null || true

echo "[exec 2/5] Creating SQLite Online Backups"
mkdir -p "$TS_DIR/data"
TMP_LEGACY_BAK="${LEGACY_BAK}.tmp.$$"
TMP_TS_DB="$TS_DIR/data/.bot.db.tmp.$$"
SRC_DB="$LEGACY_DB" DST_BAK="$TMP_LEGACY_BAK" DST_TS="$TMP_TS_DB" "$PY_BIN" - <<'PYEOF'
import os
import sqlite3
import sys

def online_backup(src_path, dst_path):
    src = None
    dst = None
    try:
        src = sqlite3.connect(src_path, timeout=10.0)
        dst = sqlite3.connect(dst_path, timeout=10.0)
        src.backup(dst)
        os.chmod(dst_path, 0o600)
    finally:
        if dst is not None:
            dst.close()
        if src is not None:
            src.close()

try:
    online_backup(os.environ["SRC_DB"], os.environ["DST_BAK"])
    online_backup(os.environ["SRC_DB"], os.environ["DST_TS"])
except Exception as exc:
    sys.stderr.write(f"ERROR: SQLite online backup failed ({type(exc).__name__})\n")
    sys.exit(1)
PYEOF
mv -f "$TMP_LEGACY_BAK" "$LEGACY_BAK"
TMP_LEGACY_BAK=""
rm -f "${PROD_DB}-wal" "${PROD_DB}-shm"
mv -f "$TMP_TS_DB" "$PROD_DB"
TMP_TS_DB=""
chmod 600 "$LEGACY_BAK" "$PROD_DB"
echo "  Backups written: $LEGACY_BAK and $PROD_DB"

# bot-core.service is already stopped: sync legacy media/avatar files with zero gap.
for dir_name in media avatars; do
  src_dir="$LEGACY_DIR/data/$dir_name"
  dst_dir="$TS_DIR/data/$dir_name"
  if [[ ! -d "$src_dir" ]]; then
    continue
  fi
  echo "  Copying $src_dir -> $dst_dir (non-destructive)"
  mkdir -p "$dst_dir"
  if cp --help 2>/dev/null | grep -F -- "--update=none" >/dev/null; then
    cp -a --update=none "$src_dir/." "$dst_dir/"
  else
    cp -an "$src_dir/." "$dst_dir/"
  fi
done

echo "[exec 3/5] Running TS v2 migrations and seeding driver_cursor"
if ! (
  cd "$TS_DIR"
  DB_PATH="$PROD_DB" DRIVER_SOCKET="$DRIVER_SOCKET" "$NODE_BIN" --input-type=module -e '
import http from "node:http";
import { getSchemaVersion, openDatabase } from "./dist/store/db.js";

const dbPath = process.env.DB_PATH;
const socketPath = process.env.DRIVER_SOCKET;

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
  const tail = await pollTail(socketPath);
  db.prepare(
    `INSERT INTO driver_cursor (id, epoch, seq, updated_at)
     VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       epoch = excluded.epoch,
       seq = excluded.seq,
       updated_at = excluded.updated_at`
  ).run(tail.epoch, tail.seq, Date.now());
  console.log(JSON.stringify({ schemaVersion, epoch: tail.epoch, seq: tail.seq }));
} finally {
  db.close();
}
'
); then
  echo "ERROR: migration or cursor seed failed; run scripts/rollback-to-py.sh --execute to restore bot-core.service" >&2
  exit 1
fi

echo "[exec 4/5] Installing and enabling bot-core-ts.service"
mkdir -p "$(dirname "$UNIT_DST")"
cp "$UNIT_SRC" "$UNIT_DST"
chmod 644 "$UNIT_DST"
systemctl --user daemon-reload
systemctl --user enable --now bot-core-ts.service

echo "[exec 5/5] Verifying bot-core-ts.service and driver /health"
ACTIVE=0
for _ in 1 2 3 4 5; do
  if systemctl --user is-active --quiet bot-core-ts.service; then
    ACTIVE=1
    break
  fi
  sleep 1
done
if [[ "$ACTIVE" -ne 1 ]]; then
  echo "ERROR: bot-core-ts.service is not active; run scripts/rollback-to-py.sh --execute" >&2
  exit 1
fi
POST_STOP_RECOVERY_HINT=0

DRIVER_SOCKET="$DRIVER_SOCKET" "$NODE_BIN" --input-type=module -e '
import http from "node:http";

const socketPath = process.env.DRIVER_SOCKET;
const req = http.request(
  { socketPath, path: "/health", method: "GET", timeout: 5000 },
  (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => {
      if (res.statusCode !== 200) {
        console.error(`ERROR: driver /health returned HTTP ${res.statusCode ?? "unknown"}`);
        process.exit(1);
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (parsed?.ok !== true) {
          console.error("ERROR: driver /health reported ok=false");
          process.exit(1);
        }
        console.log(JSON.stringify({ driverHealthOk: true, epoch: parsed?.epoch ?? null }));
      } catch {
        console.error("ERROR: driver /health returned invalid JSON");
        process.exit(1);
      }
    });
  }
);
req.on("timeout", () => req.destroy(new Error("driver /health timed out")));
req.on("error", (err) => {
  console.error(`ERROR: driver /health check failed (${err instanceof Error ? err.message : String(err)})`);
  process.exit(1);
});
req.end();
'

echo "Cutover complete at $TS_UTC"
