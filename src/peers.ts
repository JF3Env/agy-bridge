// Claude Code sessions on this machine: discovery, authentication tokens and frame delivery.
// Adapted from opencode-coordination (MIT, same author), src/bridge/bridge.ts.
import { constants } from "node:fs"
import { chmod, lstat, open, readdir, rename } from "node:fs/promises"
import net from "node:net"
import path from "node:path"
import { encodeUserFrame, inSocketNamespace, keySuffix, processStartToken } from "./protocol.ts"

export interface ClaudePeer {
  pid: number
  sessionId: string
  name: string
  cwd: string
  status: string
  socketPath: string
  reachable: boolean
  version: string
}

export async function privateDir(dir: string): Promise<void> {
  const info = await lstat(dir)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${dir} is not a private directory`)
  if ((info.mode & 0o077) !== 0) throw new Error(`${dir} is group or world accessible`)
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error(`${dir} is not owned by this user`)
}

export async function probe(socketPath: string, socketDir: string, timeoutMs = 250): Promise<boolean> {
  if (!inSocketNamespace(socketPath, socketDir)) return false
  return new Promise((resolve) => {
    const socket = net.connect(socketPath)
    const timer = setTimeout(() => { socket.destroy(); resolve(false) }, timeoutMs)
    socket.once("connect", () => { clearTimeout(timer); socket.destroy(); resolve(true) })
    socket.once("error", () => { clearTimeout(timer); resolve(false) })
  })
}

export async function writePrivate(file: string, body: string): Promise<void> {
  const tmp = `${file}.${process.pid}.tmp`
  const handle = await open(tmp, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY, 0o600)
  try {
    await handle.writeFile(body)
  } finally {
    await handle.close()
  }
  await chmod(tmp, 0o600)
  await rename(tmp, file)
}

export async function readNoFollow(file: string, max: number): Promise<string | undefined> {
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > max) return undefined
      return await handle.readFile({ encoding: "utf8" })
    } finally {
      await handle.close()
    }
  } catch {
    return undefined
  }
}

export async function sendFrame(socketPath: string, lines: string[], socketDir: string): Promise<"accepted" | "uncertain"> {
  if (!inSocketNamespace(socketPath, socketDir)) throw new Error("refusing to connect outside the inbox namespace")
  const payload = Buffer.from(`${lines.join("\n")}\n`)
  const socket = net.connect(socketPath)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out connecting to ${socketPath}`)), 5000)
    socket.once("connect", () => { clearTimeout(timer); resolve() })
    socket.once("error", (error) => { clearTimeout(timer); reject(error) })
  }).catch((error) => { socket.destroy(); throw error })
  socket.write(payload)
  await new Promise((resolve) => setTimeout(resolve, 150))
  socket.end()
  const closed = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 2000)
    socket.once("close", () => { clearTimeout(timer); resolve(true) })
    socket.once("error", () => { clearTimeout(timer); resolve(false) })
  })
  return closed ? "accepted" : "uncertain"
}

/** The token a session published for its own socket (`<pid>.<sha256(socket)>.key`), preferring a live owner. */
export async function lookupToken(socketPath: string, sessionsDir: string, socketDir: string): Promise<string> {
  const suffix = keySuffix(socketPath, socketDir)
  let names: string[] = []
  try {
    names = await readdir(sessionsDir)
  } catch {
    return ""
  }
  let best = ""
  let rank = -1
  for (const name of names) {
    if (!name.endsWith(suffix)) continue
    const match = /^(\d+)\.[0-9a-f]{64}\.key$/.exec(name)
    if (!match) continue
    const owner = Number(match[1])
    const raw = await readNoFollow(path.join(sessionsDir, name), 4096)
    if (!raw) continue
    let parsed: { peerToken?: string; procStart?: string }
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    if (!parsed.peerToken || !/^[0-9a-f]{32}$/.test(parsed.peerToken)) continue
    let score = 0
    try {
      process.kill(owner, 0)
      score = 1
      if (parsed.procStart && parsed.procStart === (await processStartToken(owner))) score = 2
    } catch {
      score = 0
    }
    if (score > rank) {
      best = parsed.peerToken
      rank = score
    }
  }
  return best
}

export async function listClaudePeers(sessionsDir: string, socketDir: string, selfPid: number): Promise<ClaudePeer[]> {
  let names: string[]
  try {
    names = await readdir(sessionsDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const peers: ClaudePeer[] = []
  for (const name of names) {
    const match = /^(\d+)\.json$/.exec(name)
    if (!match) continue
    const pid = Number(match[1])
    if (pid === selfPid) continue
    const raw = await readNoFollow(path.join(sessionsDir, name), 256 * 1024)
    if (!raw) continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>
    } catch {
      continue
    }
    const socketPath = typeof parsed.messagingSocketPath === "string" ? parsed.messagingSocketPath : ""
    if (!socketPath || !inSocketNamespace(socketPath, socketDir)) continue
    peers.push({
      pid, sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : "", name: typeof parsed.name === "string" ? parsed.name : `pid-${pid}`,
      cwd: typeof parsed.cwd === "string" ? parsed.cwd : "", status: typeof parsed.status === "string" ? parsed.status : "", socketPath,
      reachable: await probe(socketPath, socketDir), version: typeof parsed.version === "string" ? parsed.version : "",
    })
  }
  return peers.sort((a, b) => a.name.localeCompare(b.name) || a.pid - b.pid)
}

/** Sends one message into a Claude Code session, authenticated with the token that session published. */
export async function sendToPeer(input: {
  socketPath: string; sessionId?: string; text: string; from: string; fromName: string; sessionsDir: string; socketDir: string; msgId?: string
}): Promise<"accepted" | "uncertain"> {
  const token = await lookupToken(input.socketPath, input.sessionsDir, input.socketDir)
  const frame = encodeUserFrame({ msgId: input.msgId, text: input.text, from: input.from, fromName: input.fromName, sessionId: input.sessionId, socketDir: input.socketDir })
  const lines = token ? [JSON.stringify({ type: "auth", token }), frame.line] : [frame.line]
  return sendFrame(input.socketPath, lines, input.socketDir)
}
