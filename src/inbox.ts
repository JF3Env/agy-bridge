// The inbox of one agy conversation. It registers as a Claude Code peer, puts each inbound message into the
// conversation through agentapi, and ends when the agy process that owns the conversation ends.
import { appendFileSync, chmodSync, mkdirSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import net from "node:net"
import path from "node:path"
import { createInterface } from "node:readline"
import { endpointForPid, sendMessage } from "./agentapi.ts"
import { listClaudePeers, privateDir, sendFrame, sendToPeer, writePrivate } from "./peers.ts"
import {
  DEFAULT_SOCKET_DIR, MAX_FRAME_BYTES, addressSafe, encodeReceipt, keySuffix, newId, parseAddress, peerToken, processStartToken,
  socketPathForPid, toAddress, unwrapEnvelope,
} from "./protocol.ts"
import { VERSION_TAG, alive, recordFor, removeRecord, writeRecord, type InboxRecord } from "./registry.ts"

export interface InboxOptions {
  conversationId: string
  agyPid: number
  cwd: string
  dataDir: string
  socketDir?: string
  sessionsDir?: string
  daemonDir?: string
  agyBin?: string
  pid?: number
  watchMs?: number
  deliver?: (text: string) => Promise<void>
}

export interface Inbox {
  record: InboxRecord
  close(): Promise<void>
  closed: Promise<void>
}

/** "agy" when free, else "agy-<folder>", else "agy-<folder>-<conversation prefix>". */
export function chooseName(taken: Set<string>, cwd: string, conversationId: string): string {
  const folder = path.basename(cwd).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "session"
  for (const name of ["agy", `agy-${folder}`, `agy-${folder}-${conversationId.slice(0, 4)}`]) if (!taken.has(name)) return name
  return `agy-${conversationId.slice(0, 8)}`
}

export function framed(text: string, fromName: string | undefined, canReply: boolean): string {
  const head = canReply
    ? `[Message from the Claude Code session "${fromName ?? "claude"}". To answer, call the claude_send tool with to: "${fromName ?? "claude"}".]`
    : "[Message from a Claude Code session on this machine. It gave no reply address.]"
  return `${head}\n\n${text}`
}

export async function startInbox(o: InboxOptions): Promise<Inbox> {
  const socketDir = o.socketDir ?? process.env.AGY_BRIDGE_SOCKET_DIR ?? DEFAULT_SOCKET_DIR
  const sessionsDir = o.sessionsDir ?? path.join(homedir(), ".claude", "sessions")
  const agyBin = o.agyBin ?? process.env.AGY_BIN ?? "agy"
  const pid = o.pid ?? process.pid
  const log = (event: string, extra: Record<string, unknown> = {}) =>
    appendFileSync(path.join(o.dataDir, "inbox.log"), `${JSON.stringify({ at: new Date().toISOString(), conv: o.conversationId.slice(0, 8), event, ...extra })}\n`, { mode: 0o600 })
  mkdirSync(o.dataDir, { recursive: true, mode: 0o700 })

  const existing = recordFor(o.dataDir, o.conversationId)
  if (existing && existing.pid !== pid) throw new Error(`conversation ${o.conversationId} already has an inbox (pid ${existing.pid})`)

  mkdirSync(socketDir, { recursive: true, mode: 0o700 })
  await privateDir(socketDir)
  const socketPath = socketPathForPid(pid, socketDir)
  const address = toAddress(socketPath, socketDir)
  const peers = await listClaudePeers(sessionsDir, socketDir, pid)
  const name = chooseName(new Set(peers.filter((p) => p.reachable).map((p) => p.name)), o.cwd, o.conversationId)

  const deliver = o.deliver ?? (async (text: string) => {
    const endpoint = await endpointForPid(o.agyPid, o.daemonDir)
    if (!endpoint) throw new Error(`agy process ${o.agyPid} published no endpoint`)
    await sendMessage(agyBin, endpoint, o.conversationId, text)
  })

  const replyTo = async (to: string, text: string) => {
    await sendToPeer({ socketPath: parseAddress(to), text, from: address, fromName: name, sessionsDir, socketDir }).catch(() => {})
  }

  rmSync(socketPath, { force: true })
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
        if (!authed) { log("auth.refused"); connection.destroy() }
        return
      }
      if (authed === false || frame.type !== "user") return
      const message = frame.message as { content?: unknown } | undefined
      if (!message || typeof message.content !== "string" || !message.content.trim()) return
      const fromAddress = typeof frame.from === "string" && addressSafe(frame.from, socketDir) ? frame.from : undefined
      if (fromAddress === address) return
      const unwrapped = unwrapEnvelope(message.content)
      const msgId = typeof frame.msg_id === "string" ? frame.msg_id : newId()
      log("message.received", { msgId, from: unwrapped.fromName, authed: authed === true })
      void deliver(framed(unwrapped.text, unwrapped.fromName, !!fromAddress)).then(async () => {
        log("message.delivered", { msgId })
        if (fromAddress) {
          const receipt = encodeReceipt({ msgId: newId(), origMsgId: msgId, status: "delivered", from: address, reason: "put into the agy conversation" })
          await sendFrame(parseAddress(fromAddress), [receipt], socketDir).catch(() => {})
        }
      }, async (error: Error) => {
        log("message.failed", { msgId, error: error.message })
        if (fromAddress) await replyTo(fromAddress, `agy-bridge could not put your message into the agy conversation: ${error.message}`)
      })
    })
    connection.on("timeout", () => connection.destroy())
    connection.on("error", () => {})
  })
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, () => resolve()) })
  chmodSync(socketPath, 0o600)
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
  await privateDir(sessionsDir)
  const procStart = await processStartToken(pid).catch(() => "")
  const now = Date.now()
  const sessionFile = path.join(sessionsDir, `${pid}.json`)
  const keyFile = path.join(sessionsDir, `${pid}${keySuffix(socketPath, socketDir)}`)
  await writePrivate(sessionFile, `${JSON.stringify({
    pid, pidDomain: process.platform, sessionId: o.conversationId, name, nameSource: "explicit", cwd: o.cwd, kind: "interactive", status: "idle",
    entrypoint: "cli", messagingSocketPath: socketPath, peerProtocol: 1, peerFeatures: ["reply_across_default_dirs"], procStart,
    startedAt: now, updatedAt: now, statusUpdatedAt: now, version: VERSION_TAG,
  }, null, 2)}\n`)
  await writePrivate(keyFile, `${JSON.stringify({ peerToken: token, procStart })}\n`)
  const record: InboxRecord = { pid, agyPid: o.agyPid, conversationId: o.conversationId, name, socketPath, address, cwd: o.cwd, startedAt: now }
  writeRecord(o.dataDir, record)
  log("inbox.started", { name, agyPid: o.agyPid })

  let resolveClosed: () => void = () => {}
  const closed = new Promise<void>((r) => { resolveClosed = r })
  let closing = false
  const close = async () => {
    if (closing) return closed
    closing = true
    clearInterval(watch)
    await new Promise<void>((resolve) => server.close(() => resolve()))
    for (const f of [socketPath, sessionFile, keyFile]) rmSync(f, { force: true })
    removeRecord(o.dataDir, o.conversationId)
    log("inbox.stopped")
    resolveClosed()
  }
  const watch = setInterval(() => { if (!alive(o.agyPid)) void close() }, o.watchMs ?? 3000)
  return { record, close, closed }
}

// Run as a detached process by the SessionStart hook.
if (import.meta.main) {
  const arg = (k: string) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined }
  const { dataDir } = await import("./registry.ts")
  const conversationId = arg("conversation") ?? ""
  const agyPid = Number(arg("agy-pid"))
  const inbox = await startInbox({ conversationId, agyPid, cwd: arg("cwd") ?? homedir(), dataDir: dataDir() })
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => void inbox.close())
  await inbox.closed
  process.exit(0)
}
