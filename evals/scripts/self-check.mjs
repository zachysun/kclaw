/**
 * 评测自检脚本（scripted provider 的默认模型回应）。
 *
 * 接口约定（spec §6）：默认导出一个函数，每次模型调用收到
 * `(req, state)`——req 是完整请求（按 req.system 前缀分流主对话与
 * 后台调用），state 是每个客户端实例一份的状态包（游标放这里，
 * 每 trial 随客户端新建归零）。返回该次调用的流事件数组。
 *
 * 本脚本的职责：让「评测链路自身」走通——主对话走一轮工具调用再收尾
 * （覆盖提交、工具执行、判分素材），后台调用（标题生成等）一律安全返回。
 * 按题面分流：自检题复制 notes.txt → result.txt，压缩对照题复制
 * conversation.md → summary-out.txt。
 */

export default function script(req, state) {
  // 后台通道（autoname 等）共用同一条解析链——安全返回固定内容，
  // 不吃主对话的游标。
  const system = req.system ?? ""
  if (system.includes("对话摘要器") || system.includes("autoname") || system.includes("标题")) {
    return [{ type: "text_delta", delta: "（后台调用）" }, { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } }]
  }
  // 按题面分流：自检题复制 notes.txt，压缩对照题复制 conversation.md。
  const lastUser = [...(req.messages ?? [])].reverse().find((m) => m.role === "user")
  const text = JSON.stringify(lastUser?.content ?? "")
  const command = text.includes("summary-out.txt")
    ? "cp conversation.md summary-out.txt"
    : "cp notes.txt result.txt"
  state.seq = (state.seq ?? 0) + 1
  if (state.seq === 1) {
    return [
      { type: "tool_call_started", index: 0, callId: "eval-1", name: "bash" },
      { type: "tool_call_delta", index: 0, delta: JSON.stringify({ command }) },
      { type: "message_done", stopReason: "tool_use", usage: { inputTokens: 100, outputTokens: 10 } },
    ]
  }
  return [
    { type: "text_delta", delta: "self-check complete" },
    { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 8 } },
  ]
}

