// agy SessionStart hook: starts the conversation's inbox and tells the agent how it is reached.
// Input: the hook payload on stdin. Output: a SessionStart result on stdout. Any failure prints {} (fail open).
import { execFileSync, spawn } from "node:child_process"
import { openSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { dataDir, recordFor } from "./registry.ts"

/** The nearest ancestor process whose executable is agy (the hook runs under sh -c). */
export function agyAncestor(start: number, describe = (pid: number) => execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim()): number | undefined {
  let pid = start
  for (let i = 0; i < 4 && pid > 1; i++) {
    let line: string
    try {
      line = describe(pid)
    } catch {
      return undefined
    }
    const m = /^(\d+)\s+(.*)$/.exec(line)
    if (!m) return undefined
    if (path.basename(m[2] as string) === "agy") return pid
    pid = Number(m[1])
  }
  return undefined
}

export function welcome(name: string): string {
  return `This conversation is reachable from Claude Code sessions on this machine as the peer "${name}". ` +
    `Messages from them arrive as user messages that start with "[Message from the Claude Code session ...]". ` +
    `Use the claude_peers tool to list the sessions and claude_send to write to one; answer a message with claude_send to the session named in it.`
}

async function main(): Promise<void> {
  let input = ""
  for await (const chunk of process.stdin) input += chunk
  const payload = JSON.parse(input || "{}") as { conversationId?: string; cwd?: string }
  const conversationId = payload.conversationId ?? ""
  if (!/^[0-9a-f-]{36}$/.test(conversationId)) return void process.stdout.write("{}\n")
  const agyPid = agyAncestor(process.ppid)
  if (!agyPid) return void process.stdout.write("{}\n")
  const dir = dataDir()
  if (!recordFor(dir, conversationId)) {
    const inbox = fileURLToPath(new URL("./inbox.ts", import.meta.url))
    const out = openSync(path.join(dir, "inbox.out"), "a", 0o600)
    const child = spawn(process.execPath, ["--no-warnings", inbox, "--conversation", conversationId, "--agy-pid", String(agyPid), "--cwd", payload.cwd ?? process.cwd()], {
      detached: true, stdio: ["ignore", out, out], env: { ...process.env, AGY_BRIDGE_DATA_DIR: dir },
    })
    child.unref()
  }
  let rec = recordFor(dir, conversationId)
  for (let i = 0; !rec && i < 40; i++) {
    await new Promise((r) => setTimeout(r, 100))
    rec = recordFor(dir, conversationId)
  }
  if (!rec) return void process.stdout.write("{}\n")
  process.stdout.write(`${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: welcome(rec.name) } }] })}\n`)
}

if (import.meta.main) {
  const { mkdirSync } = await import("node:fs")
  mkdirSync(dataDir(), { recursive: true, mode: 0o700 })
  await main().catch(() => process.stdout.write("{}\n"))
}
