# agy-bridge

Lets Claude Code sessions on this machine delegate work to the Antigravity CLI (`agy`), and lets agy agents
send messages into Claude Code sessions.

The bridge registers itself as the Claude Code peer **`agy`**, in the same way as the `opencode` peer of
opencode-coordination. A Claude Code session sends it a task with `SendMessage` (`to: "agy"`). The bridge runs
the task as `agy -p … --output-format json` and sends the answer back to the session that asked. The session
does not poll: the result arrives as a message.

## Run

```sh
./bin/agy-bridge serve        # needs Node >= 24; one bridge per machine
```

Jobs are kept in `~/.local/share/agy-bridge/` (`jobs/<id>/job.json`, `jobs/<id>/output.log`, and the event log
`events.jsonl`), with mode 0600. Set `AGY_BRIDGE_DATA_DIR`, `AGY_BIN` and `AGY_BRIDGE_PARALLEL` (default 3) to
change the defaults.

## A request

The message text is the task. Optional header lines come first, then a blank line, then the task:

```
model: gemini-4-neon-medium
access: read
cwd: /Users/me/project
timeout: 20m
label: review-jobs

Review src/jobs.ts for bugs. Do not change anything.
```

| header | meaning |
|---|---|
| `model` | an id from `agy models` (default: agy's configured model) |
| `access` | `read` (default), `edit` or `run`; see below |
| `effort` | `none`, `low`, `medium`, `high`, `xhigh` or `max` |
| `cwd` | absolute directory the job runs in (default: the asking session's directory) |
| `add-dir` | another absolute directory for the workspace; repeatable |
| `timeout` | `30s`, `20m`, `2h` (default 30m) |
| `continue` | a job id: the task continues that job's agy conversation |
| `label` | a short name shown in replies and in `list` |

The commands `list`, `status <job>`, `result <job>`, `cancel <job>` and `help` are answered at once.

## Access levels

agy's own `plan` mode only drafts a plan and waits for approval. In print mode, a tool call that needs approval
waits until the time limit. So each level denies what it must not do, through `--settings` for that run only:

| access | agy flags | can |
|---|---|---|
| `read` | `--mode accept-edits`, deny `write_file(*)`, `command(*)`, `mcp(*)` | read and search files |
| `edit` | `--mode accept-edits`, deny `command(*)`, `mcp(*)` | also write files |
| `run` | `--mode auto --sandbox` | also run commands, in agy's terminal sandbox |

In agy, a deny rule wins over an allow rule. A `run` step that still asks for approval ends at the time limit.

## From agy to Claude Code

```sh
agy-bridge peers                         # the Claude Code sessions on this machine
agy-bridge send --to <name|pid> "text"   # put a message into one of them
```

A message sent this way has no reply address, so an answer to it cannot start an agy job.

## Security

- The bridge listens on `/tmp/cc-socks/<pid>.sock` (mode 0600, private directory) and publishes a random token
  in `~/.claude/sessions/<pid>.<sha256>.key`. A frame with a wrong token closes the connection.
- The task is one argument of `agy`: no shell sees it.
- Replies go only to addresses inside the inbox namespace.

## Test

```sh
npm test    # uses a stand-in agy; no model is called
```

The Claude Code peer protocol code is adapted from opencode-coordination (MIT, same author).
