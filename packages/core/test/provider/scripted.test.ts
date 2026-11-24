import { describe, it, expect, beforeEach, afterEach, afterAll } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateScriptedEntry, createScriptedClient, resolveScriptPath } from "../../src/provider/scripted.js"
import { createProviderResolver } from "../../src/provider/resolve.js"
import type { KclawConfig, ProviderEntry } from "../../src/storage/config.js"
import type { LlmRequest, LlmStreamEvent } from "../../src/provider/types.js"

// 脚本模块每次载入都吃真实 ESM import（查串破缓存），测试脚本写到临时目录、
// 用绝对路径，避免 KCLAW_HOME 干扰。

function writeScript(dir: string, body: string): string {
  const path = join(dir, `script-${Math.random().toString(36).slice(2)}.mjs`)
  writeFileSync(path, body)
  return path
}

const HOME = mkdtempSync(join(tmpdir(), "kclaw-scripted-"))
const SCRIPTS = mkdtempSync(join(tmpdir(), "kclaw-scripted-src-"))

beforeEach(() => {
  process.env.KCLAW_HOME = HOME
})

afterEach(() => {
  delete process.env.KCLAW_HOME
})

afterAll(() => {
  rmSync(HOME, { recursive: true, force: true })
  rmSync(SCRIPTS, { recursive: true, force: true })
})
/** 游标脚本：段数组放进状态包，每次调用消费一段、末段重复（scriptClient 同形状）。 */
const CURSOR_SCRIPT = `
const SEGMENTS = [
  [
    { type: "text_delta", delta: "first" },
    { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 1 } },
  ],
  [
    { type: "text_delta", delta: "second" },
    { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 22, outputTokens: 2 } },
  ],
]
export default function script(req, state) {
  state.seq = (state.seq ?? 0) + 1
  return SEGMENTS[Math.min(state.seq - 1, SEGMENTS.length - 1)]
}
`

/** 分流脚本：按 system 前缀区分主对话与后台调用（autoname/压缩摘要/记忆提取）。 */
const SPLIT_SCRIPT = `
export default function script(req) {
  const isBackground = (req.system ?? "").startsWith("[bg]")
  return isBackground
    ? [{ type: "message_done", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } }]
    : [
        { type: "text_delta", delta: "main:" + req.model },
        { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
      ]
}
`

function cfgWith(entry: ProviderEntry): KclawConfig {
  return {
    providers: { default: "self-check", entries: { "self-check": entry } },
  } as unknown as KclawConfig
}

async function drain(client: ReturnType<typeof createScriptedClient>, req: LlmRequest): Promise<{ text: string; last: LlmStreamEvent | undefined }> {
  let text = ""
  let last: LlmStreamEvent | undefined
  for await (const ev of client.stream(req)) {
    last = ev
    if (ev.type === "text_delta") text += ev.delta
  }
  return { text, last }
}

describe("scripted provider", () => {
  it("resolveScriptPath：绝对路径原样、相对路径按 kclaw home 解析", () => {
    expect(resolveScriptPath("/abs/answer.mjs", HOME)).toBe("/abs/answer.mjs")
    expect(resolveScriptPath("scripts/self-check.mjs", HOME)).toBe(join(HOME, "scripts/self-check.mjs"))
  })

  it("validateScriptedEntry：文件缺失与非函数默认导出抛错（启动即失败）", async () => {
    await expect(validateScriptedEntry(join(SCRIPTS, "nope.mjs"), HOME)).rejects.toThrow(/not found/)
    const notFn = writeScript(SCRIPTS, "export default 42")
    await expect(validateScriptedEntry(notFn, HOME)).rejects.toThrow(/default-export/)
    await expect(validateScriptedEntry(undefined, HOME)).rejects.toThrow(/script path/)
    const good = writeScript(SCRIPTS, CURSOR_SCRIPT)
    await expect(validateScriptedEntry(good, HOME)).resolves.toBeUndefined()
  })

  it("游标脚本：一次客户端实例内按段推进、末段重复；新实例从第 0 段重新开始", async () => {
    const script = writeScript(SCRIPTS, CURSOR_SCRIPT)
    const req = { model: "m", system: "s", messages: [], tools: [] } as unknown as LlmRequest
    const c1 = createScriptedClient(script, HOME)
    expect((await drain(c1, req)).text).toBe("first")
    expect((await drain(c1, req)).text).toBe("second")
    expect((await drain(c1, req)).text).toBe("second") // 末段重复
    // 新实例 = 新模块载入 = 游标重置：每个 trial 从第 0 段重新开始
    const c2 = createScriptedClient(script, HOME)
    expect((await drain(c2, req)).text).toBe("first")
  })

  it("分流脚本：按请求的 system 前缀区分主对话与后台调用", async () => {
    const script = writeScript(SCRIPTS, SPLIT_SCRIPT)
    const client = createScriptedClient(script, HOME)
    const main = await drain(client, { model: "wire-m", system: "you are the agent", messages: [], tools: [] } as unknown as LlmRequest)
    expect(main.text).toBe("main:wire-m")
    const bg = await drain(client, { model: "wire-m", system: "[bg] autoname", messages: [], tools: [] } as unknown as LlmRequest)
    expect(bg.text).toBe("")
  })

  it("resolver：scripted 条目绕过缓存与延迟解析，每次 llm() 拿新实例", async () => {
    const script = writeScript(SCRIPTS, CURSOR_SCRIPT)
    const cfg = cfgWith({ format: "scripted", script, baseUrl: "", apiKey: "", model: "self" })
    const resolver = createProviderResolver(cfg)
    const req = { model: "self", system: "s", messages: [], tools: [] } as unknown as LlmRequest
    // llm() 每次调用返回新客户端（新模块实例）——游标不跨 run 串台
    const a = resolver.llm()
    const b = resolver.llm()
    expect((await drain(a as ReturnType<typeof createScriptedClient>, req)).text).toBe("first")
    expect((await drain(b as ReturnType<typeof createScriptedClient>, req)).text).toBe("first")
    expect((await drain(a as ReturnType<typeof createScriptedClient>, req)).text).toBe("second")
  })
})

function afterAllNoop(): void {
  void 0
}
void afterAllNoop
