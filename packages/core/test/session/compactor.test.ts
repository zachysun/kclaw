import { describe, it, expect } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Compactor } from "../../src/session/compactor.js"
import { SessionStore } from "../../src/session/store.js"
import { newMessage, newAssistantMessage } from "../../src/protocol/messages.js"
import type { LlmClient, LlmRequest, LlmStreamEvent } from "../../src/provider/types.js"
import type { KclawConfig } from "../../src/storage/config.js"
import type { AgentEvent } from "../../src/protocol/events.js"
import { estimateSpanTokens, estimateTokens } from "../../src/session/compaction.js"
import { SUMMARY_WRAPPER_TOKENS } from "../../src/agent/context.js"

// 压缩的结构化 spill 指针：摘要器 mock 不回显任何路径，但段摘要与总摘要必须
// 携带 locator 行——指针由代码保证，不依赖提示词纪律。

const LOCATOR_A = "[完整输出已存盘: /tmp/kclaw-spill/aaa-bash.txt；需要更多内容时用 fs_read 读取该文件]"
const LOCATOR_B = "[完整输出已存盘: /tmp/kclaw-spill/bbb-web.txt；需要更多内容时用 fs_read 读取该文件]"

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "kclaw-compactor-"))
  const sessions = new SessionStore(dir)
  const events: AgentEvent[] = []
  const compactor = new Compactor({ sessions, emit: (e) => events.push(e) })
  const config = { sessions: { contextTokens: 2000 } } as unknown as KclawConfig
  return { dir, sessions, events, compactor, config }
}

/** 固定五栏但不含任何 spill 路径的摘要器 mock：结构化追加才是被测对象。 */
function stubSummarizer(calls: LlmRequest[]): LlmClient {
  return {
    async *stream(req): AsyncIterable<LlmStreamEvent> {
      calls.push(req)
      const isMerge = (req.system ?? "").includes("归并")
      yield { type: "text_delta", delta: isMerge ? "## 关键事实\n（归并摘要）" : "## 关键事实\n（段摘要）" }
      yield { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 5 } }
    },
  }
}

function historyWithSpill(sessionId: string) {
  // 两轮结构：第一轮的两个工具输出（带 spill locator）要落在被压缩的最旧
  // 前缀里，后面跟着一条大文本 assistant 消息把估算顶过黄线。
  const u0 = newMessage(sessionId, "user", [{ id: "b-u0", type: "text", text: "先执行构建再看页面" }])
  const a1 = newAssistantMessage(sessionId, "m1", [
    { id: "b-c1", type: "tool_call", callId: "call_1", name: "bash", args: {}, argsJson: '{"command":"pnpm build"}' },
  ])
  a1.stopReason = "tool_use"
  const t1 = newMessage(sessionId, "tool", [
    { id: "b-r1", type: "tool_result", callId: "call_1", status: "ok", output: "构建日志".repeat(200) + "\n" + LOCATOR_A, durationMs: 5 },
  ])
  const a2 = newAssistantMessage(sessionId, "m2", [
    { id: "b-c2", type: "tool_call", callId: "call_2", name: "web_fetch", args: {}, argsJson: '{"url":"https://x"}' },
  ])
  a2.stopReason = "tool_use"
  const t2 = newMessage(sessionId, "tool", [
    { id: "b-r2", type: "tool_result", callId: "call_2", status: "ok", output: "网页".repeat(300) + "\n" + LOCATOR_B, durationMs: 5 },
  ])
  const u1 = newMessage(sessionId, "user", [{ id: "b-u1", type: "text", text: "总结一下刚才的结果" }])
  const a3 = newAssistantMessage(sessionId, "m3", [{ id: "b-t3", type: "text", text: "团队讨论了迁移方案。".repeat(200) }])
  a3.usage = { inputTokens: 3000, outputTokens: 10 } // 锚点
  return [u0, a1, t1, a2, t2, u1, a3]
}

describe("Compactor 结构化 spill 指针", () => {
  it("摘要器不回显路径时，段摘要与总摘要仍携带 locator 行（去重）", async () => {
    const { dir, sessions, events, compactor, config } = makeEnv()
    try {
      const session = sessions.create("指针会话")
      const history = historyWithSpill(session.id)
      for (const m of history) sessions.appendMessage(session.id, m)
      const calls: LlmRequest[] = []

      const out = await compactor.compact(session.id, history, "", config, () => ({ llm: stubSummarizer(calls), model: "mock-model" }))
      expect(out.status).toBe("applied")

      const [record] = sessions.readCompactions(session.id)
      expect(record.segmentSummary).toContain(LOCATOR_A)
      expect(record.segmentSummary).toContain(LOCATOR_B)
      expect(record.top).toContain(LOCATOR_A)
      expect(record.top).toContain(LOCATOR_B)
      // 每条 locator 恰好一份（不因段摘要+归并链路重复）
      expect(record.top.split(LOCATOR_A).length - 1).toBe(1)
      // 摘要器 mock 的输出不含任何路径（固定五栏正文）——摘要里的 locator
      // 行完全来自结构化追加，不依赖提示词纪律
      for (const c of calls) {
        expect(c.messages.length).toBeGreaterThan(0)
      }
      expect(calls).toHaveLength(2)
      expect(events.some((e) => e.type === "compaction.completed")).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Compactor token 记录", () => {
  it("tokensBefore 锚定真实请求；tokensAfter = 保留尾估算 + 真值摘要 token + 注入模板", async () => {
    const { dir, sessions, compactor, config } = makeEnv()
    try {
      const session = sessions.create("token 会话")
      const history = historyWithSpill(session.id)
      for (const m of history) sessions.appendMessage(session.id, m)

      // stubSummarizer 的 message_done 带 outputTokens: 5 → 总摘要走真值分支
      const out = await compactor.compact(session.id, history, "", config, () => ({ llm: stubSummarizer([]), model: "mock-model" }))
      expect(out.status).toBe("applied")
      if (out.status !== "applied") return

      const [record] = sessions.readCompactions(session.id)
      // a3.usage.inputTokens = 3000 是唯一真锚点且其后无消息 → X 精确等于它
      expect(record.tokensBefore).toBe(3_000)
      // Y = 保留尾逐条估算 + 真值 5 + 模板常量（overheadTokens 未传不另计）
      expect(record.tokensAfter).toBe(estimateSpanTokens(out.active) + 5 + SUMMARY_WRAPPER_TOKENS)
      expect(record.tokensAfter!).toBeLessThan(record.tokensBefore!)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("provider 未报 usage 时总摘要回退文本估算", async () => {
    const { dir, sessions, compactor, config } = makeEnv()
    try {
      const session = sessions.create("回退会话")
      const history = historyWithSpill(session.id)
      for (const m of history) sessions.appendMessage(session.id, m)

      const noUsageLlm: LlmClient = {
        async *stream(req): AsyncIterable<LlmStreamEvent> {
          const isMerge = (req.system ?? "").includes("归并")
          yield { type: "text_delta", delta: isMerge ? "## 关键事实\n（归并摘要）" : "## 关键事实\n（段摘要）" }
          yield { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0 } }
        },
      }
      const out = await compactor.compact(session.id, history, "", config, () => ({ llm: noUsageLlm, model: "mock-model" }))
      expect(out.status).toBe("applied")
      if (out.status !== "applied") return

      const [record] = sessions.readCompactions(session.id)
      expect(record.tokensAfter).toBe(estimateSpanTokens(out.active) + estimateTokens(record.top) + SUMMARY_WRAPPER_TOKENS)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Compactor 段摘要前缀复用（R6）", () => {
  it("登记了同 model 的主前缀时：system/tools 复用主请求形状、seg 全原文渲染 + 指令垫尾、带 promptCache key", async () => {
    const { dir, sessions, compactor, config } = makeEnv()
    try {
      const session = sessions.create("复用会话")
      const history = historyWithSpill(session.id)
      for (const m of history) sessions.appendMessage(session.id, m)
      const calls: LlmRequest[] = []
      compactor.registerPrefix(session.id, {
        model: "mock-model",
        system: "主会话 system 文本",
        tools: [{ name: "fs_read", description: "d", parameters: { type: "object", properties: {} } }],
      })

      const out = await compactor.compact(session.id, history, "", config, () => ({ llm: stubSummarizer(calls), model: "mock-model" }))
      expect(out.status).toBe("applied")

      const segmentReq = calls[0]!
      expect(segmentReq.system).toBe("主会话 system 文本")
      expect(segmentReq.tools.map((t) => t.name)).toContain("fs_read")
      expect(segmentReq.promptCache).toEqual({ key: session.id })
      // 尾条 = 摘要指令 user 消息；seg 原文在它之前的消息里（与主请求同构）
      const tail = segmentReq.messages.at(-1)!
      expect(tail.role).toBe("user")
      expect(tail.content).toContain("（系统任务）")
      expect(segmentReq.messages.some((m) => String(m.content).includes("先执行构建再看页面"))).toBe(true)
      // merge 调用仍是独立形状（旧总摘要+新段摘要，与主前缀无关）
      expect(calls[1]!.system).toContain("归并")
      expect(calls[1]!.tools).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("model 不匹配时退回独立形状（独立 system、无 tools、无 promptCache）", async () => {
    const { dir, sessions, compactor, config } = makeEnv()
    try {
      const session = sessions.create("换模型会话")
      const history = historyWithSpill(session.id)
      for (const m of history) sessions.appendMessage(session.id, m)
      const calls: LlmRequest[] = []
      compactor.registerPrefix(session.id, {
        model: "another-model",
        system: "主会话 system 文本",
        tools: [{ name: "fs_read", description: "d", parameters: { type: "object", properties: {} } }],
      })

      const out = await compactor.compact(session.id, history, "", config, () => ({ llm: stubSummarizer(calls), model: "mock-model" }))
      expect(out.status).toBe("applied")

      const segmentReq = calls[0]!
      expect(segmentReq.system).toContain("你是对话摘要器")
      expect(segmentReq.tools).toEqual([])
      expect(segmentReq.promptCache).toBeUndefined()
      expect(segmentReq.messages).toHaveLength(1)
      expect(segmentReq.messages[0]!.content).toContain("先执行构建再看页面")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("无快照（手动压缩路径）退回独立形状", async () => {
    const { dir, sessions, compactor, config } = makeEnv()
    try {
      const session = sessions.create("手动会话")
      const history = historyWithSpill(session.id)
      for (const m of history) sessions.appendMessage(session.id, m)
      const calls: LlmRequest[] = []

      const out = await compactor.compact(session.id, history, "", config, () => ({ llm: stubSummarizer(calls), model: "mock-model" }), { manual: true })
      expect(out.status).toBe("applied")

      expect(calls[0]!.system).toContain("你是对话摘要器")
      expect(calls[0]!.tools).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Compactor 实现档（single）", () => {
  /** 全量约 1100 token 的短历史：预算 2000 下低于黄线（0.8×2000=1600）、
   *  高于 single 触发线（0.5×2000=1000）；最后一条 user 消息自带足量文本，
   *  让 chooseBoundary 的保留窗能落在它身上（起点索引 > 0 的 user 消息）。 */
  function midHistory(sessionId: string) {
    const u0 = newMessage(sessionId, "user", [{ id: "b-u0", type: "text", text: "早期的很长话题。".repeat(60) }])
    const a1 = newAssistantMessage(sessionId, "m1", [{ id: "b-t1", type: "text", text: "回答正文。".repeat(60) }])
    const u1 = newMessage(sessionId, "user", [{ id: "b-u1", type: "text", text: "整理清单要点与风险结论，逐条说明。".repeat(40) }])
    return [u0, a1, u1]
  }

  it("single 档豁免活跃段黄线细判：黄线口径会 declined 的历史照常压缩", async () => {
    const { dir, sessions, compactor, config } = makeEnv()
    const singleCfg = { sessions: { ...(config.sessions as object), compactStrategy: "single" as const, compactSingleThreshold: 0.5, compactSingleTarget: 0.2 } } as unknown as KclawConfig
    try {
      const session = sessions.create("single 会话")
      const history = midHistory(session.id)
      for (const m of history) sessions.appendMessage(session.id, m)

      // 对照：waterline（默认）同一历史按活跃段黄线细判 declined
      const wl = await compactor.compact(session.id, history, "", config, () => ({ llm: stubSummarizer([]), model: "mock-model" }))
      expect(wl.status).toBe("declined")

      // single：细判豁免、边界按自己的目标占比切出 → applied
      const out = await compactor.compact(session.id, history, "", singleCfg, () => ({ llm: stubSummarizer([]), model: "mock-model" }))
      expect(out.status).toBe("applied")
      const [record] = sessions.readCompactions(session.id)
      expect(record.top).toContain("（归并摘要）")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
