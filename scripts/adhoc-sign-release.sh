#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/release/mac-arm64/Codex Voice Control.app"

if [[ ! -d "$APP" ]]; then
  echo "Packaged app not found: $APP" >&2
  exit 1
fi

codesign \
  --force \
  --deep \
  --sign - \
  --timestamp=none \
  --identifier local.minkyu.CodexVoiceControl \
  "$APP"

codesign --verify --deep --strict --verbose=2 "$APP"
