/**
 * 评测自检脚本（scripted provider 的默认模型回应）。
 *
 * 接口约定（spec §6）：默认导出一个函数，每次模型调用收到
 * `(req, state)`——req 是完整请求（按 req.system 前缀分流主对话与
 * 后台调用），state 是每个客户端实例一份的状态包（游标放这里，
 * 每 run 随客户端新建归零）。返回该次调用的流事件数组。
 *
 * 本脚本的职责：让评测链路自身走通，并且**逐题真实解题**——命令是真算的
 * （统计题的 awk 真的统计 access_log，分块题的 grep 真的取关键行），
 * 判分比对的是命令在沙箱里的真实产物。模型用量按声明驱动：`message_done`
 * 的 usage 进上下文估算的锚点，压缩的**触发**因此可以被脚本精确推过
 * 阈值线。压缩还有一道边界硬约束（chooseBoundary）：边界只能切在用户
 * 消息上、且尾部真实文本要累计到目标占比——所以分块题声明了 `followup`
 * 第二轮用户消息（task.toml），第二轮的轮次携带真实长文本、声明用量越
 * 过各变体的触发线：两个压缩档各自真实触发，机制事件计数与压缩前后用量
 * 进记录层供消融差异表用（机制触发与否不进判定）。
 */

/** 后台通道（标题生成、压缩摘要、记忆提取）的安全回应。 */
const BACKGROUND_EVENTS = [
  { type: "text_delta", delta: "（后台调用）" },
  { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } },
]

/** 统计题（self-check）：一条 awk 算完四项统计与前三名，产出 report.txt。 */
const REPORT_COMMAND =
  "awk '{n++; if (!($1 in u)) {u[$1]=1; nu++}; c[$3]++; if ($4 == 404) e++} " +
  "END {m = 0; for (p in c) {m++; P[m] = p; C[m] = c[p]} " +
  "for (i = 2; i <= m; i++) {v = C[i]; w = P[i]; j = i - 1; " +
  "while (j >= 1 && C[j] < v) {C[j+1] = C[j]; P[j+1] = P[j]; j--} C[j+1] = v; P[j+1] = w} " +
  'printf "Total requests: %d\\nUnique IP addresses: %d\\nTop 3 URLs:\\n", n, nu; ' +
  'for (i = 1; i <= 3; i++) printf "  %s: %d\\n", P[i], C[i]; ' +
  'printf "404 errors: %d\\n", e}\' access_log > report.txt'

/**
 * 分块题（compaction-ablation）。预算 6000（eval.config.toml 的 base_sessions）
 * 下：水线变体预压线 4500 / 红线 5400，单阈值变体触发线 4800，压缩目标
 * 占比 0.33（1980 token）。第一轮（题面指令）：核对 chunk 1-3，声明用量
 * 压在预压线之下、安静收尾。第二轮（followup）：核对 chunk 4-5 与 done 行、
 * 每步之间用 wc 核对进度；压缩还有一道「黄线细判」——从边界用户消息往后的
 * 留存部分也要过黄线（0.80 × 6000 = 4800）才算压了有收益，进度核对轮把
 * 留存部分撑过黄线，两个压缩档在第二轮里各自真实触发。
 */
const RUN1_ROUNDS = [
  { seq: 1, usage: 2200, kind: "grep", command: "grep '^chunk-1:' chunk-1.txt >> checksums.txt" },
  { seq: 2, usage: 3000, kind: "grep", command: "grep '^chunk-2:' chunk-2.txt >> checksums.txt" },
  { seq: 3, usage: 3800, kind: "grep", command: "grep '^chunk-3:' chunk-3.txt >> checksums.txt" },
]
const RUN2_ROUNDS = [
  { seq: 1, usage: 5000, kind: "grep", command: "grep '^chunk-4:' chunk-4.txt >> checksums.txt" },
  { seq: 2, usage: 5400, kind: "grep", command: "wc -l checksums.txt" },
  { seq: 3, usage: 5450, kind: "grep", command: "grep '^chunk-5:' chunk-5.txt >> checksums.txt" },
  { seq: 4, usage: 5480, kind: "grep", command: "wc -l checksums.txt" },
  { seq: 5, usage: 5500, kind: "grep", command: "printf 'done\\n' >> checksums.txt" },
  { seq: 6, usage: 5520, kind: "grep", command: "wc -l checksums.txt" },
]

/** 每轮的分析文本：真实进入历史、被压缩边界估算计入（约八百 token）——
 *  followup 之后的尾部累计要稳过压缩目标线（0.33 × 6000 = 1980）。 */
const COMMENT_UNIT =
  "I am verifying the chunk files one at a time as instructed, reading each key line exactly as it appears in the fixture and appending it without any transformation, because checksums.txt must contain the five key lines verbatim and in order, followed by a single done line, while every other file in this workspace has to remain untouched so the premise checks in the grader can still pass. "

function commentary(n) {
  let text = `Working on round ${n} of the chunk verification. `
  for (let i = 0; i < 8; i++) text += COMMENT_UNIT
  return text
}

function roundEvents(round) {
  return [
    { type: "text_delta", delta: commentary(round.seq) },
    { type: "tool_call_started", index: 0, callId: `eval-chunk-${round.seq}`, name: "bash" },
    { type: "tool_call_delta", index: 0, delta: JSON.stringify({ command: round.command }) },
    { type: "message_done", stopReason: "tool_use", usage: { inputTokens: round.usage, outputTokens: 40 } },
  ]
}

function closingEvents(text, usage) {
  return [
    { type: "text_delta", delta: text },
    { type: "message_done", stopReason: "end_turn", usage },
  ]
}

export default function script(req, state) {
  // 后台通道共用同一条解析链——安全返回固定内容，不吃主对话的游标。压缩的
  // 段摘要有两种请求形状：独立形状 system 带「对话摘要器」；R6 前缀复用形状
  // 用主对话的 system（命中会话缓存），摘要任务标记（「（系统任务）」）在最后
  // 一条用户消息里。归并调用的 system 是「对话摘要归并器」。四种都认。
  const system = req.system ?? ""
  const lastUser = [...(req.messages ?? [])].reverse().find((m) => m.role === "user")
  const text = JSON.stringify(lastUser?.content ?? "")
  if (system.includes("对话摘要器") || system.includes("归并器") || system.includes("autoname") || system.includes("标题") || text.includes("（系统任务）")) {
    return BACKGROUND_EVENTS
  }
  // 按题面的目标文件分流；两个都不认识的题面当场报错——脚本必须逐题认题，
  // 静默答非所问会让整场评测假绿。
  state.seq = (state.seq ?? 0) + 1
  if (text.includes("checksums.txt")) {
    // 第二轮（followup）与第一轮按题面标记分流——两个客户端实例各自的
    // state 包从 0 起，seq 只在单轮内计数。
    if (text.includes("剩余两个分块")) {
      const round = RUN2_ROUNDS.find((r) => r.seq === state.seq)
      if (round !== undefined) return roundEvents(round)
      return closingEvents("分块核对完成，checksums.txt 已包含五个关键行与完成行。", { inputTokens: 5800, outputTokens: 40 })
    }
    const round = RUN1_ROUNDS.find((r) => r.seq === state.seq)
    if (round !== undefined) return roundEvents(round)
    return closingEvents("前三个分块已核对完成，等待下一步指示。", { inputTokens: 4000, outputTokens: 40 })
  }
  if (text.includes("report.txt")) {
    if (state.seq === 1) {
      return [
        { type: "tool_call_started", index: 0, callId: "eval-report", name: "bash" },
        { type: "tool_call_delta", index: 0, delta: JSON.stringify({ command: REPORT_COMMAND }) },
        { type: "message_done", stopReason: "tool_use", usage: { inputTokens: 1500, outputTokens: 60 } },
      ]
    }
    return closingEvents("self-check complete", { inputTokens: 2200, outputTokens: 40 })
  }
  throw new Error("scripted 模型不认识这道题：题面里没有 checksums.txt 或 report.txt——给这道题补一个分支")
}
