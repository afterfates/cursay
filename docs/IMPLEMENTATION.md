# Implementation Map

## Runtime boundary

| Area | Path | Responsibility |
|---|---|---|
| Desktop host | `electron/main.ts` | Window, tray, permissions, IPC |
| Capture coordinator | `electron/services/CaptureCoordinator.ts`, `shared/capture-state.ts` | Authoritative FN/manual capture lifecycle, session and revision ordering |
| Auth and post-edit | `electron/services/CodexAuthBroker.ts` | Existing Codex login, direct stateless Responses HTTP call, Luna Max structured correction |
| Streaming | `electron/RendererDictationTransport.ts` | Chromium WebSocket session in isolated preload, PCM frames, bounded rollover buffer |
| Routing | `electron/services/VoiceController.ts` | State machine, frozen Fn target, live segments, final reconciliation, outputs, action routing |
| Native control | `native/Sources/CodexVoiceActionHelper/main.swift` | Global Fn event tap, single TCC identity, captured AX target registry, background text/PID hotkeys |
| Capture | `public/pcm16-worklet.js` | Adaptive gain and PCM16 conversion, no output node |
| Product UI | `src/App.tsx`, `src/hooks/useCaptureState.ts`, `src/hooks/useCaptureExecutor.ts`, `src/styles.css` | Capture-state subscriber, microphone side-effect executor, and control surfaces |
| Pure logic | `shared/` | Protocol codec, transcript assembler, command matcher |

## Start sequence

1. App startup loads non-secret JSON settings and performs non-prompting microphone/helper status reads.
2. An incomplete first run opens the onboarding screen; no permission prompt fires automatically.
   The current onboarding step is stored with non-secret settings so an app restart resumes the same step.
3. The onboarding microphone button calls `systemPreferences.askForMediaAccess` without creating an audio stream.
4. The Accessibility step requests the embedded helper permission and offers a direct System Settings link plus status refresh.
5. The Codex step checks the existing `~/.codex/auth.json` login without opening the microphone or launching Codex.
6. After setup, microphone remains closed. A global `fn` event or the manual button changes the single main-process `CaptureState`; the renderer subscribes to that stream and performs only the requested microphone side effect. Release within 350 ms locks continuous mode; the next Fn-down stops it immediately. A longer hold stops on release. During capture, the AudioWorklet publishes its real RMS input envelope at roughly 20 fps to drive the overlay's ten 2–18 px bars; recording states have no looping CSS waveform.
7. Chromium opens the input stream and reports its actual sample rate. A bounded two-second PCM queue protects the first syllable while the WebSocket connects.
8. The main process reads the existing Codex access token into a memory-only lease and returns a connection tuple only to the isolated preload.
9. The preload opens dictation WSS through Chromium, sends `session.start`, and keeps the token protocol outside the page world.
10. Only after `session.started` does the AudioWorklet connect to the capture source and send PCM directly to the preload transport.
11. The negotiated `segment` stream inserts append-only stable text into the current target binding: the user's focused editor while the captured PID is foreground, or the editor pinned when that PID moved to the background. Server VAD keeps the microphone session open.
12. `fn` up either locks continuous mode or closes a held capture according to the shared gesture state machine; Fn-down closes an already continuous capture. Closing hides the overlay immediately and aborts any pending command before renderer media teardown joins the serialized stream queue. A final event deduplicates and closes the utterance. Exact commands may fire from an undelivered stable segment or the final event and use the same frozen target. Before a Return command, the helper reads the currently bound field, a direct stateless Luna Max Responses request returns the corrected full text, and any changed result is selected and replaced before Return.

## Capture lifecycle

The Electron main process is the sole owner of desired capture state. `fn` gestures, the in-app button, and the tray stop action all enter `CaptureCoordinator`; React never keeps a second FN mode or capture-ownership flag. The coordinator publishes serializable snapshots with a monotonically increasing `sessionId` and `revision`:

`idle → starting → active → stopping → idle`

Failures pass through `stopping` while renderer-owned media and transport resources close, then settle in `error`. A retry creates a new session. Renderer lifecycle acknowledgements with an older session ID are ignored. The overlay, tray, controls, microphone executor, and post-processing status all subscribe to the same authoritative streams. Overlay load callbacks and delayed hides additionally require the exact current session and revision, so completion from one session cannot show or hide the capsule for another.

## Background target binding

The Swift helper captures the frontmost application's PID and its focused editable `AXUIElement` on the first FN-down. The helper returns a random context ID plus validated presentation metadata (bundle ID, localized name, and bundle path); the AX object itself never leaves the helper. Electron resolves and caches a small macOS icon from that bundle path. The context, target-binding state, name, and icon flow through the authoritative main `CaptureState`; session ID, revision, and context checks discard stale UI updates. The second FN tap reuses the original context even if another application is now frontmost.

The target is a four-state binding owned by the native helper. `foreground` follows the captured process's current editable element using `AXObserver` focus notifications plus a dispatch-time `kAXFocusedUIElementAttribute` lookup. `background` pins the last valid editor observed when `NSWorkspace` reports that process deactivated. `rebinding` is a bounded same-PID window after Return or another editor-replacing action. `invalid` is terminal for the capture session when the process terminates or no editable target can be recovered. Invalid never falls through to the new frontmost application: main transitions capture to stopping, closes the microphone/transport, and shows a compact visual disconnect state.

For text, the helper revalidates the PID/bundle and active binding but never rewrites `AXValue`. Direct AX value mutation is unsafe for controlled Electron contenteditables: it can reset the exposed selection to offset zero and bypass the editor's normal input-state reconciliation. If the captured process is still frontmost, the helper resolves its current focused editable and preserves the original global Unicode event path. In the background it restores keyboard focus only on the pinned AX element with `AXFocused=true`, without activating the application, and then sets `AXSelectedText`. Chromium maps those attributes to its `kFocus` and `kReplaceSelectedText` editing actions. The helper reads `AXValue` before and after only to verify that the editor actually changed; an AX success code without a value change is treated as failure. It then falls back to independent grapheme key pairs posted to the captured PID and verifies that result as well. Return and other allowlisted hotkeys use the foreground/PID routing decision. Because submitting an Electron composer can clear or replace its AX node while the old node still reports an editable role, Return creates a refresh barrier: the helper waits briefly for the captured app's newly focused editable element, keeps retrying the rebind until continuation insertion succeeds, and never follows focus into a different app. The context is released only after transport and microphone shutdown complete, preserving final transcript delivery while rejecting late requests from an older session.

The API choices follow Apple's [`AXUIElementCreateApplication`](https://developer.apple.com/documentation/applicationservices/1459374-axuielementcreateapplication) and [`CGEvent.postToPid`](https://developer.apple.com/documentation/coregraphics/cgevent/posttopid(_:)) contracts.

## Transcript post-edit

Context correction is disabled by default and exposed as an explicit opt-in setting. With it off, Return commands skip the editor read, network request, and replacement path and dispatch Return immediately. When enabled, Return commands call `POST https://chatgpt.com/backend-api/codex/responses` directly with `gpt-5.6-luna`, `reasoning.effort: "max"`, `store: false`, and no thread, session, or previous-response identifier. The non-strict JSON schema requires only `correctedText`; unrelated fields are allowed and ignored. The English system prompt preserves the language, script, code-switching, meaning, wording, tone, and detail of the captured field while correcting likely ASR errors.

The native helper reads the frozen element's `AXValue` but never writes `AXValue`. If the corrected text changed, it selects the full editable range with `AXSelectedTextRange`, writes through `AXSelectedText`, and then dispatches Return. While the model is running, the capsule shows elapsed time such as `CORRECTING 2.4S`; completion, ordinary failure, and timeout have separate states. The direct request shares an AbortSignal with the command and has a 12-second total deadline. Fn stop, manual stop, or the Escape shortcut aborts outside the serialized transcript queue and invalidates the operation identity, so a late response cannot replace text or dispatch Return. Ordinary non-timeout failures retain fail-open submission of the original text; cancellation and timeout are fail-closed and suppress Return.

## Permission sequence

- Microphone: requested by the packaged Electron application only after `START LISTENING` or the first explicit `fn` push-to-talk gesture.
- Accessibility: requested by the embedded native control module only after `REQUEST ACCESS`. Its user-facing macOS name is `Codex Voice Control`; the Electron host never requests this permission. The same grant covers the Fn event tap and destination actions.
- Input Monitoring: not requested and not used.
- Keychain: this app never calls Keychain APIs or launches Codex. It reads Codex's existing auth document directly, keeps the active token in memory, and writes only OAuth-rotated token fields back with mode `0600` when refresh is required.

## Persistence

Settings persist at Electron's `userData/settings.json` with mode `0600`. They contain only provider/output options and command definitions. `pnpm dist:mac` ad-hoc signs the complete local bundle, embeds explicit stable designated requirements for both TCC clients, and verifies the recursive resource seal. macOS therefore recognizes rebuilt local host/helper binaries as updates instead of binding their permission to a one-build CDHash. `pnpm verify:signing` rejects a packaged app if either requirement regresses.

`REFRESH STATUS` deliberately disconnects and relaunches the standalone native helper through LaunchServices before calling `AXIsProcessTrusted`. This gives the helper its own macOS TCC identity and avoids a running process retaining the pre-grant result. The helper uses a distinct internal identifier but the same user-facing product name, so System Settings exposes one `Codex Voice Control` row on a clean install. Builds older than helper v0.5.5 used the default ad-hoc CDHash requirement and need one migration reset/regrant. Later rebuilds retain the fixed helper requirement. Because the local requirement is identifier-only rather than certificate-anchored, it provides update continuity but not publisher authentication; distribution requires Developer ID signing and notarization.

The dictation edge currently challenges Node TLS/WebSocket clients with HTTP 403. Production therefore uses the same Chromium WebSocket class as the installed Codex desktop client. A restricted IPC handler validates that the request originates from the main renderer; the isolated preload creates the socket, erases its local protocol-array copy after construction, and exposes no token-bearing value through `contextBridge`. The renderer CSP allows only `wss://chatgpt.com` for this remote connection.

Launch-at-login is optional and off by default. The packaged app writes a user-owned `~/Library/LaunchAgents/local.minkyu.CodexVoiceControl.plist` only when the user enables the toggle. macOS then starts the app hidden in the menu bar after login with `--launched-at-login`. Removing the toggle deletes the plist. Listening still never starts at login or app launch.

## Test boundary

`pnpm test` covers protocol configuration, event validation, revision/sequence deduplication, exact command safety, cooldown, secret redaction, the minimal `correctedText` contract, post-edit ordering, cancellation preemption, stop-queue preemption, and timeout suppression of Return. It does not touch media devices, call the post-edit endpoint, or post CGEvents. `pnpm build:native` compiles and signs the helper but does not launch it. `pnpm verify:signing` validates only packaged code signatures and designated requirements; it does not request TCC permissions.
