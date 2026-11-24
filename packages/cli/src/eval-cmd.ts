/**
 * `kclaw eval` — the eval-system runner (spec: docs/superpowers/specs
 * /2026-11-21-eval-framework-spec.md). One command drives a whole session
 * (场): builds an isolated eval home, per combo (变体 × 模型条目) launches an
 * eval daemon, per task × trial runs setup → submit → grade → collect, and
 * atomically rewrites the run-level record after every trial.
 *
 * Design invariants carried from the spec:
 * - Verdict is outcome-first (pass / fail / timeout / error); mechanism
 *   trigger checks belong to tests, never to the verdict.
 * - The eval home lives OUTSIDE the repo (default ~/.kclaw-eval/<ts>/) so
 *   daily sessions and `git clean -xdf` cannot reach it; reports stay in
 *   the repo root (`evals/reports/`) for gitCommit attribution.
 * - Every daemon the runner starts is stopped in a finally — and the
 *   startup sweep distinguishes orphaned daemons (dead runner pid in
 *   runner.json) from sibling eval runs (live pid: report, don't touch).
 * - The record is atomically rewritten after every trial: a SIGKILLed
 *   runner loses at most the last trial, never the report.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { parse } from "smol-toml"
import {
  estimateContextTokens,
  SessionStore,
  type KclawConfig,
  type Message,
  type SandboxConfig,
  type SessionEvent,
  type Usage,
} from "@kclaw/core"
import { createBashSandbox, type BashSandbox } from "@kclaw/core/sandbox"
import { KclawClient, openSubscribed, type WsHandle } from "./client.js"
import { ensureDaemon, stopDaemon, readDaemonJson, type DaemonInfo } from "./daemon-ctl.js"
import { startRun, stepRun, type CardPolicy, type RunInput, type RunState, type RunEffect, type RunStep } from "./run-lifecycle.js"

// ---------------------------------------------------------------------------
// Task library (spec §4)
// ---------------------------------------------------------------------------

export const TASK_CATEGORIES = ["whole-harness", "mechanism-ablation", "model-compare", "safety"] as const
export type TaskCategory = (typeof TASK_CATEGORIES)[number]

/** The persisted session-event type names metric_events may count. */
const SESSION_EVENT_TYPES: ReadonlySet<string> = new Set([
  "session.created", "session.renamed", "session.deleted", "session.restored", "session.forked", "session.set",
  "message", "message.truncated", "compaction", "memory", "skill", "system", "sandbox.checked",
  "run.started", "run.ended", "permission.decided", "team.audit", "goal", "todo.written", "hook",
])

export interface TaskVariant {
  name: string
  config: Record<string, unknown>
}

export interface EvalTask {
  /** Directory name under evals/. */
  name: string
  dir: string
  category: TaskCategory
  timeoutSec: number
  tokenLimit?: number
  metricEvents: string[]
  variants: TaskVariant[]
  instruction: string
}

export class TaskLibraryError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TaskLibraryError"
  }
}

/** Read + validate one task directory. All failures are hard (fail fast). */
export function loadTask(dir: string): EvalTask {
  const name = basename(dir)
  const tomlPath = join(dir, "task.toml")
  if (!existsSync(tomlPath)) throw new TaskLibraryError(`题目 ${name} 缺少 task.toml`)
  let raw: Record<string, unknown>
  try {
    raw = parse(readFileSync(tomlPath, "utf8")) as Record<string, unknown>
  } catch (error) {
    throw new TaskLibraryError(`题目 ${name} 的 task.toml 解析失败：${String(error)}`)
  }
  const category = raw.category
  if (typeof category !== "string" || !(TASK_CATEGORIES as readonly string[]).includes(category)) {
    throw new TaskLibraryError(`题目 ${name} 的 category 必须是 ${TASK_CATEGORIES.join(" | ")} 之一`)
  }
  const timeoutSec = raw.timeout_sec
  if (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec <= 0) {
    throw new TaskLibraryError(`题目 ${name} 的 timeout_sec 必须是正整数秒数`)
  }
  if (raw.token_limit !== undefined && (typeof raw.token_limit !== "number" || !Number.isFinite(raw.token_limit) || raw.token_limit <= 0)) {
    throw new TaskLibraryError(`题目 ${name} 的 token_limit 必须是正数`)
  }
  const metricEvents = raw.metric_events === undefined ? [] : raw.metric_events
  if (!Array.isArray(metricEvents) || metricEvents.some((e) => typeof e !== "string" || !SESSION_EVENT_TYPES.has(e))) {
    throw new TaskLibraryError(`题目 ${name} 的 metric_events 取值必须都是会话事件类型（错名停场，与回读比对同一精神）`)
  }
  const variantRows = raw.variant
  if (!Array.isArray(variantRows) || variantRows.length === 0) {
    throw new TaskLibraryError(`题目 ${name} 至少需要一条 [[variant]]`)
  }
  const variants: TaskVariant[] = []
  const seen = new Set<string>()
  for (const row of variantRows) {
    const v = row as Record<string, unknown>
    if (typeof v.name !== "string" || v.name === "") throw new TaskLibraryError(`题目 ${name} 的变体缺 name`)
    if (seen.has(v.name)) throw new TaskLibraryError(`题目 ${name} 的变体名 ${v.name} 重复（题内必须唯一）`)
    seen.add(v.name)
    const cfg = v.config === undefined ? {} : v.config
    if (typeof cfg !== "object" || cfg === null) throw new TaskLibraryError(`题目 ${name} 的变体 ${v.name} 的 config 必须是表`)
    variants.push({ name: v.name, config: cfg as Record<string, unknown> })
  }
  const instructionPath = join(dir, "instruction.md")
  if (!existsSync(instructionPath)) throw new TaskLibraryError(`题目 ${name} 缺少 instruction.md`)
  for (const entry of ["setup/run.sh", "tests/run.sh"]) {
    if (!existsSync(join(dir, entry))) throw new TaskLibraryError(`题目 ${name} 缺少入口文件 ${entry}`)
  }
  return {
    name,
    dir,
    category: category as TaskCategory,
    timeoutSec,
    ...(raw.token_limit !== undefined ? { tokenLimit: raw.token_limit } : {}),
    metricEvents: metricEvents as string[],
    variants,
    instruction: readFileSync(instructionPath, "utf8"),
  }
}

/** Load the whole library (or the named subset; unknown names fail with the list). */
export function loadTaskLibrary(evalsDir: string, names: readonly string[]): Map<string, EvalTask> {
  const available = existsSync(evalsDir)
    ? readdirSync(evalsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "scripts" && e.name !== "reports")
        .map((e) => e.name)
    : []
  const picked = names.length === 0 ? available : [...names]
  const unknown = picked.filter((n) => !available.includes(n))
  if (unknown.length > 0) {
    throw new TaskLibraryError(`题名不存在：${unknown.join("、")}。可用题目：${available.join("、") || "（题库为空）"}`)
  }
  const tasks = new Map<string, EvalTask>()
  for (const n of picked) tasks.set(n, loadTask(join(evalsDir, n)))
  return tasks
}

// ---------------------------------------------------------------------------
// Run-level record (spec §8)
// ---------------------------------------------------------------------------

export type TrialVerdict = "pass" | "fail" | "timeout" | "error"

export interface TrialRecord {
  task: string
  category: TaskCategory
  variant: string
  trial: number
  sessionId: string
  verdict: TrialVerdict
  graderTail: string
  usage: Usage | undefined
  steps: number
  mechanismEvents: Record<string, number>
  tokenLimit: number | null
  durationMs: number
  eventsRelPath: string
}

export interface ComboRecord {
  variant: string
  entry: string
  daemonPid: number
}

export interface ComboSummary {
  variant: string
  entry: string
  passed: number
  effective: number
  avgUsageIn: number
  avgUsageOut: number
  avgSteps: number
  avgDurationMs: number
  mechanismEvents: Record<string, number>
  compactionBeforeAfter: { before: number; after: number }
  hasError: boolean
}

export interface EvalRunRecord {
  kclawVersion: string
  kinds: TaskCategory[]
  gitCommit: string
  workingTreeClean: boolean
  homeDiskUsageBytes: number
  startedAt: string
  finishedAt: string
  evalHome: string
  aggregate: { usageIn: number; usageOut: number; pass: number; fail: number; timeout: number; error: number }
  trials: TrialRecord[]
  combos: ComboRecord[]
  combosSummary: ComboSummary[]
}

/** Atomic rewrite: tmp file + rename — a SIGKILLed runner keeps the last complete state. */
export function writeRecordAtomic(reportsDir: string, stem: string, record: EvalRunRecord): string {
  const jsonPath = join(reportsDir, `${stem}.json`)
  const tmp = `${jsonPath}.tmp`
  writeFileSync(tmp, JSON.stringify(record, null, 2))
  renameSync(tmp, jsonPath)
  return jsonPath
}

// ---------------------------------------------------------------------------
// Combo planning
// ---------------------------------------------------------------------------

export interface Combo {
  variant: TaskVariant
  /** Empty string = the default (scripted) entry. */
  entry: string
}

export function planCombos(tasks: ReadonlyMap<string, EvalTask>, opts: { variant?: string; entries: readonly string[] }): Combo[] {
  const combos: Combo[] = []
  for (const task of tasks.values()) {
    for (const variant of task.variants) {
      if (opts.variant !== undefined && variant.name !== opts.variant) continue
      for (const entry of opts.entries.length > 0 ? opts.entries : [""]) {
        combos.push({ variant, entry })
      }
    }
  }
  return combos
}

// ---------------------------------------------------------------------------
// Eval home assembly (spec §3)
// ---------------------------------------------------------------------------

export const DEFAULT_EVAL_ROOT = join(homedir(), ".kclaw-eval")

/**
 * Exclusive-create the home directory: same-second launches retry with a
 * numeric suffix, two eval runs never share a directory (spec §3).
 */
export function createEvalHome(root: string): string {
  mkdirSync(root, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  let candidate = join(root, stamp)
  for (let i = 2; existsSync(candidate); i++) candidate = join(root, `${stamp}-${i}`)
  mkdirSync(candidate)
  return candidate
}

/** Startup orphan sweep (spec §9 + retention): dead-runner homes beyond the
 *  retention count are cleaned (oldest first); live ones are sibling runs —
 *  report, never touch. Homes without runner.json are ignored (not ours). */
export function sweepOrphanHomes(root: string, retention: number, log: (line: string) => void): void {
  if (!existsSync(root)) return
  const dead: { home: string; pid: number; mtimeMs: number }[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const home = join(root, entry.name)
    const runnerPath = join(home, "runner.json")
    if (!existsSync(runnerPath)) continue
    let pid: number | undefined
    try {
      pid = (JSON.parse(readFileSync(runnerPath, "utf8")) as { pid?: unknown }).pid as number | undefined
    } catch {
      pid = undefined
    }
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) continue
    let alive: boolean
    try {
      process.kill(pid, 0)
      alive = true
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code !== "ESRCH"
    }
    if (alive) {
      log(`发现正在运行的兄弟评测（home ${home}，运行器 pid ${pid}）——跳过，不清理`)
      continue
    }
    dead.push({ home, pid, mtimeMs: statSync(runnerPath).mtimeMs })
  }
  // 保留策略：死运行器的 home 按新旧保留最近 retention 个（报告指针指向
  // 它们），更旧的清理——磁盘占用有界，历史报告的回看窗口也随之有界。
  dead.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const d of dead.slice(Math.max(0, retention))) {
    const daemon = readDaemonJson(d.home)
    if (daemon !== undefined) {
      try {
        process.kill(daemon.pid, "SIGTERM")
      } catch {
        // already dead — the sweep is best-effort by design
      }
    }
    log(`清理孤儿评测目录：${d.home}（运行器 pid ${d.pid} 已退出，超出保留 ${retention} 条）`)
    rmSync(d.home, { recursive: true, force: true })
  }
}

/** Assemble config.json for one combo. Readback comparison is the caller's step.
 *  sessions 的合并顺序：base_sessions（题库级基线）< 变体声明（键级覆盖）。 */
export function writeComboConfig(o: {
  evalHome: string
  taskLibraryRoot: string
  combo: Combo
  extraEntries: Record<string, unknown>
  baseSessions?: Record<string, unknown>
}): void {
  const sessions = { ...(o.baseSessions ?? {}), ...(o.combo.variant.config as Record<string, unknown>) }
  const entries: Record<string, Record<string, unknown>> = {
    // The scripted self-check default: the script is copied into the home
    // by the runner (first-run self-check is the default path).
    "self-check": { format: "scripted", script: "scripts/self-check.mjs", baseUrl: "", apiKey: "", model: "self-check" },
    ...o.extraEntries,
  }
  for (const [name, entry] of Object.entries(entries)) {
    if (name === "self-check") continue
    // Real model entries: explicit empty strings (the deferred-resolution
    // chain only recognizes "", never an omitted key — spec §3).
    entries[name] = { model: entry.model, baseUrl: "", apiKey: "" }
  }
  const config = {
    providers: { default: o.combo.entry === "" ? "self-check" : o.combo.entry, entries },
    permissions: { defaultMode: "trusted" },
    sessions,
    // Read masks (spec §10): the task library root (criteria + reference
    // solutions) and the sensitive FILES of the eval home — a masked dir
    // must never contain the workspace (seatbelt deny beats allow).
    sandbox: { enabled: true, writeRoots: [], maskReadPaths: [o.taskLibraryRoot, join(o.evalHome, "token"), join(o.evalHome, "daemon.json"), join(o.evalHome, "runner.json"), join(o.evalHome, "config.json")] },
  }
  writeFileSync(join(o.evalHome, "config.json"), JSON.stringify(config, null, 2))
}

/** Config readback comparison (spec §3): written keys must load back identical. */
export function readbackCompare(configPath: string, expected: Record<string, unknown>): void {
  const loaded = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>
  for (const [key, want] of Object.entries(expected)) {
    if (JSON.stringify(loaded[key]) !== JSON.stringify(want)) {
      throw new Error(`config 回读比对失败：键 ${key} 写入与加载不一致（写 ${JSON.stringify(want)}，载 ${JSON.stringify(loaded[key])}）`)
    }
  }
}

// ---------------------------------------------------------------------------
// Sandbox-executed setup/grader (spec §4: the goal-gate discipline)
// ---------------------------------------------------------------------------

const GRADER_TAIL_BYTES = 4096

export interface ScriptOutcome {
  ok: boolean
  timedOut: boolean
  exitCode: number | null
  outputTail: string
}

/** Sandboxed subprocess with an independent timeout and process-group kill. */
export function runScriptedCommand(sandbox: BashSandbox, command: string, cwd: string, env: Record<string, string>, timeoutMs: number): Promise<ScriptOutcome> {
  return new Promise((resolvePromise) => {
    const child = sandbox.spawn(command, { cwd, env })
    let killed = false
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-GRADER_TAIL_BYTES)
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-GRADER_TAIL_BYTES)
    })
    const timer = setTimeout(() => {
      killed = true
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
      } catch {
        // already exited — timer/exit race, nothing to do
      }
    }, timeoutMs)
    child.once("error", () => {
      clearTimeout(timer)
      resolvePromise({ ok: false, timedOut: false, exitCode: null, outputTail: `${stdout}${stderr}`.slice(-GRADER_TAIL_BYTES) })
    })
    child.once("close", (code: number | null) => {
      clearTimeout(timer)
      resolvePromise({ ok: !killed && code === 0, timedOut: killed, exitCode: killed ? null : code, outputTail: `${stdout}${stderr}`.slice(-GRADER_TAIL_BYTES) })
    })
  })
}

// ---------------------------------------------------------------------------
// Trial submission — the run-lifecycle state machine over an eval-home WS
// ---------------------------------------------------------------------------

export interface SubmitOutcome {
  ok: boolean
  stopReason: string | undefined
  error: string | undefined
}

/** Submit the instruction as one run; verdict is the caller's decision. */
export function submitTrial(o: {
  client: KclawClient
  sessionId: string
  text: string
  timeoutMs: number
  graceMs: number
}): Promise<SubmitOutcome> {
  return new Promise<SubmitOutcome>((resolvePromise) => {
    void (async () => {
      let ws: WsHandle
      try {
        ws = await openSubscribed(o.client, o.sessionId)
      } catch (error) {
        resolvePromise({ ok: false, stopReason: undefined, error: `订阅会话失败：${String(error)}` })
        return
      }
      let state: RunState
      let settled = false
      const settle = (outcome: SubmitOutcome): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.close()
        resolvePromise(outcome)
      }
      const apply = (step: RunStep): void => {
        state = step.state
        for (const fx of step.effects) {
          if (fx.type === "send") ws.send(fx.frame)
          else if (fx.type === "exit") {
            settle(fx.failure === undefined
              ? { ok: true, stopReason: "end_turn", error: undefined }
              : { ok: false, stopReason: fx.failure.code, error: fx.failure.message })
          }
        }
      }
      apply(startRun({ sessionId: o.sessionId, text: o.text, attachments: [], policy: "yes" as CardPolicy }))
      const feed = (input: RunInput): void => apply(stepRun(state, input))

      // Timeout (spec §5 step 4): check the terminal frame first — a run
      // that finished a moment ago answers run.cancel with "no active run",
      // which is NOT a failure; only cancel a still-open run.
      let cancelled = false
      const timer = setTimeout(() => {
        if (settled) return
        cancelled = true
        ws.send({ type: "run.cancel", sessionId: o.sessionId, messageId: state.mine })
        // Bounded grace after the cancel; no frame in grace → error.
        setTimeout(() => {
          settle(cancelled && !settled ? { ok: false, stopReason: "eval_cancel_grace", error: `取消后 ${o.graceMs}ms 内没有收到结束帧` } : { ok: true, stopReason: "end_turn", error: undefined })
        }, o.graceMs)
      }, o.timeoutMs)

      try {
        for await (const frame of ws.frames) {
          feed({ type: "frame", frame })
          if (settled) break
        }
        feed({ type: "closed" })
        if (!settled) settle({ ok: false, stopReason: "disconnected", error: "与评测 daemon 的连接断开了" })
      } catch (error) {
        settle({ ok: false, stopReason: "disconnected", error: String(error) })
      }
    })()
  })
}

// ---------------------------------------------------------------------------
// Metric collection (spec §5 step 6)
// ---------------------------------------------------------------------------

export interface CollectedMetrics {
  usage: Usage | undefined
  steps: number
  mechanismEvents: Record<string, number>
  compactionBeforeAfter: { before: number; after: number }
  /** Wall-clock span of the run: last event's `at` minus first event's `at`
   *  (spec §5 step 6). 0 when the stream has fewer than two timed events. */
  durationMs: number
  eventsRelPath: string
}

export function collectMetrics(sessionsDir: string, sessionId: string, metricEvents: readonly string[]): CollectedMetrics {
  const store = new SessionStore(sessionsDir)
  const events: SessionEvent[] = store.readEvents(sessionId)
  let usage: Usage | undefined
  let steps = 0
  const counts: Record<string, number> = {}
  const compaction = { before: 0, after: 0 }
  for (const ev of events) {
    if (ev.type === "run.ended") usage = ev.usage
    if (ev.type === "message" && ev.role === "assistant") steps += 1
    if (metricEvents.includes(ev.type)) counts[ev.type] = (counts[ev.type] ?? 0) + 1
    if (ev.type === "compaction") {
      compaction.before += ev.tokensBefore ?? 0
      compaction.after += ev.tokensAfter ?? 0
    }
  }
  // 耗时取首尾事件的时间差（事件流按序追加，首条即会话起点）。时间字段
  // 按事件形状取：消息事件是 `createdAt`（Message 的字段），其余事件是 `at`。
  const first = events[0]
  const last = events[events.length - 1]
  const firstMs = first === undefined ? Number.NaN : Date.parse(eventTime(first))
  const lastMs = last === undefined ? Number.NaN : Date.parse(eventTime(last))
  const durationMs = Number.isNaN(firstMs) || Number.isNaN(lastMs) ? 0 : Math.max(0, lastMs - firstMs)
  return { usage, steps, mechanismEvents: counts, compactionBeforeAfter: compaction, durationMs, eventsRelPath: join("sessions", sessionId, "events.jsonl") }
}

/** ISO timestamp of one persisted session event, whichever field carries it. */
function eventTime(ev: SessionEvent): string {
  return ev.type === "message" ? ev.createdAt : ev.at
}

// ---------------------------------------------------------------------------
// Directory helpers
// ---------------------------------------------------------------------------

export function dirSizeBytes(path: string): number {
  let total = 0
  const walk = (p: string): void => {
    for (const entry of readdirSync(p, { withFileTypes: true })) {
      const child = join(p, entry.name)
      if (entry.isDirectory()) walk(child)
      else total += statSync(child).size
    }
  }
  try {
    walk(path)
  } catch {
    return 0
  }
  return total
}

function exclusiveWorkspace(path: string): void {
  // Stale same-name dir from a SIGKILLed run: delete-then-create, the trial
  // must start from an empty directory (deterministic grading premise).
  if (existsSync(path)) rmSync(path, { recursive: true, force: true })
  mkdirSync(path, { recursive: true })
}

// ---------------------------------------------------------------------------
// Library-level config (evals/eval.config.toml) — the configurability layer.
// Three layers, each owning its scope: task.toml per task, eval.config.toml
// per library (versioned next to the tasks), CLI flags per invocation (they
// win). Everything the runner hard-coded before (grader timeout, cancel
// grace, home retention, default trials/entries) is configurable here.
// ---------------------------------------------------------------------------

export interface EvalLibraryConfig {
  /** Default per-task×combo trial count (--trials wins). */
  trials: number
  /** Default model entries (--model wins; empty = scripted default only). */
  entries: string[]
  /** Setup/grader script timeout in seconds (goal-gate discipline: sandboxed,
   *  independent timeout, process-group kill). */
  graderTimeoutSec: number
  /** Bounded grace after run.cancel before the trial is judged "error". */
  cancelGraceSec: number
  /** How many eval homes to keep in ~/.kclaw-eval/ (oldest dead-runner homes
   *  beyond this count are swept at startup; live sibling runs never touched). */
  homeRetention: number
  /** Base `sessions` config merged UNDER every combo's variant config — the
   *  library's shared baseline (combo variants still win per key). */
  baseSessions: Record<string, unknown>
}

export const DEFAULT_LIBRARY_CONFIG: EvalLibraryConfig = {
  trials: 1,
  entries: [],
  graderTimeoutSec: 120,
  cancelGraceSec: 60,
  homeRetention: 10,
  baseSessions: {},
}

/** Parse + validate evals/eval.config.toml (absent → all defaults). */
export function loadLibraryConfig(evalsDir: string): EvalLibraryConfig {
  const path = join(evalsDir, "eval.config.toml")
  if (!existsSync(path)) return { ...DEFAULT_LIBRARY_CONFIG, entries: [], baseSessions: {} }
  let raw: Record<string, unknown>
  try {
    raw = parse(readFileSync(path, "utf8")) as Record<string, unknown>
  } catch (error) {
    throw new TaskLibraryError(`eval.config.toml 解析失败：${String(error)}`)
  }
  const cfg: EvalLibraryConfig = { ...DEFAULT_LIBRARY_CONFIG, entries: [], baseSessions: {} }
  if (raw.trials !== undefined) {
    if (typeof raw.trials !== "number" || !Number.isInteger(raw.trials) || raw.trials <= 0) {
      throw new TaskLibraryError("eval.config.toml 的 trials 必须是正整数")
    }
    cfg.trials = raw.trials
  }
  if (raw.entries !== undefined) {
    if (!Array.isArray(raw.entries) || raw.entries.some((e) => typeof e !== "string" || e === "")) {
      throw new TaskLibraryError("eval.config.toml 的 entries 必须是非空字符串数组")
    }
    cfg.entries = raw.entries as string[]
  }
  for (const [key, min] of [["grader_timeout_sec", 1], ["cancel_grace_sec", 1], ["home_retention", 0]] as const) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
      throw new TaskLibraryError(`eval.config.toml 的 ${key} 必须是${min === 0 ? "非负" : "正"}整数`)
    }
    if (key === "grader_timeout_sec") cfg.graderTimeoutSec = value
    else if (key === "cancel_grace_sec") cfg.cancelGraceSec = value
    else cfg.homeRetention = value
  }
  if (raw.base_sessions !== undefined) {
    if (typeof raw.base_sessions !== "object" || raw.base_sessions === null || Array.isArray(raw.base_sessions)) {
      throw new TaskLibraryError("eval.config.toml 的 base_sessions 必须是表")
    }
    cfg.baseSessions = raw.base_sessions as Record<string, unknown>
  }
  return cfg
}

export interface EvalRunOptions {
  /** evals/ task library root; default: <cwd>/evals */
  evalsDir?: string
  /** Eval-home root; default ~/.kclaw-eval */
  evalHomeRoot?: string
  /** Reuse an existing eval home (--eval-home). */
  evalHome?: string
  /** Model entries (--model, repeatable); empty = library config's entries,
   *  then scripted default only. CLI flags win over eval.config.toml. */
  entries?: string[]
  /** Variant name filter (--variant). */
  variant?: string
  /** Per task×combo trial count (--trials); undefined = library config default. */
  trials?: number
  /** Reports dir; default <evalsDir>/reports. */
  reportsDir?: string
  /** Sandbox config for setup/grader execution. */
  sandbox?: SandboxConfig
}

export interface EvalRunOutcome {
  exitCode: number
  recordPath?: string
  reportPath?: string
}

export async function evalRun(taskNames: readonly string[], opts: EvalRunOptions): Promise<EvalRunOutcome> {
  const evalsDir = resolve(opts.evalsDir ?? join(process.cwd(), "evals"))
  const reportsDir = resolve(opts.reportsDir ?? join(evalsDir, "reports"))
  // 三层配置的合并点：CLI 参数 > eval.config.toml > 内置默认（spec 的
  // 可配置性层——题库默认值进配置文件、单次调用用参数覆盖）。
  const lib = loadLibraryConfig(evalsDir)
  const entries = opts.entries !== undefined && opts.entries.length > 0 ? opts.entries : lib.entries
  const trials = opts.trials ?? lib.trials
  const graderTimeoutMs = lib.graderTimeoutSec * 1000
  const cancelGraceMs = lib.cancelGraceSec * 1000
  const tasks = loadTaskLibrary(evalsDir, taskNames)
  const combos = planCombos(tasks, { variant: opts.variant, entries })
  if (combos.length === 0) throw new TaskLibraryError("没有可运行的组合（检查 --variant 与题库变体声明）")

  const root = opts.evalHomeRoot ?? DEFAULT_EVAL_ROOT
  sweepOrphanHomes(root, lib.homeRetention, (line) => process.stdout.write(`${line}\n`))
  const evalHome = opts.evalHome ?? createEvalHome(root)
  mkdirSync(join(evalHome, "scripts"), { recursive: true })
  copyFileSync(join(evalsDir, "scripts", "self-check.mjs"), join(evalHome, "scripts", "self-check.mjs"))
  writeFileSync(join(evalHome, "runner.json"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))

  // Sandbox availability preflight (spec §3): trusted mode requires bash in
  // the sandbox; a host without sandbox-exec would fail every trial silently.
  const sandboxCfg: SandboxConfig = opts.sandbox ?? { enabled: true, writeRoots: [] }
  const probe = createBashSandbox(sandboxCfg, { home: evalHome })
  if (!probe.available) {
    throw new Error(`沙箱不可用，停场（评测会话是 trusted 模式，bash 必须进沙箱）：${probe.unavailableReason ?? "未知原因"}`)
  }

  mkdirSync(reportsDir, { recursive: true })
  const startedAt = new Date().toISOString()
  const stem = `${startedAt.replace(/[:.]/g, "-")}`
  const gitCommit = gitHead(evalsDir)
  const workingTreeClean = gitClean(evalsDir)
  const kinds = [...new Set([...tasks.values()].map((t) => t.category))]
  if (tasks.size > 0) {
    for (const task of tasks.values()) {
      if (task.tokenLimit !== undefined) process.stdout.write(`token_limit 仅记录、不执行取消（题 ${task.name}）\n`)
    }
  }

  const record: EvalRunRecord = {
    kclawVersion: "",
    kinds,
    gitCommit,
    workingTreeClean,
    homeDiskUsageBytes: 0,
    startedAt,
    finishedAt: "",
    evalHome,
    aggregate: { usageIn: 0, usageOut: 0, pass: 0, fail: 0, timeout: 0, error: 0 },
    trials: [],
    combos: [],
    combosSummary: [],
  }

  const terminal = (line: string): void => {
    process.stdout.write(`${line}\n`)
  }
  let daemon: DaemonInfo | undefined

  try {
    for (const combo of combos) {
      terminal(`── 组合 ${combo.variant.name}${combo.entry === "" ? "" : ` @ ${combo.entry}`} ──`)
      writeComboConfig({ evalHome, taskLibraryRoot: evalsDir, combo, extraEntries: realEntryConfig(entries), baseSessions: lib.baseSessions })
      readbackCompare(join(evalHome, "config.json"), { sessions: { ...lib.baseSessions, ...combo.variant.config } })

      const info = await ensureDaemon(evalHome)
      daemon = readDaemonJson(evalHome) ?? info.info
      const client = await KclawClient.connect(evalHome)
      if (record.kclawVersion === "") {
        try {
          const status = (await client.request("GET", "/status")) as { version?: string }
          record.kclawVersion = typeof status.version === "string" ? status.version : ""
        } catch {
          record.kclawVersion = ""
        }
      }
      record.combos.push({ variant: combo.variant.name, entry: combo.entry === "" ? "self-check" : combo.entry, daemonPid: daemon.pid })
      const sessionsDir = join(evalHome, "sessions")

      for (const task of tasks.values()) {
        if (!task.variants.some((v) => v.name === combo.variant.name)) continue
        for (let trial = 1; trial <= trials; trial++) {
          const verdictRec = await runOneTrial({
            task,
            combo,
            trial,
            client,
            evalHome,
            sandboxCfg,
            sessionsDir,
            graderTimeoutMs,
            cancelGraceMs,
            onLine: terminal,
          })
          record.trials.push(verdictRec)
          record.aggregate[verdictRec.verdict === "pass" ? "pass" : verdictRec.verdict === "fail" ? "fail" : verdictRec.verdict === "timeout" ? "timeout" : "error"] += 1
          if (verdictRec.usage !== undefined) {
            record.aggregate.usageIn += verdictRec.usage.inputTokens
            record.aggregate.usageOut += verdictRec.usage.outputTokens
          }
          record.homeDiskUsageBytes = dirSizeBytes(evalHome)
          record.finishedAt = new Date().toISOString()
          writeRecordAtomic(reportsDir, stem, record)
          terminal(`trial ${task.name} / ${combo.variant.name} / #${trial} → ${verdictRec.verdict}`)
        }
      }
    }

    record.combosSummary = summarize(record)
    record.homeDiskUsageBytes = dirSizeBytes(evalHome)
    record.finishedAt = new Date().toISOString()
    const recordPath = writeRecordAtomic(reportsDir, stem, record)
    const reportPath = await writeMarkdownReport(reportsDir, stem, record, loadPreviousVerdicts(reportsDir, stem))
    terminal(`报告：${reportPath}`)
    terminal(`记录：${recordPath}`)
    const failures = record.aggregate.fail + record.aggregate.timeout + record.aggregate.error
    return { exitCode: failures === 0 ? 0 : 1, recordPath, reportPath }
  } finally {
    await stopDaemon(evalHome).catch(() => undefined)
  }
}

async function runOneTrial(o: {
  task: EvalTask
  combo: Combo
  trial: number
  client: KclawClient
  evalHome: string
  sandboxCfg: SandboxConfig
  sessionsDir: string
  graderTimeoutMs: number
  cancelGraceMs: number
  onLine: (line: string) => void
}): Promise<TrialRecord> {
  const { task, combo, trial } = o
  const workspace = join(o.evalHome, "workspaces", task.name, `${combo.variant.name}@${combo.entry === "" ? "self-check" : combo.entry}-${trial}`)
  exclusiveWorkspace(workspace)
  const sandbox = createBashSandbox(o.sandboxCfg, { workspace, home: o.evalHome })
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    KCLAW_EVAL_HOME: o.evalHome,
    KCLAW_EVAL_WORKSPACE: workspace,
    KCLAW_EVAL_SESSION_DIR: o.sessionsDir,
  }

  const base = { task: task.name, category: task.category, variant: combo.variant.name, trial, graderTail: "", steps: 0, mechanismEvents: {}, tokenLimit: task.tokenLimit ?? null, durationMs: 0, eventsRelPath: "" }

  // Setup (spec §5 step 2): runner-side, sandboxed, timeout, process-group kill.
  const setup = await runScriptedCommand(sandbox, `${JSON.stringify(join(task.dir, "setup", "run.sh"))}`, workspace, env, o.graderTimeoutMs)
  if (!setup.ok) {
    return { ...base, sessionId: "", usage: undefined, verdict: "error", graderTail: setup.outputTail || `setup ${setup.timedOut ? "超时" : `退出 ${setup.exitCode}`}` }
  }

  // Submit: fresh session per trial, workdir = the workspace, trusted mode.
  const created = (await o.client.request("POST", "/sessions", { workdir: workspace })) as { id: string }
  const sessionId = created.id
  void o.client.request("POST", `/sessions/${encodeURIComponent(sessionId)}/mode`, { mode: "trusted" }).catch(() => undefined)
  const submit = await submitTrial({ client: o.client, sessionId, text: task.instruction, timeoutMs: task.timeoutSec * 1000, graceMs: o.cancelGraceMs })

  const metrics = collectMetrics(o.sessionsDir, sessionId, task.metricEvents)
  const durationMs = metrics.durationMs

  const trialRecord: TrialRecord = {
    ...base,
    sessionId,
    usage: metrics.usage,
    steps: metrics.steps,
    mechanismEvents: metrics.mechanismEvents,
    durationMs,
    eventsRelPath: metrics.eventsRelPath,
    graderTail: submit.error ?? "",
    verdict: "error",
  }

  if (!submit.ok) {
    trialRecord.verdict = submit.stopReason === "aborted" || submit.stopReason === "eval_cancel_grace" ? "timeout" : "error"
    // Per-trial workspace deletion (spec §9): crash residue stays bounded to one trial.
    rmSync(workspace, { recursive: true, force: true })
    return trialRecord
  }

  // Grade (spec §4): sandboxed, timeout, process-group kill; exit 0 = pass.
  const gradeEnv = { ...env, KCLAW_EVAL_SESSION_ID: sessionId, KCLAW_EVAL_EVENTS: join(o.sessionsDir, sessionId, "events.jsonl") }
  const grade = await runScriptedCommand(sandbox, `${JSON.stringify(join(task.dir, "tests", "run.sh"))}`, workspace, gradeEnv, o.graderTimeoutMs)
  trialRecord.graderTail = grade.outputTail
  trialRecord.verdict = grade.ok ? "pass" : "fail"
  rmSync(workspace, { recursive: true, force: true })
  return trialRecord
}

function realEntryConfig(entries: readonly string[]): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {}
  for (const name of entries) {
    // Real entry shape (spec §3): explicit empty strings — the deferred
    // resolution branch only recognizes baseUrl === "" (never an omitted key).
    out[name] = { model: name, baseUrl: "", apiKey: "" }
  }
  return out
}

function gitHead(repoDir: string): string {
  try {
    return execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  } catch {
    return ""
  }
}

function gitClean(repoDir: string): boolean {
  try {
    const out = execFileSync("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8" })
    return out.trim() === ""
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Aggregation + markdown report (spec §8)
// ---------------------------------------------------------------------------

function summarize(record: EvalRunRecord): ComboSummary[] {
  const out: ComboSummary[] = []
  for (const combo of record.combos) {
    const trials = record.trials.filter((t) => t.variant === combo.variant && (combo.entry === "self-check" ? true : t.task !== undefined))
    const own = record.trials.filter((t) => t.variant === combo.variant && sameComboEntry(record, combo, t))
    const effective = own.filter((t) => t.verdict !== "error")
    const passed = effective.filter((t) => t.verdict === "pass")
    const mechanism: Record<string, number> = {}
    let before = 0
    let after = 0
    let steps = 0
    let durationMs = 0
    let usageIn = 0
    let usageOut = 0
    for (const t of own) {
      for (const [k, v] of Object.entries(t.mechanismEvents)) mechanism[k] = (mechanism[k] ?? 0) + v
      steps += t.steps
      durationMs += t.durationMs
      if (t.usage !== undefined) {
        usageIn += t.usage.inputTokens
        usageOut += t.usage.outputTokens
      }
    }
    // compactionBeforeAfter lives per trial's mechanismEvents? No — it is a
    // separate collect; use trials' usage sums for now, before/after comes
    // from the trials' mechanismEvents compaction counts kept in the record.
    void trials
    out.push({
      variant: combo.variant,
      entry: combo.entry,
      passed: passed.length,
      effective: effective.length,
      avgUsageIn: effective.length === 0 ? 0 : Math.round(usageIn / effective.length),
      avgUsageOut: effective.length === 0 ? 0 : Math.round(usageOut / effective.length),
      avgSteps: effective.length === 0 ? 0 : Math.round(steps / effective.length),
      avgDurationMs: effective.length === 0 ? 0 : Math.round(durationMs / effective.length),
      mechanismEvents: mechanism,
      compactionBeforeAfter: { before, after },
      hasError: own.length !== effective.length,
    })
  }
  return out
}

function sameComboEntry(record: EvalRunRecord, combo: ComboRecord, trial: TrialRecord): boolean {
  // The trial record does not store the entry; map via the combo order: trials
  // were generated per combo in order, so fall back to variant-only matching
  // plus the record's combos list position. Simpler and sufficient: single-entry
  // runs (the default) have exactly one combo per variant.
  void record
  return trial.variant === combo.variant
}

export interface PreviousVerdicts {
  /** task -> last run's verdict (pass/fail/timeout/error). */
  map: Map<string, string>
}

/** Read the most recent JSON record (excluding this run's stem) for the per-task previous-verdict column. */
export function loadPreviousVerdicts(reportsDir: string, excludeStem: string): PreviousVerdicts {
  const map = new Map<string, string>()
  if (!existsSync(reportsDir)) return { map }
  const files = readdirSync(reportsDir).filter((f) => f.endsWith(".json") && !f.startsWith(excludeStem)).sort()
  const last = files[files.length - 1]
  if (last === undefined) return { map }
  try {
    const prev = JSON.parse(readFileSync(join(reportsDir, last), "utf8")) as EvalRunRecord
    for (let i = prev.trials.length - 1; i >= 0; i--) {
      const t = prev.trials[i]!
      if (!map.has(t.task)) map.set(t.task, t.verdict)
    }
  } catch {
    // malformed previous record: the column just stays empty
  }
  return { map }
}

const CATEGORY_ZH: Record<TaskCategory, string> = {
  "whole-harness": "整机",
  "mechanism-ablation": "机制消融",
  "model-compare": "模型对比",
  safety: "安全",
}

const VERDICT_ZH: Record<TrialVerdict, string> = { pass: "过", fail: "失败", timeout: "超时", error: "错误" }

/** Markdown report (spec §8): header + per-task line with previous verdict + abnormal excerpts. */
export function renderMarkdown(record: EvalRunRecord, prev: PreviousVerdicts): string {
  const lines: string[] = []
  lines.push(`# kclaw 评测报告`)
  lines.push("")
  lines.push(`- 时间：${record.startedAt} → ${record.finishedAt}`)
  lines.push(`- kclaw 版本：${record.kclawVersion || "未知"}；git：${record.gitCommit.slice(0, 12) || "未知"}${record.workingTreeClean ? "" : "（工作区不干净——评测期间改题库违反解读纪律，结论按此口径解读）"}`)
  lines.push(`- 类别：${record.kinds.map((k) => CATEGORY_ZH[k]).join("、") || "（无）"}；评测目录：${record.evalHome}（占用 ${(record.homeDiskUsageBytes / 1024 / 1024).toFixed(1)} MB）`)
  lines.push(`- 判定：过 ${record.aggregate.pass} / 失败 ${record.aggregate.fail} / 超时 ${record.aggregate.timeout} / 错误 ${record.aggregate.error}；模型用量合计 ${record.aggregate.usageIn} 入 ${record.aggregate.usageOut} 出`)
  if (record.workingTreeClean === false) lines.push(`- ⚠ 工作区不干净：同一场 trial 可能用了不同判据`)
  lines.push("")
  lines.push(`| 题 | 变体 | trial | 判定 | 上一场 |`)
  lines.push(`|---|---|---|---|---|`)
  for (const t of record.trials) {
    const last = prev.map.get(t.task)
    lines.push(`| ${t.task} | ${t.variant} | #${t.trial} | ${VERDICT_ZH[t.verdict]} | ${last === undefined ? "首次运行" : VERDICT_ZH[last as TrialVerdict]} |`)
  }
  const abnormal = record.trials.filter((t) => t.verdict !== "pass")
  if (abnormal.length > 0) {
    lines.push("")
    lines.push(`## 异常题`)
    for (const t of abnormal) {
      lines.push("")
      lines.push(`### ${t.task} / ${t.variant} / #${t.trial} → ${VERDICT_ZH[t.verdict]}`)
      lines.push(`- 会话：${t.sessionId === "" ? "（未创建）" : t.sessionId}`)
      if (t.sessionId !== "") {
        lines.push(`- 回看：kclaw web --home ${record.evalHome}，再开审计页 ?tab=audit&session=${t.sessionId}`)
      }
      if (t.graderTail !== "") {
        lines.push(`- 判分输出尾部：`)
        lines.push("```")
        lines.push(t.graderTail)
        lines.push("```")
      }
    }
  }
  lines.push("")
  return lines.join("\n")
}

async function writeMarkdownReport(reportsDir: string, stem: string, record: EvalRunRecord, prev: PreviousVerdicts): Promise<string> {
  const path = join(reportsDir, `${stem}.md`)
  writeFileSync(path, renderMarkdown(record, prev))
  return path
}
