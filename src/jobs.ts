// Jobs: one `agy -p` run each, kept on disk (request, output, result) with an append-only event log.
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"

/**
 * What a job may do. agy's own "plan" mode only drafts a plan and waits for approval, and in print mode a tool call
 * that needs approval waits until the time limit, so each level denies what it must not do instead of asking:
 * read  — reads and searches; no file writes, no shell commands, no MCP tools.
 * edit  — also writes files; still no shell commands or MCP tools.
 * run   — agy's auto mode in its terminal sandbox. A step that still asks for approval ends at the time limit.
 */
export const ACCESS = ["read", "edit", "run"] as const
export type Access = (typeof ACCESS)[number]

const DENY: Record<Access, string[]> = {
  read: ["write_file(*)", "command(*)", "mcp(*)"],
  edit: ["command(*)", "mcp(*)"],
  run: [],
}
export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const

export interface JobRequest {
  prompt: string
  cwd: string
  access: Access
  model?: string
  effort?: string
  timeoutSec: number
  continueJob?: string
  addDirs: string[]
  label?: string
}

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled" | "timeout"

export interface JobRecord {
  id: string
  request: JobRequest
  status: JobStatus
  requester?: { address: string; name: string; sessionId?: string }
  createdAt: string
  startedAt?: string
  endedAt?: string
  conversationId?: string
  response?: string
  error?: string
  durationSec?: number
  usage?: Record<string, number>
}

const HEADER_KEYS = new Set(["model", "cwd", "access", "effort", "timeout", "continue", "add-dir", "label"])

/** Parses "30s", "20m", "2h" or a number of seconds. */
export function parseDuration(value: string): number {
  const m = /^(\d+)\s*([smh]?)$/.exec(value.trim())
  if (!m) throw new Error(`not a duration: ${value}`)
  const n = Number(m[1])
  return m[2] === "h" ? n * 3600 : m[2] === "m" ? n * 60 : n
}

/**
 * A request is the message text. Optional `key: value` lines at the top (model, cwd, access, effort, timeout,
 * continue, add-dir, label), then a blank line, then the prompt. Without header lines the whole text is the prompt.
 */
export function parseRequest(text: string, defaults: { cwd: string; timeoutSec: number }): JobRequest {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const header: Record<string, string[]> = {}
  let i = 0
  while (i < lines.length) {
    const m = /^([a-z-]+):\s*(.*)$/.exec(lines[i] as string)
    if (!m || !HEADER_KEYS.has(m[1] as string)) break
    ;(header[m[1] as string] ??= []).push((m[2] as string).trim())
    i++
  }
  if (i > 0 && i < lines.length && (lines[i] as string).trim() === "") i++
  const prompt = (i > 0 ? lines.slice(i) : lines).join("\n").trim()
  if (!prompt) throw new Error("the request has no prompt")
  const one = (k: string) => header[k]?.at(-1)
  const access = (one("access") ?? "read") as Access
  if (!ACCESS.includes(access)) throw new Error(`access must be one of ${ACCESS.join(", ")}`)
  const effort = one("effort")
  if (effort && !(EFFORTS as readonly string[]).includes(effort)) throw new Error(`effort must be one of ${EFFORTS.join(", ")}`)
  const cwd = one("cwd") ?? defaults.cwd
  if (!path.isAbsolute(cwd)) throw new Error("cwd must be an absolute path")
  const continueJob = one("continue")
  if (continueJob !== undefined && !/^[0-9a-f]{8}$/.test(continueJob)) throw new Error("continue needs a job id (8 hex characters)")
  const addDirs = header["add-dir"] ?? []
  for (const d of addDirs) if (!path.isAbsolute(d)) throw new Error("add-dir must be an absolute path")
  return {
    prompt, cwd, access, model: one("model"), effort, addDirs, label: one("label"), continueJob,
    timeoutSec: one("timeout") ? parseDuration(one("timeout") as string) : defaults.timeoutSec,
  }
}

/** The agy command line of a job. The prompt is one argument: no shell ever sees it. */
export function agyArgs(req: JobRequest, conversationId?: string): string[] {
  const args = ["-p", req.prompt, "--output-format", "json", "--print-timeout", `${req.timeoutSec}s`]
  if (req.access === "run") args.push("--mode", "auto", "--sandbox")
  else args.push("--mode", "accept-edits", "--settings", JSON.stringify({ permissions: { deny: DENY[req.access] } }))
  if (req.model) args.push("--model", req.model)
  if (req.effort) args.push("--effort", req.effort)
  if (conversationId) args.push("--conversation", conversationId)
  for (const d of req.addDirs) args.push("--add-dir", d)
  return args
}

/** Reads agy's JSON result: the last line that parses as an object, so log lines around it do not matter. */
export function parseAgyOutput(stdout: string): { conversationId?: string; status?: string; response?: string; durationSec?: number; usage?: Record<string, number> } {
  const lines = stdout.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{"))
  const candidates = [...lines.reverse(), stdout.slice(Math.max(0, stdout.indexOf("{"))).trim()]
  for (const text of candidates) {
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(text) as Record<string, unknown>
    } catch {
      continue
    }
    if (!obj || typeof obj !== "object" || !("status" in obj || "response" in obj)) continue
    return {
      conversationId: typeof obj.conversation_id === "string" ? obj.conversation_id : undefined,
      status: typeof obj.status === "string" ? obj.status : undefined,
      response: typeof obj.response === "string" ? obj.response : undefined,
      durationSec: typeof obj.duration_seconds === "number" ? obj.duration_seconds : undefined,
      usage: (obj.usage ?? undefined) as Record<string, number> | undefined,
    }
  }
  return {}
}

export class JobStore {
  readonly dir: string
  private readonly children = new Map<string, ChildProcess>()

  constructor(dir: string) {
    this.dir = dir
    mkdirSync(path.join(dir, "jobs"), { recursive: true, mode: 0o700 })
  }

  private jobDir(id: string): string {
    if (!/^[0-9a-f]{8}$/.test(id)) throw new Error(`not a job id: ${id}`)
    return path.join(this.dir, "jobs", id)
  }

  event(type: string, payload: Record<string, unknown>): void {
    appendFileSync(path.join(this.dir, "events.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), type, ...payload })}\n`, { mode: 0o600 })
  }

  save(job: JobRecord): void {
    const d = this.jobDir(job.id)
    mkdirSync(d, { recursive: true, mode: 0o700 })
    writeFileSync(path.join(d, "job.json"), `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 })
  }

  get(id: string): JobRecord | undefined {
    const f = path.join(this.jobDir(id), "job.json")
    return existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as JobRecord) : undefined
  }

  list(): JobRecord[] {
    const root = path.join(this.dir, "jobs")
    return readdirSync(root).filter((n) => /^[0-9a-f]{8}$/.test(n)).map((n) => this.get(n)).filter((j): j is JobRecord => !!j)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  }

  create(request: JobRequest, requester?: JobRecord["requester"]): JobRecord {
    let id = randomBytes(4).toString("hex")
    while (existsSync(path.join(this.dir, "jobs", id))) id = randomBytes(4).toString("hex")
    const job: JobRecord = { id, request, requester, status: "queued", createdAt: new Date().toISOString() }
    this.save(job)
    this.event("job.created", { id, requester: requester?.name, access: request.access, model: request.model, cwd: request.cwd })
    return job
  }

  outputPath(id: string): string {
    return path.join(this.jobDir(id), "output.log")
  }

  /** Runs a job to its end. Resolves with the final record; never rejects. */
  run(job: JobRecord, agyBin: string): Promise<JobRecord> {
    let conversationId: string | undefined
    if (job.request.continueJob) conversationId = this.get(job.request.continueJob)?.conversationId
    job.status = "running"
    job.startedAt = new Date().toISOString()
    this.save(job)
    this.event("job.started", { id: job.id })
    return new Promise((resolve) => {
      let stdout = ""
      let stderr = ""
      let timedOut = false
      const child = spawn(agyBin, agyArgs(job.request, conversationId), { cwd: job.request.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true })
      this.children.set(job.id, child)
      // A margin over agy's own --print-timeout, so a hung CLI is still stopped.
      const timer = setTimeout(() => { timedOut = true; this.kill(job.id) }, (job.request.timeoutSec + 60) * 1000)
      child.stdout?.setEncoding("utf8").on("data", (b: string) => { stdout += b })
      child.stderr?.setEncoding("utf8").on("data", (b: string) => { stderr += b })
      let finished = false
      // A spawn failure emits "error" and then "close": the job ends once.
      const finish = (code: number | null, error?: Error) => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        this.children.delete(job.id)
        writeFileSync(this.outputPath(job.id), `${stdout}\n--- stderr ---\n${stderr}`, { mode: 0o600 })
        const out = parseAgyOutput(stdout)
        const cur = this.get(job.id)
        job.endedAt = new Date().toISOString()
        job.conversationId = out.conversationId ?? conversationId
        job.response = out.response
        job.durationSec = out.durationSec
        job.usage = out.usage
        if (cur?.status === "cancelled") job.status = "cancelled"
        else if (timedOut) job.status = "timeout"
        else if (error) { job.status = "failed"; job.error = error.message }
        else if (code === 0 && out.status === "SUCCESS") job.status = "done"
        else { job.status = "failed"; job.error = `agy exited ${code}, status ${out.status ?? "unknown"}: ${stderr.trim().split("\n").slice(-3).join(" | ").slice(0, 500)}` }
        this.save(job)
        this.event("job.ended", { id: job.id, status: job.status, durationSec: job.durationSec })
        resolve(job)
      }
      child.once("error", (error) => finish(null, error))
      child.once("close", (code) => finish(code))
    })
  }

  kill(id: string): boolean {
    const child = this.children.get(id)
    if (!child?.pid) return false
    try {
      process.kill(-child.pid, "SIGTERM")
    } catch {
      child.kill("SIGTERM")
    }
    return true
  }

  cancel(id: string): boolean {
    const job = this.get(id)
    if (!job || (job.status !== "running" && job.status !== "queued")) return false
    job.status = "cancelled"
    this.save(job)
    this.event("job.cancelled", { id })
    this.kill(id)
    return true
  }
}
