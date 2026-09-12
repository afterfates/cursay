# Refinement outcome verification — 2026-09-12

The reported symptom was unchanged text after Refine in the Codex conversation input. The previous build exposed neither the retained error nor a distinction between unchanged output and failed application in the settings screen. That attempt had no diagnostic record, so its cause could not be established retrospectively.

## Live requests

- With the saved `gpt-5.6-luna` model, `low` effort, and existing prompt, a short synthetic Korean sentence was corrected in approximately 1.5 seconds.
- The user's supplied long dictation was corrected in approximately 9.3 seconds. Repeated words, spacing, and punctuation changed; some spoken fillers remained under the current prompt.
- Following the diagnostic update, a user-initiated run on `com.openai.codex` reached the model and application stages and reported successful application in approximately 10.5 seconds. The native helper verified the replacement before reporting success.
- Direct computer-use inspection of Codex was blocked by the UI tool. Live application evidence came from the user's own invocation and the app's operation status.

## Changes and checks

- The popover and Refine settings retain the most recent outcome and failure message after the transient indicator disappears.
- Status distinguishes capture, read, model, and apply stages, plus unchanged output, empty input, success, failure, timeout, and cancellation.
- Unchanged output does not rewrite the field.
- A local `refinement-status.json` stores only the last operation's metadata and message. It excludes dictated text, corrected text, prompts, and credentials.
- 103 automated tests passed across 14 files. TypeScript checks, macOS packaging, installed signature verification, and `git diff --check` passed.
- Updated `/Applications/Cursay.app`. The previous build and settings are backed up under `/Users/minkyu/Library/Application Support/Cursay Backups/20260912-121700-refine-diagnostics`.
