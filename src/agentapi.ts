// Delivers text into an agy conversation through `agy agentapi send-message`.
// agentapi needs the address and CSRF token of the agy process that owns the conversation. Each agy process
// publishes them in <app data>/daemon/cli_<port>.json (mode 0600), keyed by its pid.
import { execFile } from "node:child_process"
import { readdir } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { readNoFollow } from "./peers.ts"

export const DEFAULT_DAEMON_DIR = path.join(homedir(), ".gemini", "antigravity-cli", "daemon")

export interface AgyEndpoint {
  pid: number
  port: number
  csrfToken: string
}

/** The endpoint that the agy process `pid` published, if it still has one. */
export async function endpointForPid(pid: number, daemonDir = DEFAULT_DAEMON_DIR): Promise<AgyEndpoint | undefined> {
  let names: string[]
  try {
    names = await readdir(daemonDir)
  } catch {
    return undefined
  }
  for (const name of names) {
    if (!/^cli_\d+\.json$/.test(name)) continue
    const raw = await readNoFollow(path.join(daemonDir, name), 64 * 1024)
    if (!raw) continue
    try {
      const j = JSON.parse(raw) as { pid?: unknown; httpPort?: unknown; csrfToken?: unknown }
      if (j.pid === pid && typeof j.httpPort === "number" && typeof j.csrfToken === "string" && j.csrfToken) {
        return { pid, port: j.httpPort, csrfToken: j.csrfToken }
      }
    } catch {
      continue
    }
  }
  return undefined
}

/** Puts `text` into conversation `conversationId` as a message; an idle conversation starts a turn. */
export function sendMessage(agyBin: string, endpoint: AgyEndpoint, conversationId: string, text: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(conversationId)) return Promise.reject(new Error("not a conversation id"))
  const env = { ...process.env, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${endpoint.port}`, ANTIGRAVITY_CSRF_TOKEN: endpoint.csrfToken }
  return new Promise((resolve, reject) => {
    execFile(agyBin, ["agentapi", "send-message", conversationId, text], { env, timeout: 60_000, maxBuffer: 1 << 20 }, (error, stdout) => {
      if (error) return reject(new Error(`agentapi failed: ${error.message.split("\n")[0]}`))
      if (/"error"\s*:/.test(stdout)) return reject(new Error(`agentapi refused: ${stdout.trim().slice(0, 300)}`))
      resolve()
    })
  })
}
