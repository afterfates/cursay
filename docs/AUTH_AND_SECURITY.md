# Authentication and Security Boundary

## Token broker

The voice service must not parse or copy `~/.codex/auth.json` directly. Instead it launches the bundled or configured `codex app-server` over stdio and asks that process for current authentication state.

OpenAI documents app-server as the JSON-RPC interface for embedding Codex authentication and streamed events in a product: <https://developers.openai.com/codex/app-server>. The dictation token method below is a version-sensitive local desktop method and remains isolated in `CodexAuthBroker`.

Lifecycle:

1. Spawn `codex app-server --listen stdio://`.
2. Send `initialize` with an explicit client name/version.
3. Request `getAuthStatus` with `includeToken: true` and `refreshToken: false`.
4. Hold the access token in one in-memory broker object.
5. Refresh five minutes before JWT expiry, or once after an initial Chromium handshake failure, through `getAuthStatus` with `refreshToken: true`.
6. Replace the old token atomically and retry the transcription socket once.
7. Zero references and terminate the child process on shutdown.

Only `CodexAuthBroker` and the sandboxed preload's `RendererDictationTransport` may handle the raw token. One restricted main-renderer IPC response carries the WebSocket protocol tuple into the preload's isolated world because Chromium must construct the socket. The page world, `window.voiceControl`, snapshots, settings, diagnostics, and logs never receive it. Packaged builds disable renderer DevTools and block navigation/new windows.

## Logging rules

Never log:

- WebSocket protocol arrays.
- Authorization headers.
- JWT claims or account identifiers.
- Audio bytes, Base64 audio, or dictated text in infrastructure logs.
- The contents of `~/.codex/auth.json`.

Allowed structured fields:

- `auth_method=chatgpt`
- `token_present=true|false`
- `token_expiry_bucket=<5m|5-30m|30m+>`
- Endpoint host/path without query strings.
- Event type, sequence number, utterance count, duration, and byte count.

Error objects must be sanitized before logging because WebSocket errors or command arguments may include the subprotocol list.

## Microphone and transcript privacy

- Capture starts only after an explicit user toggle and visible persistent indicator.
- The service may keep the microphone device open while enabled, but must expose an immediate hardware-independent mute/stop control.
- Streaming PCM lives in memory only.
- A local ring buffer should cover at most two seconds for reconnect handoff.
- Persistent WebM history is disabled by default.
- Transcripts are delivered to the selected sink and are not retained by this service unless the user explicitly enables history.
- Automated audio playback, generated speech, or hidden microphone tests are prohibited for this project.
- Connection diagnostics may open and immediately close a WebSocket only when they send no session frame or audio and never acquire a media device.

## Action executor

The main Electron process does not receive broad Accessibility permission. A dedicated Swift helper performs only configured actions.

Every action definition contains:

- An exact command phrase or explicit wake-prefix rule.
- An action kind and fixed key combination or named Codex operation.
- An optional target bundle allowlist.
- A cooldown.
- Whether the spoken command is consumed instead of inserted.
- Whether confirmation is required.

On `fn` down, the helper captures the frontmost application's bundle ID, PID, and focused editable AX element without activating the Voice Control UI. It assigns an unguessable context ID and retains that exact target until the capture lifecycle completes. Text requests must present both that context ID and an allowlist containing the captured bundle. The helper revalidates the process identity and AX element on every request and never mutates the full `AXValue`. While the captured app remains frontmost it preserves the original system event path. In the background it restores focus only within the captured AX element and uses its settable `AXSelectedText` editing action. `AXValue` is read only to verify delivery. If no change is observed, the helper falls back to one extended grapheme per `CGEventPostToPid` key pair and verifies again. Allowlisted hotkeys follow the foreground/PID routing. The helper is launched as an independent embedded `Codex Voice Control.app` through LaunchServices. It keeps the internal identifier `local.minkyu.CodexVoiceActionHelper` while exposing the single user-facing name **Codex Voice Control**. The Electron parent never requests Accessibility.

Electron opens an ephemeral listener bound to `127.0.0.1`, generates a 256-bit random capability, and launches one helper instance with the port and capability. The helper must present that capability as its first frame. The listener closes after the first authenticated connection. Audio and Codex tokens never cross this channel.

The helper receives only bounded text suffixes when direct insertion is selected, never microphone bytes or Codex tokens, and does not log or store the text. This narrow exception is required to insert Unicode without altering the clipboard.

The helper posts events but never monitors global input, so **Accessibility** is required and **Input Monitoring is not required**. The permission prompt is sent only after the user presses `REQUEST ACCESS`.

## Fail-closed behavior

- Unknown WebSocket events do not execute actions.
- Invalid or out-of-order transcript revisions do not commit text.
- Loss or replacement of the captured process/AX element cancels pending text and hotkeys; it never falls back to the currently frontmost app.
- Loss of auth pauses remote transcription while keeping no more than the bounded reconnect buffer.
- App version/protocol mismatch disables the adapter and shows a visible diagnostic.
- No command is inferred from partial transcript deltas in v1; only final utterances can trigger an action.
