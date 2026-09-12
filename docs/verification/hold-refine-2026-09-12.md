# Held Fn refinement verification — 2026-09-12

Plain Fn hold now buffers speech and refines only the current recording after release. The result is inserted once into the field focused at release. Plain Fn tap, Control+Fn hold/tap, and manual continuous capture stream raw transcription without refinement. Existing field contents are excluded from the model request.

## Automated checks

- 100 tests passed across 14 files during `pnpm dist:mac`; TypeScript checks and packaging passed.
- Delivery tests cover no insertion during hold, final transcription drain, revised and duplicate finals, transport rollover, short-tap replay and event ordering, unchanged model results, live modes with the legacy toggle enabled, command phrases, saved options, target failures, cancellation, and deadlines.
- Settings tests verify migration of the former default prompt and preservation of custom prompts.
- `git diff --check` passed.
- Installed bundle verification passed with stable identifier-based designated requirements for both the host and native helper.

## Live request and installed UI

- A text-only broker request used the saved `gpt-5.6-luna` model and `low` effort with the migrated prompt. The supplied Korean transcription was cleaned in 7.267 seconds, removing hesitation phrases and accidental repetitions while retaining the requested changes.
- `/Applications/Cursay.app` was updated. The previous app and settings were backed up under `~/Library/Application Support/Cursay Backups/20260912-153221-hold-refine`.
- The installed popover displays Refine / Hold Fn, Follow / Tap Fn, and Pin / Control+Fn without clipping. Its content scrolls when outcome details exceed the available height.
- General settings show the new recording-only prompt, no global Refine toggle, and the retained model and effort.
- Shortcuts shows Microphone and Accessibility as Allowed after the update. No permission reset or new grant was requested.
- Physical Fn gestures, microphone capture, and native insertion with real speech were not automated in this verification. Mode routing was tested with simulated capture events and transport messages.
