# opencode-antigravity-bridge

MCP stdio bridge that lets [Antigravity](https://antigravity.google/) call the local [OpenCode](https://opencode.ai/) CLI as tools.

It exposes OpenCode through MCP so Antigravity can send prompts to a local OpenCode model, list models, and continue sessions.

## Tools

- `ask_opencode` - run a prompt through `opencode run --format json` and return the answer + `session_id`
- `opencode_models` - list available OpenCode models
- `opencode_session_list` - list OpenCode sessions

## Requirements

- Node.js 18+ (for the MCP stdio server)
- OpenCode CLI installed and working (`opencode` / `opencode-cli.exe`)

## Install

Clone this repo (or copy `server.js`) somewhere local, for example:

```powershell
git clone https://github.com/huynhphutoan1908-dev/agy-opencode-bridge.git
```

## Configure Antigravity

Add an MCP server entry to your Antigravity MCP config (`mcp_config.json`):

```json
{
  "mcpServers": {
    "opencode": {
      "command": "node",
      "args": ["C:\\path\\to\\agy-opencode-bridge\\server.js"],
      "env": {
        "OPENCODE_BIN": "C:\\path\\to\\opencode-cli.exe",
        "OPENCODE_DEFAULT_DIR": "C:\\path\\to\\your\\project"
      }
    }
  }
}
```

Then reload/restart Antigravity MCP servers.

### Environment variables

| Variable | Default | Description |
|---|---|---|
| `OPENCODE_BIN` | `opencode` | Path to the OpenCode executable (`opencode` or `opencode-cli.exe`) |
| `OPENCODE_DEFAULT_DIR` | current working dir | Default project directory for `opencode run` |
| `OPENCODE_DEFAULT_MODEL` | (none) | Default model (`provider/model`) when `model` is not passed |
| `OPENCODE_DEFAULT_AGENT` | (none) | Default agent name |

## Usage (from Antigravity)

Call the `ask_opencode` tool:

```json
{
  "prompt": "Summarize this project",
  "model": "opencode/big-pickle",
  "dir": "C:\\path\\to\\your\\project"
}
```

To continue the same OpenCode conversation, pass the returned `session_id`:

```json
{
  "prompt": "Continue and list the main entry points",
  "session": "<session_id>",
  "dir": "C:\\path\\to\\your\\project"
}
```

## Notes

- The bridge runs `opencode run --format json` and parses JSON events from stdout.
- It exits early after the first completed answer (OpenCode may continue with compaction/summary steps after replying), so tool calls return promptly.
- `pure` defaults to `false` for compatibility with Rune/OpenCode builds that don't support `--pure`. Set `pure: true` only if your OpenCode build supports it.
- This bridge does **not** auto-approve permissions (`--auto` is never added).

## License

MIT
