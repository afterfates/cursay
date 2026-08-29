#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/native/build/Codex Voice Control.app"
CONTENTS="$APP/Contents"
MACOS="$CONTENTS/MacOS"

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
codesign --force --sign - --timestamp=none "$APP" >/dev/null 2>&1
