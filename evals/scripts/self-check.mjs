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
 * 的 usage 进上下文估算的锚点，压缩的触发估算因此可以被脚本推过阈值线；
 * 但压缩的边界只能切在用户消息上，单轮 trial（一条指令）里压缩器永远拒绝
 * 执行——机制消融的计数在框架期预期为零，机制本身的行为由
 * compact-strategy 的单测覆盖。
 */

/** 后台通道（标题生成、压缩摘要、记忆提取）的安全回应。压缩段摘要有两种
 *  请求形状：独立形状 system 带「对话摘要器」；R6 前缀复用形状为了命中会话
 *  缓存用主对话的 system，摘要任务标记（「（系统任务）」）在最后一条用户
 *  消息里。归并调用的 system 是「对话摘要归并器」。四种形状都认——漏认
 *  任何一种，压缩就会在脚本化模型处无声失败。 */
function isBackgroundCall(system, lastUserText) {
  return system.includes("对话摘要器") || system.includes("归并器") || system.includes("autoname") || system.includes("标题") || lastUserText.includes("（系统任务）")
}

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

/** 分块题（compaction-ablation）：逐块汇入关键行，最后写完成行。 */
const CHUNK_ROUNDS = [
  { seq: 1, command: "grep '^chunk-1:' chunk-1.txt >> checksums.txt" },
  { seq: 2, command: "grep '^chunk-2:' chunk-2.txt >> checksums.txt" },
  { seq: 3, command: "grep '^chunk-3:' chunk-3.txt >> checksums.txt" },
  { seq: 4, command: "grep '^chunk-4:' chunk-4.txt >> checksums.txt" },
  { seq: 5, command: "grep '^chunk-5:' chunk-5.txt >> checksums.txt" },
  { seq: 6, command: "printf 'done\\n' >> checksums.txt" },
]

/** 银行流水题（bank-trans-filter）：先从精确同名行找全账号，再按
 *  「同名（精确）或同账号」过滤、按日期升序写 JSON——真算，判分比对
 *  output.json 的真实产物。与题目 solution/ 同一思路。 */
const BANK_COMMAND =
  "python3 - <<'PY'\n" +
  "import csv, json\n" +
  'rows = list(csv.DictReader(open("bank_transactions.csv")))\n' +
  'accounts = {r["Account Number"] for r in rows if r["Company Name"] == "North West Capital"}\n' +
  'out = [r for r in rows if r["Company Name"] == "North West Capital" or r["Account Number"] in accounts]\n' +
  'out.sort(key=lambda r: r["Date"])\n' +
  'json.dump(out, open("output.json", "w"), indent=2)\n' +
  "PY"

/** 座位题（assign-seats）：解码 pickle/base64/明文的偏好文件，对圆桌
 *  720 种排座暴力枚举，收集 Charlie 的邻居对——真解码真求解，判分比对
 *  results.txt 的真实产物。与题目 solution/ 同一思路。 */
const SEATS_COMMAND =
  "python3 - <<'PY'\n" +
  "import base64, pickle\n" +
  "from itertools import permutations\n" +
  'guests = ["Alice", "Bob", "Charlie", "David", "Ethan", "Frankie"]\n' +
  "alice = pickle.load(open('alice.pkl', 'rb'))\n" +
  "david = pickle.load(open('david.pkl', 'rb'))\n" +
  "bob = base64.b64decode(open('bob.b64', 'rb').read()).decode('utf-8')\n" +
  "ethan = base64.b64decode(open('ethan.b64', 'rb').read()).decode('utf-8')\n" +
  "charlie = open('charlie.txt', encoding='utf-8').read()\n" +
  "open('frankie.txt', encoding='utf-8').read()\n" +
  "forbidden = {frozenset(('Alice', 'Bob')), frozenset(('Charlie', 'Ethan')), frozenset(('David', 'Frankie'))}\n" +
  "pairs = set()\n" +
  "for table in permutations(guests):\n" +
  "    nb = {g: (table[(i - 1) % 6], table[(i + 1) % 6]) for i, g in enumerate(table)}\n" +
  "    if any(frozenset((g, x)) in forbidden for g in guests for x in nb[g]):\n" +
  "        continue\n" +
  '    if not ({"Charlie", "David"} & set(nb["Bob"])):\n' +
  "        continue\n" +
  '    if "Alice" not in nb["Ethan"]:\n' +
  "        continue\n" +
  '    pairs.add(tuple(sorted(nb["Charlie"])))\n' +
  'with open("results.txt", "w", encoding="utf-8") as f:\n' +
  '    for a, b in sorted(pairs):\n' +
  '        f.write(f"{a}, {b}\\n")\n' +
  "PY"

export default function script(req, state) {
  const system = req.system ?? ""
  const lastUser = [...(req.messages ?? [])].reverse().find((m) => m.role === "user")
  const text = JSON.stringify(lastUser?.content ?? "")
  if (isBackgroundCall(system, text)) return BACKGROUND_EVENTS
  // 按题面的目标文件分流；两个都不认识的题面当场报错——脚本必须逐题认题，
  // 静默答非所问会让整场评测假绿。
  state.seq = (state.seq ?? 0) + 1
  if (text.includes("checksums.txt")) {
    const round = CHUNK_ROUNDS.find((r) => r.seq === state.seq)
    if (round !== undefined) {
      return [
        { type: "tool_call_started", index: 0, callId: `eval-chunk-${round.seq}`, name: "bash" },
        { type: "tool_call_delta", index: 0, delta: JSON.stringify({ command: round.command }) },
        { type: "message_done", stopReason: "tool_use", usage: { inputTokens: 1000 + round.seq * 100, outputTokens: 40 } },
      ]
    }
    return [
      { type: "text_delta", delta: "分块核对完成，checksums.txt 已包含五个关键行与完成行。" },
      { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 1700, outputTokens: 40 } },
    ]
  }
  if (text.includes("report.txt")) {
    if (state.seq === 1) {
      return [
        { type: "tool_call_started", index: 0, callId: "eval-report", name: "bash" },
        { type: "tool_call_delta", index: 0, delta: JSON.stringify({ command: REPORT_COMMAND }) },
        { type: "message_done", stopReason: "tool_use", usage: { inputTokens: 1500, outputTokens: 60 } },
      ]
    }
    return [
      { type: "text_delta", delta: "self-check complete" },
      { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 2200, outputTokens: 40 } },
    ]
  }
  if (text.includes("output.json")) {
    if (state.seq === 1) {
      return [
        { type: "tool_call_started", index: 0, callId: "eval-bank", name: "bash" },
        { type: "tool_call_delta", index: 0, delta: JSON.stringify({ command: BANK_COMMAND }) },
        { type: "message_done", stopReason: "tool_use", usage: { inputTokens: 1800, outputTokens: 60 } },
      ]
    }
    return [
      { type: "text_delta", delta: "对账完成，output.json 已按日期升序列出该公司的全部交易。" },
      { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 2400, outputTokens: 40 } },
    ]
  }
  if (text.includes("results.txt")) {
    if (state.seq === 1) {
      return [
        { type: "tool_call_started", index: 0, callId: "eval-seats", name: "bash" },
        { type: "tool_call_delta", index: 0, delta: JSON.stringify({ command: SEATS_COMMAND }) },
        { type: "message_done", stopReason: "tool_use", usage: { inputTokens: 1800, outputTokens: 60 } },
      ]
    }
    return [
      { type: "text_delta", delta: "排座求解完成，results.txt 已列出 Charlie 的全部可能邻居对。" },
      { type: "message_done", stopReason: "end_turn", usage: { inputTokens: 2400, outputTokens: 40 } },
    ]
  }
  throw new Error("scripted 模型不认识这道题：题面里没有可识别的目标文件标记——给这道题补一个分支")
}
