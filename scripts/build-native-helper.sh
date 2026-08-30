#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/native/build/Codex Voice Control.app"
CONTENTS="$APP/Contents"
MACOS="$CONTENTS/MacOS"

source "$ROOT/scripts/codesign-config.sh"

rm -rf "$APP"
mkdir -p "$MACOS"
cp "$ROOT/native/Info.plist" "$CONTENTS/Info.plist"

swiftc \
  -O \
  -target arm64-apple-macos13.0 \
  -framework Cocoa \
  -framework ApplicationServices \
  -framework Network \
  "$ROOT/native/Sources/CodexVoiceActionHelper/main.swift" \
  -o "$MACOS/Codex Voice Control"

chmod 755 "$MACOS/Codex Voice Control"
cvc_sign_adhoc \
  "$APP" \
  "$CVC_NATIVE_HELPER_IDENTIFIER" \
  "$CVC_NATIVE_HELPER_REQUIREMENT" \
  >/dev/null

codesign --verify --strict --verbose=2 "$APP"
cvc_assert_designated_requirement "$APP" "$CVC_NATIVE_HELPER_REQUIREMENT"
