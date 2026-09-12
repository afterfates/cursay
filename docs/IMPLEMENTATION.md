# Implementation Map

## Runtime boundary

| Area | Path | Responsibility |
|---|---|---|
| Desktop host | `electron/main.ts` | Window, tray, permissions, IPC |
| Capture coordinator | `electron/services/CaptureCoordinator.ts`, `shared/capture-state.ts` | Authoritative FN/manual capture lifecycle, session and revision ordering |
| Auth and transcription refinement | `electron/services/CodexAuthBroker.ts` | Existing Codex login and direct stateless Responses request using the configured prompt, model, and reasoning effort |
| Streaming | `electron/RendererDictationTransport.ts` | Chromium WebSocket session in isolated preload, PCM frames, bounded rollover buffer |
| Routing | `electron/services/VoiceController.ts` | State machine, live-focus/pinned target mode, live segments, final reconciliation, outputs, action routing |
| Native control | `native/Sources/CodexVoiceActionHelper/main.swift` | Global Fn event tap, single TCC identity, captured AX target registry, background text/PID hotkeys |
| Capture | `public/pcm16-worklet.js` | Adaptive gain and PCM16 conversion, no output node |
| Microphone lifecycle | `src/audio/MicrophoneCapture.ts`, `src/audio/CaptureExecutor.ts` | Suspended audio preparation, direct capture events, and immediate microphone teardown |
| Product UI | `src/App.tsx`, `src/hooks/useCaptureState.ts`, `src/hooks/useCaptureExecutor.ts`, `src/styles.css` | Capture-state subscriptions and control surfaces |
| Pure logic | `shared/` | Protocol codec, transcript assembler, command matcher |

## Start sequence

1. App startup loads non-secret JSON settings and performs non-prompting microphone/helper status reads.
2. An incomplete first run opens the onboarding screen; no permission prompt fires automatically.
   The current onboarding step is stored with non-secret settings so an app restart resumes the same step.
3. The onboarding microphone button calls `systemPreferences.askForMediaAccess` without creating an audio stream.
4. The Accessibility step requests the embedded helper permission and offers a direct System Settings link plus status refresh.
5. The Codex step checks the existing `~/.codex/auth.json` login without opening the microphone or launching Codex.
6. After setup, microphone remains closed. A global `fn` event or the manual button changes the single main-process `CaptureState`; the renderer subscribes to that stream and performs only the requested microphone side effect. Plain `fn` initially selects buffered Refine. Release within 350 ms switches it to continuous live delivery; a later tap stops it. A longer hold refines on release. Holding Control before `fn` selects live AX pinning; tap toggles continuous capture and hold stops on release. During capture, the AudioWorklet publishes its real RMS input envelope to drive the overlay waveform.
7. The hidden manager window disables background throttling. It prepares a suspended AudioContext and its worklet module without requesting microphone access. Capture events reach the executor directly instead of waiting for a React render. Explicit start opens the microphone and connects to the server in parallel using the AudioContext sample rate.
8. The main process reads the existing Codex access token into a memory-only lease and returns a connection tuple only to the isolated preload.
9. The preload opens dictation WSS through Chromium, sends `session.start`, and keeps the token protocol outside the page world.
10. The AudioWorklet connects as soon as the microphone and audio context are ready, and reports capture as active before the server handshake completes. A bounded 30-second PCM queue retains the beginning of speech until `session.started`. Exceeding the buffer stops capture with an error instead of silently dropping the first words. The live waveform reflects microphone activity during connection and reconnection.
11. Continuous and pinned capture insert raw stable segments immediately. Live-focus mode sends each suffix to the current key focus; pinned mode sends it to the captured field. Finals append undelivered text or a separator. Held plain Fn instead buffers the latest segment/final for each utterance and never dispatches text or commands while recording. Mode changes and transcript events share the controller queue, so a short tap flushes provisional speech once before continuing live delivery.
12. Releasing held plain Fn stops microphone tracks immediately and captures a frozen reference to the field focused at release. Pending transcription drains into the recording buffer. After transport shutdown, one refinement request cleans the recording and inserts the result into that field. Continuous, pinned, and manual capture only drain their raw transcription on stop. Starts without captured audio abort their connection; late microphone grants and authentication replies cannot resume capture.
13. At 4 minutes 30 seconds the preload opens a standby server session without interrupting the active socket. It switches at the next utterance boundary, then closes the old session. An unexpected close queues at most two seconds of PCM while a replacement connects. Each activated session resets transport-local sequence deduplication so reused server sequence numbers remain valid.

Background execution follows Electron's [WebPreferences](https://www.electronjs.org/docs/latest/api/structures/web-preferences) contract. Idle audio processing uses [AudioContext.suspend](https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/suspend).

## Capture lifecycle

The Electron main process is the sole owner of desired capture state. `fn` gestures, the in-app button, and the tray stop action all enter `CaptureCoordinator`; React never keeps a second FN mode or capture-ownership flag. Active capture means the microphone is recording, independently of the server connection state. The coordinator publishes serializable snapshots with a monotonically increasing `sessionId` and `revision`:

`idle → starting → active → stopping → idle`

Failures pass through `stopping` while renderer-owned media and transport resources close, then settle in `error`. A retry creates a new session. Renderer lifecycle acknowledgements with an older session ID are ignored. The overlay, tray, controls, microphone executor, and post-processing status all subscribe to the same authoritative streams. Overlay load callbacks and delayed hides additionally require the exact current session and revision, so completion from one session cannot show or hide the capsule for another.

## Background target binding

The Swift helper reports whether the press was plain `fn` or Control+`fn`; it does not capture a field from the event-tap callback. When a Control+`fn` down will actually start a new session, the main process immediately requests a fresh capture of the frontmost application's PID and focused editable `AXUIElement`. The helper returns only a random context ID plus the bundle ID; the AX object itself never leaves the helper. That context follows the main `CaptureState`, renderer transport, transcript router, and action request. Releasing held plain Fn creates a separate frozen context for the eventual refined insertion. The registry is keyed by context ID rather than one global active slot, so new sessions never inherit an unreleased target from an older session.

Continuous plain `fn` skips this registry. Its insertion and hotkey requests carry `targetMode: live`, no context, and an empty bundle list. The helper does not query the focused AX element; it posts the event to the current system key focus. This lets a continuous session follow A → B → any later application as the user moves focus.
Pinned capture also returns validated presentation metadata. Electron resolves the app icon, and context checks prevent stale binding or icon updates from changing a newer session.

The target is a four-state binding owned by the native helper. `foreground` follows the captured process's current editable element using `AXObserver` focus notifications plus a dispatch-time `kAXFocusedUIElementAttribute` lookup. `background` pins the last valid editor observed when `NSWorkspace` reports that process deactivated. `rebinding` covers Return-driven element replacement and temporary AX unavailability without ending capture, so the controller's undelivered-prefix cursor can retry accumulated speech after the exact target recovers. `invalid` is terminal only when the captured process identity is gone. Invalid never falls through to the new frontmost application: main transitions capture to stopping, closes the microphone/transport, and shows a compact visual disconnect state.

For text, the helper revalidates the PID/bundle and active binding but never rewrites `AXValue`. Direct AX value mutation is unsafe for controlled Electron contenteditables: it can reset the exposed selection to offset zero and bypass the editor's normal input-state reconciliation. If the captured process is still frontmost, the helper resolves its current focused editable and preserves the original global Unicode event path. In the background it restores keyboard focus only on the pinned AX element with `AXFocused=true`, without activating the application, and then sets `AXSelectedText`. Chromium maps those attributes to its `kFocus` and `kReplaceSelectedText` editing actions. The helper verifies direct insertion through either an AX value change or selection-range movement. If direct insertion fails, the helper confirms focus using either the exact element's own `AXFocused` attribute or the application's focused-element reference before posting independent grapheme key pairs to the captured PID. The successful PID event post is the delivery boundary because inactive Chromium renderers can keep their AX value and selection caches stale after the DOM has already changed. This avoids rejecting a successful background write while still preventing delivery to another control. A transient failure remains `rebinding` instead of invalidating the capture. Return and other allowlisted hotkeys use the same foreground/PID routing decision. Because submitting an Electron composer can clear or replace its AX node while the old node still reports an editable role, Return creates a refresh barrier: the helper waits for the captured app's newly focused editable element, keeps retrying the rebind until continuation insertion succeeds, and never follows focus into a different app. The context is released only after transport and microphone shutdown complete, preserving final transcript delivery while rejecting late requests from an older session.

The API choices follow Apple's [`AXUIElementCreateApplication`](https://developer.apple.com/documentation/applicationservices/1459374-axuielementcreateapplication) and [`CGEvent.postToPid`](https://developer.apple.com/documentation/coregraphics/cgevent/posttopid(_:)) contracts.

## Held recording refinement

Only `fn-hold` with the live target mode refines. The controller receives capture state before the renderer starts or stops transport. Short-tap classification replays the latest buffered update for each utterance and switches to raw streaming. Holding Control+Fn, tapping Fn continuously, and manual capture never invoke the model, regardless of the legacy `postEditEnabled` setting.

Each held recording buffers transcription in memory, keyed by transport generation and utterance ID. Finals replace provisional text; duplicate finals are ignored. A transport rollover retains earlier utterances even if the server reuses an ID. The buffer is cleared between recordings. Spoken command phrases in this mode are ordinary text.

Release captures the current input field in a frozen native context before waiting for final transcription. This reference never follows later focus changes. After accepted events drain, the controller joins the latest utterance text and sends one stateless Responses request in an escaped `dictation_text` block. Existing editor text is not read for the prompt or sent to the model. Empty recordings skip the request; input above 10,000 UTF-16 code units fails before requesting refinement.

The default prompt and validation live in `shared/post-edit.ts`. The prompt removes fillers, accidental repetition, and abandoned starts, corrects transcription errors, and preserves substantive meaning, tone, and languages. Settings accept a complete custom prompt, model ID, and effort without a compiled allowlist. `default` effort omits `reasoning`. Each request reads the latest saved options once; authentication retries retain those options. Loading the exact former default prompt migrates it to the recording prompt while preserving custom prompts.

The response contains `correctedText`. The controller inserts it once through the frozen target's normal text insertion path, including when the model returns unchanged text. It never replaces the complete field or opens the former field-editing lock. The insertion uses the field's selection when delivery occurs. A missing target fails without falling through to the currently focused app. Success follows an acknowledged Accessibility edit or a successful event dispatch to the validated destination. The helper does not require the editor's cached full `AXValue` to equal a predicted string after insertion; Chromium can expose a stale value even when text was delivered.

The capture capsule shows transcription shutdown and model progress. Fn while stopping, the Cancel refinement button during model processing, helper disconnection, or app shutdown cancels a pending request. A 30-second deadline rejects even a provider that ignores cancellation. A late response cannot insert. Failure, cancellation, and timeout insert nothing; raw utterances remain in the in-memory History, which retains its latest 24 entries.

The last refinement outcome remains visible after the transient indicator disappears. It reports target capture, model invocation, insertion, empty input, cancellation, timeout, or failure. Main stores only the last operation metadata at `refinement-status.json`, with no transcription, prompt, or credentials.

## Permission sequence

- Microphone: requested by the packaged Electron application only after `START LISTENING` or the first explicit `fn` push-to-talk gesture.
- Accessibility: requested by the embedded native control module only after `REQUEST ACCESS`. Its user-facing macOS name is `Codex Voice Control`; the Electron host never requests this permission. The same grant covers the Fn event tap and destination actions.
- Input Monitoring: not requested and not used.
- Keychain: this app never calls Keychain APIs or launches Codex. It reads Codex's existing auth document directly, keeps the active token in memory, and writes only OAuth-rotated token fields back with mode `0600` when refresh is required.

## Persistence

Settings persist at the existing `codex-voice-control` Electron user-data path with mode `0600` so the Cursay display-name change does not reset configuration. They contain only provider, output, Refine, and command options. `pnpm dist:mac` signs both TCC clients with stable identifier-based designated requirements and verifies the packaged bundle.

`REFRESH STATUS` deliberately disconnects and relaunches the standalone native helper through LaunchServices before calling `AXIsProcessTrusted`. A permission reset after an update is a signing or identifier-continuity defect, not an expected setup step. Identifier-only local requirements preserve update continuity but do not authenticate a publisher; distribution requires Developer ID signing and notarization.

The dictation edge currently challenges Node TLS/WebSocket clients with HTTP 403. Production therefore uses the same Chromium WebSocket class as the installed Codex desktop client. A restricted IPC handler validates that the request originates from the main renderer; the isolated preload creates the socket, erases its local protocol-array copy after construction, and exposes no token-bearing value through `contextBridge`. The renderer CSP allows only `wss://chatgpt.com` for this remote connection.

Launch-at-login is optional and off by default. The packaged app writes a user-owned `~/Library/LaunchAgents/local.minkyu.CodexVoiceControl.plist` only when the user enables the toggle. macOS then starts the app hidden in the menu bar after login with `--launched-at-login`. Removing the toggle deletes the plist. Listening still never starts at login or app launch.

## Test boundary

`pnpm test` covers protocol configuration, event validation, revision/sequence deduplication, exact command safety, cooldown, secret redaction, the minimal `correctedText` contract, held buffering, short-tap transitions, raw continuous/pinned/manual delivery, final drain, transport rollover, frozen insertion targets, settings migration, model failures, deadlines, and cancellation. It does not touch media devices, call the refinement endpoint, or post CGEvents. `pnpm build:native` compiles and signs the helper but does not launch it. `pnpm verify:signing` validates only packaged code signatures and designated requirements; it does not request TCC permissions.
