#!/usr/bin/env bash
# Real-app account interaction check. Launches dist/Kaji.app with an isolated
# PHI_HOME (a copy of ~/.phi/config.json and phi's route printout from phi.db;
# the real config is never touched), opens the real popover via the test control
# hook (works even when Ice/Bartender hides the status item), and checks through
# the accessibility API that the account phi uses is marked and nothing offers a
# pin (brook 12-06: Kaji is display only). Screenshots: .build/account-smoke/*.png
# Needs Accessibility permission for the calling terminal. Quit any other Kaji first.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$ROOT/.build/account-smoke"; PHI="$OUT/phi"
rm -rf "$OUT"; mkdir -p "$PHI"
ROUTE=$(sqlite3 "$HOME/.phi/phi.db" "SELECT value FROM kv WHERE key='route'" 2>/dev/null)
[[ -n "$ROUTE" ]] || { echo "FAIL need phi.db kv route (phi prints the account in use)"; exit 1; }
sqlite3 "$PHI/phi.db" "CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT, updated INTEGER); INSERT INTO kv VALUES('route', '${ROUTE//\'/\'\'}', 0);"
cp "$HOME/.phi/config.json" "$PHI/" 2>/dev/null || true
swiftc "$ROOT/scripts/account-smoke-ax.swift" -o "$OUT/ax"
swiftc "$ROOT/scripts/account-smoke-wid.swift" -o "$OUT/wid"
NONCE=$(uuidgen); PORT=$(jot -r 1 40000 59999)
KAJI_UI_SMOKE_NONCE=$NONCE KAJI_UI_SMOKE_PORT=$PORT KAJI_UI_SMOKE_ARTIFACTS="$OUT" PHI_HOME="$PHI" PIX_HOME="$OUT/pix" \
  "$ROOT/dist/Kaji.app/Contents/MacOS/Kaji" -enabledModules '(quota)' >"$OUT/kaji.log" 2>&1 &
PID=$!; trap 'kill $PID 2>/dev/null || true' EXIT
act() { curl -sf -XPOST "localhost:$PORT/v1/test/action" -H 'Content-Type: application/json' -d "{\"nonce\":\"$NONCE\",\"action\":\"$1\"}" >/dev/null; }
for _ in $(seq 60); do act refresh-quota 2>/dev/null && break; sleep 1; done
# wait for kaji-quota to deliver accounts
act open-popover
for _ in $(seq 60); do "$OUT/ax" $PID dump | grep -q "kaji.quota.using" && break; sleep 1; act open-popover || true; done
tree() { "$OUT/ax" $PID dump | awk '!s[$0]++'; }
press() { "$OUT/ax" $PID press "$1" | grep -q "press $1 0" || { echo "FAIL press $1"; tree | grep kaji.quota; exit 1; }; sleep 0.6; }
shot() { sleep 0.5; screencapture -o -x -l "$("$OUT/wid" $PID)" "$OUT/$1.png"; }
render_status() { curl -sf -XPOST "localhost:$PORT/v1/test/render" -H 'Content-Type: application/json' -d "{\"nonce\":\"$NONCE\",\"surface\":\"status\",\"selection\":\"status\",\"outputPath\":\"$OUT/$1.png\"}" >/dev/null && echo "PASS status render $1"; }
has() { tree | grep -q -- "$1"; }
check() { has "$1" && echo "PASS $2" || { echo "FAIL $2 (missing: $1)"; tree | grep kaji.quota; exit 1; }; }
for _ in $(seq 30); do has "kaji.quota.account.*.active" && break; sleep 1; act open-popover || true; done
sleep 1
ACTIVE=$(tree | grep -o 'kaji\.quota\.account\.[^ ]*\.active' | head -1 | sed 's/kaji.quota.account.//;s/.active//')
[[ -n "$ACTIVE" ]] || { echo "FAIL need the active Claude account marked"; tree | grep kaji; exit 1; }
echo "PASS active=$ACTIVE"
has "kaji.quota.account.*.use\|kaji.quota.account.auto" && { echo "FAIL a row offers a pin"; exit 1; } || echo "PASS no pin buttons"
render_status status; shot 1-accounts
[[ ! -e "$PHI/accounts-usage.json" ]] && echo "PASS accounts-usage.json never created" || { echo "FAIL Kaji wrote accounts-usage.json"; exit 1; }
cmp -s "$HOME/.phi/config.json" "$PHI/config.json" 2>/dev/null && echo "PASS config.json untouched" || { [[ ! -e "$HOME/.phi/config.json" ]] || { echo "FAIL Kaji changed config.json"; exit 1; }; }
echo "ACCOUNT-SMOKE PASS; screenshots in $OUT"
