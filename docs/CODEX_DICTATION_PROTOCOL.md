# Codex Dictation Protocol

## Scope and evidence

This document records the dictation implementation bundled in the locally installed Codex desktop application. It describes structure only and intentionally contains no access token, refresh token, cookie, or account identifier.

Observed application:

- Bundle: `/Applications/ChatGPT.app`
- Bundle identifier: `com.openai.codex`
- App version: `26.825.31414` (`CFBundleVersion` 7287)
- Electron archive: `/Applications/ChatGPT.app/Contents/Resources/app.asar`
- Relevant packaged files:
  - `.vite/build/main-69WyPh87.js`
  - `webview/assets/app-initial-CSDKmHwP.js`
  - `webview/assets/global-dictation-page-9Aad6Xlg.js`

The generated app-server protocol schema is stored under `research/app-server-schema/`. It was generated locally with the bundled Codex binary and contains no credentials.

## Endpoint map

### Streaming transcription

```text
wss://chatgpt.com/backend-api/dictation/stream
```

The desktop renderer first calls a private renderer-to-main bridge:

```text
POST /codex/dictation-stream-connect-info
```

That bridge is not an internet endpoint. The Electron main process obtains the current ChatGPT token from its Codex app-server connection and returns this connection object to the renderer:

```json
{
  "websocketUrl": "wss://chatgpt.com/backend-api/dictation/stream",
  "protocols": [
    "chatgpt-dictation",
    "openai-bearer.<memory-only access token>",
    "codex-desktop"
  ]
}
```

The second WebSocket subprotocol contains a bearer token and must always be redacted as a whole. It must never be logged.

### Buffered fallback transcription

```text
POST https://chatgpt.com/backend-api/transcribe
Content-Type: multipart/form-data; boundary=...
```

Multipart fields:

- `file`: recorded audio blob; Codex normally names it `codex.<extension>`.
- `language`: optional language hint.

Response shape used by the client:

```json
{ "text": "..." }
```

The current client records a `MediaRecorder` blob in parallel with streaming and uses `audio/webm` as the fallback MIME type. This blob supports retry/history and the buffered fallback; it is not the streaming wire format.

### Optional transcript cleanup

Codex can pass the final transcript through:

```text
POST https://chatgpt.com/backend-api/codex/responses
```

The observed client uses `gpt-5.6-luna` with low reasoning and a dictation-cleanup prompt. Cleanup fixes punctuation, casing, likely recognition mistakes, disfluencies, and configured dictionary spellings. This is a separate post-processing step and is not part of speech recognition.

For the first low-latency implementation, cleanup remains optional. Raw final text should be committed immediately unless the user enables polished mode.

## Streaming session

### Session start

The client opens the WebSocket and sends:

```json
{
  "type": "session.start",
  "config": {
    "input_audio_format": "pcm16",
    "sample_rate_hz": 48000,
    "num_channels": 1,
    "max_buffer_size_bytes": 4194304,
    "max_utterance_duration_ms": 30000,
    "session_ttl_ms": 300000,
    "provider_mode": "streaming_sse",
    "transcript_delivery_mode": "segment",
    "vad": {
      "type": "server_vad",
      "threshold": 0.5,
      "prefix_padding_ms": 300,
      "silence_duration_ms": 500
    }
  }
}
```

`sample_rate_hz` is the active AudioContext sample rate; `48000` is illustrative and common on macOS, not a hardcoded protocol requirement.

The observed Codex client selects `final_only`. Codex Voice Control now requests `segment`. Controlled, audio-free negotiation tests on 2026-08-29 confirmed that the server accepts `segment` directly and downgrades a `delta` request to `segment`. Both responses reported `provider_mode: "streaming_sse"`.

That result establishes the current private endpoint's effective delivery ceiling for this client/session as `segment`, not token-level `delta`. The production assembler accepts stable segment revisions, inserts only the appendable suffix, holds possible exact-command prefixes, fires an exact undelivered command segment without waiting indefinitely for final, and deduplicates the final utterance. The exact timing and contents of live `transcript.segment` events still require a user-driven speech test because automated probes intentionally send no microphone or audio data.

### Audio append

The streaming path is uncompressed signed 16-bit little-endian PCM, mono, Base64 encoded in JSON:

```json
{
  "type": "audio.append",
  "audio": "<base64 PCM16 bytes>"
}
```

The current Codex renderer processes 1,024 float samples per callback, applies adaptive gain, converts them to PCM16, and sends each buffer. At 48 kHz this is about 21.3 ms of audio per frame.

Observed adaptive-gain constants:

- Silence floor RMS: `0.003`
- Target RMS: `0.063`
- Maximum gain: `4.0`
- Peak cap: `0.708`
- Gain smoothing factor: `0.35`

There is no client-side silence trimming in the streaming path. While listening is active, the client continuously sends PCM—including silence and ambient sound—while the server VAD identifies utterance boundaries. The app does not accumulate a long-form local audio file. WebM compression applies only to the parallel fallback/history recording if that optional path is ever enabled.

### Session close

```json
{ "type": "session.close" }
```

The server subsequently reports a closed `session.updated` event. The current client waits up to 8 seconds for graceful closing and 10 seconds for initial session startup.

## Server events

Every recognized event includes `type` and `sequence_no`. Utterance events also include `utterance_id`.

```text
session.started
session.updated
speech.started
speech.stopped
transcript.delta
transcript.segment
transcript.final
transcript.failed
session.error
```

Transcript events contain:

```json
{
  "type": "transcript.final",
  "sequence_no": 12,
  "utterance_id": "...",
  "revision": 3,
  "text": "..."
}
```

The production assembler must key state by `utterance_id`, ignore out-of-order revisions, and commit only `transcript.final` in stable mode. Multiple final utterances can occur within one five-minute WebSocket session, which is exactly the behavior needed for continuous dictation across pauses.

## Continuous-use implications

- A 500 ms pause can close an utterance without stopping microphone capture.
- The server limits a single utterance to 30 seconds. Long uninterrupted speech must be accepted as multiple server utterances or explicitly rolled over.
- A session expires after five minutes. The client should preconnect a replacement around 4 minutes 30 seconds and retain a short local ring buffer during handoff.
- The WebSocket's final utterances are the stable low-latency insertion unit.
- A separate `MediaRecorder` fallback is optional for v1. If enabled, it must be bounded and deleted after success; continuous audio must not accumulate on disk.

## Authentication flow confirmed locally

The bundled Codex binary can be started as:

```text
codex app-server --listen stdio://
```

After `initialize`, the legacy local method below returns current auth status to the local client:

```json
{
  "id": 2,
  "method": "getAuthStatus",
  "params": {
    "includeToken": true,
    "refreshToken": false
  }
}
```

A local redacted probe confirmed:

- Authentication method is `chatgpt`.
- A token is returned.
- Its claims contain an account identifier.
- An expiration time is present.

Only these booleans and the expiration timestamp were printed. The token and account identifier were neither printed nor stored.

The custom service should keep the token only in memory, refresh through app-server shortly before expiry or after a 401, and discard it when the process exits.

## Version sensitivity

All paths and wire details above are implementation observations for Codex desktop `26.825.31414`, not a stable public compatibility contract. The adapter must isolate these constants, detect incompatible events, and fail closed after an app update rather than silently sending malformed audio or exposing authentication material.

## Transport compatibility note

On 2026-08-29, a sanitized handshake probe confirmed that Node `ws` receives HTTP 403 with `cf-mitigated: challenge` from the dictation edge. Copying Chromium headers and common Origin values does not change that result. The same URL and subprotocol tuple opens successfully through Electron Chromium without cookies, a session frame, microphone access, or audio. The production adapter therefore owns its browser `WebSocket` inside the sandboxed preload and keeps routing/state logic in the main process.

The companion `pnpm diagnose:dictation:delta` probe uses that Chromium transport, sends only `session.start` with a requested `delta` mode, records the sanitized `session.started` negotiation fields, and immediately closes the session. Its 2026-08-29 result was:

```json
{
  "outcome": "session-started",
  "protocol": "chatgpt-dictation",
  "requestedMode": "delta",
  "acceptedMode": "segment",
  "providerMode": "streaming_sse"
}
```

No audio frame, microphone capture, or playback is part of this probe.
