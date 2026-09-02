# Implementation Map

## Runtime boundary

| Area | Path | Responsibility |
|---|---|---|
| Desktop host | `electron/main.ts` | Window, tray, permissions, IPC |
| Capture coordinator | `electron/services/CaptureCoordinator.ts`, `shared/capture-state.ts` | Authoritative FN/manual capture lifecycle, session and revision ordering |
| Auth and post-edit | `electron/services/CodexAuthBroker.ts` | Existing Codex login, direct stateless Responses HTTP call, Luna Max structured correction |
| Streaming | `electron/RendererDictationTransport.ts` | Chromium WebSocket session in isolated preload, PCM frames, bounded rollover buffer |
| Routing | `electron/services/VoiceController.ts` | State machine, live-focus/pinned target mode, live segments, final reconciliation, outputs, action routing |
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
6. After setup, microphone remains closed. A global `fn` event or the manual button changes the single main-process `CaptureState`; the renderer subscribes to that stream and performs only the requested microphone side effect. Plain `fn` selects live-focus delivery. Holding Control before `fn` selects AX pinning. Release within 350 ms locks either mode continuously; a later tap stops it. A longer hold stops on release. During capture, the AudioWorklet publishes its real RMS input envelope at roughly 20 fps to drive the overlay's ten 2–18 px bars; recording states have no looping CSS waveform.
7. Chromium opens the input stream and reports its actual sample rate. A bounded two-second PCM queue protects the first syllable while the WebSocket connects.
8. The main process reads the existing Codex access token into a memory-only lease and returns a connection tuple only to the isolated preload.
9. The preload opens dictation WSS through Chromium, sends `session.start`, and keeps the token protocol outside the page world.
10. Only after `session.started` does the AudioWorklet connect to the capture source and send PCM directly to the preload transport.
11. The negotiated `segment` stream inserts append-only stable text. In live-focus mode each suffix is a global Unicode event delivered to the key focus that exists at that moment, with no AX lookup or bundle restriction. In pinned mode it is delivered to the frozen AX element even when another application is frontmost.
12. `fn` up either locks continuous mode or closes capture according to the shared gesture state machine. When closing, the overlay changes to processing. A final event deduplicates and closes the utterance. Exact commands follow the same live or pinned route. Only pinned Return commands perform contextual post-edit: the helper reads the frozen field, a direct stateless Luna Max Responses request returns the corrected full text, and any changed result is selected and replaced before Return.

## Capture lifecycle

The Electron main process is the sole owner of desired capture state. `fn` gestures, the in-app button, and the tray stop action all enter `CaptureCoordinator`; React never keeps a second FN mode or capture-ownership flag. The coordinator publishes serializable snapshots with a monotonically increasing `sessionId` and `revision`:

`idle → starting → active → stopping → idle`

Failures pass through `stopping` while renderer-owned media and transport resources close, then settle in `error`. A retry creates a new session. Renderer lifecycle acknowledgements with an older session ID are ignored. The overlay, tray, controls, and microphone executor all subscribe to the same stream. Overlay load callbacks and delayed hides additionally require the exact current session and revision, so completion from one session cannot show or hide the capsule for another.

## Background target binding

The Swift helper reports whether the press was plain `fn` or Control+`fn`; it does not capture a field from the event-tap callback. When a Control+`fn` down will actually start a new session, the main process immediately requests a fresh capture of the frontmost application's PID and focused editable `AXUIElement`. The helper returns only a random context ID plus the bundle ID; the AX object itself never leaves the helper. That context follows the main `CaptureState`, renderer transport, transcript router, and action request. A stop press does not create a context. The registry is keyed by context ID rather than one global active slot, so new sessions never inherit an unreleased target from an older session.

Plain `fn` deliberately skips this registry. Its insertion and hotkey requests carry `targetMode: live`, no context, and an empty bundle list. The helper does not query the focused AX element; it posts the event to the current system key focus. This lets a continuous session follow A → B → any later application as the user moves focus.

For text, the helper revalidates the PID/bundle and captured editable element but never rewrites `AXValue`. Direct AX value mutation is unsafe for controlled Electron contenteditables: it can reset the exposed selection to offset zero and bypass the editor's normal input-state reconciliation. If the captured process is still frontmost, the helper preserves the original global Unicode event path. In the background it restores keyboard focus only on the captured AX element with `AXFocused=true`, without activating the application, and then sets `AXSelectedText`. Chromium maps those attributes to its `kFocus` and `kReplaceSelectedText` editing actions. The helper reads `AXValue` before and after only to verify that the editor actually changed; an AX success code without a value change is treated as failure. It then falls back to independent grapheme key pairs posted to the captured PID and verifies that result as well. Return and other allowlisted hotkeys use the foreground/PID routing decision. Because submitting an Electron composer can clear or replace its AX node while the old node still reports an editable role, Return creates a refresh barrier: the helper waits briefly for the captured app's newly focused editable element, keeps retrying the rebind until continuation insertion succeeds, and never follows focus into a different app. The context is released only after transport and microphone shutdown complete, preserving final transcript delivery while rejecting late requests from an older session.

The API choices follow Apple's [`AXUIElementCreateApplication`](https://developer.apple.com/documentation/applicationservices/1459374-axuielementcreateapplication) and [`CGEvent.postToPid`](https://developer.apple.com/documentation/coregraphics/cgevent/posttopid(_:)) contracts.

## Transcript post-edit

Return commands call `POST https://chatgpt.com/backend-api/codex/responses` directly with `gpt-5.6-luna`, `reasoning.effort: "max"`, `store: false`, and no thread, session, or previous-response identifier. The non-strict JSON schema requires only `correctedText`; unrelated fields are allowed and ignored. The English system prompt preserves the language, script, code-switching, meaning, wording, tone, and detail of the captured field while correcting likely ASR errors.

The native helper reads the frozen element's `AXValue` but never writes `AXValue`. If the corrected text changed, it selects the full editable range with `AXSelectedTextRange`, writes through `AXSelectedText`, and then dispatches Return. While the model is running, the existing capsule shows `CORRECTING`. If post-edit fails, the existing Return behavior still sends the original text.

## Permission sequence

- Microphone: requested by the packaged Electron application only after `START LISTENING` or the first explicit `fn` push-to-talk gesture.
- Accessibility: requested by the embedded native control module only after `REQUEST ACCESS`. Its user-facing macOS name is `Codex Voice Control`; the Electron host never requests this permission. The same grant covers the Fn event tap and destination actions.
- Input Monitoring: not requested and not used.
- Keychain: this app never calls Keychain APIs or launches Codex. It reads Codex's existing auth document directly, keeps the active token in memory, and writes only OAuth-rotated token fields back with mode `0600` when refresh is required.

## Persistence

Settings persist at the existing `codex-voice-control` Electron user-data path with mode `0600` so the Cursay display-name change does not reset configuration. They contain only provider/output options and command definitions. Local packaging preserves the existing signed Accessibility helper and verifies that its signature hash does not change.

`REFRESH STATUS` deliberately disconnects and relaunches the standalone native helper through LaunchServices before calling `AXIsProcessTrusted`. This gives the helper its own macOS permission identity and avoids a running process retaining an outdated status. The helper keeps `local.minkyu.CodexVoiceActionHelper` and its signed binary across Cursay UI updates. A permission reset is a packaging defect in signing or identifier continuity, not an expected update step.

The dictation edge currently challenges Node TLS/WebSocket clients with HTTP 403. Production therefore uses the same Chromium WebSocket class as the installed Codex desktop client. A restricted IPC handler validates that the request originates from the main renderer; the isolated preload creates the socket, erases its local protocol-array copy after construction, and exposes no token-bearing value through `contextBridge`. The renderer CSP allows only `wss://chatgpt.com` for this remote connection.

Launch-at-login is optional and off by default. The packaged app writes a user-owned `~/Library/LaunchAgents/local.minkyu.CodexVoiceControl.plist` only when the user enables the toggle. macOS then starts the app hidden in the menu bar after login with `--launched-at-login`. Removing the toggle deletes the plist. Listening still never starts at login or app launch.

## Test boundary

`pnpm test` covers protocol configuration, event validation, revision/sequence deduplication, exact command safety, the minimal `correctedText` contract, and post-edit ordering. It does not touch media devices or post CGEvents. `pnpm build:native` compiles and signs the helper but does not launch it.
