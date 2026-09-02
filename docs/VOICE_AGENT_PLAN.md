# Voice Agent Implementation Plan

## Product behavior

The primary interaction is a hybrid global `fn` gesture with two target modes. Plain `fn` follows the current keyboard focus without AX pinning. Holding Control before `fn` freezes the frontmost editable AX field for the session. A short tap locks the selected mode on until the next tap; a longer hold uses momentary push-to-talk and ends on release. Both target modes show a non-activating overlay and use the same microphone/streaming path.

The application has two independent output paths:

1. **Dictation path** — append stable segment text and a deduplicated final to either the live key focus or the AX target frozen by Control+`fn`.
2. **Command path** — recognize an exact macro utterance and dispatch its hotkey through the same live or pinned route.

Commands never depend on stopping the recording session.

## Recommended architecture

```text
Microphone
  -> AudioWorklet (mono Float32)
  -> adaptive gain + PCM16
  -> bounded 2 s ring buffer
  -> CodexDictationAdapter (WebSocket)
  -> UtteranceAssembler
       -> CommandRouter -> Swift Action Helper / Codex Agent Bridge
       -> DictationSink -> active editor or selected agent composer
```

Components:

### Electron/TypeScript host

- Menu-bar application and always-visible listening indicator.
- Chromium audio capture and AudioWorklet.
- Codex app-server child-process lifecycle.
- Dictation WebSocket adapter.
- Transcript state machine and command matcher.
- Configuration UI and diagnostics.
- Existing paper-trading monitor design tokens can be reused when the UI phase begins.

### Swift action helper

- Small signed macOS helper with Accessibility permission.
- Executes only named, preconfigured actions received over authenticated local IPC.
- Captures a fresh PID/AX element capability only for a new Control+FN session and revalidates it on every pinned action.
- Receives only bounded insertion suffixes; it never receives microphone data or Codex tokens.

### Codex agent bridge

- Starts with read/list operations against local app-server schemas.
- Later supports explicit, named commands for starting, steering, queuing, or interrupting Codex tasks.
- Keeps UI hotkeys as a fallback for applications without an agent API.
- Does not assume that a separately launched app-server can mutate a live task owned by another process; ownership/concurrency is validated during its own milestone.

## Transcript state machine

States:

```text
Disabled
  -> Connecting
  -> Listening
  -> SpeechActive(utteranceId)
  -> AwaitingFinal(utteranceId)
  -> RouteFinal
       -> CommitDictation
       -> ExecuteCommand
  -> Listening
```

Parallel session rollover states:

```text
ActiveSession
  -> PreconnectingReplacement at ~4m30s
  -> SwitchAtUtteranceBoundary
  -> ReplayOnlyUnsentRingBuffer
  -> CloseOldSession
```

Assembler rules:

- Track `sequence_no` globally and `revision` per utterance.
- Ignore duplicate or older revisions.
- Commit only `transcript.final` in v1.
- Join normal utterances with context-sensitive spacing.
- Preserve paragraph/command punctuation produced by transcription.
- Never execute a command from `delta` or `segment` events.
- Deduplicate reconnect overlap using utterance IDs where available and normalized suffix/prefix comparison otherwise.

## Command model

Three matching modes cover the requested behavior without making normal speech dangerous:

### Exact utterance macro

The entire final utterance must match a configured phrase.

```text
"누룽지" -> press Return in Codex
"펌킨"   -> toggle a selected hotkey
```

This is suitable for unusual single-word commands. The utterance is consumed and not inserted.

### Wake prefix plus command

```text
"오케이 오픈AI, 전송"     -> Return
"오케이 오픈AI, 작업 중지" -> interrupt selected Codex task
```

The configured prefix and command are consumed. Any unrecognized remainder is not executed and is shown for confirmation.

### Wake window

An exact wake utterance opens a short command window:

```text
User: "누룽지"
App:  command window armed for 5 seconds
User: "현재 코덱스에 전송"
```

The visible indicator changes while armed. This mode is useful for longer commands and reduces accidental triggers.

Each command entry will include:

```json
{
  "id": "codex-send",
  "phrases": ["누룽지", "오케이 오픈AI 전송"],
  "match": "exact-segment-or-final",
  "consumeTranscript": true,
  "cooldownMs": 1000,
  "targetBundleIds": ["com.openai.codex"],
  "action": {
    "type": "hotkey",
    "key": "return",
    "modifiers": []
  }
}
```

Fuzzy matching is off by default. Optional alias normalization may handle spacing and punctuation, but it must not turn arbitrary near-matches into commands.

## Delivery modes

### Fast mode — default

- Server VAD silence: 500–700 ms.
- Request `segment` delivery and append stable segment text as it arrives.
- Use `transcript.final` to close the utterance and append only any unseen suffix.
- Hold any undelivered segment that is still an exact-command prefix; fire once that stable segment is exact, with final as the fallback path.
- No cleanup model call.
- Expected feel: streaming phrase chunks during speech, then immediate finalization after a natural pause.

### Polished mode

- Wait for final utterance.
- Call the Codex transcript-cleanup response route.
- Commit once cleanup completes or a strict timeout expires.
- Never insert raw text and then rewrite it in another app; that is too fragile.

### Preview and correction boundary

- `segment` is the negotiated production ceiling; `delta` is downgraded by the current backend.
- Append-only destination editors receive only suffixes that can be proven non-duplicative.
- A divergent final revision remains visible in the ledger but is not destructively rewritten in another app.
- Commands are never executed before `transcript.final`.

## Milestones

### M0 — Protocol and auth harness

Deliverables:

- TypeScript app-server stdio client.
- Memory-only token broker with redacted diagnostics.
- WebSocket session codec and event validation.
- Unit tests for frames, ordering, revisions, redaction, and rollover.

Exit criteria:

- Auth can be acquired/refreshed without reading or printing credential files.
- WebSocket handshake and `session.started` work without microphone capture.
- No audio is played, generated, or captured during automated tests.

### M1 — Continuous dictation core

Deliverables:

- Explicit microphone-enable UI.
- AudioWorklet PCM16 encoder and adaptive gain.
- Continuous WebSocket session with server VAD.
- Final-only utterance assembler.
- Five-minute seamless session rollover.

Exit criteria:

- User-driven manual speech produces multiple final utterances across pauses without reopening the microphone.
- No automated voice or playback test is used.
- Disconnects do not duplicate committed text.

### M2 — Dictation sinks

Deliverables:

- Internal scratch composer for safe observation.
- Captured-field background text insertion through the Swift helper.
- Codex-only sink and per-app allowlist.
- Optional raw versus polished mode.

Exit criteria:

- Text goes only to the selected editable target.
- Switching to another app does not retarget insertion; loss of the captured process or AX element fails closed.

### M3 — Spoken command router

Deliverables:

- Exact macro, wake-prefix, and wake-window modes.
- Config UI for phrases, target apps, hotkeys, consumption, cooldown, and confirmation.
- Visible command execution log containing command IDs only, never raw audio.

Exit criteria:

- Commands trigger only from final utterances.
- The trigger phrase is not inserted when configured to be consumed.
- Ordinary dictation containing a trigger word inside a longer sentence does not fire exact macros.

### M4 — Codex task control

Deliverables:

- Task discovery and selection through Codex app-server.
- Named operations: create/start, send/queue, steer, interrupt, resume, and status.
- Active-task targeting rules and confirmation for destructive operations.

Exit criteria:

- Voice commands address an explicit task identity, not whichever window happened to have focus.
- Concurrent ownership with the desktop app is tested and handled visibly.

### M5 — Other agent adapters

Deliverables:

- Adapter interface for additional CLI/app agents.
- Per-agent capabilities and action allowlists.
- Routing phrases such as “코덱스에게”, “클로드에게”, or a user-defined agent name.

Exit criteria:

- Unsupported operations fail visibly without falling back to an unrelated hotkey.

## First implementation slice

The smallest useful build is M0 + M1 + a Codex-only scratch sink:

1. Start the service manually.
2. Enable the microphone explicitly.
3. Keep one capture stream open.
4. Let 500 ms server VAD produce final utterances.
5. Keep transcripts in the local ledger only; the system overlay shows a compact waveform/status with no transcript or process name.
6. Do not inject text or hotkeys yet.
7. Once segmentation quality is accepted manually, add the Swift Codex sink and command router.

This isolates transcription quality and latency from Accessibility/hotkey problems, which were the source of the previous unreliable behavior.

## Open validation items

- Whether `transcript_delivery_mode: segment` or `delta` is accepted by the current backend. Not required for v1.
- Exact behavior when an utterance reaches the 30-second maximum without silence.
- Whether a replacement session can overlap briefly without service-side concurrency rejection.
- Live-task ownership behavior when a separate app-server tries to control a task already active in the desktop app.
- Recognition reliability for arbitrary Korean wake words; exact stable-segment/final matching will be evaluated before adding any fuzzy matcher.
