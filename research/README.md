# Local Research Artifacts

`app-server-schema/` was generated from the locally installed Codex binary:

```text
/Applications/ChatGPT.app/Contents/Resources/codex app-server \
  generate-json-schema --experimental --out research/app-server-schema
```

The schema is retained to plan the later Codex agent bridge. No authentication material is included.

The installed application archive was inspected in place. Minified Codex application source was not copied into this workspace; only protocol observations are recorded in `docs/CODEX_DICTATION_PROTOCOL.md`.
