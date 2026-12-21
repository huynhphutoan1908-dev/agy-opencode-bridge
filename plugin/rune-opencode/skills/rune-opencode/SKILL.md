---
name: rune-opencode
description: Use the local OpenCode/Rune Antigravity plugin (self-contained, no agy-byom). Covers Gemini gateway UI, model sync to Antigravity picker, and MCP ask_opencode tools.
---

# Rune OpenCode (Antigravity, no agy-byom)

This plugin is self-contained:

1. **Gemini-compatible gateway + UI** on `http://127.0.0.1:24182/` (configurable)
   - discovers OpenCode models
   - enable/disable models for picker
   - syncs/removes `customModelsConfig` entries in Antigravity settings
2. **MCP tool**: `ask_opencode` / `opencode_models` / `opencode_session_list`

## Quick checks

- Health/UI: `http://127.0.0.1:24182/api/health`
- Models: `http://127.0.0.1:24182/api/models`
- Sync: POST `http://127.0.0.1:24182/api/sync-antigravity`

## Troubleshooting

- If picker models fail: check `/api/health` then `/api/models`, then re-sync and reload Antigravity.
- If raw JSON event traces appear: restart plugin sidecar/gateway (extractor returns final text).
- If long prompts fail: gateway already uses temp-file `-f` for large prompts.
- Session reuse is per `(dir + model)` by default (`reuseSession` in `%APPDATA%\rune-opencode\config.json`).
