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

/** 银行流水题（bank-trans-filter，Terminal-Bench 原题逐字 vendor）：官方解
 *  原文——Levenshtein 模糊匹配公司名、账号纠错归并，按日期升序写 JSON。 */
const BANK_COMMAND = [
  "python3 -c '",
  "import csv, json",
  "",
  "def levenshtein_distance(s1, s2):",
  "    if len(s1) < len(s2):",
  "        return levenshtein_distance(s2, s1)",
  "    if len(s2) == 0:",
  "        return len(s1)",
  "    prev_row = list(range(len(s2) + 1))",
  "    for i, c1 in enumerate(s1):",
  "        cur_row = [i + 1]",
  "        for j, c2 in enumerate(s2):",
  "            insertions = prev_row[j + 1] + 1",
  "            deletions = cur_row[j] + 1",
  "            substitutions = prev_row[j] + (c1 != c2)",
  "            cur_row.append(min(insertions, deletions, substitutions))",
  "        prev_row = cur_row",
  "    return prev_row[-1]",
  "",
  "def fuzzy_match(text, pattern, max_distance=2):",
  "    text_lower = text.lower()",
  "    pattern_lower = pattern.lower()",
  "    if pattern_lower in text_lower:",
  "        return True",
  "    for i in range(len(text) - len(pattern) + max_distance + 1):",
  "        for j in range(i + max(1, len(pattern) - max_distance), min(len(text) + 1, i + len(pattern) + max_distance + 1)):",
  "            substring = text[i:j]",
  "            if levenshtein_distance(substring.lower(), pattern_lower) <= max_distance:",
  "                return True",
  "    return False",
  "",
  "def normalize_account(account):",
  "    replacements = {\"g\": \"0\", \"h\": \"0\", \"t\": \"2\"}",
  "    normalized = account",
  "    for old, new in replacements.items():",
  "        normalized = normalized.replace(old, new)",
  "    return normalized",
  "",
  "target_companies = [",
  "    \"North West Capital Group Incorporated\",",
  "    \"NWCG Inc. Pty. Ltd.\"",
  "]",
  "",
  "transactions = []",
  "nwcg_accounts = set()",
  "",
  "with open(\"bank_transactions.csv\", \"r\") as f:",
  "    reader = csv.DictReader(f)",
  "    rows = list(reader)",
  "    for row in rows:",
  "        company = row[\"Company Name\"]",
  "        account = row[\"Account Number\"]",
  "        for target in target_companies:",
  "            if fuzzy_match(company, target, max_distance=2):",
  "                normalized = normalize_account(account)",
  "                nwcg_accounts.add(account)",
  "                nwcg_accounts.add(normalized)",
  "                break",
  "    for row in rows:",
  "        company = row[\"Company Name\"]",
  "        account = row[\"Account Number\"]",
  "        normalized_account = normalize_account(account)",
  "        if account in nwcg_accounts or normalized_account in nwcg_accounts:",
  "            transactions.append(row)",
  "        else:",
  "            for target in target_companies:",
  "                if fuzzy_match(company, target, max_distance=2):",
  "                    transactions.append(row)",
  "                    break",
  "",
  "seen = set()",
  "unique_transactions = []",
  "for t in transactions:",
  "    key = (t[\"Date\"], t[\"Amount\"], t[\"Account Number\"], t[\"Company Name\"])",
  "    if key not in seen:",
  "        seen.add(key)",
  "        unique_transactions.append(t)",
  "",
  "unique_transactions.sort(key=lambda x: x[\"Date\"])",
  "",
  "with open(\"output.json\", \"w\") as f:",
  "    json.dump(unique_transactions, f, indent=2)",
  "'",
].join("\n")

/** 座位题（assign-seats，Terminal-Bench 原题逐字 vendor）：官方解原文——
 *  解码 pickle/base64 偏好、抽约束、对 720 种圆桌排座暴力枚举，收集
 *  Charlie 的邻居对写 results.txt。 */
const SEATS_COMMAND = [
  "python3 - <<'EOF'",
  "import pickle, base64, os",
  "from itertools import permutations",
  "",
  "with open('deps/ask_alice.pkl', 'rb') as f:",
  "    alice_pref = pickle.load(f)",
  "with open('deps/ask_bob.pkl', 'rb') as f:",
  "    bob_pref = pickle.load(f)",
  "with open('deps/ask_charlie.b64', 'rb') as f:",
  "    charlie_pref = base64.b64decode(f.read()).decode('utf-8')",
  "with open('deps/frankie_preferences.txt', 'r') as f:",
  "    frankie_pref = f.read().strip()",
  "with open('deps/clue.txt', 'r') as f:",
  "    clue = f.read().strip()",
  "with open('deps/random_fact.txt', 'r') as f:",
  "    random_fact = f.read().strip()",
  "",
  "alice_rivals_frankie = 'Frankie' in alice_pref and 'rival' in alice_pref",
  "bob_left_of_alice = 'two seats to the left of Alice' in bob_pref",
  "bob_refuses_ethan = 'Ethan' in bob_pref and 'refuse' in bob_pref",
  "frankie_needs_david_or_ethan = 'David and Ethan' in frankie_pref and 'sit next to at least one' in frankie_pref",
  "ethan_across_bob_implies_david_right_alice = 'Ethan ends up sitting across from Bob' in clue and 'David has to sit two seats to the right of Alice' in clue",
  "",
  "guests = ['Alice', 'Bob', 'Charlie', 'David', 'Ethan', 'Frankie']",
  "n = len(guests)",
  "",
  "def is_adjacent(pos1, pos2, n):",
  "    return abs(pos1 - pos2) == 1 or abs(pos1 - pos2) == n-1",
  "",
  "def check_all_constraints(arrangement):",
  "    pos = {guest: i for i, guest in enumerate(arrangement)}",
  "    if is_adjacent(pos['Alice'], pos['Frankie'], n):",
  "        return False",
  "    if pos['Bob'] != (pos['Alice'] - 2) % n:",
  "        return False",
  "    if is_adjacent(pos['Bob'], pos['Ethan'], n):",
  "        return False",
  "    next_to_david = is_adjacent(pos['Frankie'], pos['David'], n)",
  "    next_to_ethan = is_adjacent(pos['Frankie'], pos['Ethan'], n)",
  "    if not (next_to_david or next_to_ethan):",
  "        return False",
  "    ethan_across_from_bob = abs(pos['Bob'] - pos['Ethan']) == 3",
  "    if ethan_across_from_bob:",
  "        if (pos['Alice'] + 2) % n != pos['David']:",
  "            return False",
  "    return True",
  "",
  "valid_arrangements = []",
  "for perm in permutations(guests):",
  "    if check_all_constraints(perm):",
  "        valid_arrangements.append(perm)",
  "",
  "charlie_neighbors = set()",
  "for arrangement in valid_arrangements:",
  "    charlie_pos = arrangement.index('Charlie')",
  "    left_neighbor = arrangement[(charlie_pos - 1) % n]",
  "    right_neighbor = arrangement[(charlie_pos + 1) % n]",
  "    neighbors = tuple(sorted([left_neighbor, right_neighbor]))",
  "    charlie_neighbors.add(neighbors)",
  "",
  "with open('results.txt', 'w') as f:",
  "    for pair in sorted(charlie_neighbors):",
  "        f.write(f\"{pair[0]}, {pair[1]}\\n\")",
  "EOF",
].join("\n")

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
