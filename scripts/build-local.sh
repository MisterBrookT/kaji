#!/usr/bin/env bash
# build-local.sh — build + install Kaji.app for local tryouts.
#
# Uses SwiftPM (`swift build`) so `KajiCore` resolves correctly.
# (Raw `swiftc Sources/**/*.swift` fails on `import KajiCore` because that
# needs a built module, not a flat file list.)
#
#   ./scripts/build-local.sh           # build, install to /Applications, relaunch
#   ./scripts/build-local.sh --no-open # build + install, don't relaunch
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

./scripts/build-app.sh
swift build -c release --product kaji-cli
mkdir -p "$HOME/.local/bin"
cp ".build/release/kaji-cli" "$HOME/.local/bin/kaji"
chmod 755 "$HOME/.local/bin/kaji"
APP="dist/Kaji.app"

echo "==> md5 kaji-quota cli.js (source vs bundle — must match)"
md5 -q packages/quota/dist/cli.js "$APP/Contents/Resources/kaji-quota/cli.js"

echo "==> install to /Applications"
pkill -f KajiGauge 2>/dev/null || true
pkill -f "/Applications/Kaji.app/Contents/MacOS/Kaji" 2>/dev/null || true
sleep 1
rm -rf /Applications/Kaji.app
rm -rf /Applications/KajiGauge.app
cp -R "$APP" /Applications/
xattr -cr /Applications/Kaji.app
codesign --force --sign - --identifier dev.kaji.sleep-helper \
  /Applications/Kaji.app/Contents/Library/HelperTools/KajiSleepHelper
codesign --force --sign - --identifier dev.kaji /Applications/Kaji.app

if [[ "${1:-}" != "--no-open" ]]; then
  echo "==> launch"
  open /Applications/Kaji.app
fi
echo "==> done"
