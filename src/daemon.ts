// The daemon: registers as the Claude Code peer "agy", turns each inbound message into an agy job, and sends the
// result back to the session that asked.
import { chmod, mkdir, rm } from "node:fs/promises"
import { homedir } from "node:os"
import net from "node:net"
import path from "node:path"
import { createInterface } from "node:readline"
import { JobStore, parseRequest, type JobRecord } from "./jobs.ts"
import { listClaudePeers, privateDir, readNoFollow, sendFrame, sendToPeer, writePrivate } from "./peers.ts"
import {
  BRIDGE_NAME, DEFAULT_SOCKET_DIR, MAX_FRAME_BYTES, MAX_TEXT_CHARS, addressSafe, encodeReceipt, keySuffix, newId, parseAddress,
  peerToken, processStartToken, socketPathForPid, toAddress, unwrapEnvelope,
} from "./protocol.ts"

export interface DaemonOptions {
  socketDir?: string
  sessionsDir?: string
  dataDir?: string
  agyBin?: string
  parallel?: number
  defaultTimeoutSec?: number
  pid?: number
}

export interface Daemon {
  address: string
  socketPath: string
  store: JobStore
  idle(): Promise<void>
  close(): Promise<void>
}

const HELP = `agy bridge. Send a task as the message text; it runs as \`agy -p\` and the result comes back here.
Optional header lines, then a blank line, then the task:
  model: <id>            (agy models)
  access: read | edit | run   (default read: no writes, no commands;
                         edit: writes files, no commands; run: auto mode in agy's sandbox)
  effort: low | medium | high | xhigh | max
  cwd: /absolute/dir     (default: your session's directory)
  add-dir: /absolute/dir (repeatable)
  timeout: 30m
  continue: <job id>     (same agy conversation)
  label: <short name>
Commands: list | status <job> | result <job> | cancel <job> | help`

export function clip(text: string, max = MAX_TEXT_CHARS - 600): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[... ${text.length - max} more characters in the job's result file]`
}

export function summary(job: JobRecord, store: JobStore): string {
  const head = `agy job ${job.id}${job.request.label ? ` (${job.request.label})` : ""}: ${job.status}` +
    (job.durationSec !== undefined ? ` in ${Math.round(job.durationSec)}s` : "") +
    (job.conversationId ? `; continue with "continue: ${job.id}"` : "")
  const body = job.status === "done" ? (job.response ?? "").trim() : (job.error ?? "")
  return `${head}\nresult file: ${path.join(store.dir, "jobs", job.id, "job.json")}\n\n${clip(body || "(empty)")}`
}

function listing(store: JobStore): string {
  const jobs = store.list().slice(-20)
  if (!jobs.length) return "agy: no jobs yet."
  return jobs.map((j) => `${j.id} ${j.status.padEnd(9)} ${j.request.access.padEnd(5)} ${j.request.label ?? j.request.prompt.slice(0, 60).replace(/\s+/g, " ")}`).join("\n")
}

export async function startDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const socketDir = options.socketDir ?? process.env.AGY_BRIDGE_SOCKET_DIR ?? DEFAULT_SOCKET_DIR
  const sessionsDir = options.sessionsDir ?? path.join(homedir(), ".claude", "sessions")
  const dataDir = options.dataDir ?? process.env.AGY_BRIDGE_DATA_DIR ?? path.join(homedir(), ".local", "share", "agy-bridge")
  const agyBin = options.agyBin ?? process.env.AGY_BIN ?? "agy"
  const parallel = options.parallel ?? Number(process.env.AGY_BRIDGE_PARALLEL ?? 3)
  const defaultTimeoutSec = options.defaultTimeoutSec ?? 30 * 60
  const pid = options.pid ?? process.pid
  const socketPath = socketPathForPid(pid, socketDir)
  const address = toAddress(socketPath, socketDir)
  const store = new JobStore(dataDir)

  await mkdir(socketDir, { recursive: true, mode: 0o700 })
  await privateDir(socketDir)
  for (const p of await listClaudePeers(sessionsDir, socketDir, pid)) {
    if (p.name === BRIDGE_NAME && p.reachable) throw new Error(`another agy bridge already answers (pid ${p.pid})`)
  }

  const queue: JobRecord[] = []
  const running = new Set<Promise<unknown>>()
  let waiters: Array<() => void> = []

  const reply = async (job: JobRecord | undefined, to: { address: string; sessionId?: string } | undefined, text: string) => {
    const target = to ?? job?.requester
    if (!target?.address || !addressSafe(target.address, socketDir)) return
    await sendToPeer({ socketPath: parseAddress(target.address), sessionId: target.sessionId, text, from: address, fromName: BRIDGE_NAME, sessionsDir, socketDir })
      .catch((error) => store.event("reply.failed", { id: job?.id, error: error instanceof Error ? error.message : String(error) }))
  }

  const pump = () => {
    while (running.size < parallel && queue.length) {
      const job = queue.shift() as JobRecord
      if (store.get(job.id)?.status === "cancelled") continue
      const p = store.run(job, agyBin).then((done) => reply(done, undefined, summary(done, store)))
      running.add(p)
      void p.finally(() => {
        running.delete(p)
        pump()
        if (!running.size && !queue.length) { const w = waiters; waiters = []; w.forEach((f) => f()) }
      })
    }
  }

  const senderCwd = async (fromAddress?: string): Promise<string> => {
    if (!fromAddress) return homedir()
    const m = /\/(\d+)\.sock$/.exec(parseAddress(fromAddress))
    if (!m) return homedir()
    const raw = await readNoFollow(path.join(sessionsDir, `${m[1]}.json`), 256 * 1024)
    try {
      const cwd = raw ? (JSON.parse(raw) as { cwd?: unknown }).cwd : undefined
      return typeof cwd === "string" && path.isAbsolute(cwd) ? cwd : homedir()
    } catch {
      return homedir()
    }
  }

  const handle = async (text: string, from: { address: string; name: string; sessionId?: string } | undefined) => {
    const cmd = text.trim().match(/^(help|list|jobs|status|result|cancel)\b\s*([0-9a-f]{8})?\s*$/i)
    if (cmd) {
      const verb = (cmd[1] as string).toLowerCase()
      const id = cmd[2]
      if (verb === "help") return reply(undefined, from, HELP)
      if (verb === "list" || verb === "jobs") return reply(undefined, from, listing(store))
      const job = id ? store.get(id) : undefined
      if (!job) return reply(undefined, from, `agy: no job ${id ?? "(missing id)"}. ${verb} needs a job id; "list" shows them.`)
      if (verb === "cancel") return reply(job, from, store.cancel(job.id) ? `agy job ${job.id}: cancelled` : `agy job ${job.id} is ${job.status}; nothing to cancel`)
      return reply(job, from, verb === "result" ? summary(job, store) : `agy job ${job.id}: ${job.status} (created ${job.createdAt})`)
    }
    let request
    try {
      request = parseRequest(text, { cwd: await senderCwd(from?.address), timeoutSec: defaultTimeoutSec })
    } catch (error) {
      return reply(undefined, from, `agy: ${error instanceof Error ? error.message : String(error)}\n\n${HELP}`)
    }
    if (request.continueJob && !store.get(request.continueJob)?.conversationId) {
      return reply(undefined, from, `agy: job ${request.continueJob} has no conversation to continue`)
    }
    const job = store.create(request, from)
    queue.push(job)
    await reply(job, from, `agy job ${job.id} queued (access ${request.access}${request.model ? `, model ${request.model}` : ""}, cwd ${request.cwd}). The result will be sent here.`)
    pump()
  }

  await rm(socketPath, { force: true })
  const token = peerToken()
  const server = net.createServer((connection) => {
    connection.setTimeout(30_000)
    let authed: boolean | undefined
    const lines = createInterface({ input: connection, crlfDelay: Infinity })
    lines.on("line", (line) => {
      if (Buffer.byteLength(line) >= MAX_FRAME_BYTES) return void connection.destroy()
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }
      if (frame.type === "auth") {
        authed = frame.token === token
        if (!authed) { store.event("auth.refused", {}); connection.destroy() }
        return
      }
      if (authed === false || frame.type !== "user") return
      const message = frame.message as { content?: unknown } | undefined
      if (!message || typeof message.content !== "string" || !message.content.trim()) return
      const fromAddress = typeof frame.from === "string" && addressSafe(frame.from, socketDir) ? frame.from : undefined
      if (fromAddress === address) return
      const unwrapped = unwrapEnvelope(message.content)
      const sender = fromAddress ? { address: fromAddress, name: unwrapped.fromName ?? "claude", sessionId: typeof frame.session_id === "string" ? frame.session_id : undefined } : undefined
      const msgId = typeof frame.msg_id === "string" ? frame.msg_id : newId()
      store.event("message.received", { msgId, from: sender?.name, authed: authed === true })
      void handle(unwrapped.text, sender).catch((error) => store.event("message.failed", { msgId, error: error instanceof Error ? error.message : String(error) }))
      if (fromAddress) {
        const receipt = encodeReceipt({ msgId: newId(), origMsgId: msgId, status: "delivered", from: address, reason: "accepted by agy-bridge" })
        void sendFrame(parseAddress(fromAddress), [receipt], socketDir).catch(() => {})
      }
    })
    connection.on("timeout", () => connection.destroy())
    connection.on("error", () => {})
  })
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, () => resolve()) })
  await chmod(socketPath, 0o600)
  await mkdir(sessionsDir, { recursive: true, mode: 0o700 })
  await privateDir(sessionsDir)
  const procStart = await processStartToken(pid).catch(() => "")
  const now = Date.now()
  const sessionFile = path.join(sessionsDir, `${pid}.json`)
  const keyFile = path.join(sessionsDir, `${pid}${keySuffix(socketPath, socketDir)}`)
  await writePrivate(sessionFile, `${JSON.stringify({
    pid, pidDomain: process.platform, sessionId: newId(), name: BRIDGE_NAME, nameSource: "explicit", cwd: process.cwd(), kind: "interactive",
    status: "idle", entrypoint: "cli", messagingSocketPath: socketPath, peerProtocol: 1, peerFeatures: ["reply_across_default_dirs"], procStart,
    startedAt: now, updatedAt: now, statusUpdatedAt: now, version: "agy-bridge",
  }, null, 2)}\n`)
  await writePrivate(keyFile, `${JSON.stringify({ peerToken: token, procStart })}\n`)
  store.event("daemon.started", { pid, socketPath })

  // Jobs a stopped daemon left running or queued cannot be resumed: their agy processes died with it.
  for (const j of store.list()) {
    if (j.status === "running" || j.status === "queued") {
      j.status = "failed"
      j.error = "the bridge stopped before this job ended; send it again"
      store.save(j)
    }
  }

  return {
    address, socketPath, store,
    idle: () => (running.size || queue.length ? new Promise<void>((r) => waiters.push(r)) : Promise.resolve()),
    close: async () => {
      for (const j of store.list()) if (j.status === "running") store.cancel(j.id)
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(socketPath, { force: true })
      await rm(sessionFile, { force: true })
      await rm(keyFile, { force: true })
      store.event("daemon.stopped", { pid })
    },
  }
}

