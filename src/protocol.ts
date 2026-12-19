// The Claude Code peer-socket protocol: frames, envelopes and the inbox namespace.
// Adapted from opencode-coordination (MIT, same author), src/bridge/protocol.ts.
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)

export const PROTOCOL_VERSION = 1
export const MAX_FRAME_BYTES = 1 << 20
export const MAX_TEXT_CHARS = 8_000
export const DEFAULT_SOCKET_DIR = "/tmp/cc-socks"
export const BRIDGE_NAME = "agy"
const TAG = "cross-session-message"

export function newId(): string {
  return randomUUID()
}

export function peerToken(): string {
  return randomBytes(16).toString("hex")
}

export function socketPathForPid(pid: number, socketDir = DEFAULT_SOCKET_DIR): string {
  if (!Number.isInteger(pid) || pid <= 1) throw new Error("invalid pid")
  return `${socketDir}/${pid}.sock`
}

/** A socket is trusted only when it sits directly under the inbox directory (or its /private alias on macOS). */
export function inSocketNamespace(socketPath: string, socketDir = DEFAULT_SOCKET_DIR): boolean {
  if (!socketPath.startsWith("/") || socketPath.includes("\0")) return false
  const parts = socketPath.split("/")
  if (parts.includes("..") || parts.slice(1).includes("")) return false
  return socketPath.startsWith(`${socketDir}/`) || socketPath.startsWith(`/private${socketDir}/`)
}

export function toAddress(socketPath: string, socketDir = DEFAULT_SOCKET_DIR): string {
  if (!inSocketNamespace(socketPath, socketDir)) throw new Error("socket is outside the Claude Code inbox namespace")
  let out = "uds:"
  for (const byte of Buffer.from(socketPath)) {
    const ch = String.fromCharCode(byte)
    if (/[A-Za-z0-9:_/.\-]/.test(ch)) out += ch
    else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
  }
  return out
}

function percentDecode(value: string): string {
  const bytes: number[] = []
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "%" && i + 2 < value.length) {
      const hex = value.slice(i + 1, i + 3)
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16))
        i += 2
        continue
      }
    }
    bytes.push(value.charCodeAt(i))
  }
  return Buffer.from(bytes).toString("utf8")
}

export function parseAddress(addr: string): string {
  if (addr.startsWith("uds:")) return percentDecode(addr.slice(4))
  if (addr.startsWith("/")) return addr
  throw new Error("not a uds address or absolute socket path")
}

export function addressSafe(addr: string, socketDir = DEFAULT_SOCKET_DIR): boolean {
  if (!addr.startsWith("uds:")) return false
  const rest = addr.slice(4)
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i] as string
    if (/[A-Za-z0-9:_/.\-]/.test(ch)) continue
    if (ch !== "%" || !/^[0-9A-Fa-f]{2}$/.test(rest.slice(i + 1, i + 3))) return false
    i += 2
  }
  return inSocketNamespace(parseAddress(addr), socketDir)
}

/** Go's %q for the characters put in attributes: the receiver re-serializes the envelope and drops it when they differ. */
export function goQuote(value: string): string {
  let out = '"'
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if (ch === "\\" || ch === '"') out += `\\${ch}`
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`
    else out += ch
  }
  return `${out}"`
}

export function sanitizeName(name: string): string {
  const cleaned = [...name].filter((ch) => {
    if ('"<>\r\n'.includes(ch)) return false
    const code = ch.codePointAt(0) ?? 0
    return code >= 0x20 && code !== 0x7f
  }).join("").trim()
  const buf = Buffer.from(cleaned)
  if (buf.length <= 200) return cleaned
  let cut = 200
  while (cut > 0 && ((buf[cut] as number) & 0xc0) === 0x80) cut--
  return buf.subarray(0, cut).toString("utf8").trim()
}

export function wrapEnvelope(from: string, name: string, body: string, socketDir = DEFAULT_SOCKET_DIR): string {
  if (!addressSafe(from, socketDir)) throw new Error("envelope from address is not a well-formed uds address")
  const safeName = sanitizeName(name)
  if (!safeName) throw new Error("sender name is empty after sanitizing")
  const escaped = body.replaceAll(`</${TAG}`, `<\\/${TAG}`)
  return `<${TAG} from=${goQuote(from)} from-name=${goQuote(safeName)}>\n${escaped}\n</${TAG}>`
}

export function unwrapEnvelope(text: string): { text: string; fromName?: string; from?: string } {
  const match = text.match(/^<cross-session-message\b([^>]*)>\n([\s\S]*)\n<\/cross-session-message>$/)
  if (!match) return { text }
  const attrs = match[1] as string
  return {
    text: (match[2] as string).replaceAll(`<\\/${TAG}`, `</${TAG}`),
    from: /(?:^|\s)from="([^"]*)"/.exec(attrs)?.[1],
    fromName: /(?:^|\s)from-name="([^"]*)"/.exec(attrs)?.[1],
  }
}

export function encodeUserFrame(input: { msgId?: string; text: string; from?: string; fromName?: string; sessionId?: string; socketDir?: string }): { msgId: string; line: string } {
  const text = input.text.trim()
  if (!text) throw new Error("message text is empty")
  if (text.length > MAX_TEXT_CHARS) throw new Error(`message is ${text.length} characters; the limit is ${MAX_TEXT_CHARS}`)
  const msgId = input.msgId || newId()
  const content = !input.from || !input.fromName ? text : wrapEnvelope(input.from, input.fromName, text, input.socketDir)
  const frame: Record<string, unknown> = { msgV: PROTOCOL_VERSION, msg_id: msgId, type: "user", message: { role: "user", content }, priority: "next" }
  if (input.from) frame.from = input.from
  if (input.sessionId) frame.session_id = input.sessionId
  const line = JSON.stringify(frame)
  if (Buffer.byteLength(line) >= MAX_FRAME_BYTES) throw new Error("frame exceeds the 1 MiB line cap")
  return { msgId, line }
}

export function encodeReceipt(input: { msgId: string; origMsgId: string; status: string; from: string; reason?: string }): string {
  return JSON.stringify({
    msgV: PROTOCOL_VERSION, msg_id: input.msgId, type: "control", action: "peer_message_status", status: input.status,
    orig_msg_id: input.origMsgId, from: input.from, ...(input.reason ? { reason: input.reason } : {}),
  })
}

export function keySuffix(socketPath: string, socketDir = DEFAULT_SOCKET_DIR): string {
  if (!inSocketNamespace(socketPath, socketDir)) throw new Error("refusing to hash a socket outside the inbox namespace")
  return `.${createHash("sha256").update(socketPath).digest("hex")}.key`
}

export async function processStartToken(pid: number): Promise<string> {
  const { stdout } = await run("ps", ["-o", "lstart=", "-p", String(pid)], { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 1000 })
  const token = stdout.trim()
  if (!token) throw new Error(`ps reported no start time for pid ${pid}`)
  return token
}
