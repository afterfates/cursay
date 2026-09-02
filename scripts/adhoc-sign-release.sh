#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/release/mac-arm64/Cursay.app"
HELPER="$APP/Contents/Resources/native/Codex Voice Control.app"
TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TEMP_DIR"' EXIT

if [[ ! -d "$APP" ]]; then
  echo "Packaged app not found: $APP" >&2
  exit 1
fi

HELPER_HASH_BEFORE="$(codesign -dv --verbose=4 "$HELPER" 2>&1 | awk -F= '/^CDHash=/{print $2}')"
ditto "$HELPER" "$TEMP_DIR/helper.app"

codesign --force --deep --sign - --timestamp=none --identifier local.minkyu.CodexVoiceControl "$APP"
rm -rf "$HELPER"
ditto "$TEMP_DIR/helper.app" "$HELPER"
codesign --force --sign - --timestamp=none --identifier local.minkyu.CodexVoiceControl "$APP"

codesign --verify --deep --strict --verbose=2 "$APP"

HELPER_HASH_AFTER="$(codesign -dv --verbose=4 "$HELPER" 2>&1 | awk -F= '/^CDHash=/{print $2}')"
if [[ -z "$HELPER_HASH_BEFORE" || "$HELPER_HASH_BEFORE" != "$HELPER_HASH_AFTER" ]]; then
  echo "Accessibility helper signature changed during packaging." >&2
  exit 1
fi
