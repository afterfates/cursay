# Cursay

A macOS voice-input app for Codex-backed live transcription, exact spoken commands, and system-wide text delivery. Plain `fn` follows the current keyboard focus without pinning an input field; hold Control first and press `fn` to pin the current editable Accessibility field for the session. A short tap locks either mode on until the next `fn` tap, while a hold is momentary push-to-talk. Neither mode activates an application.

## Current build

- First-run onboarding for microphone permission, Accessibility helper permission, and Codex session verification.
- Cursay menu-bar popover, editorial management window, and non-activating capture capsule.
- Two global target modes in the same Accessibility helper used for text and hotkeys: plain `fn` posts each result to the current key focus, while Control+`fn` captures a PID/AX field capability. A tap toggles continuous input and a hold is push-to-talk in both modes.
- One main-process `CaptureState` stream owns `idle → starting → active → stopping → idle/error` for FN, manual controls, microphone execution, tray, and overlay. Session/revision guards discard late lifecycle messages and prevent an old hide timer from affecting a newer capture.
- A non-activating, click-through 92×34 px waveform overlay at the top of the active display. Its ten bars are driven by the live microphone RMS envelope at roughly 20 fps (2–18 px with adaptive noise-floor suppression), not a looping CSS animation. It shows no transcript or process name and never steals focus from the destination app.
- Explicit-start microphone capture through an AudioWorklet; audio is never routed to an output.
- PCM16 streaming through Electron's Chromium WebSocket stack with server VAD and live `segment` transcript routing. While a session is active, every PCM frame—including silence and ambient sound—is sent; server VAD marks utterance boundaries but does not pause client upload. No long-form audio file is accumulated locally. Stable segments are inserted as they arrive; the final event closes and deduplicates the utterance. The isolated preload owns the socket; the UI page never receives the auth protocol.
- Memory-only Codex token broker through the bundled `codex app-server`.
- Plain `fn` carries no PID, bundle allowlist, or AX context, so every text suffix and spoken hotkey follows whichever application has key focus at delivery time. Control+`fn` creates a fresh capability-scoped PID/AX target for every new session. While pinned, the original foreground path is preserved when that process is frontmost; after an app switch, the same events and allowlisted hotkeys are posted only to the captured PID. The helper never rewrites the editor's full `AXValue`.
- Exact stable-segment/final command matching. A configured command such as `엔터` sends Return as soon as that undelivered segment becomes exact, consumes only the command text, then keeps routing later speech from the same or next utterance. After Return, the helper waits for and rebinds the submitted Electron editor before delivering the continuation. Manual continuous mode retains its configured allowlist.
- Separate Swift Accessibility helper for direct Unicode insertion and allowlisted hotkeys. Input Monitoring permission is not used.
- Local scratch output for checking final transcripts without sending keys to another app.
- Optional macOS launch-at-login; login startup is hidden and always muted.

Local Whisper is shown as a future provider but is intentionally unavailable until a runtime and model are installed.

## Run

```bash
pnpm install
pnpm dev
```

The first launch opens onboarding. Its microphone step calls the macOS permission API only; it does not create an audio stream. Listening remains disabled after setup. Tap or hold plain `fn` for live-focus input. Hold Control first, then tap or hold `fn`, when the current editable field must remain pinned across application switches. `START LISTENING` remains available as an explicit in-app continuous-session control.

Build a local ad-hoc-signed `.app` directory:

```bash
pnpm dist:mac
open "release/mac-arm64/Cursay.app"
```

Onboarding guides the first permission grant. Choose `Request access`, then grant the retained **Codex Voice Control** helper entry under System Settings → Privacy & Security → Accessibility. Return to Cursay and choose `Refresh status`. Do not look under Input Monitoring; the app does not install an input event tap. You can rerun onboarding later from Settings → Privacy.

`LAUNCH AT LOGIN` is off by default. Enabling it writes `~/Library/LaunchAgents/local.minkyu.CodexVoiceControl.plist` for this user account. It keeps the service available after reboot, but never resumes listening automatically. If you move the `.app`, toggle this setting off and on once to update the stored path.

This local build is ad-hoc signed for stable macOS bundle identity on this Mac; it is not notarized for distribution to other Macs.

### Accessibility helper identity

The native control process remains embedded as `Codex Voice Control.app`, launched independently through macOS LaunchServices, and connected over an authenticated, single-client loopback channel. Its bundle identifier remains `local.minkyu.CodexVoiceActionHelper` so the existing Accessibility permission subject does not change during the Cursay rebrand. The Electron host never requests Accessibility. The helper monitors `fn` and its Control modifier. Plain `fn` uses stateless global delivery; Control+`fn` retains a captured process and Accessibility element behind an unguessable context ID. Contexts are stored independently and released by session ID, so a late old-session cleanup cannot replace or expire a newer target. It never activates the target or the Cursay UI.

Development builds from before helper v0.4 may leave a legacy `Codex Voice Action Helper` row in TCC. Reset only `local.minkyu.CodexVoiceActionHelper` once during migration; the replacement row is named `Codex Voice Control` and remains the sole active permission subject.

Local UI packaging preserves the installed, signed helper binary and verifies that its signature hash is unchanged. A package operation fails if it would replace that permission subject. If a permission disappears after an update, treat it as a signing or identifier continuity failure and fix that cause.

### Dictation transport

The ChatGPT edge currently presents a Cloudflare managed challenge to Node `ws` handshakes, even when their URL, bearer subprotocol, and headers match Codex. The installed Codex desktop app uses Chromium's native `WebSocket`, so this app mirrors that transport in the sandboxed preload. The main process obtains the memory-only token and passes the connection tuple only to that isolated world. The page-facing `window.voiceControl` API receives snapshots and errors, never the token or protocol array.

`pnpm diagnose:dictation` reproduces the sanitized Node-edge result without opening a microphone or starting a dictation session. `pnpm diagnose:dictation:chromium` performs a Chromium handshake only and sends no session frame or audio. `pnpm diagnose:dictation:segment` verifies the production delivery mode, while `pnpm diagnose:dictation:delta` records the server downgrade. Both negotiation probes close immediately without sending audio. On 2026-08-29 the server accepted `segment` directly and downgraded `delta` to `segment`.

## Verification

```bash
pnpm typecheck
pnpm test
pnpm build
```

Automated tests never acquire the microphone, generate speech, play audio, or inject keys. Microphone and key-delivery checks are manual only.

## Documents

- [Codex dictation protocol](docs/CODEX_DICTATION_PROTOCOL.md)
- [Voice agent implementation plan](docs/VOICE_AGENT_PLAN.md)
- [Authentication and security boundary](docs/AUTH_AND_SECURITY.md)
- [Generated local app-server schema](research/app-server-schema/codex_app_server_protocol.schemas.json)

## Architecture

- Electron/TypeScript for the authoritative capture coordinator, audio capture, isolated Chromium WebSocket transport, transcript assembly, configuration, and the overlay UI.
- A narrowly scoped Swift helper for macOS Accessibility text insertion, Return, or configured hotkeys.
- A local `codex app-server` child process for the Codex login-token lifecycle.

Authentication material must remain memory-only and must never appear in logs, crash reports, configuration, or generated documents.
