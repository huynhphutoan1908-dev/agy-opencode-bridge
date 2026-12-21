# Rune OpenCode Bridge (Antigravity Plugin)

Self-contained local plugin to use **OpenCode (Rune)** inside Antigravity **without agy-byom**.

## What it does

- **Gemini-compatible gateway + Web UI** (`http://127.0.0.1:24182/`)
  - Lists OpenCode models (`opencode models`)
  - Lets you enable/disable which models appear in Antigravity
  - Syncs selected models into Antigravity `customModelsConfig` settings (direct file sync)
  - Serves Gemini endpoints Antigravity calls:
    - `POST /v1beta/models/<model>:generateContent`
    - `POST /v1beta/models/<model>:streamGenerateContent?alt=sse`
- **MCP server (`opencode`)**: `ask_opencode`, `opencode_models`, `opencode_session_list` via local bridge.

## Quick use

1. Open the plugin sidecar UI (Rune OpenCode) or visit `http://127.0.0.1:24182/`
2. Pick models and click **Sync to Antigravity**
3. Reload Antigravity

## Config / paths

- Plugin config: `%APPDATA%\rune-opencode\config.json`
- Rune CLI: `C:\Users\huynh\AppData\Roaming\rune-opencode\cli\2.66.1-x64\opencode-cli.exe` (default)
- Antigravity settings synced:
  - `%USERPROFILE%\.gemini\antigravity\settings.json`
  - `%USERPROFILE%\.gemini\antigravity-cli\settings.json`
  - `%APPDATA%\Antigravity IDE\User\settings.json` (if present)

## Notes

- No agy-byom required for model picker routing/sync.
- One OpenCode session is reused per `(dir + model)` by default.
- Large prompts are passed via temp file (`-f`) to avoid Windows command-length issues.
- Gateway returns final answer text (no raw OpenCode JSON event stream).
