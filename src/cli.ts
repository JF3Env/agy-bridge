#!/usr/bin/env node
// agy-bridge: serve | peers | send | list | result
import { homedir } from "node:os"
import path from "node:path"
import { startDaemon, summary } from "./daemon.ts"
import { JobStore } from "./jobs.ts"
import { listClaudePeers, sendToPeer } from "./peers.ts"
import { DEFAULT_SOCKET_DIR } from "./protocol.ts"

const socketDir = process.env.AGY_BRIDGE_SOCKET_DIR ?? DEFAULT_SOCKET_DIR
const sessionsDir = path.join(homedir(), ".claude", "sessions")
const dataDir = process.env.AGY_BRIDGE_DATA_DIR ?? path.join(homedir(), ".local", "share", "agy-bridge")

const USAGE = `usage:
  agy-bridge serve                      run the bridge (Claude Code sessions reach it as the peer "agy")
  agy-bridge peers                      list the Claude Code sessions on this machine
  agy-bridge send --to <name|pid> TEXT  send TEXT into a Claude Code session (for agy agents)
  agy-bridge list                       the last jobs
  agy-bridge result <job>               a job's status and answer`

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv
  if (cmd === "serve") {
    const d = await startDaemon()
    console.log(`agy-bridge: serving as "agy" on ${d.socketPath}; jobs in ${d.store.dir}`)
    const stop = async () => { await d.close(); process.exit(0) }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)
    await new Promise(() => {})
  }
  if (cmd === "peers") {
    for (const p of await listClaudePeers(sessionsDir, socketDir, process.pid)) {
      console.log(`${String(p.pid).padEnd(7)} ${p.reachable ? "reachable  " : "unreachable"} ${p.status.padEnd(6)} ${p.name}  (${p.cwd})`)
    }
    return 0
  }
  if (cmd === "send") {
    const i = rest.indexOf("--to")
    if (i < 0 || !rest[i + 1]) { console.error(USAGE); return 2 }
    const to = rest[i + 1] as string
    const text = rest.filter((_, k) => k !== i && k !== i + 1).join(" ").trim()
    if (!text) { console.error("send: no text"); return 2 }
    const peers = (await listClaudePeers(sessionsDir, socketDir, process.pid)).filter((p) => p.reachable && p.name !== "agy")
    const hits = peers.filter((p) => String(p.pid) === to || p.name === to)
    if (hits.length !== 1) {
      console.error(hits.length ? `send: "${to}" names ${hits.length} sessions; use the pid` : `send: no reachable session "${to}". Known: ${peers.map((p) => `${p.name} (${p.pid})`).join(", ") || "none"}`)
      return 1
    }
    const peer = hits[0]!
    // The text goes without a reply address: an answer to it must not start an agy job.
    const status = await sendToPeer({ socketPath: peer.socketPath, sessionId: peer.sessionId, text: `[from an agy agent]\n${text}`, from: "", fromName: "", sessionsDir, socketDir })
    console.log(`send: ${status} by ${peer.name} (${peer.pid})`)
    return 0
  }
  if (cmd === "list") {
    for (const j of new JobStore(dataDir).list().slice(-30)) console.log(`${j.id} ${j.status.padEnd(9)} ${j.createdAt} ${j.request.label ?? j.request.prompt.slice(0, 60).replace(/\s+/g, " ")}`)
    return 0
  }
  if (cmd === "result" && rest[0]) {
    const store = new JobStore(dataDir)
    const job = store.get(rest[0])
    if (!job) { console.error(`no job ${rest[0]}`); return 1 }
    console.log(summary(job, store))
    return 0
  }
  console.error(USAGE)
  return 2
}

main(process.argv.slice(2)).then((code) => process.exit(code), (error) => { console.error(`agy-bridge: ${error instanceof Error ? error.message : error}`); process.exit(1) })
