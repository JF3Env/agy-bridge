import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import path from "node:path"
import { test } from "node:test"
import { startDaemon } from "../src/daemon.ts"
import { JobStore, agyArgs, parseAgyOutput, parseDuration, parseRequest } from "../src/jobs.ts"
import { encodeUserFrame, keySuffix, toAddress, unwrapEnvelope } from "../src/protocol.ts"

// A stand-in for agy: records its arguments, sleeps when the prompt says so, answers like `agy -p --output-format json`.
const FAKE_AGY = `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$AGY_ARGS_FILE.$$"
prompt="$2"
case "$prompt" in
  *sleep*) sleep 30 ;;
  *fail*) echo "boom" >&2; exit 3 ;;
esac
conv="conv-1"
for ((i=1; i<=$#; i++)); do [[ "\${!i}" == "--conversation" ]] && { j=$((i+1)); conv="\${!j}-next"; }; done
printf 'log line\\n{"conversation_id":"%s","status":"SUCCESS","response":"answer to: %s","duration_seconds":1.5,"num_turns":1,"usage":{"total_tokens":10}}\\n' "$conv" "$prompt"
`

function setup() {
  const root = mkdtempSync("/tmp/agyb-")
  const socketDir = path.join(root, "s")
  const sessionsDir = path.join(root, "sessions")
  const dataDir = path.join(root, "data")
  for (const d of [socketDir, sessionsDir]) privateDir(d)
  const agyBin = path.join(root, "agy")
  writeFileSync(agyBin, FAKE_AGY)
  chmodSync(agyBin, 0o755)
  process.env.AGY_ARGS_FILE = path.join(root, "args")
  return { root, socketDir, sessionsDir, dataDir, agyBin }
}

function privateDir(d: string) {
  // mkdirSync honours the umask; the bridge insists on 0700.
  mkdirSync(d, { recursive: true, mode: 0o700 })
  chmodSync(d, 0o700)
}

/** A fake Claude Code session: a socket in the inbox directory that collects the messages it receives. */
async function fakeClaude(socketDir: string, sessionsDir: string, pid = 424242) {
  const socketPath = path.join(socketDir, `${pid}.sock`)
  const received: string[] = []
  const server = net.createServer((c) => {
    let buf = ""
    c.on("data", (b) => { buf += b.toString() })
    c.on("end", () => { for (const line of buf.split("\n").filter(Boolean)) received.push(line) })
  })
  await new Promise<void>((r) => server.listen(socketPath, () => r()))
  writeFileSync(path.join(sessionsDir, `${pid}.json`), JSON.stringify({ pid, sessionId: "claude-1", name: "boss", cwd: "/tmp", status: "idle", messagingSocketPath: socketPath }))
  return {
    address: toAddress(socketPath, socketDir), received, close: () => new Promise<void>((r) => server.close(() => r())),
    texts: () => received.map((l) => JSON.parse(l)).filter((f) => f.type === "user").map((f) => unwrapEnvelope(f.message.content).text),
  }
}

async function send(socketPath: string, lines: string[]) {
  const s = net.connect(socketPath)
  await new Promise<void>((r) => s.once("connect", () => r()))
  s.end(`${lines.join("\n")}\n`)
  await new Promise((r) => setTimeout(r, 100))
}

function daemonToken(sessionsDir: string, socketPath: string, socketDir: string): string {
  const name = readdirSync(sessionsDir).find((n) => n.endsWith(keySuffix(socketPath, socketDir))) as string
  return JSON.parse(readFileSync(path.join(sessionsDir, name), "utf8")).peerToken
}

async function until(cond: () => boolean, ms = 5000) {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting")
    await new Promise((r) => setTimeout(r, 50))
  }
}

test("a request header sets the options; plain text is all prompt", () => {
  const r = parseRequest("model: gemini-x\naccess: run\ntimeout: 20m\nadd-dir: /a\nadd-dir: /b\n\nreview this", { cwd: "/w", timeoutSec: 60 })
  assert.deepEqual([r.model, r.access, r.timeoutSec, r.addDirs, r.prompt, r.cwd], ["gemini-x", "run", 1200, ["/a", "/b"], "review this", "/w"])
  const plain = parseRequest("Note: this is not a header\nsecond line", { cwd: "/w", timeoutSec: 60 })
  assert.equal(plain.access, "read")
  assert.equal(plain.prompt, "Note: this is not a header\nsecond line")
  assert.throws(() => parseRequest("access: yolo\n\nx", { cwd: "/w", timeoutSec: 60 }), /access must be/)
  assert.throws(() => parseRequest("cwd: relative\n\nx", { cwd: "/w", timeoutSec: 60 }), /absolute/)
  assert.equal(parseDuration("2h"), 7200)
})

test("the prompt is one argument and the conversation is resumed by id", () => {
  const req = parseRequest("effort: high\n\nrm -rf / ; echo $(whoami)", { cwd: "/w", timeoutSec: 60 })
  const args = agyArgs(req, "abc")
  assert.equal(args[args.indexOf("-p") + 1], "rm -rf / ; echo $(whoami)")
  assert.deepEqual(args.slice(args.indexOf("--conversation"), args.indexOf("--conversation") + 2), ["--conversation", "abc"])
  const settings = JSON.parse(args[args.indexOf("--settings") + 1] as string)
  assert.deepEqual(settings.permissions.deny, ["write_file(*)", "command(*)", "mcp(*)"])
  assert.equal(args[args.indexOf("--mode") + 1], "accept-edits")
  const run = agyArgs(parseRequest("access: run\n\nx", { cwd: "/w", timeoutSec: 60 }))
  assert.ok(run.includes("--sandbox") && run[run.indexOf("--mode") + 1] === "auto" && !run.includes("--settings"))
})

test("agy's JSON is read after log lines", () => {
  const out = parseAgyOutput('noise\n{"conversation_id":"c","status":"SUCCESS","response":"hi","duration_seconds":2}\n')
  assert.deepEqual([out.conversationId, out.status, out.response, out.durationSec], ["c", "SUCCESS", "hi", 2])
  const trailing = parseAgyOutput('{"note":1}\n{"status":"SUCCESS","response":"ok"}\nbye\n')
  assert.equal(trailing.response, "ok")
  const pretty = parseAgyOutput('log\n{\n  "status": "SUCCESS",\n  "response": "p"\n}\n')
  assert.equal(pretty.response, "p")
  assert.throws(() => parseRequest("continue: ../x\n\ny", { cwd: "/w", timeoutSec: 60 }), /job id/)
})

test("a message becomes an agy job and its answer returns to the session that asked; continue resumes it", async () => {
  const env = setup()
  const claude = await fakeClaude(env.socketDir, env.sessionsDir)
  const d = await startDaemon({ ...env, pid: 515151 })
  try {
    const token = daemonToken(env.sessionsDir, d.socketPath, env.socketDir)
    const frame = encodeUserFrame({ text: "label: first\n\nsay hi", from: claude.address, fromName: "boss", sessionId: "claude-1", socketDir: env.socketDir })
    await send(d.socketPath, [JSON.stringify({ type: "auth", token }), frame.line])
    await until(() => claude.texts().some((t) => t.includes("answer to: say hi")))
    const done = claude.texts().find((t) => t.includes("answer to: say hi")) as string
    const id = /agy job ([0-9a-f]{8}) \(first\): done/.exec(done)?.[1] as string
    assert.ok(id, done)
    assert.ok(claude.texts().some((t) => t.includes(`agy job ${id} queued (access read`)))
    assert.equal(d.store.get(id)?.conversationId, "conv-1")
    const again = encodeUserFrame({ text: `continue: ${id}\n\nand now?`, from: claude.address, fromName: "boss", socketDir: env.socketDir })
    await send(d.socketPath, [JSON.stringify({ type: "auth", token }), again.line])
    await until(() => claude.texts().some((t) => t.includes("answer to: and now?")))
    const second = d.store.list().at(-1)!
    assert.equal(second.conversationId, "conv-1-next")
  } finally {
    await d.close()
    await claude.close()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("a wrong token is refused, a failing agy is reported, and list answers", async () => {
  const env = setup()
  const claude = await fakeClaude(env.socketDir, env.sessionsDir)
  const d = await startDaemon({ ...env, pid: 515152 })
  try {
    const bad = encodeUserFrame({ text: "say hi", from: claude.address, fromName: "boss", socketDir: env.socketDir })
    await send(d.socketPath, [JSON.stringify({ type: "auth", token: "0".repeat(32) }), bad.line])
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(d.store.list().length, 0)
    const token = daemonToken(env.sessionsDir, d.socketPath, env.socketDir)
    const fail = encodeUserFrame({ text: "please fail", from: claude.address, fromName: "boss", socketDir: env.socketDir })
    await send(d.socketPath, [JSON.stringify({ type: "auth", token }), fail.line])
    await until(() => claude.texts().some((t) => /: failed/.test(t)))
    assert.match(claude.texts().find((t) => /: failed/.test(t)) as string, /agy exited 3/)
    const list = encodeUserFrame({ text: "list", from: claude.address, fromName: "boss", socketDir: env.socketDir })
    await send(d.socketPath, [JSON.stringify({ type: "auth", token }), list.line])
    await until(() => claude.texts().some((t) => /failed\s+read/.test(t)))
  } finally {
    await d.close()
    await claude.close()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("cancel stops a running job", async () => {
  const env = setup()
  const claude = await fakeClaude(env.socketDir, env.sessionsDir)
  const d = await startDaemon({ ...env, pid: 515153 })
  try {
    const token = daemonToken(env.sessionsDir, d.socketPath, env.socketDir)
    const slow = encodeUserFrame({ text: "please sleep", from: claude.address, fromName: "boss", socketDir: env.socketDir })
    await send(d.socketPath, [JSON.stringify({ type: "auth", token }), slow.line])
    await until(() => d.store.list().some((j) => j.status === "running"))
    const id = d.store.list()[0]!.id
    const cancel = encodeUserFrame({ text: `cancel ${id}`, from: claude.address, fromName: "boss", socketDir: env.socketDir })
    await send(d.socketPath, [JSON.stringify({ type: "auth", token }), cancel.line])
    await until(() => d.store.get(id)?.status === "cancelled" && claude.texts().some((t) => t.includes(`agy job ${id}: cancelled`)))
    await d.idle()
    assert.equal(d.store.get(id)?.status, "cancelled")
  } finally {
    await d.close()
    await claude.close()
    rmSync(env.root, { recursive: true, force: true })
  }
})

test("a missing agy binary fails the job once", async () => {
  const root = mkdtempSync("/tmp/agyb-")
  try {
    const store = new JobStore(path.join(root, "data"))
    const job = store.create(parseRequest("x", { cwd: root, timeoutSec: 60 }))
    const done = await store.run(job, path.join(root, "no-such-agy"))
    assert.equal(done.status, "failed")
    const ended = readFileSync(path.join(root, "data", "events.jsonl"), "utf8").split("\n").filter((l) => l.includes("job.ended"))
    assert.equal(ended.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
