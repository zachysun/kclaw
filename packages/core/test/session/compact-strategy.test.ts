import { describe, it, expect } from "vitest"
import { resolveCompactStrategy, validateCompactStrategyConfig, resolveSingleLines, SINGLE_DEFAULTS } from "../../src/session/waterlines.js"
import { makeBuiltinHooks, type BuiltinHookDeps } from "../../src/hooks/builtin.js"
import { resolveWaterlines } from "../../src/session/waterlines.js"
import { newMessage } from "../../src/protocol/messages.js"
import type { ActiveSummary } from "../../src/session/compaction.js"
import type { Compactor, CompactionOutcome } from "../../src/session/compactor.js"
import type { HookEntry } from "../../src/hooks/types.js"
import type { KclawConfig } from "../../src/storage/config.js"

/** 桩压缩器：记录 auto 调用、按脚本返回结果。 */
function fakeCompactor(script: CompactionOutcome[] = []): Compactor & { calls: unknown[][] } {
  const calls: unknown[][] = []
  return {
    calls,
    cancelled: () => false,
    hasInFlight: () => false,
    background: () => {},
    waitForSettled: async () => {},
    takeParked: () => null,
    abortInFlight: () => {},
    auto: async (...args: unknown[]) => {
      calls.push(args)
      return script[calls.length - 1] ?? { status: "declined" }
    },
  } as unknown as Compactor & { calls: unknown[][] }
}

/** 只带 single-precompact 用到的字段的最小 deps（其余字段该钩子不触）。 */
function depsFor(config: KclawConfig, compactor: Compactor & { calls: unknown[][] }, opts: { budget?: number; history?: ReturnType<typeof bigHistory> } = {}): BuiltinHookDeps {
  const budget = opts.budget ?? 1000
  return {
    config,
    compactor,
    sessionId: "ses_1",
    signal: new AbortController().signal,
    contextOverhead: () => 0,
    waterlines: resolveWaterlines(config, budget),
    sessions: { readMessages: () => opts.history ?? [], readEvents: () => [], meta: () => undefined } as unknown as BuiltinHookDeps["sessions"],
    compactionAfter: () => {},
    runLlm: { stream: async function* (): AsyncIterable<never> {} } as BuiltinHookDeps["runLlm"],
    model: "m",
  } as unknown as BuiltinHookDeps
}

/** 一条超阈值的 user 历史（ASCII 0.25/字符：16000 字符 ≈ 4000 token）。 */
function bigHistory(chars = 16_000): ReturnType<typeof newMessage>[] {
  const m = newMessage("ses_1", "user", [{ id: "b1", type: "text", text: "x".repeat(chars) }])
  return [m]
}

function entryOf(hooks: HookEntry[], name: string): HookEntry {
  const e = hooks.find((h) => h.meta.name === name)
  if (e === undefined) throw new Error(`builtin hook ${name} not found`)
  return e
}

describe("压缩实现档：解析与硬校验", () => {
  it("缺省 = waterline；显式值透传", () => {
    expect(resolveCompactStrategy({} as KclawConfig["sessions"])).toBe("waterline")
    expect(resolveCompactStrategy({ compactStrategy: "off" } as KclawConfig["sessions"])).toBe("off")
    expect(resolveCompactStrategy({ compactStrategy: "single" } as KclawConfig["sessions"])).toBe("single")
  })

  it("合法的 single 配置通过；非法策略值与越界/无序占比抛错", () => {
    expect(() => validateCompactStrategyConfig({ compactStrategy: "single", compactSingleThreshold: 0.8, compactSingleTarget: 0.33 } as KclawConfig["sessions"])).not.toThrow()
    // off / waterline 不校验两占比
    expect(() => validateCompactStrategyConfig({ compactStrategy: "off" } as KclawConfig["sessions"])).not.toThrow()
    expect(() => validateCompactStrategyConfig({} as KclawConfig["sessions"])).not.toThrow()
    // 策略值非法 → 启动即失败
    expect(() => validateCompactStrategyConfig({ compactStrategy: "yolo" } as unknown as KclawConfig["sessions"])).toThrow(/compactStrategy/)
    // single：占比越界、阈值不大于目标 → 抛错
    expect(() => validateCompactStrategyConfig({ compactStrategy: "single", compactSingleThreshold: 1.5 } as KclawConfig["sessions"])).toThrow(/compactSingle/)
    expect(() => validateCompactStrategyConfig({ compactStrategy: "single", compactSingleThreshold: 0.3, compactSingleTarget: 0.8 } as KclawConfig["sessions"])).toThrow(/threshold > target/)
    expect(() => validateCompactStrategyConfig({ compactStrategy: "single", compactSingleThreshold: 0.5, compactSingleTarget: 0.5 } as KclawConfig["sessions"])).toThrow(/threshold > target/)
  })

  it("resolveSingleLines：默认占比与自定义键都按预算换算", () => {
    const cfg = { sessions: {} } as unknown as KclawConfig
    expect(resolveSingleLines(cfg, 1000)).toEqual({ threshold: 1000 * SINGLE_DEFAULTS.threshold, targetRatio: SINGLE_DEFAULTS.target })
    const custom = { sessions: { compactSingleThreshold: 0.5, compactSingleTarget: 0.2 } } as unknown as KclawConfig
    expect(resolveSingleLines(custom, 2000)).toEqual({ threshold: 1000, targetRatio: 0.2 })
  })
})

describe("压缩实现档：内置钩子的策略门", () => {
  it("single-precompact：waterline 档不触发；single 未到线不触发；single 过线同步压缩并返回视图", async () => {
    const singleCfg = { sessions: { compactStrategy: "single", compactSingleThreshold: 0.5, compactSingleTarget: 0.2 } } as unknown as KclawConfig
    const applied: CompactionOutcome = { status: "applied", upto: "u1", top: "S" } as CompactionOutcome
    // 过线场景：4000 token ≥ 1000×0.5
    const over = fakeCompactor([applied])
    const hooks = makeBuiltinHooks(depsFor(singleCfg, over, { history: bigHistory() }))
    const view = await (entryOf(hooks, "single-precompact").handler as (ctx: Record<string, never>) => Promise<ActiveSummary | null | undefined>)({})
    expect(view).toEqual({ upto: "u1", top: "S" })
    expect(over.calls.length).toBe(1)
    // 未到线场景：短历史（100 token < 500）
    const under = fakeCompactor([applied])
    const hooksUnder = makeBuiltinHooks(depsFor(singleCfg, under, { history: bigHistory(400) }))
    expect(await (entryOf(hooksUnder, "single-precompact").handler as (ctx: Record<string, never>) => Promise<ActiveSummary | null | undefined>)({})).toBeNull()
    expect(under.calls.length).toBe(0)
    // waterline 档：钩子直接退出，压缩器零调用
    const waterlineCfg = { sessions: {} } as unknown as KclawConfig
    const wl = fakeCompactor([applied])
    const hooksWl = makeBuiltinHooks(depsFor(waterlineCfg, wl, { history: bigHistory() }))
    expect(await (entryOf(hooksWl, "single-precompact").handler as (ctx: Record<string, never>) => Promise<ActiveSummary | null | undefined>)({})).toBeNull()
    expect(wl.calls.length).toBe(0)
  })

  it("off 档：三个阈值线钩子与溢出急救都不触发；single 档：阈值线钩子不触发", async () => {
    const offCfg = { sessions: { compactStrategy: "off" } } as unknown as KclawConfig
    const over = fakeCompaptorOff()
    const hooks = makeBuiltinHooks(depsFor(offCfg, over.compactor, { history: bigHistory() }))
    expect(await (entryOf(hooks, "single-precompact").handler as (ctx: Record<string, never>) => Promise<unknown>)({})).toBeNull()
    expect(await (entryOf(hooks, "background-precompact").handler as (ctx: Record<string, never>) => Promise<unknown>)({})).toBeUndefined()
    expect(await (entryOf(hooks, "mid-run-panic").handler as (ctx: Record<string, never>) => Promise<unknown>)({})).toBeNull()
    expect(await (entryOf(hooks, "post-run-compaction").handler as (ctx: never) => Promise<unknown>)({ outcome: { stopReason: "end_turn", totalUsage: { inputTokens: 0, outputTokens: 0 } }, model: "m" } as never)).toBeUndefined()
    expect(await (entryOf(hooks, "overflow-emergency").handler as (ctx: { error: string }) => Promise<unknown>)({ error: "maximum context length exceeded" })).toBeNull()
    expect(over.compactor.calls.length).toBe(0)

    const singleCfg = { sessions: { compactStrategy: "single", compactSingleThreshold: 0.5, compactSingleTarget: 0.2 } } as unknown as KclawConfig
    const sng = fakeCompactor([])
    const sHooks = makeBuiltinHooks(depsFor(singleCfg, sng, { history: bigHistory() }))
    expect(await (entryOf(sHooks, "background-precompact").handler as (ctx: Record<string, never>) => Promise<unknown>)({})).toBeUndefined()
    expect(await (entryOf(sHooks, "mid-run-panic").handler as (ctx: Record<string, never>) => Promise<unknown>)({})).toBeNull()
    expect(await (entryOf(sHooks, "post-run-compaction").handler as (ctx: never) => Promise<unknown>)({ outcome: { stopReason: "end_turn", totalUsage: { inputTokens: 0, outputTokens: 0 } }, model: "m" } as never)).toBeUndefined()
    // 溢出急救在 single 档保留（触发判定失手的最后防线）——只验不抛、不在此断言其开火
    expect(sng.calls.length).toBe(0)
  })

  function fakeCompaptorOff(): { compactor: Compactor & { calls: unknown[][] } } {
    return { compactor: fakeCompactor([]) }
  }
})
