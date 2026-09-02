#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/native/build/Codex Voice Control.app"
CONTENTS="$APP/Contents"
MACOS="$CONTENTS/MacOS"
EXECUTABLE="$MACOS/Codex Voice Control"
SOURCE="$ROOT/native/Sources/CodexVoiceActionHelper/main.swift"

if [[ "${CURSAY_FORCE_NATIVE_REBUILD:-0}" != "1" ]] \
  && [[ -x "$EXECUTABLE" ]] \
  && [[ "$EXECUTABLE" -nt "$SOURCE" ]] \
  && [[ "$CONTENTS/Info.plist" -nt "$ROOT/native/Info.plist" ]] \
  && codesign --verify --strict "$APP" >/dev/null 2>&1; then
  exit 0
fi

rm -rf "$APP"
mkdir -p "$MACOS"
cp "$ROOT/native/Info.plist" "$CONTENTS/Info.plist"

swiftc \
  -O \
  -target arm64-apple-macos13.0 \
  -framework Cocoa \
  -framework ApplicationServices \
  -framework Network \
  "$SOURCE" \
  -o "$EXECUTABLE"

chmod 755 "$EXECUTABLE"
codesign --force --sign - --timestamp=none "$APP" >/dev/null 2>&1
