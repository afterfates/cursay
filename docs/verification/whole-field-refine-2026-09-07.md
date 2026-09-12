# Whole-field Refine verification — 2026-09-07

Refine runs once after recording ends. Recording always delivers raw transcription in real time. At stop, Cursay captures the currently focused field, completes pending transcription, then refines all text in that field, including typed and pasted content.

## Automated checks

- 91 tests passed across 13 files.
- TypeScript checks, native Swift build, packaged macOS build, signature checks, and `git diff --check` passed.
- Integration cases cover raw streaming with Refine on and off, no model calls at utterance boundaries, stop-time field capture, delayed native insertion acknowledgements, complete manual text inclusion, one model call, focus changes, stale-value rejection, empty fields, provider failures, timeout, cancellation, and lock release.

## Native UI checks

The local verification app used the production VoiceController, ActionBridge, and native helper with controlled transcript events and a mock model. It did not open a microphone or send network requests. All UI actions used computer-use controls.

- Raw segments appeared immediately in a real Electron textarea while model calls remained zero.
- The final transcript reached the field before the complete text was supplied to the model once.
- Existing paragraphs and new transcription were replaced together. The entered typo “I has a meeting tomorow.” became “I have a meeting tomorrow.” without losing the existing paragraph.
- The native field overlay showed an animated progress indicator and a cancel button over the input field.
- A keypress during refinement left the field unchanged. Clicking the overlay cancel button preserved the original text and allowed subsequent key input.
- Whole-field replacement also completed while the process-specific keyboard filter was active.
- An initial test copy made from the packaged runtime failed to launch. Verification used a separate, unmodified development runtime. The verification apps are closed.

## Installed build

- Installed application: `/Applications/Cursay.app`.
- Native helper version: 0.6.19.
- Installed application and helper hashes match the packaged build.
- Microphone and Accessibility permissions remained Allowed; the app returned to Ready without requesting new permissions.
- Refine, model, reasoning effort, and onboarding settings match their values before testing. Refine was off and remains off.
- Backup and build/signature logs: /Users/minkyu/Library/Application Support/Cursay Backups/20260907-050320-whole-field-refine.
- The temporary TextEdit test input was restored to its original empty state.

Physical Fn input and live microphone-to-server recognition were not exercised by the UI tool, which does not support the Fn key. Capture startup and transport behavior are covered by isolated audio and transport tests.
