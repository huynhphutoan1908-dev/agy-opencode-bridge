# Rune OpenCode Bridge (Antigravity plugin)

- MCP: `opencode` -> local `opencode-bridge/server.js` (`ask_opencode`, `opencode_models`, `opencode_session_list`)
- Sidecar: runs local OpenAI-compatible shim (`127.0.0.1:24181`) forwarding to Rune/OpenCode CLI
- agy-byom provider `rune-local` should point to `http://127.0.0.1:24181/v1` and be synced via `agy-byom sync-antigravity`

If model picker models call fails, check shim `/health` first.
