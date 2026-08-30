# Codex Voice Control

A standalone macOS dictation app for Codex-backed live transcription, exact spoken commands, and system-wide text/key delivery. Tap `fn` once in any editable application to lock continuous input on and tap it again to stop; hold `fn` for momentary input that ends on release. Neither mode changes application focus. This project is separate from the earlier Typeless experiments and lives entirely under `/Users/minkyu/workspace/codex-voice-control`.

## Current build

- First-run onboarding for microphone permission, Accessibility helper permission, and Codex session verification.
- Electron/React menu-bar app with the paper-monitor design system.
- Hybrid global `fn` gestures in the same single Accessibility helper used for text and hotkeys: a tap toggles continuous input, while a hold is push-to-talk.
- One main-process `CaptureState` stream owns `idle → starting → active → stopping → idle/error` for FN, manual controls, microphone execution, tray, and overlay. Session/revision guards discard late lifecycle messages and prevent an old hide timer from affecting a newer capture.
- A non-activating, click-through waveform capsule at the top of the active display. Its normal pill remains 92×34 px and its ten bars are driven by the live microphone RMS envelope at roughly 20 fps (2–18 px with adaptive noise-floor suppression), not a looping CSS animation. When the captured app moves to the background, its cached macOS app icon slides into an equal 8 px top/left/bottom inset while only the waveform shifts 9 px to the right. Rebinding pulses the icon; a lost target replaces the waveform with `연결 끊김`, stops capture, and never silently retargets another app.
- Explicit-start microphone capture through an AudioWorklet; audio is never routed to an output.
- PCM16 streaming through Electron's Chromium WebSocket stack with server VAD and live `segment` transcript routing. While a session is active, every PCM frame—including silence and ambient sound—is sent; server VAD marks utterance boundaries but does not pause client upload. No long-form audio file is accumulated locally. Stable segments are inserted as they arrive; the final event closes and deduplicates the utterance. The isolated preload owns the socket; the UI page never receives the auth protocol.
- A local Codex auth broker reads the existing `~/.codex/auth.json` session, keeps the active access token in memory, and refreshes only the OAuth token fields when required. Credentials are never copied into this app's settings or logs.
- The PID at `fn`-down is frozen as a capability-scoped session target. While that process is frontmost, an AX observer and a dispatch-time lookup follow the user's currently focused editable element. When the process deactivates, its last valid editor is pinned; after an app switch, text and allowlisted hotkeys continue only to that PID and pinned editor. The helper never rewrites the editor's full `AXValue` and never falls through to a different frontmost app.
- Exact stable-segment/final command matching. A configured command such as `엔터` sends Return as soon as that undelivered segment becomes exact, consumes only the command text, then keeps routing later speech from the same or next utterance. After Return, the helper enters a bounded rebinding state and follows the submitted Electron editor's replacement before delivering the continuation. Manual continuous mode retains its configured allowlist.
- Context correction is **off by default**. In this mode an exact Return command bypasses editor reads, the Responses endpoint, and text replacement, then dispatches Return directly. `SYSTEM / CONTROL` exposes the explicit opt-in toggle. When enabled, the helper reads the bound editor, a stateless `gpt-5.6-luna` Responses request conservatively corrects likely ASR errors through a minimal `correctedText` schema, and any changed text is selected and replaced before Return. The capsule shows a live `CORRECTING 2.4S` clock and distinct success/failure/timeout results. A second Fn press or Escape preempts the serialized action immediately; late responses are discarded and can never replace text or send Return. The correction has a 12-second hard deadline: ordinary failures preserve and promptly submit the original text, while cancellation or timeout suppresses Return.
- Separate Swift Accessibility helper for direct Unicode insertion and allowlisted hotkeys. Input Monitoring permission is not used.
- Local scratch output for checking final transcripts without sending keys to another app.
- Optional macOS launch-at-login; login startup is hidden and always muted.

Local Whisper is shown as a future provider but is intentionally unavailable until a runtime and model are installed.

## Run

```bash
pnpm install
pnpm dev
```

The first launch opens onboarding. Its microphone step calls the macOS permission API only; it does not create an audio stream. Listening remains disabled after setup. With another application's editable field focused, tap `fn` to toggle continuous input or hold it for push-to-talk. `START LISTENING` remains available as an explicit in-app continuous-session control.

Build a local ad-hoc-signed `.app` directory with stable designated requirements:

```bash
pnpm dist:mac
open "release/mac-arm64/Codex Voice Control.app"
```

Onboarding guides the first permission grant. Press `REQUEST ACCESS`, then grant the single **Codex Voice Control** entry under System Settings → Privacy & Security → Accessibility. Return to the app and press `REFRESH STATUS`. Do not look under Input Monitoring; the app does not install an input event tap. You can rerun onboarding later from `SYSTEM / CONTROL`.

`LAUNCH AT LOGIN` is off by default. Enabling it writes `~/Library/LaunchAgents/local.minkyu.CodexVoiceControl.plist` for this user account. It keeps the service available after reboot, but never resumes listening automatically. If you move the `.app`, toggle this setting off and on once to update the stored path.

This local build is ad-hoc signed with explicit, stable designated requirements for the Electron host and native helper. It is not notarized or suitable for distribution to other Macs.

### Accessibility helper identity

The native control process is embedded as `Codex Voice Control.app`, launched independently through macOS LaunchServices, and connected over an authenticated, single-client loopback channel. Its internal bundle identifier remains `local.minkyu.CodexVoiceActionHelper`. The Electron host never requests Accessibility, so a clean installation exposes exactly one **Codex Voice Control** entry. The same process monitors `fn`, retains the captured PID and AX text element behind an unguessable per-session context ID, mutates only that element, and posts allowlisted hotkeys only to that PID. It never activates the target or the Voice Control UI. `REFRESH STATUS` closes the old native process and launches a fresh standalone instance before checking TCC again.

Development builds from before helper v0.5.5 may leave a legacy `Codex Voice Action Helper` row or a CDHash-bound `Codex Voice Control` row in TCC. Reset only `local.minkyu.CodexVoiceActionHelper` once during migration; the replacement row is named `Codex Voice Control` and remains the sole active permission subject.

This Mac currently has no persistent Developer ID signing identity. A default ad-hoc signature synthesizes a designated requirement from the binary CDHash, which changes whenever the Swift helper is rebuilt and invalidates the previous Accessibility grant. The build now embeds the fixed requirements `identifier "local.minkyu.CodexVoiceControl"` and `identifier "local.minkyu.CodexVoiceActionHelper"`, then reseals and verifies the full Electron bundle. Recompiling either binary therefore preserves its TCC identity on this local Mac. `scripts/verify-release-signing.sh` fails if packaging regresses to a CDHash-bound requirement. These identifier-only requirements solve local update continuity but do not authenticate a publisher; a distributed build must use an Apple Developer ID and notarization.

### Dictation transport

The ChatGPT edge currently presents a Cloudflare managed challenge to Node `ws` handshakes, even when their URL, bearer subprotocol, and headers match Codex. The installed Codex desktop app uses Chromium's native `WebSocket`, so this app mirrors that transport in the sandboxed preload. The main process obtains the memory-only token and passes the connection tuple only to that isolated world. The page-facing `window.voiceControl` API receives snapshots and errors, never the token or protocol array.

`pnpm diagnose:dictation` reproduces the sanitized Node-edge result without opening a microphone or starting a dictation session. `pnpm diagnose:dictation:chromium` performs a Chromium handshake only and sends no session frame or audio. `pnpm diagnose:dictation:segment` verifies the production delivery mode, while `pnpm diagnose:dictation:delta` records the server downgrade. Both negotiation probes close immediately without sending audio. On 2026-08-29 the server accepted `segment` directly and downgraded `delta` to `segment`.

## Verification

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm verify:signing
```

Run `pnpm verify:signing` after `pnpm dist:mac` because it validates the packaged app under `release/mac-arm64`. Automated tests never acquire the microphone, generate speech, play audio, or inject keys. Microphone and key-delivery checks are manual only.

## Documents

- [Codex dictation protocol](docs/CODEX_DICTATION_PROTOCOL.md)
- [Voice agent implementation plan](docs/VOICE_AGENT_PLAN.md)
- [Authentication and security boundary](docs/AUTH_AND_SECURITY.md)
- [Generated local app-server schema](research/app-server-schema/codex_app_server_protocol.schemas.json)

## Architecture

- Electron/TypeScript for the authoritative capture coordinator, audio capture, isolated Chromium WebSocket transport, transcript assembly, configuration, and the overlay UI.
- A narrowly scoped Swift helper for macOS Accessibility text insertion, Return, or configured hotkeys.
- A local auth broker for the existing Codex login-token lifecycle and stateless transcript post-edit request.

Authentication material must remain in Codex's existing auth document or the broker's in-memory lease and must never appear in this app's logs, crash reports, settings, or generated documents.
