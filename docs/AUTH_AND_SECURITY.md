# Authentication and Security Boundary

## Token broker

The voice service reuses the user's existing Codex ChatGPT login without launching Codex, app-server, or an agent harness. `CodexAuthBroker` is the only component that reads `~/.codex/auth.json`; it extracts the access token and account ID into a memory-only lease.

Lifecycle:

1. Read the existing access token, refresh token, and account ID from `~/.codex/auth.json`.
2. Hold the access token and account ID in one in-memory broker object.
3. Refresh five minutes before JWT expiry, or once after an initial HTTP/WebSocket 401, by posting the refresh token to `https://auth.openai.com/oauth/token` with the same public OAuth client ID used by Codex.
4. Persist only the rotated token fields and `last_refresh` back to the same auth document with mode `0600`.
5. Replace the memory lease and retry the rejected request once.
6. Drop the memory lease on shutdown.

Only `CodexAuthBroker` and the sandboxed preload's `RendererDictationTransport` may handle the raw token. One restricted main-renderer IPC response carries the WebSocket protocol tuple into the preload's isolated world because Chromium must construct the socket. The page world, `window.voiceControl`, snapshots, settings, diagnostics, and logs never receive it. Packaged builds disable renderer DevTools and block navigation/new windows.

Releasing held plain Fn sends one stateless refinement request directly to `https://chatgpt.com/backend-api/codex/responses` after transcription finishes. It sets `store: false`, sends no thread/session/previous-response identifier, and reads the structured result from SSE. Only the current recording is included in `dictation_text`; existing editor text is never sent. The only result field consumed is `correctedText`; the schema is non-strict so unrelated model fields are ignored. Continuous and pinned modes do not call this endpoint. Raw held transcripts remain in the bounded in-memory History; disk diagnostics contain only the latest operation metadata.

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

Plain `fn` is an explicitly unrestricted live-focus mode: text and hotkey requests carry no PID or AX context and are posted to the system key focus that exists when each result is delivered. Control+`fn` is the capability-scoped mode. Only when that chord will start a new session does the host ask the helper to capture the frontmost application's bundle ID, PID, and focused editable AX element without activating the Voice Control UI. It assigns a fresh unguessable context ID and retains that exact target until the matching capture lifecycle completes. Text requests must present both that context ID and an allowlist containing the captured bundle. The helper revalidates the process identity and AX element on every request and never mutates the full `AXValue`. While the captured app remains frontmost it preserves the original system event path. In the background it restores focus only within the captured AX element and uses its settable `AXSelectedText` editing action. `AXValue` is read only to verify delivery. If no change is observed, the helper falls back to one extended grapheme per `CGEventPostToPid` key pair and verifies again. Allowlisted hotkeys follow the foreground/PID routing. Independent context records prevent a delayed old-session release from replacing or expiring a new target. The helper is launched as an independent embedded `Codex Voice Control.app` through LaunchServices. It keeps the internal identifier `local.minkyu.CodexVoiceActionHelper` while exposing the single user-facing name **Codex Voice Control**. The Electron parent never requests Accessibility.

Electron opens an ephemeral listener bound to `127.0.0.1`, generates a 256-bit random capability, and launches one helper instance with the port and capability. The helper must present that capability as its first frame. The listener closes after the first authenticated connection. Audio and Codex tokens never cross this channel.

The helper receives only bounded text suffixes when direct insertion is selected, never microphone bytes or Codex tokens, and does not log or store the text. This narrow exception is required to insert Unicode without altering the clipboard.

The helper posts events but never monitors global input, so **Accessibility** is required and **Input Monitoring is not required**. The permission prompt is sent only after the user presses `REQUEST ACCESS`.

## Fail-closed behavior

- Unknown WebSocket events do not execute actions.
- Invalid or out-of-order transcript revisions do not commit text.
- Temporary loss or replacement of the captured AX element keeps the exact process context in `rebinding` so undelivered text can retry after recovery. Process termination cancels pending text and hotkeys; neither path falls back to the currently frontmost app.
- Loss of auth pauses remote transcription while keeping no more than the bounded reconnect buffer.
- App version/protocol mismatch disables the adapter and shows a visible diagnostic.
- No command is inferred from partial transcript deltas in v1; only final utterances can trigger an action.
