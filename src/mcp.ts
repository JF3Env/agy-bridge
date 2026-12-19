// agy MCP server (stdio, newline-delimited JSON-RPC): tools to list Claude Code sessions and write to them.
// agy starts it per session, as a child of the agy process; that pid finds the conversation's inbox, whose
// address goes out as the reply address.
import { homedir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { agyAncestor } from "./hook.ts"
import { listClaudePeers, sendToPeer, type ClaudePeer } from "./peers.ts"
import { DEFAULT_SOCKET_DIR, MAX_TEXT_CHARS } from "./protocol.ts"
import { VERSION_TAG, dataDir, recordForAgy } from "./registry.ts"

const socketDir = process.env.AGY_BRIDGE_SOCKET_DIR ?? DEFAULT_SOCKET_DIR
const sessionsDir = process.env.AGY_BRIDGE_SESSIONS_DIR ?? path.join(homedir(), ".claude", "sessions")

export const TOOLS = [
  {
    name: "claude_peers",
    description: "List the Claude Code sessions on this machine that can receive a message: name, pid, status and folder.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "claude_send",
    description: "Send a message to a Claude Code session on this machine. Its answer comes back into this conversation as a new message.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "The session's name or pid, from claude_peers or from the message you answer." },
        text: { type: "string", description: `The message, at most ${MAX_TEXT_CHARS - 200} characters.` },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
  },
]

async function claudePeers(): Promise<ClaudePeer[]> {
  return (await listClaudePeers(sessionsDir, socketDir, process.pid)).filter((p) => p.reachable && p.version !== VERSION_TAG)
}

export async function callTool(name: string, args: Record<string, unknown>, agyPid: number | undefined): Promise<string> {
  if (name === "claude_peers") {
    const peers = await claudePeers()
    return peers.length ? peers.map((p) => `${p.name} (pid ${p.pid}, ${p.status || "unknown"}) ${p.cwd}`).join("\n") : "No Claude Code session can receive messages now."
  }
  if (name === "claude_send") {
    const to = String(args.to ?? "").trim()
    const text = String(args.text ?? "").trim()
    if (!to || !text) throw new Error("claude_send needs to and text")
    const peers = await claudePeers()
    const hits = peers.filter((p) => p.name === to || String(p.pid) === to)
    if (hits.length !== 1) {
      throw new Error(hits.length ? `"${to}" names ${hits.length} sessions; use the pid` : `no session "${to}". Known: ${peers.map((p) => `${p.name} (${p.pid})`).join(", ") || "none"}`)
    }
    const peer = hits[0] as ClaudePeer
    const inbox = agyPid ? recordForAgy(dataDir(), agyPid) : undefined
    const status = await sendToPeer({
      socketPath: peer.socketPath, sessionId: peer.sessionId, text, sessionsDir, socketDir,
      from: inbox?.address ?? "", fromName: inbox?.name ?? "",
    })
    return `Sent to ${peer.name} (${status}).` + (inbox ? ` Its answer will arrive here as a message from that session.` : " This conversation has no inbox, so the session cannot answer.")
  }
  throw new Error(`unknown tool ${name}`)
}

if (import.meta.main) {
  const agyPid = agyAncestor(process.ppid)
  const write = (msg: unknown) => process.stdout.write(`${JSON.stringify(msg)}\n`)
  createInterface({ input: process.stdin }).on("line", (line) => {
    let m: { id?: number | string; method?: string; params?: Record<string, unknown> }
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    const reply = (result: unknown) => write({ jsonrpc: "2.0", id: m.id, result })
    if (m.method === "initialize") {
      reply({ protocolVersion: (m.params?.protocolVersion as string) ?? "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "agy-bridge", version: "0.2.0" } })
    } else if (m.method === "tools/list") {
      reply({ tools: TOOLS })
    } else if (m.method === "tools/call") {
      const name = String(m.params?.name ?? "")
      callTool(name, (m.params?.arguments ?? {}) as Record<string, unknown>, agyPid).then(
        (text) => reply({ content: [{ type: "text", text }] }),
        (error: Error) => reply({ content: [{ type: "text", text: error.message }], isError: true }),
      )
    } else if (m.id !== undefined) {
      reply({})
    }
  })
}
