/**
 * Scripted provider — the "scripted" format's client. Model responses come
 * from a local JS file instead of any HTTP endpoint: the eval daemon's
 * default entry points here so the eval pipeline can self-check end-to-end
 * without spending money.
 *
 * Contract (spec 2026-11-21-eval-framework-spec.md §6):
 * - The script file default-exports one function `(req, state) => LlmStreamEvent[]`:
 *   every model call hands it the FULL request plus a per-client state bag
 *   (a plain `{}` created with the client). The script is the sole author of
 *   what "call N" returns — hold the cursor in `state` to replay segments
 *   (the server-test scriptClient shape: consume one segment per call, last
 *   segment repeats), and split main conversation from background calls
 *   (autoname / compaction summaries / memory extraction share the same
 *   resolution chain) by looking at req.system.
 * - One client instance = one state bag: cursor state is scoped to the run
 *   that owns the client (the resolver builds a fresh client per llm() call
 *   for scripted entries), so every trial starts from segment 0.
 * - Load-time hard validation (file exists, default export is a function):
 *   daemon startup refuses to start on failure — a program-generated eval
 *   config must fail fast, never run half-assembled.
 */
import { existsSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { resolvePaths } from "../storage/paths.js"
import type { LlmClient, LlmRequest, LlmStreamEvent } from "./types.js"

/** Resolve the script path: absolute as-is, else relative to the kclaw home. */
export function resolveScriptPath(script: string, home?: string): string {
  return isAbsolute(script) ? script : join(resolvePaths(home).home, script)
}

/** Load the script module and assert the default-export shape. Throws with
 * the file path in the message — these are startup-fatal config errors. */
async function loadScript(script: string, home?: string): Promise<(req: LlmRequest, state: Record<string, unknown>) => LlmStreamEvent[]> {
  const path = resolveScriptPath(script, home)
  if (!existsSync(path)) {
    throw new Error(`scripted provider: script file not found: ${path}`)
  }
  // Node 的 ESM 缓存按完整 URL（含查询串）区分——同一路径的重复 import 会
  // 拿到同一份模块。脚本因此不做模块级状态：每实例的状态包由调用方传入，
  // 游标语义完全确定，不依赖缓存行为。
  const mod = (await import(path)) as { default?: unknown }
  if (typeof mod.default !== "function") {
    throw new Error(`scripted provider: ${path} must default-export a function (req, state) => LlmStreamEvent[]`)
  }
  return mod.default as (req: LlmRequest, state: Record<string, unknown>) => LlmStreamEvent[]
}

/** Startup validation for daemon boot: walk the scripted entries, fail fast. */
export async function validateScriptedEntry(script: string | undefined, home?: string): Promise<void> {
  if (script === undefined || script === "") {
    throw new Error("scripted provider entry needs a script path (providers.entries[].script)")
  }
  await loadScript(script, home)
}

/**
 * Build the scripted client. Fresh state bag per client (the cursor lives
 * here, not in the module), loaded lazily on the first stream call like
 * every other client the resolver builds.
 */
export function createScriptedClient(script: string, home?: string): LlmClient {
  let answer: ((req: LlmRequest, state: Record<string, unknown>) => LlmStreamEvent[]) | undefined
  const state: Record<string, unknown> = {}
  return {
    async *stream(req: LlmRequest): AsyncIterable<LlmStreamEvent> {
      if (answer === undefined) {
        answer = await loadScript(script, home)
      }
      // Run the script on the full request with the per-instance state bag —
      // the script decides by call (main vs background via system prefix)
      // and advances its cursor in state.
      yield* answer(req, state)
    },
  }
}
