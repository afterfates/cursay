# Refined insertion status verification — 2026-09-12

The user reported that refined text appeared while Cursay showed failure. The retained status reached `apply` on `com.openai.codex` and returned `Background text insertion failed.` The model response had already completed.

A native wrapper computed a predicted full-field value before insertion, dispatched the text, then required `AXValue` to match within one second. This check came from the former whole-field refinement flow. A stale Accessibility value could turn a successful insertion into a failure result.

Helper 0.6.20 removes that redundant comparison. Frozen contexts still retain the exact target, and the existing focus validation, Accessibility acknowledgement, and event-dispatch failure handling remain in place.

- A Swift regression harness compiles the production routing functions against simulated OS operations. Before the fix it reproduced false failures for foreground input, background input, focus changes, and acknowledged Accessibility edits with stale values. After the fix all four succeed; focus and event failures remain failures.
- `pnpm dist:mac` passed TypeScript checks, 101 tests across 15 files, native compilation, packaging, and signing.
- `/Applications/Cursay.app` was updated and its stable designated requirements verified. The previous app and settings were backed up under `~/Library/Application Support/Cursay Backups/20260912-153838-insertion-status`.
- The installed app reports Microphone and Accessibility as Allowed. No permissions were reset or requested.
- The regression harness does not generate real input events. Real speech insertion after this fix requires a user gesture and was not automated.
