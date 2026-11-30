/**
 * Daemon control: the CLI's side of the daemon lifecycle —
 * `ensureDaemon` (probe, stale-pidfile liveness, detached respawn, health
 * poll), `stopDaemon` (SIGTERM + refused-poll + pidfile sweep) and
 * `daemonStatus` (health + daemon.json facts).
 *
 * The respawn target is the server bin script, resolved by walking up from
 * THIS module to the enclosing `packages/` directory (see
 * {@link resolveServerBin}). Assumption, documented per the brief: the CLI
 * runs from a repo checkout (`packages/cli` next to `packages/server`), which
 * is exactly where tests run it from (`node <repo>/packages/cli/dist/...`).
 */
import { spawn } from "node:child_process"
import { closeSync, existsSync, openSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolvePaths } from "@kclaw/core"
import { originalEnv } from "./color.js"

/** The daemon only ever binds loopback (127.0.0.1). */
const HOST = "127.0.0.1"

/** Budget for a respawned/stopping daemon to change observable state. */
const POLL_TIMEOUT_MS = 5_000

/** Cadence of every poll loop below. */
const POLL_INTERVAL_MS = 250

/** Per-attempt health probe timeout — a wedged port must not stall the CLI. */
const PROBE_TIMEOUT_MS = 1_000

/** daemon.json shape, as written by the server on ready. */
export interface DaemonInfo {
  port: number
  pid: number
  startedAt: string
}

/** Result of {@link ensureDaemon}: the live daemon plus how we got there. */
export interface EnsureResult {
  info: DaemonInfo
  /** True when this call spawned the daemon process; false when it was already healthy. */
  spawned: boolean
}

/** Default kclaw home: KCLAW_HOME env, else ~/.kclaw (mirrors resolvePaths). */
export function defaultHome(): string {
  return process.env.KCLAW_HOME ?? join(homedir(), ".kclaw")
}

function isDaemonInfo(value: unknown): value is DaemonInfo {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  // pid must be a POSITIVE integer: pid 0 would make
  // process.kill(0, …) signal the CLI's whole process group. A non-positive
  // pid is treated like a malformed file — stale, respawn/stop-safe.
  return Number.isInteger(v.port) && Number.isInteger(v.pid) && (v.pid as number) > 0 && typeof v.startedAt === "string"
}

/**
 * Read `<home>/daemon.json`; undefined when absent or malformed (the caller
 * treats a malformed file like a missing one — respawn overwrites it).
 */
export function readDaemonJson(home: string): DaemonInfo | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(home, "daemon.json"), "utf8"))
    return isDaemonInfo(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** GET /health on the daemon port (the one unauthenticated route); false on any failure. */
export async function probeHealth(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${HOST}:${port}/health`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    return res.ok
  } catch {
    return false
  }
}

/**
 * Resolve the server bin script (`packages/server/bin/kclaw-server.mjs`) by
 * walking up from this module: the first ancestor `A` where
 * `A/server/bin/kclaw-server.mjs` exists is the `packages/` dir. Works from
 * src/ (vitest) and dist/ (built CLI) alike, and survives the package being
 * moved within the repo's packages/ dir.
 */
export function resolveServerBin(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    const candidate = join(dir, "server", "bin", "kclaw-server.mjs")
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) {
      throw new Error(
        `在 ${dir} 上层找不到 kclaw-server 可执行文件：CLI 按仓库结构查找（packages/server 须与 packages/cli 同级）`,
      )
    }
    dir = parent
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Poll until daemon.json holds a port whose /health answers (re-read every
 * iteration: a respawning daemon overwrites the file only when ready).
 * Undefined on timeout.
 */
async function waitForHealthy(home: string, timeoutMs = POLL_TIMEOUT_MS): Promise<DaemonInfo | undefined> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const info = readDaemonJson(home)
    if (info !== undefined && (await probeHealth(info.port))) return info
    await sleep(POLL_INTERVAL_MS)
  }
  return undefined
}

/** True when `pid` belongs to some live process (signal 0 never delivers). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

/**
 * Detached respawn: the child outlives the CLI, unref'd. Its stdout/stderr
 * append to `<home>/logs/daemon.log` — a daemon-side failure (compaction
 * summarizer, hook errors, boot problems) used to vanish into stdio ignore,
 * where it was indistinguishable from "nothing happened"; the file keeps the
 * evidence on disk (the eval runner tails it into its records).
 */
function spawnDaemon(home: string): void {
  const logFd = openSync(join(resolvePaths(home).logsDir, "daemon.log"), "a")
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(process.execPath, [resolveServerBin(), "--home", home], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...originalEnv(), KCLAW_HOME: home },
    })
  } finally {
    // The child holds its own copy of the descriptor; dropping ours keeps the
    // CLI from leaking the fd.
    closeSync(logFd)
  }
  child.unref()
}

/**
 * Make sure a healthy daemon serves `home`, spawning one when needed.
 *
 * Order of events: healthy daemon.json → return it. daemon.json present but
 * unhealthy → liveness-check its pid; ESRCH (dead daemon, e.g. SIGKILL or
 * crash left the pidfile behind) is overwrite-safe, so log the stale hint and
 * respawn — the new launch rewrites daemon.json. A live pid that stays
 * unhealthy for the whole poll is NOT double-spawned against: it either
 * comes healthy (return) or the call fails with a hint.
 */
export async function ensureDaemon(home: string): Promise<EnsureResult> {
  const existing = readDaemonJson(home)
  if (existing !== undefined && (await probeHealth(existing.port))) {
    return { info: existing, spawned: false }
  }

  if (existing !== undefined && pidAlive(existing.pid)) {
    // Alive but not answering: a daemon still booting (another invocation)
    // or a wedged one. Give it the poll budget before giving up — spawning a
    // second daemon against a live pid would orphan the first.
    const recovered = await waitForHealthy(home)
    if (recovered !== undefined) return { info: recovered, spawned: false }
    throw new Error(
      `daemon 进程（pid ${existing.pid}）还在但不响应端口 ${existing.port}：` +
        `先结束它（kill ${existing.pid}）或删除 ${join(home, "daemon.json")}，再重试`,
    )
  }

  if (existing !== undefined) {
    // ESRCH above: dead daemon, stale pidfile — respawn is overwrite-safe.
    process.stderr.write("stale daemon.json, respawning\n")
  }

  spawnDaemon(home)
  const info = await waitForHealthy(home)
  if (info === undefined) {
    throw new Error(
      `daemon 在 ${POLL_TIMEOUT_MS}ms 内没有就绪：试试 'kclaw daemon status'，` +
        `并确认 packages/server 已构建（pnpm -C packages/server build）`,
    )
  }
  return { info, spawned: true }
}

/** Outcome of {@link stopDaemon}: the exact user-facing line. */
export type StopResult = "stopped" | "daemon not running"

/**
 * Stop the daemon in `home`: SIGTERM the pid from daemon.json (the bin's
 * handler runs daemon.stop()), poll until the port refuses connections, then
 * remove daemon.json if the process died without doing so (SIGKILL path).
 * No daemon.json (or an invalid/non-positive pid in it) → "daemon not
 * running" (still exit 0).
 *
 * Final probe: when the poll budget is exhausted and /health STILL
 * answers, the daemon ignored or outlived the SIGTERM — stop() throws (the
 * CLI prints the message on stderr and exits 1) and daemon.json is KEPT as
 * the pointer to the still-live process. Deleting it would orphan a
 * responding daemon no future `kclaw` command could find or stop.
 */
export async function stopDaemon(home: string): Promise<StopResult> {
  const info = readDaemonJson(home)
  if (info === undefined) return "daemon not running"

  try {
    process.kill(info.pid, "SIGTERM")
  } catch (error) {
    // Already dead (crashed earlier, pidfile left behind): fall through to
    // the refused-poll + pidfile sweep, which makes this stop idempotent.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }

  const deadline = Date.now() + POLL_TIMEOUT_MS
  while (Date.now() < deadline && (await probeHealth(info.port))) {
    await sleep(POLL_INTERVAL_MS)
  }

  if (await probeHealth(info.port)) {
    throw new Error(`停止失败：daemon 仍在响应端口 ${info.port}（pid ${info.pid}）`)
  }

  rmSync(join(home, "daemon.json"), { force: true })
  return "stopped"
}

/** Outcome of {@link daemonStatus}: facts only, printing is the command's cron. */
export interface DaemonStatusResult {
  running: boolean
  /** Present when running: the daemon.json facts. */
  info?: DaemonInfo
  /** Present when running: whole seconds since daemon.json `startedAt`. */
  uptimeSec?: number
  /** Present when running and `/status` answers: the daemon's own version. */
  daemonVersion?: string
}

/**
 * Is a daemon serving `home`? Healthy daemon.json → running with port, pid
 * and uptime (plus the daemon's own version from `/status` when it answers);
 * anything else (no file, stale file, dead port) → not running.
 */
export async function daemonStatus(home: string): Promise<DaemonStatusResult> {
  const info = readDaemonJson(home)
  if (info === undefined || !(await probeHealth(info.port))) return { running: false }
  const startedAtMs = Date.parse(info.startedAt)
  const uptimeSec = Number.isNaN(startedAtMs)
    ? 0
    : Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000))
  return { running: true, info, uptimeSec, daemonVersion: await probeDaemonVersion(info.port, home) }
}

/** Version reported by the daemon's `/status`, when it answers. Never throws. */
async function probeDaemonVersion(port: number, home: string): Promise<string | undefined> {
  try {
    const token = readFileSync(join(home, "token"), "utf8").trim()
    const res = await fetch(`http://${HOST}:${port}/status`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (!res.ok) return undefined
    const version = ((await res.json()) as { version?: string }).version
    return typeof version === "string" && version.length > 0 ? version : undefined
  } catch {
    return undefined
  }
}
