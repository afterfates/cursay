# Editable refinement settings verification — 2026-09-12

Refinement remains disabled by default. Settings → General → Refine exposes the full prompt, model ID, and reasoning effort. Model and effort suggestions accept direct input. Save changes applies all three values together to the next request without restarting. Requests already running retain their original options.

## Automated verification

- 101 tests passed across 14 files, including default-off behavior, saved settings migration, custom model and effort persistence, exact multiline prompt preservation, input validation, concurrent settings writes, runtime option changes, and original-text preservation on refinement failure.
- TypeScript checks, macOS packaging, packaged and installed signature verification, and `git diff --check` passed.
- Tests used simulated transcription and model responses. They did not acquire a microphone, call the model service, play audio, or inject text into other applications.

## Installed application verification

- Updated `/Applications/Cursay.app` and confirmed its application archive matches the packaged build.
- Entered and saved a custom model, model-default effort, and a multiline Korean prompt in the native settings window while refinement was disabled.
- Restarted the application and confirmed all three values were restored.
- Confirmed that an empty prompt disables saving and displays validation feedback.
- Restored the default prompt and the pre-test model and effort. All pre-existing settings are preserved; refinement is off.
- Microphone and Accessibility remained Allowed without requesting permission again. The existing Codex session was recognized as Connected.
- Previous application and settings are backed up at `/Users/minkyu/Library/Application Support/Cursay Backups/20260912-120424-refine-settings`.

## Manual voice check

In Settings → General → Refine, choose a model and effort available to the Codex account, edit the prompt, and select Save changes. Enable Refine and dictate into a disposable text field with Fn. Stop recording and verify that the complete field follows the saved instructions. Change the prompt and save again to compare the next refinement without restarting. Physical Fn input and live speech recognition remain for the user to test.
