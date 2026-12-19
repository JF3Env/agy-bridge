# agy-bridge

An agy (Antigravity CLI) plugin that makes each agy conversation a peer of the Claude Code sessions on this
machine. A Claude Code session sends it a message with `SendMessage`, the way it reaches any other session; the
agy agent answers with the `claude_send` tool. Nothing runs outside the agy session.

## Install

```sh
agy plugin install https://github.com/JF3Env/agy-bridge   # or a local clone
```

Needs Node 24 or later on the `PATH` (the plugin runs its TypeScript sources directly). A conversation started
after the install is reachable; restart open sessions.

## How it works

```
Claude Code session ── SendMessage ──▶ /tmp/cc-socks/<inbox pid>.sock ── agy agentapi send-message ──▶ agy conversation
Claude Code session ◀── peer frame ─── claude_send tool (MCP server of the plugin) ◀──────────────────── agy agent
```

- **SessionStart hook** (`src/hook.ts`). When a conversation starts, it starts that conversation's inbox, a
  detached process, and tells the agent its peer name and tools.
- **Inbox** (`src/inbox.ts`). It registers in `~/.claude/sessions/` as a peer named `agy`, or
  `agy-<folder>` when `agy` is taken, and listens on a socket in `/tmp/cc-socks/`. It puts each message into the
  conversation with `agy agentapi send-message`. An idle conversation starts a turn; the message begins with the
  sender's name and how to answer. The inbox ends when its agy process ends.
- **MCP server** (`src/mcp.ts`). Its tools are `claude_peers`, which lists the sessions, and `claude_send`, which
  writes to one. It sends with the conversation's inbox as the reply address, so the answer comes back into the
  same conversation.

agentapi needs the address and CSRF token of the agy process that owns the conversation. Each agy process
publishes them in `~/.gemini/antigravity-cli/daemon/cli_<port>.json` (mode 0600); the inbox reads the file of
its own agy process, found by pid. Hooks and MCP servers do not get these values in their environment.

Logs: `~/.gemini/antigravity-cli/plugin_data/agy-bridge/inbox.log`.

## Security

- The inbox socket is mode 0600 in a private directory. The inbox publishes a random token in
  `~/.claude/sessions/<pid>.<sha256>.key`, and a frame with a wrong token closes the connection.
- Any Claude Code session of the same user can message the conversation, and the agy agent acts on the message
  with the permissions of its session. Run sessions that take messages without `--dangerously-skip-permissions`
  unless you trust every local session.
- The message is one argument of `agy`: no shell sees it.

## Test

```sh
npm test    # uses stand-ins for agy and for a Claude Code session; no model is called
```

The Claude Code peer protocol code is adapted from opencode-coordination (MIT, same author).
