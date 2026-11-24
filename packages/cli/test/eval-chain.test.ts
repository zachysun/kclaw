/**
 * 整链测试（spec 测试决定第 1 层）：以 `evalRun` 命令本身为唯一入口，
 * 对一个使用脚本化模型的独立评测目录运行一道自检题——真 daemon（评测
 * home 专用）、真沙箱（本机 seatbelt）、脚本化 provider 驱动主对话，
 * 断言运行级记录、markdown 报告、判定与 daemon 停止。
 *
 * 前提：本机沙箱可用（seatbeltWorks），server 已构建（core dist 链）。
 * macOS 上 sandbox-exec 被弃用的镜像会走 available=false 分支——该场景
 * 归运行器预检测试，此处若沙箱不可用则跳过。
 */
import { describe, it, expect, afterAll } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, copyFileSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createBashSandbox } from "@kclaw/core/sandbox"
import { evalRun } from "../src/eval-cmd.js"
import { readDaemonJson } from "../src/daemon-ctl.js"

const SCRATCH = mkdtempSync(join(tmpdir(), "kclaw-eval-chain-"))
// vitest 的 cwd 是包目录；仓库根（evals/ 所在）从本模块向上三层。
const REPO_EVALS = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "evals")

afterAll(() => {
  rmSync(SCRATCH, { recursive: true, force: true })
})

const sandboxOk = createBashSandbox({ enabled: true, writeRoots: [] }).available

describe("kclaw eval 整链（真 daemon + 脚本化 provider）", { skip: !sandboxOk }, () => {
  it("一场评测：自检题走通 setup → 提交 → 工具 → 判分 → 记录 → 报告 → daemon 停止", { timeout: 90_000 }, async () => {
    // 独立 evals 题库：拷贝仓库的自检题与脚本化模型脚本，保证 hermetic
    const evalsDir = join(SCRATCH, "evals")
    mkdirSync(join(evalsDir, "scripts"), { recursive: true })
    copyFileSync(join(REPO_EVALS, "scripts", "self-check.mjs"), join(evalsDir, "scripts", "self-check.mjs"))
    mkdirSync(join(evalsDir, "self-check"), { recursive: true })
    for (const f of ["task.toml", "instruction.md"]) copyFileSync(join(REPO_EVALS, "self-check", f), join(evalsDir, "self-check", f))
    for (const d of ["setup", "tests"]) {
      mkdirSync(join(evalsDir, "self-check", d))
      copyFileSync(join(REPO_EVALS, "self-check", d, "run.sh"), join(evalsDir, "self-check", d, "run.sh"))
    }
    const evalHomeRoot = join(SCRATCH, "homes")
    // 一题两变体：验证「组合之间重启 daemon」——两个变体的 config 不同，
    // 复用同一个 daemon 会让第二个变体的键覆盖静默不生效（回归防线）。
    writeFileSync(join(evalsDir, "self-check", "task.toml"), [
      'category = "whole-harness"',
      "timeout_sec = 60",
      "",
      "[[variant]]",
      'name = "变体甲"',
      "[variant.config]",
      "",
      "[[variant]]",
      'name = "变体乙"',
      "[variant.config]",
      'sessions.toolResultKeep = 2',
    ].join("\n"))

    const outcome = await evalRun(["self-check"], {
      evalsDir,
      evalHomeRoot,
      entries: [],
      trials: 1,
    })
    expect(outcome.exitCode).toBe(0)
    expect(outcome.recordPath).toBeDefined()
    expect(outcome.reportPath).toBeDefined()

    const record = JSON.parse(readFileSync(outcome.recordPath!, "utf8")) as {
      kinds: string[]
      trials: { task: string; variant: string; verdict: string; sessionId: string; usage: { inputTokens: number } | undefined; steps: number }[]
      combos: { variant: string; entry: string; daemonPid: number }[]
      aggregate: { pass: number; fail: number; timeout: number; error: number }
      evalHome: string
    }
    expect(record.kinds).toEqual(["whole-harness"])
    expect(record.aggregate.pass).toBe(2)
    expect(record.aggregate.fail).toBe(0)
    expect(record.combos).toHaveLength(2)
    // 两个组合必须各起各的 daemon（按组合重启，config 才会被重新加载）
    expect(record.combos[0]!.daemonPid).not.toBe(record.combos[1]!.daemonPid)
    expect(record.combos[0]!.entry).toBe("self-check")
    const trial = record.trials[0]!
    expect(trial.task).toBe("self-check")
    expect(trial.verdict).toBe("pass")
    expect(trial.steps).toBeGreaterThanOrEqual(1) // 脚本化模型两段：tool_use + end_turn
    expect(trial.usage).toBeDefined()
    expect(trial.sessionId).not.toBe("")

    // markdown 报告：标题、判定行、回看命令
    const md = readFileSync(outcome.reportPath!, "utf8")
    expect(md).toContain("# kclaw 评测报告")
    expect(md).toContain("self-check")
    expect(md).toContain("过")

    // daemon 停止：daemon.json 已被 stopDaemon 清除
    expect(readDaemonJson(record.evalHome)).toBeUndefined()

    // 评测 home 结构：scripts 副本、sessions、workspace 已按 trial 清理
    expect(existsSync(join(record.evalHome, "scripts", "self-check.mjs"))).toBe(true)
    expect(existsSync(join(record.evalHome, "sessions", trial.sessionId, "events.jsonl"))).toBe(true)
    expect(existsSync(join(record.evalHome, "runner.json"))).toBe(true)
  })
})
