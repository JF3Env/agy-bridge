// The inboxes of this machine's agy conversations: one JSON record per conversation in <data>/inboxes/.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

export const VERSION_TAG = "agy-bridge"

export interface InboxRecord {
  pid: number
  agyPid: number
  conversationId: string
  name: string
  socketPath: string
  address: string
  cwd: string
  startedAt: number
}

export function dataDir(): string {
  return process.env.AGY_BRIDGE_DATA_DIR ?? process.env.PLUGIN_DATA ?? path.join(homedir(), ".local", "share", "agy-bridge")
}

function inboxDir(dir: string): string {
  const d = path.join(dir, "inboxes")
  mkdirSync(d, { recursive: true, mode: 0o700 })
  return d
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export function writeRecord(dir: string, rec: InboxRecord): void {
  writeFileSync(path.join(inboxDir(dir), `${rec.conversationId}.json`), `${JSON.stringify(rec, null, 2)}\n`, { mode: 0o600 })
}

export function removeRecord(dir: string, conversationId: string): void {
  rmSync(path.join(inboxDir(dir), `${conversationId}.json`), { force: true })
}

/** Records whose inbox process is still running; stale ones are removed. */
export function liveRecords(dir: string): InboxRecord[] {
  const out: InboxRecord[] = []
  for (const name of readdirSync(inboxDir(dir))) {
    if (!name.endsWith(".json")) continue
    const file = path.join(inboxDir(dir), name)
    try {
      const rec = JSON.parse(readFileSync(file, "utf8")) as InboxRecord
      if (alive(rec.pid)) out.push(rec)
      else rmSync(file, { force: true })
    } catch {
      continue
    }
  }
  return out.sort((a, b) => a.startedAt - b.startedAt)
}

export function recordFor(dir: string, conversationId: string): InboxRecord | undefined {
  return liveRecords(dir).find((r) => r.conversationId === conversationId)
}

/** The inbox an agy process's tools speak for: its newest conversation's. */
export function recordForAgy(dir: string, agyPid: number): InboxRecord | undefined {
  return liveRecords(dir).filter((r) => r.agyPid === agyPid).at(-1)
}
