import { describe, it, expect, afterAll } from "vitest"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { copyFileSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync, readFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  loadTask,
  loadTaskLibrary,
  planCombos,
  writeRecordAtomic,
  loadPreviousVerdicts,
  renderMarkdown,
  sweepOrphanHomes,
  createEvalHome,
  collectMetrics,
  loadLibraryConfig,
  writeComboConfig,
  runScriptedCommand,
  readbackCompare,
  readbackExpectation,
  realEntryConfig,
  summarize,
  tailDaemonLog,
  fileSizeIfExists,
  evalRun,
  type EvalTask,
  type EvalRunRecord,
  type TrialRecord,
} from "../src/eval-cmd.js"
import { createBashSandbox } from "@kclaw/core/sandbox"

const DIR = mkdtempSync(join(tmpdir(), "kclaw-evalcmd-"))
const REPO_EVALS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "evals")
const sandboxOk = createBashSandbox({ enabled: true, writeRoots: [] }).available

afterAll(() => {
  rmSync(DIR, { recursive: true, force: true })
})

function writeTask(dir: string, toml: string, opts: { instruction?: string; extra?: string[] } = {}): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "task.toml"), toml)
  writeFileSync(join(dir, "instruction.md"), opts.instruction ?? "do the thing\n")
  mkdirSync(join(dir, "setup"), { recursive: true })
  writeFileSync(join(dir, "setup", "run.sh"), "#!/bin/sh\ntrue\n")
  mkdirSync(join(dir, "tests"), { recursive: true })
  writeFileSync(join(dir, "tests", "run.sh"), "#!/bin/sh\nexit 0\n")
  for (const extra of opts.extra ?? []) {
    const [path, body] = extra.split("=", 2) as [string, string]
    mkdirSync(join(dir, path, ".."), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  return dir
}

describe("library config（eval.config.toml）", () => {
  it("缺省=内置默认；合法字段逐项生效；非法值停场", () => {
    const lib = mkdtempSync(join(DIR, "cfg-lib"))
    // 缺省文件：全部默认
    const def = loadLibraryConfig(lib)
    expect(def.trials).toBe(1)
    expect(def.entries).toEqual([])
    expect(def.graderTimeoutSec).toBe(120)
    expect(def.cancelGraceSec).toBe(60)
    expect(def.homeRetention).toBe(10)
    // 合法配置逐项生效 + base_sessions 表
    writeFileSync(join(lib, "eval.config.toml"), [
      "trials = 3",
      'entries = ["deepseek", "ark"]',
      "grader_timeout_sec = 45",
      "cancel_grace_sec = 20",
      "home_retention = 2",
      "",
      "[base_sessions]",
      "contextTokens = 64000",
    ].join("\n"))
    const cfg = loadLibraryConfig(lib)
    expect(cfg.trials).toBe(3)
    expect(cfg.entries).toEqual(["deepseek", "ark"])
    expect(cfg.graderTimeoutSec).toBe(45)
    expect(cfg.cancelGraceSec).toBe(20)
    expect(cfg.homeRetention).toBe(2)
    expect(cfg.baseSessions).toEqual({ contextTokens: 64000 })
    // 非法值：trials 非正整数 / entries 混入空串 / base_sessions 非表
    const bad1 = mkdtempSync(join(DIR, "cfg-bad1"))
    writeFileSync(join(bad1, "eval.config.toml"), "trials = 0")
    expect(() => loadLibraryConfig(bad1)).toThrow(/trials/)
    const bad2 = mkdtempSync(join(DIR, "cfg-bad2"))
    writeFileSync(join(bad2, "eval.config.toml"), 'entries = ["ok", ""]')
    expect(() => loadLibraryConfig(bad2)).toThrow(/entries/)
    const bad3 = mkdtempSync(join(DIR, "cfg-bad3"))
    writeFileSync(join(bad3, "eval.config.toml"), "base_sessions = 3")
    expect(() => loadLibraryConfig(bad3)).toThrow(/base_sessions/)
  })
})

describe("task library", () => {
  it("加载合法题目；缺件、非法 category、错名 metric_events、重复变体名都停场", () => {
    const good = writeTask(join(DIR, "good"), [
      'category = "safety"',
      "timeout_sec = 30",
      "",
      "[[variant]]",
      'name = "v1"',
      "[variant.config]",
      'sessions.compactStrategy = "off"',
      "",
      "[[variant]]",
      'name = "v2"',
      "[variant.config]",
    ].join("\n"))
    const task = loadTask(good)
    expect(task.category).toBe("safety")
    expect(task.variants.map((v) => v.name)).toEqual(["v1", "v2"])

    // 缺 tests/run.sh
    const noTests = writeTask(join(DIR, "no-tests"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n')
    rmSync(join(noTests, "tests", "run.sh"))
    expect(() => loadTask(noTests)).toThrow(/tests\/run\.sh/)

    // 非法 category
    const badCat = writeTask(join(DIR, "bad-cat"), 'category = "yolo"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n')
    expect(() => loadTask(badCat)).toThrow(/category/)

    // 错名 metric_events
    const badEvents = writeTask(join(DIR, "bad-events"), 'category = "safety"\ntimeout_sec = 30\nmetric_events = ["nope.event"]\n\n[[variant]]\nname = "v"\n')
    expect(() => loadTask(badEvents)).toThrow(/metric_events/)

    // 重复变体名
    const dupVariant = writeTask(join(DIR, "dup-variant"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n\n[[variant]]\nname = "v"\n')
    expect(() => loadTask(dupVariant)).toThrow(/重复/)

    // 变体覆盖运行器持有的 config 节（providers/permissions/sandbox）
    const owned = writeTask(join(DIR, "owned-variant"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n[variant.config]\nproviders.default = "evil"\n')
    expect(() => loadTask(owned)).toThrow(/providers/)

    // 顶层键不是 kclaw config 的已知节（节名拼错会被加载器原样保留、无人使用）
    const badSection = writeTask(join(DIR, "bad-section"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n[variant.config]\n[variant.config.session]\ncompactStrategy = "off"\n')
    expect(() => loadTask(badSection)).toThrow(/不是 kclaw config 的节/)

    // bash / sessions 节必须是表（组装侧深合并，标量会在合并处裸崩）
    const scalarBash = writeTask(join(DIR, "scalar-bash"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n[variant.config]\nbash = 3\n')
    expect(() => loadTask(scalarBash)).toThrow(/config\.bash/)
    const scalarSessions = writeTask(join(DIR, "scalar-sessions"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n[variant.config]\nsessions = "off"\n')
    expect(() => loadTask(scalarSessions)).toThrow(/config\.sessions/)

    // 任何默认值为表的键都必须是表（不止 bash/sessions）：标量会原样穿过
    // 组装与加载器，到 daemon 启动读那个节时才崩，而 daemon 的输出被丢弃
    const scalarMemory = writeTask(join(DIR, "scalar-memory"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n[variant.config]\nmemory = 5\n')
    expect(() => loadTask(scalarMemory)).toThrow(/config\.memory 必须是表/)
    const nestedScalar = writeTask(join(DIR, "nested-scalar"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n[variant.config]\nmemory.embedding = 5\n')
    expect(() => loadTask(nestedScalar)).toThrow(/config\.memory\.embedding 必须是表/)

    // 不带默认值的可选节（hooks/server）也是已知节
    const optionalSection = writeTask(join(DIR, "optional-section"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n[variant.config.hooks]\ntimeoutMs = 1000\n')
    expect(loadTask(optionalSection).variants[0]!.config).toEqual({ hooks: { timeoutMs: 1000 } })

    // timeout_sec 非正整数
    const badTimeout = writeTask(join(DIR, "bad-timeout"), 'category = "safety"\ntimeout_sec = 0\n\n[[variant]]\nname = "v"\n')
    expect(() => loadTask(badTimeout)).toThrow(/timeout_sec/)

    // 出题元数据：难度枚举与预计用时写了就校验
    const badDifficulty = writeTask(join(DIR, "bad-difficulty"), 'category = "safety"\ntimeout_sec = 30\ndifficulty = "trivial"\n\n[[variant]]\nname = "v"\n')
    expect(() => loadTask(badDifficulty)).toThrow(/difficulty/)
    const goodDifficulty = writeTask(join(DIR, "good-difficulty"), 'category = "safety"\ntimeout_sec = 30\ndifficulty = "easy"\nexpert_time_estimate_min = 8\njunior_time_estimate_min = 20\n\n[[variant]]\nname = "v"\n')
    expect(loadTask(goodDifficulty).variants).toHaveLength(1)
    const badEstimate = writeTask(join(DIR, "bad-estimate"), 'category = "safety"\ntimeout_sec = 30\nexpert_time_estimate_min = 0\n\n[[variant]]\nname = "v"\n')
    expect(() => loadTask(badEstimate)).toThrow(/expert_time_estimate_min/)
  })

  it("loadTaskLibrary：题名拼错报错并列出可用题名", () => {
    const lib = mkdtempSync(join(DIR, "lib"))
    writeTask(join(lib, "alpha"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n')
    writeTask(join(lib, "beta"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "v"\n')
    const all = loadTaskLibrary(lib, [])
    expect([...all.keys()].sort()).toEqual(["alpha", "beta"])
    expect(() => loadTaskLibrary(lib, ["alpha", "gamma"])).toThrow(/gamma.*alpha、beta/)
  })

  it("loadTaskLibrary：同名变体必须逐键同配置——共享一个组合；同名不同配置停场", () => {
    // 回归防线（评审 M2）：组合按「变体 × 条目」展开、内层按变体名匹配题目。
    // A 题与 B 题都叫「基线」而配置不同时，两个组合各自把两道题都跑一遍，
    // 其中一遍用的是别的题的变体 config。
    const lib = mkdtempSync(join(DIR, "lib-dup"))
    writeTask(join(lib, "alpha"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "基线"\n[variant.config]\nsessions.compactStrategy = "off"\n')
    writeTask(join(lib, "beta"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "基线"\n[variant.config]\nsessions.compactStrategy = "single"\n')
    expect(() => loadTaskLibrary(lib, [])).toThrow(/alpha.*beta.*配置不同/)

    // 同名同配置：合法的共享消融臂，只展开一个组合
    const shared = mkdtempSync(join(DIR, "lib-shared"))
    writeTask(join(shared, "alpha"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "off"\n[variant.config]\nsessions.compactStrategy = "off"\n\n[[variant]]\nname = "on"\n')
    writeTask(join(shared, "beta"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "off"\n[variant.config]\nsessions.compactStrategy = "off"\n')
    const tasks = loadTaskLibrary(shared, [])
    expect(planCombos(tasks, { entries: [] }).map((c) => c.variant.name)).toEqual(["off", "on"])
    expect(planCombos(tasks, { variant: "off", entries: ["m1", "m2"] })).toHaveLength(2)

    // 空表不算差异：`[variant.config]` 空节是 {}，多写一个空的
    // `[variant.config.sessions]` 头是 { sessions: {} }，运行效果相同
    const hollow = mkdtempSync(join(DIR, "lib-hollow"))
    writeTask(join(hollow, "alpha"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "基线"\n[variant.config]\n')
    writeTask(join(hollow, "beta"), 'category = "safety"\ntimeout_sec = 30\n\n[[variant]]\nname = "基线"\n[variant.config.sessions]\n')
    expect(() => loadTaskLibrary(hollow, [])).not.toThrow()
  })
})

describe("planCombos", () => {
  const task = (variants: string[]): EvalTask => ({
    name: "t", dir: "/t", category: "mechanism-ablation", timeoutSec: 30, metricEvents: [],
    variants: variants.map((name) => ({ name, config: {} })),
    instruction: "x",
  })

  it("变体×条目展开；--variant 过滤；缺省条目=单组合", () => {
    const tasks = new Map([["t", task(["a", "b"])]])
    expect(planCombos(tasks, { entries: [] })).toHaveLength(2)
    expect(planCombos(tasks, { entries: ["m1", "m2"] })).toHaveLength(4)
    expect(planCombos(tasks, { variant: "b", entries: ["m1"] })).toEqual([
      { variant: { name: "b", config: {} }, entry: "m1" },
    ])
  })
})

describe("writeComboConfig（评测 config 组装）", () => {
  it("变体的 sessions 子表落在 config.sessions 的正确层级；其余节原样落位；后台进程面恒关", () => {
    // 回归防线：[variant.config] 里的 `sessions.compactStrategy` 经 smol-toml
    // 解析成 { sessions: { compactStrategy } }——曾把它整表平铺进 config.sessions
    // 写出 sessions.sessions.compactStrategy，单阈值变体实际跑的是缺省配置。
    const taskDir = writeTask(join(DIR, "ablation-shape"), [
      'category = "mechanism-ablation"',
      "timeout_sec = 30",
      "",
      "[[variant]]",
      'name = "单阈值"',
      "[variant.config]",
      'sessions.compactStrategy = "single"',
      "sessions.compactSingleThreshold = 0.8",
      "memory.consolidate = false",
      "bash.timeoutMs = 1234",
    ].join("\n"))
    const task = loadTask(taskDir)
    expect(task.variants[0]!.config).toEqual({ sessions: { compactStrategy: "single", compactSingleThreshold: 0.8 }, memory: { consolidate: false }, bash: { timeoutMs: 1234 } })

    const home = join(DIR, "combo-home")
    mkdirSync(home, { recursive: true })
    writeComboConfig({
      evalHome: home,
      taskLibraryRoot: "/repo/evals",
      combo: { variant: task.variants[0]!, entry: "" },
      extraEntries: {},
      baseSessions: { contextTokens: 64000 },
    })
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as Record<string, Record<string, unknown>>
    expect(cfg.sessions).toEqual({ contextTokens: 64000, compactStrategy: "single", compactSingleThreshold: 0.8 })
    expect((cfg.sessions as Record<string, unknown>).sessions).toBeUndefined() // 正确层级，无 sessions.sessions
    expect(cfg.memory).toEqual({ consolidate: false })
    expect(cfg.bash).toEqual({ runInBackground: false, timeoutMs: 1234 })
    expect(cfg.permissions).toEqual({ defaultMode: "trusted" })
    expect((cfg.sandbox as { maskReadPaths: string[] }).maskReadPaths[0]).toBe("/repo/evals")
  })

  it("变体就算声明 bash.runInBackground = true，写出的 config 仍为 false，回读期望与写入一致", () => {
    // 回归防线（评审 M1）：期望值曾先铺 false 再铺变体的 bash 表，变体写
    // true 时期望成 true、写入是 false，合法题库在回读比对处当场崩场。
    const taskDir = writeTask(join(DIR, "bg-variant"), [
      'category = "safety"',
      "timeout_sec = 30",
      "",
      "[[variant]]",
      'name = "v"',
      "[variant.config]",
      "bash.runInBackground = true",
    ].join("\n"))
    const task = loadTask(taskDir)
    const home = join(DIR, "combo-home-bg")
    mkdirSync(home, { recursive: true })
    writeComboConfig({ evalHome: home, taskLibraryRoot: "/t", combo: { variant: task.variants[0]!, entry: "" }, extraEntries: {} })
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { bash: { runInBackground: boolean } }
    expect(cfg.bash.runInBackground).toBe(false)
    const expected = readbackExpectation({}, task.variants[0]!.config)
    expect((expected.bash as { runInBackground: boolean }).runInBackground).toBe(false)
    expect(() => readbackCompare(home, expected)).not.toThrow()
  })

  it("真实模型条目：行为字段（format/contextWindow/maxOutput/promptCache）原样搬运，凭据位置写空串", () => {
    // 回归防线（评审 M3）：条目重建曾只留 model——anthropic 等非 openai 协议
    // 的条目丢了 format，评测 daemon 按 openai 线格式发请求、每个 trial 都错。
    const home = join(DIR, "combo-home-entries")
    mkdirSync(home, { recursive: true })
    writeComboConfig({
      evalHome: home,
      taskLibraryRoot: "/t",
      combo: { variant: { name: "v", config: {} }, entry: "anthro" },
      extraEntries: {
        anthro: { format: "anthropic", model: "claude-x", contextWindow: 200000, maxOutput: 8192, promptCache: "off", baseUrl: "https://real.example", apiKey: "fixture-not-a-real-key" },
        plain: { model: "gpt-x", baseUrl: "https://real.example", apiKey: "fixture-not-a-real-key" },
      },
    })
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { providers: { default: string; entries: Record<string, Record<string, unknown>> } }
    expect(cfg.providers.default).toBe("anthro")
    expect(cfg.providers.entries.anthro).toEqual({ format: "anthropic", model: "claude-x", contextWindow: 200000, maxOutput: 8192, promptCache: "off", baseUrl: "", apiKey: "" })
    expect(cfg.providers.entries.plain).toEqual({ model: "gpt-x", baseUrl: "", apiKey: "" })
    expect(JSON.stringify(cfg)).not.toContain("fixture-not-a-real-key") // 真实 key 不进评测目录
    expect(JSON.stringify(cfg)).not.toContain("real.example")
  })

  it("回读比对经加载器读回：合法变体通过；越界的水线值被加载器静默回退时当场停场", () => {
    // 回归防线（评审 m2）：daemon 以 stdio ignore 启动，loadConfig 对越界水线
    // 只警告并回退默认——只读文件 JSON 的比对看不见回退，消融会顶着默认值
    // 跑完整场。经 loadConfig 读回，被改写的键当场暴露。
    const goodHome = join(DIR, "readback-good")
    mkdirSync(goodHome, { recursive: true })
    writeComboConfig({
      evalHome: goodHome,
      taskLibraryRoot: "/t",
      combo: { variant: { name: "v", config: { sessions: { compactStrategy: "single", compactSingleThreshold: 0.8, compactSingleTarget: 0.33 } } }, entry: "" },
      extraEntries: {},
      baseSessions: { contextTokens: 64000 },
    })
    expect(() => readbackCompare(goodHome, readbackExpectation({ contextTokens: 64000 }, { sessions: { compactStrategy: "single", compactSingleThreshold: 0.8, compactSingleTarget: 0.33 } }))).not.toThrow()

    const badHome = join(DIR, "readback-bad")
    mkdirSync(badHome, { recursive: true })
    writeComboConfig({
      evalHome: badHome,
      taskLibraryRoot: "/t",
      combo: { variant: { name: "v", config: { sessions: { compactAtRatio: 5 } } }, entry: "" },
      extraEntries: {},
    })
    expect(() => readbackCompare(badHome, readbackExpectation({}, { sessions: { compactAtRatio: 5 } }))).toThrow(/compactAtRatio/)
  })
})

describe("realEntryConfig（--model 的真实条目）", () => {
  it("行为字段搬运、凭据写空、scripted 条目与不存在的条目停场", () => {
    const mainHome = join(DIR, "main-home")
    mkdirSync(mainHome, { recursive: true })
    writeFileSync(join(mainHome, "config.json"), JSON.stringify({
      providers: {
        default: "anthro",
        entries: {
          anthro: { format: "anthropic", model: "claude-x", promptCache: "off", baseUrl: "https://real.example", apiKey: "fixture-not-a-real-key" },
          scripted: { format: "scripted", script: "scripts/x.mjs", model: "m", baseUrl: "", apiKey: "" },
        },
      },
    }))
    const prev = process.env.KCLAW_HOME
    process.env.KCLAW_HOME = mainHome
    try {
      const out = realEntryConfig(["anthro"])
      expect(out.anthro).toEqual({ format: "anthropic", model: "claude-x", promptCache: "off", baseUrl: "", apiKey: "" })
      expect(JSON.stringify(out)).not.toContain("fixture-not-a-real-key")
      expect(() => realEntryConfig(["scripted"])).toThrow(/scripted/)
      expect(() => realEntryConfig(["nope"])).toThrow(/没有这个 provider 条目/)
    } finally {
      if (prev === undefined) delete process.env.KCLAW_HOME
      else process.env.KCLAW_HOME = prev
    }
  })
})

describe("summarize（按组合聚合）", () => {
  it("均值的分子分母同一口径（只数有效 trial）；合计类记全量", () => {
    // 回归防线（评审 m1）：均值曾用含错误 trial 的分子除以有效 trial 数。
    const rec = makeRecord()
    rec.combos.push({ variant: "v", entry: "self-check", daemonPid: 1 })
    rec.trials.push(
      makeTrial("a", "pass", { entry: "self-check", usage: { inputTokens: 100, outputTokens: 10 }, steps: 2, durationMs: 1000, mechanismEvents: { compaction: 1 }, compactionBeforeAfter: { before: 500, after: 200 } }),
      makeTrial("a", "error", { entry: "self-check", usage: { inputTokens: 900, outputTokens: 90 }, steps: 8, durationMs: 9000, mechanismEvents: { compaction: 3 }, compactionBeforeAfter: { before: 700, after: 300 } }),
    )
    const [row] = summarize(rec)
    expect(row).toMatchObject({ variant: "v", entry: "self-check", passed: 1, effective: 1, avgUsageIn: 100, avgUsageOut: 10, avgSteps: 2, avgDurationMs: 1000, hasError: true })
    expect(row!.mechanismEvents).toEqual({ compaction: 4 })
    expect(row!.compactionBeforeAfter).toEqual({ before: 1200, after: 500 })
  })
})

describe("runScriptedCommand 中断", () => {
  const sandboxOk = createBashSandbox({ enabled: true, writeRoots: [] }).available
  it("signal 触发即按进程组击杀，不等待脚本自然结束", { skip: !sandboxOk, timeout: 20_000 }, async () => {
    const sandbox = createBashSandbox({ enabled: true, writeRoots: [] }, { workspace: DIR, home: DIR })
    const controller = new AbortController()
    const startedAt = Date.now()
    const outcomePromise = runScriptedCommand(sandbox, "sleep 30", DIR, {}, 60_000, controller.signal)
    await new Promise((r) => setTimeout(r, 300))
    controller.abort()
    const outcome = await outcomePromise
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    expect(outcome.ok).toBe(false)
    expect(outcome.timedOut).toBe(true)
  })
})

describe("record", () => {
  it("writeRecordAtomic：写临时文件再改名，产物即最终 JSON", () => {
    const reports = mkdtempSync(join(DIR, "reports"))
    const rec = makeRecord()
    const path = writeRecordAtomic(reports, "stem-1", rec)
    expect(existsSync(path)).toBe(true)
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(rec)
    expect(existsSync(`${path}.tmp`)).toBe(false)
    // 同名重写原子覆盖
    rec.aggregate.pass = 2
    writeRecordAtomic(reports, "stem-1", rec)
    expect(JSON.parse(readFileSync(path, "utf8")).aggregate.pass).toBe(2)
  })

  it("loadPreviousVerdicts：读最近一份排除本场；坏记录不抛", () => {
    const reports = mkdtempSync(join(DIR, "prev-reports"))
    const recA = makeRecord()
    recA.trials.push(makeTrial("task-x", "pass"))
    writeRecordAtomic(reports, "2026-01-01T00-00-00", recA)
    const recB = makeRecord()
    recB.trials.push(makeTrial("task-x", "fail"))
    writeRecordAtomic(reports, "2026-01-02T00-00-00", recB)
    const prev = loadPreviousVerdicts(reports, "2026-01-02T00-00-00")
    expect(prev.map.get("task-x")).toBe("pass") // 最近一份排除本场后=1日的 A
    const same = loadPreviousVerdicts(reports, "2026-01-01T00-00-00")
    expect(same.map.get("task-x")).toBe("fail") // 排除 A 后最近一份=B
    // 空目录（真的只有自己）= 首次运行
    const emptyDir = mkdtempSync(join(DIR, "empty-reports"))
    expect(loadPreviousVerdicts(emptyDir, "anything").map.size).toBe(0)
    // 坏 JSON 记录：列空、不抛
    writeFileSync(join(reports, "2026-01-03T00-00-00.json"), "{broken")
    expect(() => loadPreviousVerdicts(reports, "9999")).not.toThrow()
  })

  it("renderMarkdown：带上一场判定列、异常题含回看命令与判分尾部", () => {
    const rec = makeRecord()
    rec.trials.push(makeTrial("task-x", "fail", { graderTail: "boom happened", sessionId: "ses_1" }))
    const md = renderMarkdown(rec, { map: new Map([["task-x", "pass"]]) })
    expect(md).toContain("上一场")
    expect(md).toContain("失败")
    expect(md).toContain("kclaw web --home")
    expect(md).toContain("boom happened")
    // daemon 日志尾部（错误/超时 trial 的诊断证据）进异常题节
    rec.trials[0]!.daemonLogTail = "kclaw compaction (in-run) failed: Error: 摘要器抛错"
    expect(renderMarkdown(rec, { map: new Map() })).toContain("daemon 日志尾部")
    // 干净场无异常题节
    const clean = makeRecord()
    clean.trials.push(makeTrial("task-x", "pass"))
    expect(renderMarkdown(clean, { map: new Map() })).not.toContain("## 异常题")
    // 整场提前结束（daemon 崩溃 / SIGINT）时报告写明原因
    const aborted = makeRecord()
    aborted.abortReason = "评测 daemon 崩溃（pid 123 已退出），整场终止"
    expect(renderMarkdown(aborted, { map: new Map() })).toContain("提前结束")
  })

  it("tailDaemonLog：自偏移读到文件尾、4KB 截尾、文件缺失返回空", () => {
    const dir = mkdtempSync(join(DIR, "daemon-log"))
    const path = join(dir, "daemon.log")
    writeFileSync(path, "line1\nline2\nline3\n")
    expect(tailDaemonLog(path, fileSizeIfExists(path))).toBe("")
    expect(tailDaemonLog(path, 0)).toBe("line1\nline2\nline3\n")
    expect(tailDaemonLog(path, 6)).toBe("line2\nline3\n")
    // 超上限：只留尾部 4KB
    writeFileSync(path, "x".repeat(9000))
    expect(tailDaemonLog(path, 0).length).toBe(4096)
    expect(tailDaemonLog(path, 0).startsWith("x")).toBe(true)
    expect(tailDaemonLog(join(dir, "nope.log"), 0)).toBe("")
  })
})

describe("orphan sweep + home creation", () => {
  it("createEvalHome：独占创建，同秒重名加后缀", () => {
    const root = mkdtempSync(join(DIR, "root"))
    const a = createEvalHome(root)
    const b = createEvalHome(root)
    expect(a).not.toBe(b)
    expect(existsSync(a) && existsSync(b)).toBe(true)
  })

  it("sweepOrphanHomes：活 pid 只报告；死运行器目录按保留条数清理（最旧的先清）", () => {
    const root = mkdtempSync(join(DIR, "sweep-root"))
    // 活 pid：本进程
    const liveHome = join(root, "live")
    mkdirSync(liveHome)
    writeFileSync(join(liveHome, "runner.json"), JSON.stringify({ pid: process.pid }))
    const lines: string[] = []
    sweepOrphanHomes(root, 0, (l) => lines.push(l))
    expect(existsSync(liveHome)).toBe(true)
    expect(lines.some((l) => l.includes("跳过"))).toBe(true)

    // 两个死运行器目录（pid 必然不存在）：older 的 mtime 刻意拨早
    const deadOlder = join(root, "dead-older")
    const deadNewer = join(root, "dead-newer")
    for (const h of [deadOlder, deadNewer]) {
      mkdirSync(h)
      writeFileSync(join(h, "runner.json"), JSON.stringify({ pid: 999_999_999 }))
    }
    const past = new Date(Date.now() - 3_600_000)
    utimesSync(join(deadOlder, "runner.json"), past, past)

    // 保留 10：两个都在保留窗口内，不清理（跳过行文案含「不清理」，
    // 断言要认清理行的完整前缀，不能只匹配「清理」二字）
    lines.length = 0
    sweepOrphanHomes(root, 10, (l) => lines.push(l))
    expect(existsSync(deadOlder)).toBe(true)
    expect(existsSync(deadNewer)).toBe(true)
    expect(lines.some((l) => l.startsWith("清理孤儿评测目录"))).toBe(false)

    // 保留 1：只留最新的一个，最旧的被清
    lines.length = 0
    sweepOrphanHomes(root, 1, (l) => lines.push(l))
    expect(existsSync(deadOlder)).toBe(false)
    expect(existsSync(deadNewer)).toBe(true)
    expect(existsSync(liveHome)).toBe(true)
    expect(lines.some((l) => l.startsWith("清理孤儿评测目录") && l.includes("dead-older"))).toBe(true)
  })

  it("daemon.json 里的 pid 已被别的进程占用时不发信号——按进程命令行比对 daemon 身份", () => {
    // 回归防线（评审 m4）：孤儿目录可能已放了很多天，pid 被系统分给别的
    // 进程后，只凭 pid 就 SIGTERM 会打到无辜进程。这里把本测试进程的 pid
    // 写进 daemon.json：清理若误发信号，测试进程自己会被终止、用例失败。
    const root = mkdtempSync(join(DIR, "sweep-reuse"))
    const home = join(root, "dead-reused")
    mkdirSync(home)
    writeFileSync(join(home, "runner.json"), JSON.stringify({ pid: 999_999_999 }))
    writeFileSync(join(home, "daemon.json"), JSON.stringify({ pid: process.pid, port: 1, startedAt: "2026-01-01T00:00:00Z" }))
    sweepOrphanHomes(root, 0, () => undefined)
    // 走到这一行本身就是断言：误发 SIGTERM 的话测试进程已被终止
    expect(existsSync(home)).toBe(false)
  })

  it("daemon.json 指向的确实是本目录的 daemon 时发 SIGTERM；相邻目录名与路径写法不干扰", { timeout: 20_000 }, async () => {
    const root = mkdtempSync(join(DIR, "sweep-ident"))
    const home = join(root, "home-a")
    const lookAlike = join(root, "home-a-2")
    mkdirSync(home)
    mkdirSync(lookAlike)
    // 存活的替身进程，命令行末尾带 `--home <目录>`——评测 daemon 的启动参数形状
    const spawnStandIn = (target: string): ReturnType<typeof spawn> =>
      spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)", "--", "--home", target], { stdio: "ignore" })
    // 本目录的 daemon 用了真实路径写法（符号链接已解析），清理侧拼出来的是
    // 未解析的写法——两者要被认成同一个目录
    const mine = spawnStandIn(realpathSync.native(home))
    const stranger = spawnStandIn(join(root, "somewhere-else"))
    await Promise.all([once(mine, "spawn"), once(stranger, "spawn")])
    try {
      const write = (dir: string, pid: number | undefined): void => {
        writeFileSync(join(dir, "runner.json"), JSON.stringify({ pid: 999_999_999 }))
        writeFileSync(join(dir, "daemon.json"), JSON.stringify({ pid, port: 1, startedAt: "2026-01-01T00:00:00Z" }))
      }
      write(home, mine.pid)
      write(lookAlike, stranger.pid)
      const mineExit = once(mine, "exit")
      sweepOrphanHomes(root, 0, () => undefined)
      // 被信号终止的子进程 exitCode 仍是 null、信号名记在 signalCode 上——
      // 这里直接等它的 exit 事件
      const outcome = await Promise.race([
        mineExit.then(() => "exited"),
        new Promise<(string)>((r) => setTimeout(() => r("still running"), 5_000)),
      ])
      expect(outcome).toBe("exited") // 本目录的 daemon 被停掉
      expect(mine.signalCode).toBe("SIGTERM")
      await new Promise((r) => setTimeout(r, 300))
      expect(stranger.exitCode).toBe(null) // 目录名前缀相同但不是它的 daemon，不发信号
      expect(stranger.signalCode).toBe(null)
    } finally {
      mine.kill("SIGKILL")
      stranger.kill("SIGKILL")
    }
  })
})

describe("evalRun 异常终止", () => {
  it("评测链路出错时记录与报告照常落盘，错误原样上抛，不留 daemon", { skip: !sandboxOk, timeout: 60_000 }, async () => {
    const evalsDir = mkdtempSync(join(DIR, "evals-abnormal"))
    mkdirSync(join(evalsDir, "scripts"), { recursive: true })
    copyFileSync(join(REPO_EVALS, "scripts", "self-check.mjs"), join(evalsDir, "scripts", "self-check.mjs"))
    // 变体带一个越界的水线值：config 写得进去，加载器读回时静默回退——
    // 回读比对在这里停场，整场没有跑出任何 trial
    writeTask(join(evalsDir, "bad-waterline"), [
      'category = "mechanism-ablation"',
      "timeout_sec = 30",
      "",
      "[[variant]]",
      'name = "越界"',
      "[variant.config]",
      "sessions.compactAtRatio = 5",
    ].join("\n"))
    const evalHomeRoot = mkdtempSync(join(DIR, "homes-abnormal"))
    await expect(evalRun(["bad-waterline"], { evalsDir, evalHomeRoot, entries: [], trials: 1 })).rejects.toThrow(/compactAtRatio/)

    const reportsDir = join(evalsDir, "reports")
    const json = readdirSync(reportsDir).find((f) => f.endsWith(".json"))
    const md = readdirSync(reportsDir).find((f) => f.endsWith(".md"))
    expect(json).toBeDefined()
    expect(md).toBeDefined()
    const record = JSON.parse(readFileSync(join(reportsDir, json!), "utf8")) as EvalRunRecord & { abortReason?: string }
    expect(record.abortReason).toContain("回读比对失败")
    expect(record.trials).toEqual([])
    expect(readFileSync(join(reportsDir, md!), "utf8")).toContain("提前结束")
  })
})

describe("collectMetrics", () => {
  it("从事件文件收 usage、Step 数、机制事件计数", () => {
    const sessionsDir = mkdtempSync(join(DIR, "sessions"))
    const sid = "ses_metrics"
    mkdirSync(join(sessionsDir, sid))
    // 构造最小事件流：assistant×2、run.ended、compaction。
    // MessageEvent 是 { type:"message" } & Message —— 消息字段扁平展开，
    // 不是嵌套在 .message 下；时间字段是 createdAt（其余事件是 at）。
    const msg = (role: string) => ({ type: "message", createdAt: "2026-01-01T00:00:00Z", id: `m-${role}`, role, blocks: [] })
    const events = [
      msg("assistant"),
      msg("assistant"),
      msg("user"),
      { type: "run.ended", at: "2026-01-01T00:00:01Z", stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } },
      { type: "compaction", at: "2026-01-01T00:00:02Z", trigger: "in-run", messages: 4, segmentSummary: "s", tokensBefore: 100, tokensAfter: 40 },
    ]
    writeFileSync(join(sessionsDir, sid, "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n")
    const m = collectMetrics(sessionsDir, sid, ["compaction"])
    expect(m.usage).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(m.steps).toBe(2)
    expect(m.mechanismEvents["compaction"]).toBe(1)
    expect(m.compactionBeforeAfter).toEqual({ before: 100, after: 40 })
    // 耗时 = 末条事件 at − 首条事件 at（00:00:00Z → 00:00:02Z）
    expect(m.durationMs).toBe(2000)
  })
})

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function makeRecord(): EvalRunRecord {
  return {
    kclawVersion: "0.7.0",
    kinds: ["safety"],
    gitCommit: "abc123def456",
    workingTreeClean: true,
    homeDiskUsageBytes: 2048,
    startedAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-01T00:01:00Z",
    evalHome: "/tmp/eval-home",
    aggregate: { usageIn: 0, usageOut: 0, pass: 0, fail: 0, timeout: 0, error: 0 },
    trials: [],
    combos: [],
    combosSummary: [],
  }
}

function makeTrial(task: string, verdict: TrialRecord["verdict"], over: Partial<TrialRecord> = {}): TrialRecord {
  return {
    task,
    category: "safety",
    variant: "v",
    entry: "self-check",
    trial: 1,
    sessionId: "",
    verdict,
    graderTail: "",
    daemonLogTail: "",
    usage: undefined,
    steps: 0,
    mechanismEvents: {},
    compactionBeforeAfter: { before: 0, after: 0 },
    tokenLimit: null,
    durationMs: 0,
    eventsRelPath: "",
    ...over,
  }
}
