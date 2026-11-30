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
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import { parse } from "smol-toml"
import {
  defaultConfig,
  estimateContextTokens,
  loadConfig,
  resolvePaths,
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

/** 出题难度档（学 Terminal-Bench 的 easy/medium/hard），task.toml 可选字段。 */
export const TASK_DIFFICULTIES: ReadonlySet<string> = new Set(["easy", "medium", "hard"])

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
  // 出题元数据（学 Terminal-Bench 的字段）：难度枚举与预计用时是可选字段，
  // 写了就校验——错值停场，不留静默垃圾。
  if (raw.difficulty !== undefined && (typeof raw.difficulty !== "string" || !TASK_DIFFICULTIES.has(raw.difficulty))) {
    throw new TaskLibraryError(`题目 ${name} 的 difficulty 必须是 ${[...TASK_DIFFICULTIES].join(" | ")} 之一`)
  }
  for (const key of ["expert_time_estimate_min", "junior_time_estimate_min"] as const) {
    const value = raw[key]
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
      throw new TaskLibraryError(`题目 ${name} 的 ${key} 必须是正数分钟`)
    }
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
    for (const key of Object.keys(cfg as Record<string, unknown>)) {
      if (RUNNER_OWNED_CONFIG_KEYS.has(key)) {
        throw new TaskLibraryError(`题目 ${name} 的变体 ${v.name} 不能覆盖 config 的 ${key} 节——模型条目、权限模式、沙箱遮蔽是运行器持有的隔离面`)
      }
      // 变体的顶层键必须是 kclaw config 的已知节：`session` 这类拼错的节名
      // 会被加载器原样保留、无人使用，消融就在两份相同的配置下静默跑完。
      if (!KNOWN_CONFIG_SECTIONS.has(key)) {
        throw new TaskLibraryError(`题目 ${name} 的变体 ${v.name} 的 config.${key} 不是 kclaw config 的节（拼写错误？）——可用的节：${[...KNOWN_CONFIG_SECTIONS].join("、")}`)
      }
    }
    // 形状校验（以内置默认配置为参照）：默认值是表的键，变体写进去的也必须
    // 是表。标量会原样穿过组装侧的合并与加载器，到 daemon 启动读那个节时才
    // 以 TypeError 崩掉，而 daemon 的输出被丢弃，运行器只能报「没有就绪」。
    assertVariantShape(defaultConfig as unknown as Record<string, unknown>, cfg as Record<string, unknown>, ["config"], name, v.name)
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
  // 变体名就是组合名：组合按「变体 × 条目」展开、内层按变体名匹配题目，
  // 同名变体必须逐键是同一份配置。多道题各自声明同名同配置的变体是合法
  // 题库（「每道题都有 off 档」的形态），它们共享一个组合；同名不同配置
  // 会让一道题顶着另一道题的配置运行——撞上即停场并列出涉及的题。
  const owner = new Map<string, { task: string; config: Record<string, unknown> }>()
  for (const task of tasks.values()) {
    for (const variant of task.variants) {
      const prev = owner.get(variant.name)
      if (prev === undefined) {
        owner.set(variant.name, { task: task.name, config: variant.config })
        continue
      }
      if (stableStringify(withoutEmptyTables(prev.config)) !== stableStringify(withoutEmptyTables(variant.config))) {
        throw new TaskLibraryError(
          `变体名 ${variant.name} 在题 ${prev.task} 与题 ${task.name} 里配置不同——变体名就是组合名，同名变体必须逐键相同（要不同的配置就起不同的名字）`,
        )
      }
    }
  }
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
  /** 模型条目（组合的第二维；脚本化自检条目的记录名是 self-check）。 */
  entry: string
  trial: number
  sessionId: string
  verdict: TrialVerdict
  graderTail: string
  /** 判「错误」或「超时」的 trial 附带的评测 daemon 日志尾部（4KB 上限）：
   *  daemon 侧的故障（压缩摘要失败、钩子异常、后台调用报错）本会无声地
   *  丢弃在 stdio 里，这里把证据带进记录与报告。其余判定为空串。 */
  daemonLogTail: string
  usage: Usage | undefined
  steps: number
  mechanismEvents: Record<string, number>
  /** 压缩触发前后的模型用量合计（compaction 事件携带；消融差异表的列）。 */
  compactionBeforeAfter: { before: number; after: number }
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
  /** 整场非正常结束的原因（daemon 崩溃、SIGINT/SIGTERM）——已完成的
   *  trial 照常保留，这一行说明为什么没有跑完（spec §9）。 */
  abortReason?: string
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

/** 文件不存在或读不了按 0（trial 起点的日志偏移）。 */
export function fileSizeIfExists(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** 读 daemon 日志自 `offset` 起的尾部（上限 4KB，与判分尾部同规格）。
 *  文件不存在或已被截断返回空串——这段日志是诊断证据、不承载判定。 */
export function tailDaemonLog(path: string, offset: number): string {
  try {
    const stat = statSync(path)
    const start = Math.max(offset, stat.size - DAEMON_LOG_TAIL_BYTES)
    if (stat.size <= start) return ""
    const length = Math.min(stat.size - start, DAEMON_LOG_TAIL_BYTES)
    const fd = openSync(path, "r")
    try {
      const buf = Buffer.alloc(length)
      readSync(fd, buf, 0, length, start)
      return buf.toString("utf8")
    } finally {
      closeSync(fd)
    }
  } catch {
    return ""
  }
}

/** 进程是否还活着（signal 0 只探测）；ESRCH 之外（如 EPERM）按活着算。 */
function processAlive(pid: number): boolean {  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

export function planCombos(tasks: ReadonlyMap<string, EvalTask>, opts: { variant?: string; entries: readonly string[] }): Combo[] {
  const combos: Combo[] = []
  // 「变体名 × 条目」去重：多道题声明同一个共享变体时只展开一个组合，
  // 该组合的 daemon 把声明它的题依次跑完（同名同配置由 loadTaskLibrary 保证）。
  const seen = new Set<string>()
  for (const task of tasks.values()) {
    for (const variant of task.variants) {
      if (opts.variant !== undefined && variant.name !== opts.variant) continue
      for (const entry of opts.entries.length > 0 ? opts.entries : [""]) {
        const key = JSON.stringify([variant.name, entry])
        if (seen.has(key)) continue
        seen.add(key)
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
    if (processAlive(pid)) {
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
    if (daemon !== undefined && isDaemonOfHome(daemon.pid, d.home)) {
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

/** pid 对应的进程是不是这个评测 home 的 daemon——比对进程命令行末尾的
 *  `--home <home>`。孤儿目录可能已经放了很多天，daemon.json 里的 pid 完全
 *  可能被系统分给别的进程，只凭 pid 就 SIGTERM 会打到无辜进程。按命令行
 *  比对身份不依赖端口还在应答，卡死的 daemon 照样认得出来。 */
function isDaemonOfHome(pid: number, home: string): boolean {
  let args: string
  try {
    args = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim()
  } catch (error) {
    // ps 的退出码 1 既可能是「没有这个进程」，也可能是 ps 自己出错——进程
    // 确实不在了才算前者，其余原样抛出。
    if ((error as { status?: number }).status === 1 && !processAlive(pid)) return false
    throw error
  }
  // daemon 的启动参数以 `--home <home>` 结尾（daemon-ctl 的 spawnDaemon 把它
  // 放在最后），取末尾那一段做精确比对——`includes` 没有右边界，目录 x 的
  // 检查会命中 home 为 x-2 的 daemon。ps 把参数原样用空格连接、不加引号，
  // 含空格的路径不会被拆散。
  const marker = " --home "
  const at = args.lastIndexOf(marker)
  if (at === -1) return false
  return samePath(args.slice(at + marker.length), home)
}

/** 两个路径字符串是否指向同一个目录：先比字面，再比真实路径——符号链接
 *  与不同写法的差异由真实路径抹平。 */
function samePath(a: string, b: string): boolean {
  if (a === b) return true
  try {
    return realpathSync.native(a) === realpathSync.native(b)
  } catch (error) {
    // 其中一方已经不存在：无法确认是同一个目录，按不是处理。
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

/** Assemble config.json for one combo. Readback comparison is the caller's step.
 *  变体 config 是 config 根层的键覆盖表：`sessions` 子表合并进 base_sessions
 *  （变体键级优先），其余键覆盖对应 config 节；providers/permissions/sandbox
 *  是运行器持有的隔离与条目面，变体不得覆盖（loadTask 已挡）。 */
export function writeComboConfig(o: {
  evalHome: string
  taskLibraryRoot: string
  combo: Combo
  extraEntries: Record<string, unknown>
  baseSessions?: Record<string, unknown>
}): void {
  const config = buildComboConfig(o)
  writeFileSync(join(o.evalHome, "config.json"), JSON.stringify(config, null, 2))
}

/** 变体不得覆盖的 config 节：模型条目面、权限模式、沙箱遮蔽——评测的
 *  隔离与提交通道由运行器单方面持有，出题人改这些就是改评测本身。 */
const RUNNER_OWNED_CONFIG_KEYS: ReadonlySet<string> = new Set(["providers", "permissions", "sandbox"])

/** kclaw config 的全部节——变体 config 的顶层键必须在其中。逐个列名并用
 *  Record 把键集绑到 KclawConfig 上：config 新增一个节而这里没跟上，编译
 *  就失败。只取内置默认配置的键是不够的，hooks 与 server 两个可选节不带
 *  默认值，会被当成未知节拒掉。 */
const CONFIG_SECTIONS: Record<keyof KclawConfig, true> = {
  providers: true,
  permissions: true,
  memory: true,
  web: true,
  bash: true,
  sandbox: true,
  hooks: true,
  todo: true,
  sessions: true,
  notify: true,
  usage: true,
  subagents: true,
  team: true,
  skills: true,
  daily: true,
  goals: true,
  server: true,
  workspace: true,
}
const KNOWN_CONFIG_SECTIONS: ReadonlySet<string> = new Set(Object.keys(CONFIG_SECTIONS))

/** 变体的 config 里，凡是默认配置中为表的键，写进去的值也必须是表（逐层
 *  下探）。默认值为标量、数组或没有默认值的键不管——类型归加载器校验。 */
function assertVariantShape(defaults: Record<string, unknown>, override: Record<string, unknown>, path: string[], task: string, variant: string): void {
  for (const [key, value] of Object.entries(override)) {
    const base = defaults[key]
    if (!isPlainTable(base)) continue
    if (!isPlainTable(value)) {
      throw new TaskLibraryError(`题目 ${task} 的变体 ${variant} 的 ${[...path, key].join(".")} 必须是表`)
    }
    assertVariantShape(base, value, [...path, key], task, variant)
  }
}

/** 去掉空的子表：`[variant.config]` 空节解析成 {}，多写一个空的
 *  `[variant.config.sessions]` 头解析成 { sessions: {} }，运行效果相同，
 *  比较同名变体的配置时不能把它们判成不同。 */
function withoutEmptyTables(cfg: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(cfg)) {
    if (!isPlainTable(value)) {
      out[key] = value
      continue
    }
    const nested = withoutEmptyTables(value)
    if (Object.keys(nested).length > 0) out[key] = nested
  }
  return out
}

/** 纯组装（写文件与回读比对共用同一份意图，不两处各写一遍）。 */
export function buildComboConfig(o: {
  taskLibraryRoot: string
  evalHome: string
  combo: Combo
  extraEntries: Record<string, unknown>
  baseSessions?: Record<string, unknown>
}): Record<string, unknown> {
  const variantCfg = o.combo.variant.config as Record<string, unknown>
  const sessions = { ...(o.baseSessions ?? {}), ...(isPlainTable(variantCfg.sessions) ? variantCfg.sessions : {}) }
  const entries: Record<string, Record<string, unknown>> = {
    // The scripted self-check default: the script is copied into the home
    // by the runner (first-run self-check is the default path).
    "self-check": { format: "scripted", script: "scripts/self-check.mjs", baseUrl: "", apiKey: "", model: "self-check" },
    ...o.extraEntries,
  }
  for (const [name, entry] of Object.entries(entries)) {
    if (name === "self-check") continue
    // Real model entries keep every behavior field the main-home entry
    // declares (a dropped `format` would send openai-shaped requests to an
    // anthropic endpoint); credentials become explicit empty strings (the
    // deferred-resolution chain only recognizes "", never an omitted key —
    // spec §3).
    entries[name] = evalEntryShape(entry)
  }
  const config = deepMergeConfig(
    {
      providers: { default: o.combo.entry === "" ? "self-check" : o.combo.entry, entries },
      permissions: { defaultMode: "trusted" },
      sessions,
      // 后台进程面从源头关掉（spec §5 step 3）：daemon 不建进程注册表，
      // process_* 三件套不进工具清单，bash 的后台分支由执行器守卫拒绝——
      // 超时取消与停 daemon 时不存在逃过清理的遗留进程。
      bash: { runInBackground: false },
      // Read masks (spec §10): the task library root (criteria + reference
      // solutions) and the sensitive FILES of the eval home — a masked dir
      // must never contain the workspace (seatbelt deny beats allow).
      sandbox: { enabled: true, writeRoots: [], maskReadPaths: [o.taskLibraryRoot, join(o.evalHome, "token"), join(o.evalHome, "daemon.json"), join(o.evalHome, "runner.json"), join(o.evalHome, "config.json")] },
    },
    variantCfg,
  )
  // 变体就算写了 bash 节，后台进程面也不放（运行器持有，同 providers）。
  ;(config.bash as Record<string, unknown>).runInBackground = false
  return config
}

function isPlainTable(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 深合并（config 层级专用）：两侧都是表则递归，其余取覆盖侧。 */
function deepMergeConfig(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(override)) {
    const prev = out[key]
    out[key] = isPlainTable(prev) && isPlainTable(value) ? deepMergeConfig(prev, value) : value
  }
  return out
}

/** Config readback comparison (spec §3)：经 daemon 同一个加载器读回——写入的
 *  每个键都必须原样生效。直接读文件 JSON 只看得见写进去的字节，看不见
 *  加载器的静默回退（越界的水线值被删字段回默认），而评测 daemon 以 stdio
 *  ignore 启动、回退时的警告无人看见——消融会顶着默认值跑完整场，报告里
 *  还标着变体名。经 loadConfig 读回，被加载器改写的键当场暴露。
 *  边界：加载器对不认识的键原样保留，节内嵌套键的拼写错误不在这里暴露
 *  ——顶层节的拼写错误由 loadTask 的已知节校验拦截。
 *  比对是「期望 ⊆ 加载结果」的逐键断言：加载结果带全部默认值，期望只列
 *  运行器写明意图的键；序列化按键排序，只比内容不比键顺序。 */
export function readbackCompare(evalHome: string, expected: Record<string, unknown>): void {
  let loaded: unknown
  try {
    loaded = loadConfig(resolvePaths(evalHome))
  } catch (error) {
    // 加载器在这里抛错 = daemon 启动时也会抛（压缩档的硬校验）。转成
    // TaskLibraryError 是为了命令面给出干净的一行报错，错误本身原样带出。
    throw new TaskLibraryError(`评测 config 加载失败（评测 daemon 启动时同样会失败）：${String(error)}`)
  }
  assertLoadedSubset(loaded, expected, [])
}

/** 期望的每个键都必须出现在加载结果里且值相等；两侧都是表时逐键下探。 */
function assertLoadedSubset(loaded: unknown, expected: Record<string, unknown>, path: string[]): void {
  if (!isPlainTable(loaded)) {
    throw new TaskLibraryError(`config 回读比对失败：${path.join(".")} 写入后加载不成表（加载结果 ${stableStringify(loaded)}）`)
  }
  for (const [key, want] of Object.entries(expected)) {
    const got = loaded[key]
    if (isPlainTable(want)) {
      assertLoadedSubset(got, want, [...path, key])
    } else if (stableStringify(got) !== stableStringify(want)) {
      throw new TaskLibraryError(
        `config 回读比对失败：${[...path, key].join(".")} 写入 ${stableStringify(want)}，加载后生效 ${stableStringify(got)}——加载器静默改写了它（多半是越界值）`,
      )
    }
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  const entries = Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`)
  return `{${entries.join(",")}}`
}

/** 回读比对的期望值——写明组装意图的独立声明（spec §3）：sessions =
 *  base_sessions 合变体的 sessions 子表，变体的其余 config 节原样落位，
 *  bash 的后台进程面恒关。不变量必须放在展开之后：变体写
 *  bash.runInBackground = true 时，写入侧（buildComboConfig）强制回 false，
 *  期望值若先铺 false 再铺变体就会自相矛盾、合法题库当场崩场。 */
export function readbackExpectation(baseSessions: Record<string, unknown>, variantCfg: Record<string, unknown>): Record<string, unknown> {
  const expected: Record<string, unknown> = {
    bash: { ...(isPlainTable(variantCfg.bash) ? variantCfg.bash : {}), runInBackground: false },
    sessions: { ...baseSessions, ...(isPlainTable(variantCfg.sessions) ? variantCfg.sessions : {}) },
  }
  for (const [key, value] of Object.entries(variantCfg)) {
    if (key !== "sessions" && key !== "bash") expected[key] = value
  }
  return expected
}

// ---------------------------------------------------------------------------
// Sandbox-executed setup/grader (spec §4: the goal-gate discipline)
// ---------------------------------------------------------------------------

const GRADER_TAIL_BYTES = 4096

/** 错误/超时 trial 附带的 daemon 日志尾部上限（与判分尾部同规格）。 */
const DAEMON_LOG_TAIL_BYTES = 4096

export interface ScriptOutcome {
  ok: boolean
  timedOut: boolean
  exitCode: number | null
  outputTail: string
}

/** Sandboxed subprocess with an independent timeout and process-group kill.
 *  `signal` (SIGINT/SIGTERM) kills the process group the same way a timeout
 *  does, so an interrupted run never waits out a long grader. */
export function runScriptedCommand(sandbox: BashSandbox, command: string, cwd: string, env: Record<string, string>, timeoutMs: number, signal?: AbortSignal): Promise<ScriptOutcome> {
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
    const killGroup = (): void => {
      killed = true
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
      } catch {
        // already exited — timer/exit race, nothing to do
      }
    }
    const timer = setTimeout(killGroup, timeoutMs)
    const onAbort = (): void => killGroup()
    if (signal?.aborted === true) killGroup()
    signal?.addEventListener("abort", onAbort, { once: true })
    const finish = (outcome: ScriptOutcome): void => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      resolvePromise(outcome)
    }
    child.once("error", () => {
      finish({ ok: false, timedOut: false, exitCode: null, outputTail: `${stdout}${stderr}`.slice(-GRADER_TAIL_BYTES) })
    })
    child.once("close", (code: number | null) => {
      finish({ ok: !killed && code === 0, timedOut: killed, exitCode: killed ? null : code, outputTail: `${stdout}${stderr}`.slice(-GRADER_TAIL_BYTES) })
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

/** Submit the instruction as one run; verdict is the caller's decision.
 *  `signal` (SIGINT/SIGTERM): cancel the active run and settle with
 *  stopReason "interrupted" — the caller stops the yard without recording
 *  an unfinished trial. */
export function submitTrial(o: {
  client: KclawClient
  sessionId: string
  text: string
  timeoutMs: number
  graceMs: number
  signal?: AbortSignal
}): Promise<SubmitOutcome> {
  return new Promise<SubmitOutcome>((resolvePromise) => {
    void (async () => {
      let ws: WsHandle
      try {
        ws = await openSubscribed(o.client, o.sessionId)
      } catch (error) {
        // 中断监听器要等订阅成功才挂得上：信号落在订阅等待窗口、订阅随后
        // 失败时，按中断结案——没跑完的 trial 不能以「错误」判定进记录。
        if (o.signal?.aborted === true) {
          resolvePromise({ ok: false, stopReason: "interrupted", error: "评测运行器收到中断信号" })
          return
        }
        resolvePromise({ ok: false, stopReason: undefined, error: `订阅会话失败：${String(error)}` })
        return
      }
      let state: RunState
      let settled = false
      // 宽限计时器的句柄：取消帧几十毫秒就回来是常态，宽限计时器若不清，
      // 它会把进程的退出拖满整个宽限期（默认 60 秒）。
      let graceTimer: NodeJS.Timeout | undefined
      // SIGINT/SIGTERM (spec §9): cancel the active run (messageId only after
      // the ack defines it — an undefined one is a malformed frame) and settle
      // at once; the caller stops the yard right after.
      const onAbort = (): void => {
        if (settled) return
        if (state?.mine !== undefined) {
          ws.send({ type: "run.cancel", sessionId: o.sessionId, messageId: state.mine })
        }
        settle({ ok: false, stopReason: "interrupted", error: "评测运行器收到中断信号" })
      }
      const settle = (outcome: SubmitOutcome): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (graceTimer !== undefined) clearTimeout(graceTimer)
        o.signal?.removeEventListener("abort", onAbort)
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
      const timer = setTimeout(() => {
        if (settled) return
        // 超时到点先查结束帧是否已到：run 恰在超时前一刻自然完成时，
        // run.cancel 会得到「无活动 run」的错误回执——它不是失败，按已到
        // 的结束帧判正常完成（spec §5 step 4）。state.mine 未定（ack 都
        // 没收到）时不发 cancel：带 undefined 的 messageId 是坏帧，直接
        // 走宽限，宽限内没有结束帧就判「错误」。
        if (state.mine !== undefined) {
          ws.send({ type: "run.cancel", sessionId: o.sessionId, messageId: state.mine })
        }
        // Bounded grace after the cancel; no frame in grace → error.
        graceTimer = setTimeout(() => {
          if (settled) return
          settle({ ok: false, stopReason: "eval_cancel_grace", error: `取消后 ${o.graceMs}ms 内没有收到结束帧` })
        }, o.graceMs)
      }, o.timeoutMs)
      // Signal may already be aborted (SIGINT landed between trials).
      if (o.signal?.aborted === true) onAbort()
      else o.signal?.addEventListener("abort", onAbort, { once: true })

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

  // 路径先规范化：相对写法、`..`、符号链接会让「运行器传给 daemon 的路径」
  // 与「清理时由根目录拼出来的路径」字面不同，孤儿清理就认不出自己的 daemon。
  const root = resolve(opts.evalHomeRoot ?? DEFAULT_EVAL_ROOT)
  sweepOrphanHomes(root, lib.homeRetention, (line) => process.stdout.write(`${line}\n`))
  const evalHome = resolve(opts.evalHome ?? createEvalHome(root))
  if (opts.evalHome !== undefined) {
    // 复用已有目录：先停掉里面残留的 daemon（spec §2）——运行器被强杀时
    // finally 不执行，daemon 会带着旧 config 活下来；ensureDaemon 对健康实例
    // 直接复用，不停掉它，第一个组合就顶着旧配置运行。daemon.json 里的
    // 进程号可能已被别的进程占用：活着却不是这个目录的 daemon 就不能停，
    // 停下来由人核对。
    const leftover = readDaemonJson(evalHome)
    if (leftover !== undefined && processAlive(leftover.pid) && !isDaemonOfHome(leftover.pid, evalHome)) {
      throw new TaskLibraryError(
        `--eval-home ${evalHome} 的 daemon.json 指向进程 ${leftover.pid}，它不是这个目录的评测 daemon（进程号已被占用）——先核对 ${join(evalHome, "daemon.json")} 再重试`,
      )
    }
    await stopDaemon(evalHome)
  }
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

  // SIGINT/SIGTERM (spec §9): cancel the active run, stop the eval daemon,
  // keep the completed trials in the record, exit 130/143. The handlers are
  // removed at the end so an in-process caller (tests) keeps none behind.
  const controller = new AbortController()
  let receivedSignal: NodeJS.Signals | undefined
  const onSignal = (signal: NodeJS.Signals): void => {
    if (receivedSignal !== undefined) return
    receivedSignal = signal
    record.abortReason = `收到 ${signal}，评测被中断（已完成的部分照常记录）`
    terminal(`收到 ${signal}：取消进行中的 run 并停止评测`)
    controller.abort()
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)

  try {
    comboLoop: for (const combo of combos) {
      if (controller.signal.aborted) break
      terminal(`── 组合 ${combo.variant.name}${combo.entry === "" ? "" : ` @ ${combo.entry}`} ──`)
      writeComboConfig({ evalHome, taskLibraryRoot: evalsDir, combo, extraEntries: realEntryConfig(entries), baseSessions: lib.baseSessions })
      readbackCompare(evalHome, readbackExpectation(lib.baseSessions, combo.variant.config as Record<string, unknown>))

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
        if (controller.signal.aborted) break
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
            signal: controller.signal,
          })
          // 中断的 trial 没跑完，不进记录：判定四档只描述完整跑过的 trial。
          if (verdictRec === undefined) break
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
          // daemon 崩溃（spec §9）：整场终止，已完成的 trial 留在记录里，
          // 原因进汇总层；不重启 daemon 去跑下一个组合——崩溃是环境问题，
          // 继续跑只会把后面的组合也跑成错误。
          if (!processAlive(daemon.pid)) {
            record.abortReason = `评测 daemon 崩溃（pid ${daemon.pid} 已退出），整场终止`
            terminal(record.abortReason)
            break comboLoop
          }
        }
      }
      // 组合之间必须重启 daemon：config 是 daemon 启动时加载的，变体的意义
      // 就是换 config 值——不停掉上一个组合的 daemon，ensureDaemon 会复用
      // 健康实例，下一个变体的键覆盖根本不生效（消融的对照组跑的是上一组
      // 的配置）。spec §1/§3 的按组合起停就是这条。
      await stopDaemon(evalHome).catch(() => undefined)
    }

    record.combosSummary = summarize(record)
    record.homeDiskUsageBytes = dirSizeBytes(evalHome)
    record.finishedAt = new Date().toISOString()
    const recordPath = writeRecordAtomic(reportsDir, stem, record)
    const reportPath = await writeMarkdownReport(reportsDir, stem, record, loadPreviousVerdicts(reportsDir, stem))
    terminal(`报告：${reportPath}`)
    terminal(`记录：${recordPath}`)
    const failures = record.aggregate.fail + record.aggregate.timeout + record.aggregate.error
    const exitCode = receivedSignal === "SIGINT" ? 130 : receivedSignal === "SIGTERM" ? 143 : failures === 0 ? 0 : 1
    return { exitCode, recordPath, reportPath }
  } catch (error) {
    // 评测链路自身的异常（daemon 在两次请求之间死掉、请求抛错……）：先把
    // 已完成的部分落盘再向上抛——fail-fast 不变，记录不丢（spec §9）。报告
    // 与记录一起写：异常终止的场同样要有人能读的产物。
    record.abortReason ??= `评测链路异常终止：${String(error)}`
    record.combosSummary = summarize(record)
    record.homeDiskUsageBytes = dirSizeBytes(evalHome)
    record.finishedAt = new Date().toISOString()
    const recordPath = writeRecordAtomic(reportsDir, stem, record)
    const reportPath = await writeMarkdownReport(reportsDir, stem, record, loadPreviousVerdicts(reportsDir, stem))
    terminal(`报告：${reportPath}`)
    terminal(`记录：${recordPath}`)
    throw error
  } finally {
    process.removeListener("SIGINT", onSignal)
    process.removeListener("SIGTERM", onSignal)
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
  /** SIGINT/SIGTERM: unfinished trials return undefined and never enter the record. */
  signal?: AbortSignal
}): Promise<TrialRecord | undefined> {
  const { task, combo, trial } = o
  // 函数包一层：中断信号可能在任意 await 期间落地，内联读值会被 TS 把上一
  // 次检查的结果收窄成常量，读不到新状态。
  const interrupted = (): boolean => o.signal?.aborted === true
  // 入口先查中断：信号落在上一个 trial 的收尾阶段时，不再为这个 trial 起
  // workspace 与 setup 子进程。
  if (interrupted()) return undefined
  const workspace = join(o.evalHome, "workspaces", task.name, `${combo.variant.name}@${combo.entry === "" ? "self-check" : combo.entry}-${trial}`)
  exclusiveWorkspace(workspace)
  const sandbox = createBashSandbox(o.sandboxCfg, { workspace, home: o.evalHome })
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    KCLAW_EVAL_HOME: o.evalHome,
    KCLAW_EVAL_WORKSPACE: workspace,
    KCLAW_EVAL_SESSION_DIR: o.sessionsDir,
  }

  const entryName = combo.entry === "" ? "self-check" : combo.entry
  const base = { task: task.name, category: task.category, variant: combo.variant.name, entry: entryName, trial, graderTail: "", steps: 0, mechanismEvents: {}, compactionBeforeAfter: { before: 0, after: 0 }, tokenLimit: task.tokenLimit ?? null, durationMs: 0, eventsRelPath: "" }

  // Setup (spec §5 step 2): runner-side, sandboxed, timeout, process-group kill.
  const setup = await runScriptedCommand(sandbox, `${JSON.stringify(join(task.dir, "setup", "run.sh"))}`, workspace, env, o.graderTimeoutMs, o.signal)
  if (interrupted()) {
    rmSync(workspace, { recursive: true, force: true })
    return undefined
  }
  if (!setup.ok) {
    return { ...base, sessionId: "", usage: undefined, verdict: "error", daemonLogTail: "", graderTail: setup.outputTail || `setup ${setup.timedOut ? "超时" : `退出 ${setup.exitCode}`}` }
  }

  // Submit: fresh session per trial, workdir = the workspace. 权限模式不单独
  // 发请求：server 建会话时取 config 的 permissions.defaultMode，评测 config
  // 写的就是 trusted（spec §3）。
  const created = (await o.client.request("POST", "/sessions", { workdir: workspace })) as { id: string }
  const sessionId = created.id
  // trial 起点时 daemon 日志的偏移：判「错误」或「超时」时读这一段，把
  // daemon 侧的故障证据带进记录（stderr 落盘见 daemon-ctl 的 spawnDaemon）。
  const daemonLogPath = join(o.evalHome, "logs", "daemon.log")
  const daemonLogStart = fileSizeIfExists(daemonLogPath)
  // 单轮提交：题面全文作为一条用户消息，等待本次 run 完成。
  const submit = await submitTrial({ client: o.client, sessionId, text: task.instruction, timeoutMs: task.timeoutSec * 1000, graceMs: o.cancelGraceMs, signal: o.signal })
  if (submit.stopReason === "interrupted") {
    rmSync(workspace, { recursive: true, force: true })
    return undefined
  }

  const metrics = collectMetrics(o.sessionsDir, sessionId, task.metricEvents)
  const durationMs = metrics.durationMs

  const trialRecord: TrialRecord = {
    ...base,
    sessionId,
    usage: metrics.usage,
    steps: metrics.steps,
    mechanismEvents: metrics.mechanismEvents,
    compactionBeforeAfter: metrics.compactionBeforeAfter,
    durationMs,
    eventsRelPath: metrics.eventsRelPath,
    graderTail: submit.error ?? "",
    daemonLogTail: "",
    verdict: "error",
  }

  if (!submit.ok) {
    trialRecord.verdict = submit.stopReason === "aborted" || submit.stopReason === "eval_cancel_grace" ? "timeout" : "error"
    // run 以失败/超时收场时，原因可能就在 daemon 侧（后台调用故障、钩子
    // 异常……）——把这个 trial 期间的 daemon 日志尾部带进记录。
    trialRecord.daemonLogTail = tailDaemonLog(daemonLogPath, daemonLogStart)
    // Per-trial workspace deletion (spec §9): crash residue stays bounded to one trial.
    rmSync(workspace, { recursive: true, force: true })
    return trialRecord
  }

  // Grade (spec §4): sandboxed, timeout, process-group kill; exit 0 = pass.
  const gradeEnv = { ...env, KCLAW_EVAL_SESSION_ID: sessionId, KCLAW_EVAL_EVENTS: join(o.sessionsDir, sessionId, "events.jsonl") }
  const grade = await runScriptedCommand(sandbox, `${JSON.stringify(join(task.dir, "tests", "run.sh"))}`, workspace, gradeEnv, o.graderTimeoutMs, o.signal)
  if (interrupted()) {
    rmSync(workspace, { recursive: true, force: true })
    return undefined
  }
  trialRecord.graderTail = grade.outputTail
  trialRecord.verdict = grade.ok ? "pass" : "fail"
  rmSync(workspace, { recursive: true, force: true })
  return trialRecord
}

/**
 * 真实模型条目的评测 config 形状（spec §3）：条目的声明字段从**主 home 的
 * 配置**逐项搬运——`model`（评测 daemon 的 config 是运行器组装的，里面没有
 * 这些条目的原始定义，把条目名当模型名填进去会让请求带着错误模型名发出
 * 去）、`format`（丢了它，anthropic 等非 openai 协议的条目会按 openai 线格式
 * 发请求，每个 trial 都以错误告终）、`contextWindow` / `maxOutput` /
 * `promptCache`（条目自己的行为声明，评测要对得上日常用的那个条目）。
 * baseUrl/apiKey 显式写空串，端点从环境变量解析（延迟解析分支只认空串，
 * 省略键会走 HTTP 分支、带着 undefined 的 baseUrl 构造客户端）；真实 key
 * 只留在进程环境里，不进评测目录。条目在主 home 配置里不存在即停场——
 * 快速失败，不猜。
 */
export function realEntryConfig(entries: readonly string[]): Record<string, Record<string, unknown>> {
  if (entries.length === 0) return {}
  const homeCfg = loadHomeConfig()
  const out: Record<string, Record<string, unknown>> = {}
  for (const name of entries) {
    const declared = homeCfg.providers.entries[name]
    if (declared === undefined) {
      throw new TaskLibraryError(`--model ${name}：主目录配置（${join(resolvePaths().home, "config.json")}）里没有这个 provider 条目`)
    }
    if (declared.model === undefined || declared.model === "") {
      throw new TaskLibraryError(`--model ${name}：主目录配置里该条目没有声明 model，评测无法为它组装请求`)
    }
    if (declared.format === "scripted") {
      // 脚本路径按所在 home 解析：主 home 里的相对路径搬进评测目录就指向
      // 不存在的文件。评测自检有自己的脚本化条目，--model 只接真实条目。
      throw new TaskLibraryError(`--model ${name}：该条目是 scripted 格式，--model 只接受真实的模型条目（评测自检走默认的脚本化条目）`)
    }
    out[name] = evalEntryShape({ ...declared })
  }
  return out
}

/** 评测 config 里一个模型条目的最终形状：条目自己声明的行为字段（model、
 *  format、contextWindow、maxOutput、promptCache）原样保留，凭据位置写空串
 *  ——端点与 key 从进程环境解析，真实 key 不进评测目录。 */
function evalEntryShape(declared: Record<string, unknown>): Record<string, unknown> {
  const { apiKey: _mainHomeKey, baseUrl: _mainHomeUrl, ...behavior } = declared
  return { ...behavior, baseUrl: "", apiKey: "" }
}

/** 主 home 的配置（评测运行器的真实条目来源）；读失败时给出可执行的错误。 */
function loadHomeConfig(): KclawConfig {
  try {
    return loadConfig(resolvePaths())
  } catch (error) {
    throw new Error(`读取主目录配置失败（评测的真实模型条目从这里取）：${String(error)}`)
  }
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

export function summarize(record: EvalRunRecord): ComboSummary[] {
  const out: ComboSummary[] = []
  for (const combo of record.combos) {
    // 聚合维度 = 组合（变体 × 条目）：trial 自带 entry，同一变体在不同
    // 条目下的两组运行不会混算（spec §8「聚合行按组合分列」）。
    const own = record.trials.filter((t) => t.variant === combo.variant && t.entry === combo.entry)
    // 错误 trial 是评测链路故障（daemon 抖动、setup/判分脚本自身崩溃），
    // 不进通过率分母（spec §8）。
    const effective = own.filter((t) => t.verdict !== "error")
    const passed = effective.filter((t) => t.verdict === "pass")
    // 合计类（机制事件、压缩前后用量）记全量——错误 trial 里真实发生过的事件
    // 仍然是事件；均值类的分子分母必须同一口径，只数有效 trial。
    const mechanism: Record<string, number> = {}
    let before = 0
    let after = 0
    for (const t of own) {
      for (const [k, v] of Object.entries(t.mechanismEvents)) mechanism[k] = (mechanism[k] ?? 0) + v
      before += t.compactionBeforeAfter.before
      after += t.compactionBeforeAfter.after
    }
    let steps = 0
    let durationMs = 0
    let usageIn = 0
    let usageOut = 0
    for (const t of effective) {
      steps += t.steps
      durationMs += t.durationMs
      if (t.usage !== undefined) {
        usageIn += t.usage.inputTokens
        usageOut += t.usage.outputTokens
      }
    }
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
  if (record.abortReason !== undefined) lines.push(`- ⚠ 提前结束：${record.abortReason}`)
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
      if (t.daemonLogTail !== "") {
        lines.push(`- daemon 日志尾部（本 trial 期间）：`)
        lines.push("```")
        lines.push(t.daemonLogTail)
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
