import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import path from "node:path"
import { test } from "node:test"
import { endpointForPid, sendMessage } from "../src/agentapi.ts"
import { agyAncestor } from "../src/hook.ts"
import { chooseName, framed, startInbox } from "../src/inbox.ts"
import { encodeUserFrame, keySuffix, toAddress, unwrapEnvelope } from "../src/protocol.ts"

function privateDir(d: string) {
  mkdirSync(d, { recursive: true, mode: 0o700 })
  chmodSync(d, 0o700)
}

function setup() {
  const root = mkdtempSync("/tmp/agyb-")
  const env = { root, socketDir: path.join(root, "s"), sessionsDir: path.join(root, "sessions"), dataDir: path.join(root, "data"), daemonDir: path.join(root, "daemon") }
  for (const d of [env.socketDir, env.sessionsDir, env.daemonDir]) privateDir(d)
  return env
}

/** A fake Claude Code session: a socket in the inbox directory that collects the frames it receives. */
async function fakeClaude(socketDir: string, sessionsDir: string, pid = 424242, name = "boss") {
  const socketPath = path.join(socketDir, `${pid}.sock`)
  const frames: Record<string, any>[] = []
  const server = net.createServer((c) => {
    let buf = ""
    c.on("data", (b) => { buf += b.toString() })
    c.on("end", () => { for (const line of buf.split("\n").filter(Boolean)) frames.push(JSON.parse(line)) })
  })
  await new Promise<void>((r) => server.listen(socketPath, () => r()))
  writeFileSync(path.join(sessionsDir, `${pid}.json`), JSON.stringify({ pid, sessionId: "claude-1", name, cwd: "/tmp", status: "idle", messagingSocketPath: socketPath }))
  return {
    pid, address: toAddress(socketPath, socketDir), frames, close: () => new Promise<void>((r) => server.close(() => r())),
    texts: () => frames.filter((f) => f.type === "user").map((f) => unwrapEnvelope(f.message.content)),
  }
}

async function send(socketPath: string, lines: string[]) {
  const s = net.connect(socketPath)
  await new Promise<void>((r) => s.once("connect", () => r()))
  s.end(`${lines.join("\n")}\n`)
  await new Promise((r) => setTimeout(r, 100))
}

async function until(cond: () => boolean, ms = 5000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting")
    await new Promise((r) => setTimeout(r, 30))
  }
}

function tokenOf(sessionsDir: string, socketPath: string, socketDir: string): string {
  const name = readdirSync(sessionsDir).find((n) => n.endsWith(keySuffix(socketPath, socketDir))) as string
  return JSON.parse(readFileSync(path.join(sessionsDir, name), "utf8")).peerToken
}

const CONV = "0ede9f3c-3742-4313-9450-3fd70c56208d"

test("the peer name is agy when free, then the folder, then the conversation prefix", () => {
  assert.equal(chooseName(new Set(), "/w/My Repo", CONV), "agy")
  assert.equal(chooseName(new Set(["agy"]), "/w/My Repo", CONV), "agy-my-repo")
  assert.equal(chooseName(new Set(["agy", "agy-my-repo"]), "/w/My Repo", CONV), "agy-my-repo-0ede")
  assert.match(framed("hi", "boss", true), /^\[Message from the Claude Code session "boss"\. To answer, call the claude_send tool with to: "boss"\.\]\n\nhi$/)
  assert.match(framed("hi", undefined, false), /gave no reply address/)
})

test("the hook finds the agy process above the shell that runs it", () => {
  const table: Record<number, string> = { 300: "200 /bin/sh", 200: "100 /Users/x/.local/bin/agy", 100: "1 /bin/zsh" }
  assert.equal(agyAncestor(300, (pid) => table[pid] as string), 200)
  assert.equal(agyAncestor(100, (pid) => table[pid] as string), undefined)
})

test("agentapi gets the endpoint of the conversation's own agy process", async () => {
  const env = setup()
  try {
    writeFileSync(path.join(env.daemonDir, "cli_5000.json"), JSON.stringify({ pid: 111, httpPort: 5000, csrfToken: "t-111" }))
    writeFileSync(path.join(env.daemonDir, "cli_6000.json"), JSON.stringify({ pid: 222, httpPort: 6000, csrfToken: "t-222" }))
    const ep = await endpointForPid(222, env.daemonDir)
    assert.deepEqual(ep, { pid: 222, port: 6000, csrfToken: "t-222" })
    assert.equal(await endpointForPid(333, env.daemonDir), undefined)
    const fake = path.join(env.root, "agy")
    const seen = path.join(env.root, "seen")
    writeFileSync(fake, `#!/bin/sh\nprintf '%s|%s|%s|%s' "$ANTIGRAVITY_LS_ADDRESS" "$1 $2" "$3" "$4" > "${seen}"\necho '{"response":{"sendMessage":{}}}'\n`)
    chmodSync(fake, 0o755)
    await sendMessage(fake, ep!, CONV, "hello; $(whoami)")
    assert.equal(readFileSync(seen, "utf8"), `127.0.0.1:6000|agentapi send-message|${CONV}|hello; $(whoami)`)
    writeFileSync(fake, `#!/bin/sh\necho '{"error":"ANTIGRAVITY_LS_ADDRESS is not set"}'\n`)
    await assert.rejects(sendMessage(fake, ep!, CONV, "x"), /refused/)
  } finally {
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("an authenticated message reaches the conversation framed for an answer, and the sender gets a receipt", async () => {
  const env = setup()
  const claude = await fakeClaude(env.socketDir, env.sessionsDir)
  const delivered: string[] = []
  const inbox = await startInbox({ ...env, conversationId: CONV, agyPid: process.pid, cwd: "/w/repo", pid: 515151, deliver: async (t) => { delivered.push(t) } })
  try {
    assert.equal(inbox.record.name, "agy")
    const session = JSON.parse(readFileSync(path.join(env.sessionsDir, "515151.json"), "utf8"))
    assert.deepEqual([session.name, session.version, session.messagingSocketPath], ["agy", "agy-bridge", inbox.record.socketPath])
    const token = tokenOf(env.sessionsDir, inbox.record.socketPath, env.socketDir)
    const frame = encodeUserFrame({ text: "review src/x.ts", from: claude.address, fromName: "boss", sessionId: "claude-1", socketDir: env.socketDir })
    await send(inbox.record.socketPath, [JSON.stringify({ type: "auth", token }), frame.line])
    await until(() => delivered.length === 1 && claude.frames.some((f) => f.type === "control"))
    assert.match(delivered[0] as string, /^\[Message from the Claude Code session "boss"\. To answer, call the claude_send tool with to: "boss"\.\]\n\nreview src\/x\.ts$/)
    const receipt = claude.frames.find((f) => f.type === "control")!
    assert.deepEqual([receipt.status, receipt.orig_msg_id], ["delivered", frame.msgId])

    const bad = encodeUserFrame({ text: "sneaky", from: claude.address, fromName: "boss", socketDir: env.socketDir })
    await send(inbox.record.socketPath, [JSON.stringify({ type: "auth", token: "0".repeat(32) }), bad.line])
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(delivered.length, 1)
  } finally {
    await inbox.close()
    await claude.close()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("a message the conversation cannot take is reported back to the sender", async () => {
  const env = setup()
  const claude = await fakeClaude(env.socketDir, env.sessionsDir)
  const inbox = await startInbox({ ...env, conversationId: CONV, agyPid: process.pid, cwd: "/w/repo", pid: 515152, deliver: async () => { throw new Error("agy is gone") } })
  try {
    const token = tokenOf(env.sessionsDir, inbox.record.socketPath, env.socketDir)
    const frame = encodeUserFrame({ text: "hello", from: claude.address, fromName: "boss", socketDir: env.socketDir })
    await send(inbox.record.socketPath, [JSON.stringify({ type: "auth", token }), frame.line])
    await until(() => claude.texts().some((t) => t.text.includes("agy is gone")))
    assert.equal(claude.texts()[0]!.fromName, "agy")
  } finally {
    await inbox.close()
    await claude.close()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("the inbox ends with its agy process and removes its files", async () => {
  const env = setup()
  const agy = spawn("sleep", ["30"], { stdio: "ignore" })
  const inbox = await startInbox({ ...env, conversationId: CONV, agyPid: agy.pid!, cwd: "/w/repo", pid: 515153, watchMs: 50, deliver: async () => {} })
  const files = [inbox.record.socketPath, path.join(env.sessionsDir, "515153.json"), path.join(env.dataDir, "inboxes", `${CONV}.json`)]
  assert.ok(files.every((f) => existsSync(f)))
  agy.kill("SIGKILL")
  await inbox.closed
  assert.ok(files.every((f) => !existsSync(f)))
  rmSync(env.root, { recursive: true, force: true })
})

test("claude_send writes as the conversation's inbox, so the answer comes back to it", async () => {
  const env = setup()
  process.env.AGY_BRIDGE_SOCKET_DIR = env.socketDir
  process.env.AGY_BRIDGE_SESSIONS_DIR = env.sessionsDir
  process.env.AGY_BRIDGE_DATA_DIR = env.dataDir
  const { callTool } = await import("../src/mcp.ts")
  const claude = await fakeClaude(env.socketDir, env.sessionsDir)
  const inbox = await startInbox({ ...env, conversationId: CONV, agyPid: process.pid, cwd: "/w/repo", pid: process.pid, deliver: async () => {} })
  try {
    const peers = await callTool("claude_peers", {}, process.pid)
    assert.match(peers, /^boss \(pid 424242/)
    assert.doesNotMatch(peers, /^agy/m)
    const out = await callTool("claude_send", { to: "boss", text: "done: 3 findings" }, process.pid)
    assert.match(out, /Sent to boss/)
    await until(() => claude.texts().length === 1)
    const msg = claude.texts()[0]!
    assert.deepEqual([msg.text, msg.fromName, msg.from], ["done: 3 findings", "agy", inbox.record.address])
    await assert.rejects(callTool("claude_send", { to: "nobody", text: "x" }, process.pid), /no session "nobody"/)
  } finally {
    await inbox.close()
    await claude.close()
    rmSync(env.root, { recursive: true, force: true })
  }
})
