#!/usr/bin/env node
/**
 * kclaw-server bin entry: launch the daemon from the built dist and hold
 * until terminated. Home resolution: `--home <dir>` (or `--home=<dir>`) wins,
 * otherwise KCLAW_HOME / ~/.kclaw inside resolvePaths. Port resolution:
 * `--port <n>` (or `--port=<n>`) wins over the config file's `server.port`;
 * 0 forces the ephemeral default. The llm client is the daemon default
 * (config provider, KCLAW_LLM_* env fallback) — no injection seam here by
 * design.
 *
 * On readiness prints `{"port":<port>}` (one JSON line, stdout) — the CLI
 * and tests wait for exactly that. A failed launch (unparseable config,
 * pinned port already in use) prints one line on stderr and exits 1.
 * SIGTERM/SIGINT run daemon.stop(): exit 0 on a clean stop, or (bounded
 * stop) log to stderr and exit 1 when a stop step misses its deadline —
 * daemon.json is kept behind by the daemon, since the process is still alive.
 *
 * KCLAW_DAEMON_DIE_WITH_PID binds the daemon to a process: once that process is gone, the daemon runs the same shutdown path as SIGTERM.
 * Test runs set it to the test process pid, so every daemon a run starts follows that run however it ends.
 */
import { launchDaemon } from "../dist/index.js"

/** --home <dir> or --home=<dir> from argv; undefined when absent. */
function homeFromArgv(argv) {
  const flag = argv.indexOf("--home")
  if (flag !== -1 && argv[flag + 1] !== undefined) return argv[flag + 1]
  for (const arg of argv) {
    if (arg.startsWith("--home=")) return arg.slice("--home=".length)
  }
  return undefined
}

/**
 * --port <n> or --port=<n> from argv; undefined when absent. 0 is legal and
 * forces the ephemeral default (overriding a pinned server.port); anything
 * non-integer or outside 0-65535 exits 1 with one line on stderr.
 */
function portFromArgv(argv) {
  const flag = argv.indexOf("--port")
  const raw = flag !== -1 && argv[flag + 1] !== undefined
    ? argv[flag + 1]
    : argv.find((arg) => arg.startsWith("--port="))?.slice("--port=".length)
  if (raw === undefined || raw === "") return undefined
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    process.stderr.write(`kclaw-server: invalid --port "${raw}" (expected an integer 0-65535)\n`)
    process.exit(1)
  }
  return port
}

/**
 * KCLAW_DAEMON_DIE_WITH_PID from the environment; undefined when absent.
 * Anything other than a positive integer exits 1 with one line on stderr.
 */
function ownerPidFromEnv(env) {
  const raw = env.KCLAW_DAEMON_DIE_WITH_PID
  if (raw === undefined || raw === "") return undefined
  const pid = Number(raw)
  if (!Number.isInteger(pid) || pid <= 0) {
    process.stderr.write(`kclaw-server: invalid KCLAW_DAEMON_DIE_WITH_PID "${raw}" (expected a positive integer pid)\n`)
    process.exit(1)
  }
  return pid
}

/** How often a bound daemon checks that its owner process still exists. */
const OWNER_WATCH_INTERVAL_MS = 1000

/**
 * True while `pid` exists in the OS process table.
 * `kill(pid, 0)` never delivers a signal; ESRCH is the one answer that means the process no longer exists, and any other error (EPERM on a process of another user) means it is still there.
 */
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== "ESRCH"
  }
}

/**
 * Run the same shutdown path as SIGTERM once the bound process is gone.
 * Checks once immediately in case the owner exited while `launchDaemon` was running, then polls on an unref'd interval so the watch by itself never keeps the process alive.
 */
function watchOwner(pid) {
  if (!isProcessAlive(pid)) {
    void shutdown()
    return
  }
  const timer = setInterval(() => {
    if (isProcessAlive(pid)) return
    clearInterval(timer)
    void shutdown()
  }, OWNER_WATCH_INTERVAL_MS)
  timer.unref()
}

let daemon
const ownerPid = ownerPidFromEnv(process.env)
// Skip booting the server altogether when the bound owner is already gone before launch.
if (ownerPid !== undefined && !isProcessAlive(ownerPid)) {
  process.exit(0)
}
try {
  daemon = await launchDaemon({ home: homeFromArgv(process.argv), port: portFromArgv(process.argv) })
} catch (err) {
  // One line instead of a bare unhandled rejection: the CLI's ensureDaemon
  // reads the nonzero exit as "daemon not up", and the message says why.
  process.stderr.write(`kclaw-server failed to start: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}

let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  try {
    await daemon.stop()
    process.exit(0)
  } catch (err) {
    // Bounded stop: a teardown step missed its deadline. Fail
    // loudly instead of exit 0 — a "successfully stopped" exit code would
    // lie about a daemon that is still running.
    process.stderr.write(`kclaw-server stop failed: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  }
}
// Last-resort net: a stray rejection (a late reply to a dead socket, a
// crashed promise nobody awaited) must not take the resident daemon down —
// Node's default on unhandledRejection is process exit. Log and live.
process.on("unhandledRejection", (err) => {
  process.stderr.write(`kclaw-server unhandled rejection: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
})
// A synchronous exception that escapes every handler is different: the
// process is in an undefined state, so log the stack and exit 1 — the
// JSONL store and the daemon slot make the restart lossless, and the
// nonzero exit tells the CLI the daemon died instead of lingering.
process.on("uncaughtException", (err) => {
  process.stderr.write(`kclaw-server uncaught exception: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`)
  process.exit(1)
})
// Register the signal handlers BEFORE the ready line: a client may kill the
// daemon as soon as it reads readiness, and a SIGTERM landing after launch
// but before these lines are registered would take the default action
// (hard-kill, no clean stop, no daemon.json cleanup).
process.on("SIGTERM", () => void shutdown())
process.on("SIGINT", () => void shutdown())
// The owner watch is armed before the ready line for the same reason as the signal handlers.
if (ownerPid !== undefined) watchOwner(ownerPid)

process.stdout.write(`${JSON.stringify({ port: daemon.port })}\n`)
