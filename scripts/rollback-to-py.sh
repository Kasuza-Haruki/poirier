#!/usr/bin/env bash
set -euo pipefail

LEGACY_DIR="$HOME/wechat-group-bot"
TS_DIR="$HOME/wechat-group-bot-ts"
EXECUTE=0

usage() {
  cat <<'EOF'
Usage: scripts/rollback-to-py.sh [options]

Rolls back from TypeScript bot-core-ts.service to legacy Python bot-core.service.
Defaults to --dry-run and requires --execute to mutate services.

Options:
  --legacy-dir <path>   Legacy Python bot directory (default: $HOME/wechat-group-bot)
  --ts-dir <path>       TypeScript v2 bot directory (default: $HOME/wechat-group-bot-ts)
  --dry-run             Print rollback plan without mutating (default)
  --execute             Perform the rollback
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

DRIVER_SOCKET="$LEGACY_DIR/run/driver.sock"
TS_DB="$TS_DIR/data/bot.db"

if [[ -x "$HOME/.local/node/bin/node" ]]; then
  NODE_BIN="$HOME/.local/node/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="$(command -v node)"
else
  NODE_BIN=""
fi

if [[ "$EXECUTE" -eq 0 ]]; then
  echo "DRY-RUN mode (no changes made). Re-run with --execute to perform:"
  echo "  1. Record UTC and Asia/Shanghai rollback timestamps"
  echo "  2. systemctl --user stop && disable bot-core-ts.service"
  echo "  3. systemctl --user enable --now bot-core.service"
  echo "  4. Verify bot-core.service is active and driver /health returns ok=true ($DRIVER_SOCKET)"
  echo "  5. Note any TS-window data delta retained in $TS_DB"
  exit 0
fi

command -v systemctl >/dev/null 2>&1 || { echo "ERROR: systemctl not found" >&2; exit 1; }
[[ -n "$NODE_BIN" ]] || { echo "ERROR: node binary not found for driver /health check" >&2; exit 1; }

TS_UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
TS_CST="$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)"
echo "Rollback started: utc=$TS_UTC cst=$TS_CST"

echo "[exec 1/3] Stopping and disabling bot-core-ts.service"
systemctl --user stop bot-core-ts.service || true
systemctl --user disable bot-core-ts.service || true
if systemctl --user is-active --quiet bot-core-ts.service 2>/dev/null; then
  echo "ERROR: bot-core-ts.service is still active after stop" >&2
  exit 1
fi

echo "[exec 2/3] Enabling and starting bot-core.service"
systemctl --user enable --now bot-core.service

echo "[exec 3/3] Verifying bot-core.service and driver /health"
ACTIVE=0
for _ in 1 2 3 4 5; do
  if systemctl --user is-active --quiet bot-core.service; then
    ACTIVE=1
    break
  fi
  sleep 1
done
if [[ "$ACTIVE" -ne 1 ]]; then
  echo "ERROR: bot-core.service failed to become active" >&2
  exit 1
fi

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

echo "Rollback complete: utc=$TS_UTC cst=$TS_CST"
echo "Reminder: any messages or memory writes created during the TS window remain in $TS_DB."
echo "Pre-cutover Python DB backups remain under $LEGACY_DIR/data/bot.db.pre-cutover.*"
