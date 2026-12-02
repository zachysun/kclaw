/**
 * Tests the owner-bound lifetime of the kclaw-server bin entry: a daemon started with KCLAW_DAEMON_DIE_WITH_PID exits by itself once that process is gone.
 * Test runs spawn real daemons either directly or through the built CLI, and a test process killed mid-run used to leave those daemons behind.
 * Each package vitest config sets the variable to the test process pid, so every daemon a run starts follows that run however it ends.
 *
 * Precondition: server dist exists because the bin imports ../dist/index.js.
 */
import { describe, it, expect, beforeAll, afterEach } from "vitest"
import { spawn, execFileSync, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const SERVER_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const BIN = join(SERVER_ROOT, "bin", "kclaw-server.mjs")

/** How long a watching daemon may take to notice its owner is gone and stop. */
const EXIT_DEADLINE_MS = 8_000

/** Processes started by a test; afterEach kills whatever an assertion left behind. */
const spawned: ChildProcess[] = []
const homes: string[] = []
/** Stderr collected per spawned daemon, for assertion messages. */
const stderrOf = new Map<ChildProcess, string>()
/** Stdout collected per spawned daemon, for checking whether the readiness line was emitted. */
const stdoutOf = new Map<ChildProcess, string>()
/** Home directory allocated per spawned daemon, for checking side effects on disk. */
const homeOf = new Map<ChildProcess, string>()

beforeAll(() => {
  // The bin imports the built dist; a fresh clone has none, so build it once when it is missing.
  if (!existsSync(join(SERVER_ROOT, "dist", "index.js")) || !existsSync(join(SERVER_ROOT, "dist", "daemon.js"))) {
    execFileSync(join(SERVER_ROOT, "node_modules", ".bin", "tsc"), ["-p", join(SERVER_ROOT, "tsconfig.json")], { stdio: "pipe" })
  }
}, 120_000)

afterEach(() => {
  for (const child of spawned.splice(0)) {
    if (child.exitCode === null) child.kill("SIGKILL")
  }
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** An idle process that stands in for the owner the daemon is bound to. */
function spawnBystander(): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  spawned.push(child)
  return child
}

/**
 * Start the real bin on a fresh home directory.
 * Passing `ownerPid` as undefined removes the variable from the child environment so the control case does not inherit vitest's own binding.
 */
function spawnServer(ownerPid: number | undefined, rawValue?: string): ChildProcess {
  const home = mkdtempSync(join(tmpdir(), "kclaw-daemon-owner-"))
  homes.push(home)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // The client is constructed but never connects in these tests.
    KCLAW_LLM_BASE_URL: "http://127.0.0.1:1",
    KCLAW_LLM_API_KEY: "owner-key",
    KCLAW_LLM_MODEL: "owner-model",
  }
  delete env.KCLAW_DAEMON_DIE_WITH_PID
  if (rawValue !== undefined) env.KCLAW_DAEMON_DIE_WITH_PID = rawValue
  else if (ownerPid !== undefined) env.KCLAW_DAEMON_DIE_WITH_PID = String(ownerPid)
  const child = spawn(process.execPath, [BIN, "--home", home, "--port", "0"], { env, stdio: ["ignore", "pipe", "pipe"] })
  child.stdout!.setEncoding("utf8")
  child.stdout!.on("data", (chunk: string) => stdoutOf.set(child, (stdoutOf.get(child) ?? "") + chunk))
  child.stderr!.setEncoding("utf8")
  child.stderr!.on("data", (chunk: string) => stderrOf.set(child, (stderrOf.get(child) ?? "") + chunk))
  homeOf.set(child, home)
  spawned.push(child)
  return child
}

/** Resolve with the reported port once the bin prints its readiness line. */
function waitReady(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    const parseReady = (): number | undefined => {
      const line = (stdoutOf.get(child) ?? "").split("\n").find((candidate) => candidate.startsWith("{"))
      return line === undefined ? undefined : (JSON.parse(line) as { port: number }).port
    }
    const already = parseReady()
    if (already !== undefined) {
      resolve(already)
      return
    }
    const timer = setTimeout(() => reject(new Error(`daemon reported no readiness line; stderr: ${stderrOf.get(child) ?? ""}`)), 15_000)
    const onData = () => {
      const port = parseReady()
      if (port === undefined) return
      clearTimeout(timer)
      child.stdout!.off("data", onData)
      resolve(port)
    }
    child.stdout!.on("data", onData)
    child.once("exit", (code) => {
      clearTimeout(timer)
      child.stdout!.off("data", onData)
      reject(new Error(`daemon exited with code ${code} before readiness; stderr: ${stderrOf.get(child) ?? ""}`))
    })
  })
}

/** Resolve with the exit code, or null when the process is still alive after the deadline. */
function waitForExit(child: ChildProcess, deadlineMs: number): Promise<number | null> {
  if (child.exitCode !== null) return Promise.resolve(child.exitCode)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), deadlineMs)
    child.once("exit", (code) => {
      clearTimeout(timer)
      resolve(code)
    })
    child.once("error", reject)
  })
}

describe("bin/kclaw-server.mjs: KCLAW_DAEMON_DIE_WITH_PID", () => {
  it("a daemon exits by itself, cleanly, once the process it is bound to is gone", async () => {
    const bystander = spawnBystander()
    const daemon = spawnServer(bystander.pid)
    await waitReady(daemon)

    bystander.kill("SIGKILL")
    const code = await waitForExit(daemon, EXIT_DEADLINE_MS)

    expect(code).toBe(0)
  }, 30_000)

  it("an owner that is already gone before launch skips booting and exits cleanly", async () => {
    const bystander = spawnBystander()
    bystander.kill("SIGKILL")
    await waitForExit(bystander, 5_000)

    const daemon = spawnServer(bystander.pid)
    const code = await waitForExit(daemon, EXIT_DEADLINE_MS)

    expect(code).toBe(0)
    expect(stdoutOf.get(daemon) ?? "").toBe("")
    expect(existsSync(join(homeOf.get(daemon)!, "daemon.json"))).toBe(false)
  }, 30_000)

  it("without the variable the daemon ignores the death of an unrelated process", async () => {
    const bystander = spawnBystander()
    const daemon = spawnServer(undefined)
    await waitReady(daemon)

    bystander.kill("SIGKILL")
    // Well past several watch intervals: a watching daemon would have left by now.
    const early = await waitForExit(daemon, 3_000)

    expect(early).toBeNull()
    daemon.kill("SIGTERM")
    expect(await waitForExit(daemon, EXIT_DEADLINE_MS)).toBe(0)
  }, 30_000)

  it("a value that is not a positive integer fails the launch with one line", async () => {
    const daemon = spawnServer(undefined, "not-a-pid")

    expect(await waitForExit(daemon, EXIT_DEADLINE_MS)).toBe(1)
    expect(stderrOf.get(daemon)).toContain("KCLAW_DAEMON_DIE_WITH_PID")
  }, 30_000)
})
