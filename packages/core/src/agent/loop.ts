import { newId } from "../protocol/ids.js"
import {
  newBlockId,
  type TextBlock, type ThinkingBlock, type ToolCallBlock, type ToolResultBlock, type NoteBlock, type Block,
} from "../protocol/blocks.js"
import {
  newMessage, newAssistantMessage, newToolMessage, mergeUsage,
  type Message, type StopReason, type Usage, type GrantedBy,
} from "../protocol/messages.js"
import { makeEvent, type AgentEvent, type CacheMissAttribution, type RunTrigger } from "../protocol/events.js"
import { diffFingerprints, fingerprintAssembled } from "./cache-attribution.js"
import type { LlmClient, LlmStreamEvent, ProviderMessage, ToolDefinition } from "../provider/types.js"
import { isContextOverflowError } from "../provider/overflow.js"
import type { ActiveSummary } from "../session/compaction.js"
import { toProviderMessages } from "./context.js"
import type { ToolExecutor } from "./tools.js"
import type { HookRunner } from "../hooks/types.js"
import { raceConfirmation, type ConfirmationResolution } from "../permissions/broker.js"

/** Gate verdict for one tool call: run it, refuse it, or ask a human. */
export type PermissionDecision =
  | { type: "allow"; reason: "safe" | "whitelist" | "session_grant" | "accept_edits" | "learned" | "sandboxed" | "trusted" }
  | { type: "deny"; reason: "blacklist" | "user_denied" | "timeout" | "readonly" | "mode"; noteText: string }
  | { type: "confirm"; confirmationId: string; noteText?: string }

/** Checked before every tool execution; missing gate == allow everything. */
export interface PermissionGate {
  check(toolCall: ToolCallBlock): Promise<PermissionDecision>
}

export interface RunInput {
  sessionId: string
  history: Message[]
  system: string
  userText: string
  trigger?: RunTrigger
  /**
   * Pre-built user message for this run (daemon-side composition): when set,
   * the loop uses it verbatim instead of synthesizing one from `userText`
   * (which is then ignored) — and does NOT persist it via onMessage. The
   * caller owns this message's persistence (either before calling, or inside
   * `AgentDeps.onUserMessage`, where RunManager appends memory/cron note blocks
   * and appends the finished message to the session log); re-persisting via
   * onMessage would write the same line twice.
   * Lifecycle events fire either way: `message.created` (the skeleton,
   * before use) and `message.completed` (after any `onUserMessage`
   * augmentation). `history` must not already contain this message.
   */
  userMessage?: Message
  /**
   * 运行起点的压缩视图（来自会话 meta）：生效时 upto（含）之前的原文
   * 不再发给模型，摘要上下文项由 toProviderMessages 垫在 messages[0]。
   */
  compaction?: ActiveSummary
}

export interface AgentDeps {
  llm: LlmClient
  model: string
  /** 供应商条目名（run.started 审计快照用；省略 = 默认条目/未知）。 */
  provider?: string
  /** 本 run 生效的权限模式（run.started 审计快照用；省略 = 未解析）。 */
  permissionMode?: import("../permissions/modes.js").PermissionMode
  /** Tool results kept verbatim in the provider view; undefined = keep all. */
  toolResultKeep?: number
  /** Per-request output cap (config entry `maxOutput`) sent as max_tokens; undefined = provider default. */
  maxTokens?: number
  /**
   * Tool-loop guard threshold: after this many IDENTICAL consecutive tool
   * executions (same tool + same args), a strategy reminder is appended to
   * the result the model sees. 0 disables the guard.
   */
  loopMaxRepeats?: number
  maxIterations?: number
  /** executors keyed by tool name; calls to unknown names come back as error results */
  tools?: Map<string, ToolExecutor>
  /**
   * tool schemas forwarded to the model so it can actually emit tool_calls.
   * TIERED DISCLOSURE: when `promotableDefs` is set this array is treated as
   * the ACTIVE set and may GROW mid-run — tool_search hands hit defs to
   * promote(), which appends here (and registers the executor), so the next
   * step's request carries the promoted tools. The array is the run's own
   * (assembled fresh per run); callers must not share it across runs.
   */
  toolDefs?: ToolDefinition[]
  /**
   * Deferred/directory pool for tiered disclosure: defs known by name (or
   * searchable) but not in the request until promoted. Absent = no tiering
   * (the tools array is the whole truth, as before).
   */
  promotableDefs?: ToolDefinition[]
  /**
   * Directory-tier names: in the searchable pool but callable DIRECTLY (the
   * system prompt lists them by name; runtime validation is the net).
   * Deferred names (the rest of the pool) stay unknown until promoted.
   */
  directNames?: Set<string>
  /** permission gate consulted before every tool execution */
  permissions?: PermissionGate
  /**
   * Answers confirmation.requested with a human verdict; "timeout" (or a
   * missing resolver) denies by timeout. The timeout never travels inside a
   * verdict object — the race answers the named "timeout" sentinel.
   */
  resolveConfirmation?(confirmationId: string): Promise<ConfirmationResolution | "timeout">
  /** how long a confirmation may sit unanswered before it denies (default 120s) */
  confirmTimeoutMs?: number
  /** abort guardrail: the run stops at the next checkpoint with stopReason "aborted" */
  signal?: AbortSignal
  /**
   * The attempt number `llm.started` reports. Defaults to 1 — a
   * fresh call — because wrapper-level retries happen INSIDE `deps.llm.stream()`
   * after `llm.started` was already emitted; the composition that owns those
   * retries (the daemon) passes a counter here so the number reflects its
   * retry state for any `llm.started` it can still influence. Additive
   * seam; unset behaves exactly like before.
   */
  llmAttempt?(): number
  /**
   * Cache miss attribution probe（R5）：同一会话的组装快照存取。load() 返回
   * 上次快照（JSON 串）或 null（无基准，如 daemon 重启后首次）；save() 保存
   * 本次快照。提供时 loop 在 llm-before 链之后对实际发送视图做指纹比对，
   * 变化原因随 llm.completed / llm.failed 的 cacheMiss 字段可见；不提供
   * （一次性辅助调用、裸引擎）则完全跳过。
   */
  cacheProbe?: { load(): string | null; save(snapshot: string): void }
  /**
   * The hook chain: the loop's behavior seams as named
   * positions. The assembly installs the builtin closures (former
   * onUserMessage / mapLlmMessages / steering / midRunCompaction /
   * onContextOverflow behaviors) and the user's file hooks here; the loop
   * only knows positions. Fatal-failure hooks propagate through this call —
   * each call site's existing catch path keeps its old error code.
   */
  hooks: HookRunner
  /** 省略budget（黄线值）透传给打包台：budget装不下的工具输出以省略占位符发送。 */
  tokenBudget?: number
  onEvent(e: AgentEvent): void
  onMessage(m: Message): void
}

export interface RunOutcome {
  stopReason: StopReason
  totalUsage: Usage
  messages: Message[]
}

/** One tool call from the current turn, plus its scheduled position and result. */
interface ToolEntry {
  call: ToolCallBlock
  result?: ToolResultBlock
  /** set when the permission gate refused the call; attached to the tool message */
  note?: NoteBlock
  /** why the call was allowed to run; attached to the tool message */
  grantedBy?: GrantedBy
  /** true once the executor actually ran (streaming events already emitted) */
  executed: boolean
}

function errorResult(callId: string, output: string): ToolResultBlock {
  return { id: newBlockId(), type: "tool_result", callId, status: "error", output, durationMs: 0 }
}

/**
 * Closest known name for an unknown-tool call (case-insensitive edit
 * distance ≤ 2): turns a bare "unknown tool" into a self-correcting hint so
 * the model can retry with a real tool instead of guessing again.
 */
function closestToolName(name: string, known: string[]): string | undefined {
  const a = name.toLowerCase()
  let best: string | undefined
  let bestDist = Number.POSITIVE_INFINITY
  for (const k of known) {
    const b = k.toLowerCase()
    // Classic DP levenshtein over two short strings.
    const prev = new Array<number>(b.length + 1)
    const cur = new Array<number>(b.length + 1)
    for (let j = 0; j <= b.length; j++) prev[j] = j
    for (let i = 1; i <= a.length; i++) {
      cur[0] = i
      for (let j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      }
      for (let j = 0; j <= b.length; j++) prev[j] = cur[j]!
    }
    const d = prev[b.length]!
    if (d < bestDist) {
      bestDist = d
      best = k
    }
  }
  return best !== undefined && bestDist <= 2 ? best : undefined
}

function errorMessage(err: unknown): string {
  return String((err as { message?: string } | null | undefined)?.message ?? err)
}

/** Result output for tool calls that never ran because the run aborted first. */
const NOT_RUN_OUTPUT = "run aborted before execution"

/**
 * Guardrail wrapper around an LLM stream: the moment the abort signal fires,
 * iteration stops instead of waiting for a (possibly hanging) stream to end.
 */
async function* streamWithAbort(
  stream: AsyncIterable<LlmStreamEvent>,
  signal: AbortSignal | undefined,
): AsyncGenerator<LlmStreamEvent> {
  if (!signal) { yield* stream; return }
  const it = stream[Symbol.asyncIterator]()
  const ABORT = "__aborted__"
  const abort = new Promise<typeof ABORT>((resolve) => {
    if (signal.aborted) resolve(ABORT)
    else signal.addEventListener("abort", () => resolve(ABORT), { once: true })
  })
  try {
    while (true) {
      const next: IteratorResult<LlmStreamEvent> | typeof ABORT = await Promise.race([it.next(), abort])
      if (next === ABORT || next.done) return
      yield next.value
    }
  } finally {
    // Not awaited: a generator hung mid-await would never settle its return.
    void it.return?.(undefined)
  }
}

export async function runAgent(input: RunInput, deps: AgentDeps): Promise<RunOutcome> {
  const runId = newId("run")
  const ctx = { sessionId: input.sessionId, runId }
  const maxIterations = deps.maxIterations ?? 500
  const emit = (e: AgentEvent) => deps.onEvent(e)
  // Tool-loop guard state: signature of the last executed call and its
  // consecutive repeat count, alive ACROSS turns (the guard detects a loop
  // that spans iterations). Same tool + same argsJson on the wire is
  // trigger-grade; a threshold of 0 skips the check entirely.
  const loopThreshold = deps.loopMaxRepeats ?? 5
  const loopState = { sig: "", count: 0 }

  emit(makeEvent("run.started", {
    trigger: input.trigger ?? "user",
    ...(deps.model !== "" ? { model: deps.model } : {}),
    ...(deps.provider !== undefined ? { provider: deps.provider } : {}),
    ...(deps.permissionMode !== undefined ? { permissionMode: deps.permissionMode } : {}),
  }, ctx))

  // User message lifecycle: created carries the
  // SKELETON before the message is used; the run-before hook chain then runs
  // (builtin: memory notes + persist + autoname; user hooks may rewrite),
  // and the loop completes the FULL message. Wire order: run.started →
  // message.created → note.emitted ×N → message.completed → llm.*, with
  // events trailing persisted state.
  let userMsg = input.userMessage ?? newMessage(input.sessionId, "user", [
    { id: newBlockId(), type: "text", text: input.userText } satisfies TextBlock,
  ])
  emit(makeEvent("message.created", { message: userMsg }, ctx))
  // A throwing hook or persistence sink must not leave run.started dangling
  // (invariant: a started run always reaches a terminal event —
  // same pattern as the provider-failure path). Unlike a failed assistant
  // message there is nothing to complete first — the user message carries no
  // stopReason — so the terminal event is run.failed directly, and runAgent
  // RESOLVES with a stopReason "error" outcome instead of rejecting. Fatal
  // hooks (the builtin persistence step) propagate through hooks.run and
  // land here as before.
  try {
    const rewritten = await deps.hooks.run("run-before", { message: userMsg })
    if (rewritten !== undefined) userMsg = rewritten
    if (input.userMessage === undefined) deps.onMessage(userMsg)
    emit(makeEvent("message.completed", { message: userMsg }, ctx))
  } catch (err) {
    emit(makeEvent("run.failed", {
      error: { code: "user_message_failed", message: errorMessage(err) },
    }, ctx))
    return { stopReason: "error", totalUsage: { inputTokens: 0, outputTokens: 0 }, messages: [...input.history, userMsg] }
  }

  const all: Message[] = [...input.history, userMsg]
  // 缓存字段初始 0（空和）：accumulator 的 0 是"还没加进任何输入"，与
  // "provider 报了 0"在 merge 里不可区分，但整个 accumulator 的暴露面由
  // anyUsageRecorded 门控（零完成时剥掉缓存字段 → 未知），假 0 不会外泄。
  // 折叠语义单源在 protocol 的 mergeUsage。
  let totalUsage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  // 是否有至少一次迭代收到了 message_done：零完成（零迭代 abort 等）时
  // run 级 usage 的缓存字段按未知处理，不把字面 0 当"已上报"写出。
  let anyUsageRecorded = false
  // run.completed 事件统一从这里发射：零完成时缓存字段按未知处理（字面 0
  // 的 accumulator 不外泄）；聚合非 undefined 的字段才出现在事件里。
  const outcomeUsage = (): Usage =>
    anyUsageRecorded
      ? totalUsage
      : { inputTokens: totalUsage.inputTokens, outputTokens: totalUsage.outputTokens }
  const emitRunCompleted = (stopReason: StopReason): void => {
    const u = outcomeUsage()
    emit(makeEvent("run.completed", {
      stopReason,
      usage: {
        inputTokens: u.inputTokens,
        outputTokens: u.outputTokens,
        ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: u.cacheReadTokens } : {}),
        ...(u.cacheWriteTokens !== undefined ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
      },
    }, ctx))
  }
  // 压缩视图（运行起点来自 input.compaction，之后可被 compaction-check /
  // overflow-rescue 位置的钩子替换）：生效时 upto（含）之前的原文不再发送，
  // 摘要上下文项由 toProviderMessages 垫在 messages[0]。all 里的原文不动——
  // 压缩只改“发什么给模型”，不改历史与持久化。
  let compacted = input.compaction
  // 本次迭代请求相对上次的前缀变化归因（cacheProbe 提供时计算；随
  // llm.completed / llm.failed 可见）。
  let lastMiss: CacheMissAttribution | undefined
  const buildMessages = async (): Promise<ProviderMessage[]> => {
    let msgs = all
    if (compacted !== undefined) {
      const base = all.findIndex((m) => m.id === compacted!.upto)
      if (base >= 0) msgs = all.slice(base + 1)
    }
    const provider = toProviderMessages(msgs, {
      ...(deps.toolResultKeep === undefined ? {} : { toolResultKeep: deps.toolResultKeep }),
      ...(deps.tokenBudget === undefined ? {} : { tokenBudget: deps.tokenBudget }),
      ...(compacted === undefined ? {} : { summary: compacted }),
    })
    // llm-before 改写链（技能指名的隐式包装是内置使用者）：返回什么发什么，
    // 持久化、事件流与 outcome 一概不动。currentUserText 供改写型钩子锚定
    // 本轮用户消息（steer 插话后"最后一条 user"不再是本轮消息）。带包装的
    // 消息在 toProviderMessages 已按 llmText 重放，锚定值必须用同一字节才
    // 匹配得上；无包装时用原文块（钩子在无包装载荷下原样返回，不使用该值）。
    const final =
      (await deps.hooks.run("llm-before", {
        messages: provider,
        currentUserText: userMsg.llmText ?? userMsg.blocks.find((b) => b.type === "text")?.text ?? "",
      })) ?? provider
    if (deps.cacheProbe) {
      const fp = fingerprintAssembled(input.system, final, deps.toolDefs ?? [])
      const prev = deps.cacheProbe.load()
      lastMiss = prev === null ? undefined : diffFingerprints(prev, fp) ?? undefined
      deps.cacheProbe.save(fp)
    }
    return final
  }

  // Abort guardrail for a signal that fires when no message from the current
  // iteration exists (e.g. between iterations, or before the run started):
  // nothing was generated, so no assistant message is synthesized — persisting
  // an empty assistant message would be forwarded as empty content by
  // toProviderMessages on the next run, which some providers reject. A partial
  // message from a mid-stream abort takes the post-stream path instead.
  const finishAborted = (): RunOutcome => {
    emitRunCompleted("aborted")
    return { stopReason: "aborted", totalUsage: outcomeUsage(), messages: all }
  }

  for (let iter = 0; iter < maxIterations; iter++) {
    // Abort checkpoint: never start another LLM call after an abort.
    if (deps.signal?.aborted) return finishAborted()

    // llm.started attempt: 1 for a fresh call. Wrapper-level
    // retries happen inside deps.llm.stream() (withRetry) and surface
    // through the composition's own onRetry sink — when that composition
    // tracks the attempt number, it feeds it back via deps.llmAttempt.
    const attempt = deps.llmAttempt?.() ?? 1
    emit(makeEvent("llm.started", { model: deps.model, attempt }, ctx))
    const startedAt = Date.now()

    // Assistant skeleton exists before the first streaming event so every
    // block/delta event can carry the real messageId.
    const assistant = newAssistantMessage(input.sessionId, deps.model, [])
    emit(makeEvent("message.created", { message: assistant }, ctx))

    const texts: TextBlock[] = []
    const thinkings: ThinkingBlock[] = []
    // Tool calls aggregated by provider index; insertion order == model order.
    const toolCalls = new Map<number, ToolCallBlock>()
    let curText: TextBlock | null = null
    let curThinking: ThinkingBlock | null = null
    let stopReason: StopReason = "end_turn"
    let usage: Usage = { inputTokens: 0, outputTokens: 0 }
    // 仅在收到 message_done（provider 完整回报 usage）的迭代参与 run 级聚合：
    // 流死亡 / abort 的迭代手里没有真实数据，参与聚合会把已上报的迭代一起
    // 毒化成"未知"（历史缺陷：一次中断丢掉整 run 的缓存记录）。
    let usageRecorded = false
    // Set when deps.llm.stream() threw for good (the retry wrapper gave up):
    // the run then terminates through the error lifecycle below instead of
    // rejecting — 只有 provider 彻底失败才终止 run.
    let streamError: unknown
    // 超限自愈：流失败且一个事件都没收到（零输出）且判定为上下文
    // 超限时，经 overflow-rescue 位置换压缩视图整次重发——恰好一次。已收到过任何
    // 事件的流失败不重试（半截输出无法干净重来）。重试静默进行：不额外发
    // llm.started / llm.failed；失败尝试也从未发过任何 *.created（没收到事件才
    // 允许重试），故重置累积器即可无痕重来。
    let streamed = false
    for (let tryIdx = 0; ; tryIdx++) {
      texts.length = 0
      thinkings.length = 0
      toolCalls.clear()
      curText = null
      curThinking = null
      streamed = false
      streamError = undefined
      stopReason = "end_turn"
      usage = { inputTokens: 0, outputTokens: 0 }
      usageRecorded = false
      // single 压缩档的检查位（pre-request 位置）：每次组装请求前同步判定，
      // 含首次请求——compaction-check 只在工具批次后触发，首次请求前没有检查
      // 点。与 compaction-check 同一应用方式：非 null 视图换压缩视图，从本请求
      // 起生效（buildMessages）。失败不补救（省略保底）。
      try {
        const pre = await deps.hooks.run("pre-request", {})
        if (pre !== null && pre !== undefined) compacted = pre
      } catch { /* 压缩失败不补救：省略保底 */ }
      try {
        for await (const ev of streamWithAbort(deps.llm.stream({
          model: deps.model,
          system: input.system,
          messages: await buildMessages(),
          tools: deps.toolDefs ?? [],
          ...(deps.maxTokens === undefined ? {} : { maxTokens: deps.maxTokens }),
          // 主循环恒传：同会话请求路由到同一缓存分片（subagent经同一路径，
          // 自然用自己的 sessionId，不继承父会话）。一次性辅助调用不经
          // runAgent，默认该字段即零缓存标记。
          promptCache: { key: input.sessionId },
          // 取消信号接进 HTTP 请求：abort 时底层连接立即断开，不再延续到
          // 流自然结束或请求超时（streamWithAbort 只保证停止读取）。
          ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        }), deps.signal)) {
          // Abort checkpoint: stop consuming the stream the moment the signal fires.
          if (deps.signal?.aborted) break
          streamed = true
          if (ev.type === "text_delta") {
            if (!curText) {
              curText = { id: newBlockId(), type: "text", text: "" }
              emit(makeEvent("text.created", { messageId: assistant.id, block: curText }, ctx))
            }
            curText.text += ev.delta
            emit(makeEvent("text.delta", { messageId: assistant.id, blockId: curText.id, delta: ev.delta }, ctx))
          } else if (ev.type === "thinking_delta") {
            if (!curThinking) {
              curThinking = { id: newBlockId(), type: "thinking", text: "" }
              emit(makeEvent("thinking.created", { messageId: assistant.id, block: curThinking }, ctx))
            }
            curThinking.text += ev.delta
            emit(makeEvent("thinking.delta", { messageId: assistant.id, blockId: curThinking.id, delta: ev.delta }, ctx))
          } else if (ev.type === "tool_call_started") {
            const block: ToolCallBlock = {
              id: newBlockId(), type: "tool_call",
              callId: ev.callId, name: ev.name, args: undefined, argsJson: "",
            }
            toolCalls.set(ev.index, block)
            emit(makeEvent("tool_call.created", { messageId: assistant.id, block }, ctx))
          } else if (ev.type === "tool_call_delta") {
            const block = toolCalls.get(ev.index)
            if (block) {
              block.argsJson += ev.delta
              emit(makeEvent("tool_call.delta", { messageId: assistant.id, blockId: block.id, delta: ev.delta }, ctx))
            }
          } else if (ev.type === "message_done") {
            stopReason = ev.stopReason
            usage = ev.usage
            usageRecorded = true
          }
        }
      } catch (err) {
        streamError = err
        stopReason = "error"
      }
      const overflowRetry = tryIdx === 0 && streamError !== undefined && !streamed
        && deps.signal?.aborted !== true
        && isContextOverflowError(streamError) && deps.hooks.has("overflow-rescue")
      if (!overflowRetry) break
      let next: ActiveSummary | null = null
      try {
        next = (await deps.hooks.run("overflow-rescue", { error: errorMessage(streamError) })) ?? null
      } catch { next = null }
      if (next === null) break
      // 钩子 await 期间的 abort 窄窗口：急救压缩可能正好在信号触发后归并完、
      // 返回了有效视图——此刻信号已中止，重发注定立刻被拆（下一轮迭代的
      // abort 检查点保底），但主动检查能省下一次注定无用的模型调用。
      if (deps.signal?.aborted) break
      compacted = next // 换压缩视图，整次重发一次
    }
    if (curText) texts.push(curText)
    if (curThinking) thinkings.push(curThinking)
    // Abort checkpoint (post-stream): an aborted stream has no message_done, so
    // stamp the current assistant message here and fall through to the terminal
    // path below (message.completed + run.completed with stopReason "aborted").
    if (deps.signal?.aborted) stopReason = "aborted"
    // 字段级聚合：只有收到 message_done 的迭代参与（见 usageRecorded 声明）；
    // 参与的迭代里任一次缺该字段 → run 级 undefined（宁记未知，不把"不知道"
    // 混成 0 或部分和）。
    if (usageRecorded) {
      totalUsage = mergeUsage(totalUsage, usage)
      anyUsageRecorded = true
    }
    // A failed call is terminated by llm.failed, not llm.completed — the
    // degenerate created→delta→completed triple only completes what streamed.
    if (streamError === undefined) {
      const latencyMs = Date.now() - startedAt
      assistant.latencyMs = latencyMs
      emit(makeEvent("llm.completed", { usage, stopReason, latencyMs, ...(lastMiss ? { cacheMiss: lastMiss } : {}) }, ctx))
      void deps.hooks.run("llm-after", {
        // 透传整个 Usage（含缓存字段）——这是外部钩子的协议面，裁掉字段会让
        // 外部永远见不到缓存指标。
        usage,
        stopReason,
        latencyMs,
      }).catch(() => { /* llm-after has no fatal builtins; observation must not disturb the run */ })
    }

    // argsJson is only complete after the stream ends — parse now, in model order.
    // Parse failures never execute: they come back as error tool_results.
    const entries: ToolEntry[] = []
    // A stream that died mid-tool-call leaves dangling tool_call blocks whose
    // results can never exist; an assistant tool_call not followed by its tool
    // message makes OpenAI-compat APIs reject the next request with a 400.
    const dangling = stopReason === "aborted" || stopReason === "error"
    for (const call of toolCalls.values()) {
      const entry: ToolEntry = { call, executed: false }
      if (dangling) {
        // Synthesize rather than drop the blocks (choice documented): the
        // partial tool_call stays visible in history, and the explicit error
        // results below keep the provider view free of unpaired toolCalls.
        // No tool_call.completed — the degenerate streaming triple never
        // completed for a call whose args stream was cut short.
        entry.result = errorResult(
          call.callId,
          stopReason === "aborted" ? NOT_RUN_OUTPUT : "llm call failed before execution",
        )
        entries.push(entry)
        continue
      }
      try {
        // A tool call with no arguments stream at all leaves argsJson "" —
        // treat it as an empty object (no-args calls must not fail).
        call.args = JSON.parse(call.argsJson || "{}")
        emit(makeEvent("tool_call.completed", { messageId: assistant.id, block: call }, ctx))
      } catch {
        entry.result = errorResult(call.callId, "invalid tool args json")
        // The created→delta→completed lifecycle: completed fires on the
        // parse-failure path too, carrying the raw (unparseable) block.
        emit(makeEvent("tool_call.completed", { messageId: assistant.id, block: call }, ctx))
      }
      // Unknown tool names likewise never execute. When a defined tool is
      // lexically close, point at it — the model can self-correct instead of
      // guessing a second time.
      if (!entry.result && !(deps.tools?.has(call.name) ?? false)) {
        const known = [...(deps.toolDefs ?? []).map((d) => d.name), ...(deps.promotableDefs ?? []).map((d) => d.name)]
        const closest = closestToolName(call.name, known)
        entry.result = errorResult(
          call.callId,
          closest === undefined
            ? `unknown tool: ${call.name}`
            : `unknown tool: ${call.name} (closest available: ${closest})`,
        )
      }
      entries.push(entry)
    }

    const blocks: Block[] = [...thinkings, ...texts, ...[...toolCalls.values()]]
    // Truncation guardrail: when this is the last allowed iteration and the
    // loop is about to continue into a tool turn it will never take, explain
    // on THIS assistant message why the run stopped without a final answer —
    // the note must be attached BEFORE onMessage so an eagerly-serializing
    // sink (the session store's JSONL) persists it as part of the message.
    let truncationNote: NoteBlock | undefined
    if (iter === maxIterations - 1 && stopReason === "tool_use" && entries.length > 0) {
      truncationNote = {
        id: newBlockId(), type: "note", kind: "system",
        text: `已达最大迭代次数（${maxIterations}），本轮运行被截断`,
      }
      blocks.push(truncationNote)
    }
    // An assistant that produced no blocks at all (empty stream, or a failure
    // before the first token) is dropped: no onMessage, no message.completed —
    // the message.created that is already out simply never lands. Persisting
    // it would forward an empty assistant message to the provider next run.
    if (blocks.length > 0) {
      assistant.blocks = blocks
      assistant.usage = usage
      assistant.stopReason = stopReason
      for (const b of blocks) {
        if (b.type === "text") emit(makeEvent("text.completed", { messageId: assistant.id, block: b }, ctx))
        else if (b.type === "thinking") {
          emit(makeEvent("thinking.completed", { messageId: assistant.id, block: b }, ctx))
          void deps.hooks.run("think-after", { block: b }).catch(() => { /* observation only */ })
        }
      }
      if (truncationNote) {
        emit(makeEvent("note.emitted", { messageId: assistant.id, block: truncationNote }, ctx))
      }
      // Persist before announcing: events must reflect persisted state, and an
      // eagerly-serializing onMessage (the session store's JSONL) stores exactly this message.
      deps.onMessage(assistant)
      emit(makeEvent("message.completed", { message: assistant }, ctx))
      all.push(assistant)
    }

    // Dangling tool calls (aborted/error stream): persist the synthesized
    // error tool_results as their own tool message so the history never ends
    // an assistant tool_call without a tool message (see the comment above).
    if (dangling && entries.length > 0) {
      const toolMsg = newMessage(input.sessionId, "tool", [])
      emit(makeEvent("message.created", { message: toolMsg }, ctx))
      toolMsg.blocks = entries.map((e) => e.result!)
      for (const b of toolMsg.blocks) {
        emit(makeEvent("tool_result.created", { messageId: toolMsg.id, block: b }, ctx))
        emit(makeEvent("tool_result.completed", { messageId: toolMsg.id, block: b }, ctx))
      }
      deps.onMessage(toolMsg)
      emit(makeEvent("message.completed", { message: toolMsg }, ctx))
      all.push(toolMsg)
    }

    if (stopReason === "end_turn") {
      emitRunCompleted(stopReason)
      return { stopReason, totalUsage: outcomeUsage(), messages: all }
    }

    // Provider failure: the stream died for good — bad key,
    // prolonged 5xx, network; anything the retry wrapper exhausted itself on.
    // Partial content was persisted above with stopReason "error"; terminate
    // the run. runAgent resolves — it never rejects for provider errors.
    if (stopReason === "error") {
      const error = { code: "llm_error", message: errorMessage(streamError) }
      emit(makeEvent("llm.failed", { error, willRetry: false, ...(lastMiss ? { cacheMiss: lastMiss } : {}) }, ctx))
      emit(makeEvent("run.failed", { error }, ctx))
      return { stopReason: "error", totalUsage: outcomeUsage(), messages: all }
    }

    if (stopReason === "tool_use" && entries.length > 0) {
      await runToolTurn(entries, { input, deps, emit, ctx, all, loop: loopState, threshold: loopThreshold })
      // 迭代边界中途压缩（compaction-check 位置）：工具批次
      // 完成后、引导注入之前。返回 null/undefined = 不压/已取消/失败，照常继续；
      // 抛出错误（skip 语义下不会发生，防御保留）同样照常继续（压缩失败不补救，
      // 省略保底）。非 null 视图从下一次请求起生效（buildMessages）。
      try {
        const next = await deps.hooks.run("compaction-check", {})
        if (next !== null && next !== undefined) compacted = next
      } catch { /* 压缩失败不补救：省略保底 */ }
      // Steering drain（turn-boundary 位置）：工具批次后、下一次
      // llm.stream 前。取到的消息按序注入：created → persist(onMessage) →
      // completed → steered。fatal 钩子（内置 steering-drain）抛出错误按原语义终止
      // run（run.failed "steering_failed"，resolve stopReason "error"）。
      let steerMsgs: Message[] = []
      try {
        const injected = await deps.hooks.run("turn-boundary", {})
        if (injected !== undefined) steerMsgs = injected
      } catch (err) {
        emit(makeEvent("run.failed", { error: { code: "steering_failed", message: errorMessage(err) } }, ctx))
        return { stopReason: "error", totalUsage: outcomeUsage(), messages: all }
      }
      for (const m of steerMsgs) {
        emit(makeEvent("message.created", { message: m }, ctx))
        try {
          deps.onMessage(m)
        } catch (err) {
          emit(makeEvent("run.failed", { error: { code: "steering_failed", message: errorMessage(err) } }, ctx))
          return { stopReason: "error", totalUsage: outcomeUsage(), messages: all }
        }
        emit(makeEvent("message.completed", { message: m }, ctx))
        emit(makeEvent("message.steered", { messageId: m.id }, ctx))
        all.push(m)
      }
      continue
    }

    // max_tokens / stop_sequence / content_filter / aborted, or a tool_use
    // with no calls at all — terminate the run.
    emitRunCompleted(stopReason)
    return { stopReason, totalUsage: outcomeUsage(), messages: all }
  }

  // The loop exhausted maxIterations mid tool-turn. The truncation note was
  // already attached to — and persisted with — the final assistant message in
  // the last iteration (pre-persist, see above), so both the user and the
  // next run's model see why the run stopped without a final answer.
  emit(makeEvent("run.failed", { error: { code: "max_iterations", message: `exceeded ${maxIterations} iterations` } }, ctx))
  return { stopReason: "error", totalUsage: outcomeUsage(), messages: all }
}

/** Execute one turn's batch of tool calls and append the ordered tool message. */
async function runToolTurn(
  entries: ToolEntry[],
  o: {
    input: RunInput
    deps: AgentDeps
    emit(e: AgentEvent): void
    ctx: { sessionId: string; runId: string }
    all: Message[]
    /** Cross-turn loop-guard state, owned by runAgent. */
    loop: { sig: string; count: number }
    /** Guard threshold (0 = off), resolved once in runAgent. */
    threshold: number
  },
): Promise<void> {
  const { input, deps, emit, ctx, all, loop, threshold } = o

  // The tool message skeleton exists before execution so tool_result.delta
  // events during execution carry the real messageId.
  const toolMsg = newToolMessage(input.sessionId, [])
  emit(makeEvent("message.created", { message: toolMsg }, ctx))

  // Permission gate: every executable call is checked before it
  // runs, in model order (confirmations reach the human one at a time).
  // Refused calls become error results + a note block on this tool message;
  // the loop itself continues so the model can react to the refusal.
  const confirmTimeoutMs = deps.confirmTimeoutMs ?? 300_000
  for (const entry of entries) {
    if (entry.result) continue // invalid args / unknown tool never reach the gate
    // Abort checkpoint: stop gating — and thereby executing — anything further.
    if (deps.signal?.aborted) break
    // tool-before：观察位 + 失败否决权。声明 failure:"deny" 的钩子失败时，
    // 本次工具调用被拒绝（fail-closed 自选档，fail-closed = 失败宁可不放行）；
    // 其余失败照旧跳过。裁决（权限网关 + 确认）仍是引擎控制流，钩子返回值
    // 不参与裁决。
    const gate = await deps.hooks.runGate("tool-before", { toolCall: entry.call })
    if (gate.denied) {
      const text = `钩子 ${gate.hook} 失败，操作未执行：${gate.error}`
      entry.result = errorResult(entry.call.callId, text)
      entry.note = { id: newBlockId(), type: "note", kind: "denied", text }
      continue
    }
    const decision = deps.permissions
      ? await deps.permissions.check(entry.call)
      : { type: "allow" as const, reason: "safe" as const }
    if (decision.type === "allow") {
      entry.grantedBy = decision.reason
      continue
    }
    if (decision.type === "deny") {
      entry.result = errorResult(entry.call.callId, decision.noteText)
      entry.note = {
        id: newBlockId(), type: "note",
        kind: decision.reason === "timeout" ? "timeout" : "denied",
        text: decision.noteText,
      }
      continue
    }
    // confirm: ask a human, deny on rejection or timeout.
    emit(makeEvent("confirmation.requested", {
      confirmationId: decision.confirmationId,
      toolCall: entry.call,
      risk: deps.tools!.get(entry.call.name)!.risk,
      expiresAt: new Date(Date.now() + confirmTimeoutMs).toISOString(),
      ...(decision.noteText === undefined ? {} : { noteText: decision.noteText }),
    }, ctx))
    const resolution = await raceConfirmation(
      deps.resolveConfirmation?.(decision.confirmationId) ?? Promise.resolve("timeout" as const),
      confirmTimeoutMs,
      deps.signal,
    )
    if (resolution === "aborted") {
      // An abort during the wait is NOT a timeout-deny: no
      // confirmation.resolved is emitted (the confirmation never resolved);
      // the entry gets an explicit not-run result below and the run finishes
      // aborted at the next checkpoint.
      break
    }
    // A timeout is the race's named sentinel, not a verdict object; the wire
    // event reports it as decision/by "timeout".
    const timedOut = resolution === "timeout"
    emit(makeEvent("confirmation.resolved", {
      confirmationId: decision.confirmationId,
      decision: timedOut ? "timeout" : resolution.decision,
      by: timedOut ? "timeout" : resolution.by,
    }, ctx))
    if (!timedOut && resolution.decision !== "reject") {
      entry.grantedBy = "confirmed"
      continue
    }
    const text = timedOut ? "确认超时，操作未执行" : "用户拒绝了该操作"
    entry.result = errorResult(entry.call.callId, text)
    entry.note = {
      id: newBlockId(), type: "note",
      kind: timedOut ? "timeout" : "denied",
      text,
    }
  }

  const runOne = async (entry: ToolEntry): Promise<ToolResultBlock> => {
    const executor = deps.tools!.get(entry.call.name)!
    const block: ToolResultBlock = {
      id: newBlockId(), type: "tool_result",
      callId: entry.call.callId, status: "ok", output: "", durationMs: 0,
    }
    emit(makeEvent("tool_result.created", { messageId: toolMsg.id, block }, ctx))
    const startedAt = performance.now()
    try {
      const res = await executor.execute(entry.call.args, {
        // The run's abort signal reaches executors too (parent-stop-child-stop
        // for subagent_run; long-running tools cut short at the next checkpoint).
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        onOutput(delta) {
          block.output += delta
          emit(makeEvent("tool_result.delta", { messageId: toolMsg.id, callId: entry.call.callId, delta }, ctx))
        },
        // Tiered disclosure: tool_search promotes hit defs into the active
        // set — next step's request carries them; calls stay individually
        // validated/audited (no dispatcher bridge). Best-effort: a promotion
        // failure must not fail the search call itself.
        ...(deps.promotableDefs === undefined
          ? {}
          : {
              promote: (defs) => {
                const active = deps.toolDefs ?? (deps.toolDefs = [])
                // Executors for pool tools are registered in the tools map
                // up front (the assembly adds every pool def's executor), so
                // promotion only needs the def in the active schema list.
                for (const def of defs) {
                  if (active.some((d) => d.name === def.name)) continue
                  active.push(def)
                }
              },
            }),
      })
      block.status = res.status
      block.output = res.output
      if (res.data !== undefined) block.data = res.data
    } catch (err) {
      block.status = "error"
      block.output = errorMessage(err)
    }
    // Loop guard (after execution, before completed is emitted so events and
    // history stay consistent): identical consecutive executions append a
    // strategy reminder the model sees on its next read of the result.
    if (threshold > 0) {
      const sig = `${entry.call.name}\u0000${entry.call.argsJson}`
      if (sig === loop.sig) loop.count += 1
      else { loop.sig = sig; loop.count = 1 }
      if (loop.count >= threshold) {
        block.output += `\n<system-reminder kind="loop-guard">同一个工具调用（${entry.call.name}）已连续重复 ${loop.count} 次，可能在空转。请停止重复：核对参数与前置条件、换一种做法，或直接向用户说明。</system-reminder>`
      }
    }
    block.durationMs = performance.now() - startedAt
    emit(makeEvent("tool_result.completed", { messageId: toolMsg.id, block }, ctx))
    await deps.hooks.run("tool-after", { toolCall: entry.call, result: block })
    return block
  }

  // Tiered disclosure enforcement: with a searchable pool present, a call
  // to an executor that is NEITHER in the active defs NOR a directory-tier
  // direct name is a deferred tool the model has not promoted — answer as
  // unknown-tool with the search hint instead of executing it. Without a
  // pool, the executor map is the whole truth (as before).
  if (deps.promotableDefs !== undefined) {
    // deps.tools keys are always callable: that map is the caller's explicit
    // executor seam (per-name overrides AND hand-injected test tools) — the
    // tier system governs the builtin+MCP catalog, not what the caller wired.
    const callable = new Set([
      ...(deps.toolDefs ?? []).map((d) => d.name),
      ...(deps.directNames ?? []),
      ...(deps.tools?.keys() ?? []),
    ])
    for (const e of entries) {
      if (e.result) continue
      if ((deps.tools?.has(e.call.name) ?? false) && !callable.has(e.call.name)) {
        e.result = errorResult(
          e.call.callId,
          `unknown tool: ${e.call.name}（该工具未加入本 run 可用集，可用 tool_search 检索后调用）`,
        )
      }
    }
  }

  // Scheduling: parallel tools run concurrently; serial tools run
  // one-by-one after every other tool has settled, so they never overlap
  // anything. Results are written back in model order either way.
  const execEntries = entries.filter((e) => !e.result)
  const isSerial = (e: ToolEntry) => deps.tools!.get(e.call.name)!.concurrency === "serial"
  const parallel = execEntries.filter((e) => !isSerial(e))
  const serial = execEntries.filter((e) => isSerial(e))

  // Abort checkpoint: stop SCHEDULING tools once aborted; tools that already
  // started are still allowed to settle (the allSettled / awaited serial
  // calls below), then the run finishes aborted at the loop's next checkpoint.
  const toLaunch = deps.signal?.aborted ? [] : parallel
  const settled = await Promise.allSettled(toLaunch.map((e) => runOne(e)))
  toLaunch.forEach((e, i) => {
    const s = settled[i]!
    if (s.status === "fulfilled") {
      e.result = s.value
      e.executed = true
    } else {
      // runOne catches executor errors, so this is defensive only.
      e.result = errorResult(e.call.callId, errorMessage(s.reason))
    }
  })
  for (const e of serial) {
    if (deps.signal?.aborted) break
    e.result = await runOne(e)
    e.executed = true
  }

  // Anything still resultless (an abort stopped it before execution) gets an
  // explicit not-run error so the tool message stays complete.
  for (const e of entries) {
    if (!e.result) e.result = errorResult(e.call.callId, NOT_RUN_OUTPUT)
  }

  // Non-executed results (invalid args / unknown tool) get their lifecycle
  // events here; executed ones already streamed theirs.
  for (const e of entries) {
    if (e.executed || !e.result) continue
    emit(makeEvent("tool_result.created", { messageId: toolMsg.id, block: e.result }, ctx))
    emit(makeEvent("tool_result.completed", { messageId: toolMsg.id, block: e.result }, ctx))
  }

  // Refusal notes ride along on the tool message (after the results, which
  // stay in model order for the model) and are announced via note.emitted.
  const notes = entries.map((e) => e.note).filter((n): n is NoteBlock => n !== undefined)
  const grants: Record<string, GrantedBy> = {}
  for (const e of entries) if (e.grantedBy !== undefined) grants[e.call.callId] = e.grantedBy
  toolMsg.blocks = [...entries.map((e) => e.result!), ...notes]
  if (Object.keys(grants).length > 0) toolMsg.grantedBy = grants
  for (const note of notes) {
    emit(makeEvent("note.emitted", { messageId: toolMsg.id, block: note }, ctx))
  }
  // Persist before announcing (see the assistant path): events must reflect
  // persisted state.
  deps.onMessage(toolMsg)
  emit(makeEvent("message.completed", { message: toolMsg }, ctx))
  all.push(toolMsg)
}
