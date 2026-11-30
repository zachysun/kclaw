# storage — 路径、配置与会话持久化

所有写入磁盘的数据的基础：根目录解析、配置读取、JSONL 读写与会话事件流。本篇讲目录布局、config 全量字段、各类文件的位置与写入方式；会话事件的内容形状见 [protocol](./protocol.md)。

## 作用

`packages/core/src/storage/` 是所有持久化（把数据写入磁盘长期保存）的基础：`paths.ts` 解析 kclaw 的根目录与目录树（`KCLAW_HOME` 环境变量可整体重定向）；`config.ts` 读写 `config.json`（用户配置与默认值深合并）；`jsonl.ts` 提供 JSONL 文件（一行一个 JSON 对象的文本格式）的追加、读取与崩溃修复，是会话事件流 `events.jsonl`（唯一权威数据）与运行态队列 `queue.jsonl` 的底层。会话目录结构与 `meta.json` 由 `SessionStore`（`packages/core/src/session/store.ts`）负责；`daemon.json` 和 `token` 两个文件由 server 侧产生，本文一并说明用途。

---

## 设计决策

- **单一根目录容纳全部状态。** 配置、会话、记忆、任务、附件、日志全在同一个根目录下，根目录可以整体重定向，解析顺序是：显式参数 > `KCLAW_HOME` 环境变量 > `~/.kclaw`。环境变量的空白字符串视为未设置：用 `??` 判断时，空串会被当成有效值，导致所有路径变成相对当前目录的路径，无法回退到 `~/.kclaw`（实现见 `envHome()`）。
- **只建目录，不建文件。** `resolvePaths` 用 `mkdirSync(recursive)` 创建目录树，但 `config.json`、`cron.db` 等文件只是路径字符串，不在这里创建，文件由各自的所有者在首次写入时产生（`SessionStore`/`MemorySystem`/`CronScheduler` 的构造函数建目录并初始化自己的数据库）。
- **配置深合并，默认值永不被污染。** `loadConfig` 把文件内容深合并到默认值上，且两个分支都从 `structuredClone(defaultConfig)` 开始。否则返回值会与导出的 `defaultConfig` 共享嵌套引用，调用方任意一处 `cfg.permissions.allow.push()` 都会改掉进程级的默认值。合并规则（`deepMerge`）：普通对象按键递归合并，数组与标量整体替换，`undefined` 跳过，两个输入都不被修改。
- **配置无效时直接报错。** `config.json` 解析失败直接抛出错误（`invalid json in <path>: ...`），文件内容不是对象映射也抛出错误。不做静默回退：悄悄改用默认值意味着用户配置的权限规则在无提示的情况下失效，比启动失败更危险。文件缺失或内容为空则返回默认值，这是首次使用的正常路径。
- **`config.json` 是唯一的形态配置文件，密钥另存 `credentials.json`。** 读取只认 `config.json`；写入（CLI wizard、WebUI 保存）也只写 `config.json`，权限 0600。密钥类字段（provider 条目的 `apiKey`、`web.tavilyApiKey`）经 `saveConfig` 时**不写入 config.json**，它们写进同目录的 `credentials.json`（0600），config.json 里留空串。`credentials.json` 的形状：`{ providers: { <条目名>: { apiKey } }, web: { tavilyApiKey? } }`。`loadConfig` 读入 config 后把凭据文件里的值合并回来；同一条目两边都有值时**凭据文件优先**（config 里内联的 key 在下一次保存时移入凭据文件；指向已删除条目的引用忽略）。凭据文件损坏时警告并当空文件处理（不阻止启动）。`saveConfig` **始终**重写凭据文件（含空对象）：provider 删除后它的 key 必须同时离开磁盘，不能留一份陈旧文件继续生效。
- **会话事件流只追加，且兼容崩溃。** 事件只追加、从不改写历史行（运行态队列 `queue.jsonl` 是例外，整文件重写，见下文）。崩溃可能留下的残缺是「最后一行只写了一半」（torn line，断尾行）：读取时丢弃断尾行（崩溃产物，最多丢一条事件）；写新行之前先修复断尾，否则新行会拼接在半行后面，读取时两条会一起被丢弃。

---

## 目录树（`KclawPaths`）

```ts
// packages/core/src/storage/paths.ts
export function resolvePaths(home?: string): KclawPaths
```

| 路径 | 用途 | 写入方 |
|------|------|--------|
| `<home>/config.json` | 全部形态配置（见下节；密钥字段保存后恒为空串） | CLI wizard 与 WebUI Model 页的 provider 管理路由（均经 `saveConfig`）；用户手写 |
| `<home>/credentials.json` | 密钥文件（0600）：provider 条目 apiKey 与 web.tavilyApiKey 的实际存放处，`loadConfig` 合并回内存配置 | `saveConfig`（每次保存配置时重写）；用户手写亦可 |
| `<home>/permissions.yaml` | 全局权限规则：在人工确认里选「总是允许」后保存下来的收紧 allow 规则；项目档在工作区 `.kclaw/permissions.yaml`（见下文「保存的权限规则」一节） | run 组装的 `resolveConfirmation`（`packages/core/src/agent/run-assembly.ts`，global 裁决时写入）；用户手写亦可 |
| `<home>/mcp.json` | 全局组（所有项目共享）的 MCP server 配置（WebUI 的 MCP 页增删改写入这里）；各项目自己的配置在 `<项目>/.kclaw/mcp.json`（见 [mcp](./mcp.md) 与下文「项目 mcp.json」一节） | daemon 的 McpManager persist（global 组集中写入）；用户手写亦可 |
| `<home>/AGENTS.md` | agent 人格设定，非空则作为系统提示的一部分（stable 段的基础文本）；每次运行拼装的完整系统提示以 `system` 事件按 stable/live 两段全量记录 | 用户手写；daemon 启动时读 |
| `<home>/memory/global/` | L2 全局认知（persona.md、wiki/、rule/ 的 markdown，以文件为准） | MemorySystem / 用户手写 |
| `<home>/memory/projects/<id>/` | L1 项目情节（`<topic>.md` 主题线、workdir.txt、MEMORY.md、state.json、vectors.db） | MemorySystem / 用户手写 |
| `<home>/skills/` | 全局技能目录（每个子目录是一个技能，含 `SKILL.md`；软链接穿透加载；`.links.json` 旁挂文件记录复用链接与自定义检测目录；项目级技能在工作区 `.kclaw/skills/`，见 [skills](./skills.md)） | 用户手写或经技能页复用写入；每个 run 重新扫描读取 |
| `<home>/hooks/` | 用户 hook 目录（每个文件是一个 hook，`export const hook` + default 函数；见 [hooks](./hooks.md)） | 用户手写；每个 run 重新扫描读取 |
| `<home>/sessions/<id>/` | 每会话一个目录（events.jsonl + meta.json + queue.jsonl，分工见下节） | SessionStore（events.jsonl 是唯一权威数据、meta.json 是派生摘要、queue.jsonl 是运行态、整文件重写） |
| `<home>/cron.db` | 定时任务表 | CronScheduler |
| `<home>/usage.db` | 每次 LLM 运行的 token 用量记录 | UsageStore |
| `<home>/attachments/<id>/` | 附件外存目录（每会话一个子目录） | server 上传路由 `routes/attachments.ts`；运行时只读挂载 |
| `<home>/spill/` | 工具输出溢出目录：bash / web_fetch / grep / glob 截断输出时，把捕获到的全量输出写到这里，给模型的截断视图附带 fs_read 定位行；后台进程（bash run_in_background）的输出也流式写在这里（`proc-<id>.txt`，文件偏移即 process_output 的游标；同样以 10 MiB 为上限，到达后停止记录、追加一行上限说明，进程照常运行） | core `tools/spill.ts`（单文件上限 10 MiB，超出部分不保留）；目录在权限引擎 readRoots 内，`fs_read` 可直接读 |
| `<home>/process-notices.jsonl` | 后台进程通知日志：进程**注册时**即追加一条 running 行（进程正在运行这一事实先于任何结算写入文件），进程结算时追加结果行，通知投递成功后重写删除已送达的行；daemon 重启时按进程去重后接管：结算行优先于 running 行（同一进程有两行时只认结算行），只有 running 行且进程还活着的重新进入注册表继续跟踪，已停止的补发一条合成通知（退出码未知）；行重写失败保留原文，下一次重启再试一次 | core `process/registry.ts` |
| `<home>/logs/` | 日志目录：`logs/daemon.log` 记录经 CLI 分叉启动的 daemon 进程 stdout/stderr（追加写入，见 [daemon](../server/daemon.md)）；`logs/mcp/<server>.log` 记录 MCP stdio server 的 stderr（0600，单文件上限 1 MB（1,000,000 字节），见 [mcp](./mcp.md)） | CLI `spawnDaemon`（`daemon.log`）与 McpManager（`stderrLogDir`） |
| `<home>/search.db` | 跨会话消息全文索引（SQLite FTS5，`history_search` 与 `GET /search` 的检索数据来源，见 [tools](./tools.md)） | HistorySearchIndex（daemon 组装，随消息实时写入 + 启动回填） |
| `<home>/daemon.json` | daemon 存活标识（server 侧） | `launchDaemon` |
| `<home>/token` | daemon 鉴权 token（server 侧） | `loadOrCreateToken` |

补充三点：`logs` 目录当前有两个写入方：CLI 分叉启动 daemon 时把进程 stdout/stderr 追加写入 `logs/daemon.log`（见 [daemon](../server/daemon.md) 与 [eval](../cli/eval.md)），McpManager 把 stdio server 的 stderr 写入 `logs/mcp/`（见 [mcp](./mcp.md)）。`attachments` 由上传路由写入，由权限引擎的 readRoots 与附件挂载读取，见 [run-manager](../server/run-manager.md)。`spill` 是尽力而为的写入：写入失败时静默退回为只有截断的输出；每份溢出文件写入时计算 SHA-256 随定位行记录在工具结果里（`sha256=<摘要>`，副本被改动可对照发现；部分保留的副本对保留部分取摘要）。溢出文件按 mtime 过期清理：`sessions.spillRetentionDays`（默认 `0` = 永不清理），daemon 每小时扫描一次（`server/src/session-retention.ts`）。清理只看文件修改时间、不看文件名：目录里的所有普通文件（包括后台进程的输出文件 `proc-<id>.txt`）都按同一保留期判定；单个文件判定或删除失败就跳过，下次扫描再试；目录不存在时不做任何处理。

---

## config.json 全量字段

`KclawConfig`（`packages/core/src/storage/config.ts`）与 `defaultConfig` 默认值：

| 字段 | 默认值 | 含义与使用方 |
|------|--------|--------------|
| `providers.default` | `""` | 默认 provider 名，指向 entries 里的一条 |
| `providers.entries` | `{}` | `Record<名, { format?, baseUrl, apiKey, model, script?, contextWindow?, maxOutput?, promptCache? }>`。一个条目是一个可直连的端点加它服务的那个模型：`format` 选线格式（`openai` = OpenAI 兼容 chat-completions，默认；`anthropic` = Anthropic Messages；`scripted` = 脚本化，模型回应来自本机 JS 脚本，`script` 字段是脚本路径，三者见 [provider](./provider.md)），`baseUrl` 是端点根、`apiKey` 为空表示端点免鉴权（不发鉴权头）、`model` 是请求里下发的模型 id。daemon 启动时解析默认条目（config 优先，`KCLAW_LLM_BASE_URL` / `KCLAW_LLM_API_KEY` / `KCLAW_LLM_MODEL` 环境变量补空）。`contextWindow` 参与压缩 budget 的 min 解析、`maxOutput` 随请求下发 max_tokens（见 [compaction](./compaction.md)）；`promptCache`（`"auto"` \| `"off"`，默认 auto）控制适配器是否给请求加提示词缓存标记，`off` 用于对陌生字段返回 400 的端点，非法值回退 auto 并告警（见 [provider](./provider.md)） |
| `providers.timeoutMs` | `300000` | 单次 LLM 请求超时（`DEFAULT_LLM_TIMEOUT_MS`） |
| `permissions.allow` / `deny` | `[]` / `["bash:sudo*", "bash:rm -rf*"]` | 权限规则，见 [permissions](./permissions.md) |
| `permissions.confirmTimeoutMs` | `300000` | 人工确认的等待上限，超时按拒绝处理 |
| `permissions.sessionGrants` | `true` | 会话内「仅本次允许」的记忆是否生效（run 级，见 [permissions](./permissions.md) 第 11 节） |
| `permissions.autoLearnThreshold` | `3` | auto 模式的归纳阈值：同一操作被连续 `once` 批准多少次后，自动保存为项目档规则；`0` 关闭归纳（auto 模式的判定链保留） |
| `permissions.defaultMode` | `"default"` | 新会话的初始权限模式。daemon 创建的新会话（HTTP `POST /sessions` 与定时任务调度建会话）在创建时固化为 `meta.mode`；改这个值只影响之后新建的会话。非法值回退到 `"default"` 并告警 |
| `permissions.sensitiveFiles` | 引擎默认名单 | 敏感文件 glob 名单（命中即转人工确认，见 [permissions](./permissions.md) 第 12 节）：`.env`、`.env.*`、`*.env`、`*.pem`、`*.key`、`id_rsa`/`id_rsa.*`、`id_ed25519`/`id_ed25519.*`、`*.p12`、`*.pfx`、`*.kdbx`、`credentials.json`、`credentials*.json`；设置时**整体替换**默认名单 |
| `memory.write.{immediate, manual, intervalMinutes, idleMinutes}` | `true` / `true` / `30` / `10` | 记忆写入的触发开关（五个触发器：immediate/manual/clear/interval/follow；clear 绑定在 `POST /sessions` 上，无独立开关）：immediate = `memory_save` 工具当场触发；manual = 手动触发开关（`/memory save`（CLI/web）走 `POST /memory/trigger-manual`，为 `false` 时该路由返回 400）；intervalMinutes = 定时保底间隔（0 关闭）；idleMinutes = 跟随触发的空闲分钟数（0 关闭）。完整语义见 [memory](./memory.md) |
| `memory.extractModel` / `threadInactiveDays` / `consolidate` / `consolidateHour` | `""` / `14` / `true` / `3` | 提取/沉淀用的模型（空则回退到主对话模型）、主题线闲置多少天自动转 inactive、沉淀开关、夜间闲时沉淀的本地小时（负值关闭） |
| `memory.embedding.{provider, model}` | `""` / `""` | 向量检索：`model` 为空则向量这条路整体关闭（只用 BM25 关键词检索）；provider 为空回退到 default 条目 |
| `memory.injectTokenBudget` | `1000` | 每轮 L2 认知常驻注入的 token 上限（只约束常驻注入；L1 情节前 5 条全量注入不受此限） |
| `daily.hour` / `daily.intervalDays` | `8` / `1` | 日报调度的本地生成时刻（0-23；负值关闭整个日报调度）与间隔天数（`intervalDays: 3` 即每 3 天一次，素材窗自动覆盖自上次日报以来的整段事件）；加载时逐字段校验，非法值回退默认并告警。机制见 [memory](./memory.md) 的"日报（daily）"节 |
| `web.tavilyApiKey` | `""` | web_search 工具的 Tavily 密钥 |
| `web.timeoutMs` | `60000` | 每次网络抓取（搜索与网页）的 AbortSignal 超时，卡死的主机不能拖住一个 run |
| `web.allowPrivateNetworks` | `false` | 设为 `true` 时豁免 web_fetch 对私网/回环目标的拒绝（SSRF 防护，例如允许抓取本机 Ollama 端点），由 run 组装传入工具 |
| `usage.prices` | `{}` | 模型 → `{inputPerM?, outputPerM?, cacheReadPerM?, cacheWritePerM?}`：每百万 token 的美元单价，用量记录算成本用；没有价格条目的模型成本按 0 计；没有配置缓存价时该模型即使有缓存数据也按 input 单价对总输入计（不猜缓存单价） |
| `bash.timeoutMs` / `maxOutputBytes` | `300000` / `524288`（512 KiB） | bash 工具的超时与输出截断上限 |
| `bash.runInBackground` | 不设置（即 `true`） | 后台进程面总开关：`false` 时 daemon 不把进程注册表交给 run 组装，`process_*` 三件套不进工具清单、bash 的后台分支由执行器守卫拒绝（先于任何进程创建）——评测 home 用它把后台进程从源头去掉（超时取消与停 daemon 时不存在逃过清理的遗留进程），日常 home 不需要设置。开关之前开着时留下的后台进程与未投递的完成通知不受影响：daemon 仍会为它们建注册表，只做收编与投递 |
| `sandbox.enabled` / `writeRoots` / `network` / `maskReadPaths` | `true` / `[]` / `"allow"` / 不设置 | bash 沙箱的整体开关、追加写白名单（realpath 形态）、沙箱内网络开关（deny 时 bash 子进程断网，web 工具不受影响）与读遮蔽路径列表（评测专用：bash 子进程读不到列出的目录与文件——遮蔽目录不得包含 workspace，Seatbelt 的 deny 优先于 allow），见 [sandbox](./sandbox.md) |
| `sessions.compactStrategy` / `compactSingleThreshold` / `compactSingleTarget` | `"waterline"` / `0.80` / `0.33` | 压缩实现档（见 [compaction](./compaction.md) 与 ADR-0005）：`waterline` 五条阈值线（默认，现行为）；`single` 单阈值同步压缩（每次组装模型请求前检查，含首次请求；single 两占比须在 (0,1] 且阈值大于目标）；`off` 不执行任何压缩。策略值与 single 两占比非法时 daemon 启动即失败——评测 config 是程序生成的，快速失败是有意破例（loadConfig 其余键从不抛错） |
| `sessions.recycleBinTtlMs` | `2592000000`（30 天） | 回收站保留期，scheduler tick 周期清理用（见 [cron](./cron.md)） |
| `sessions.spillRetentionDays` | `0` | spill 目录按 mtime 的保留天数（0 = 永不清理；正数时 daemon 每小时清理超期文件，见上文「溢出目录」） |
| `todo.allowParallelInProgress` | `false` | 允许多条同时 in_progress（放宽 todo_list_write 的单条校验） |
| `sessions.contextTokens` / `compactPackRatio` / `compactAheadRatio` / `compactAtRatio` / `compactPanicRatio` / `compactTargetRatio` / `toolResultKeep` | `128000` / `0.70` / `0.75` / `0.80` / `0.90` / `0.33` / `0` | 上下文压缩（见 [compaction](./compaction.md)）：token budget、省略线（发送时工具输出省略的 budget 比例）、预压线（估算发送量达 budget × 0.75 且未过红线时在迭代边界发起后台压缩）、黄线（估算发送量达 budget × 0.80 即触发收尾压缩）、红线（运行中占用达 budget × 0.90 时在迭代边界触发中途压缩）、压缩后保留部分的目标比例（budget × 0.33）、发送时保留原文的工具结果条数上限（`0` = 不按条数省略）。七个字段均可选。五个比例的默认值、加载校验与"budget × 比例 → 绝对 token 阈值"的解析集中在压缩阈值线模块 `session/waterlines.ts`：触发四线（预压/黄/红/目标）越出 (0,1] 或次序不满足"目标 < 预压 < 黄 < 红"时整组回退到默认并告警，省略线单独校验、独立回退到默认；每次 run 由 `resolveWaterlines` 解析出绝对阈值，供触发 hook 与压缩引擎使用。`contextTokens` 的 128000 回退值在 `resolveContextTokens`，`toolResultKeep` 的默认值 0 在 run 组装处补齐 |
| `sessions.toolLoopMaxRepeats` | `5` | 工具死循环守卫：同一工具调用（同名同参数）连续执行达 N 次后，该次结果附加 `<system-reminder kind="loop-guard">` 提醒模型换策略（跨工具回合计数，结果改变即重置）；`0` 关闭（见 [agent-loop](./agent-loop.md)） |
| `sessions.defaultDisposition` | `"steer"` | 不带 disposition 的 send_message 的默认处置（见 [run-manager](../server/run-manager.md)）；单个会话可经 `meta.dispositionOverride` 覆盖 |
| `sessions.askTimeoutMs` | `600000`（10 分钟） | ask_user_questions 工具等待用户回答的上限，超时按"未回答"落结果、run 继续（见 [tools](./tools.md)）；可选字段，默认值在工具构建处补齐 |
| `subagents.maxConcurrent` | `10` | 每个主会话同时存活的**阻塞**subagent 上限（按父会话计数，超限的派发立即返回 error、不建会话，见 [subagents](./subagents.md)）；可选字段，默认值在 spawner 构建处补齐 |
| `subagents.maxBackground` | `4` | 每个主会话同时存活的**后台**subagent 上限（`run_in_background` 派发，与阻塞上限分别计数、互不占用；超限同样立即返回 error，见 [subagents](./subagents.md)）；可选字段，默认值在 spawner 构建处补齐 |
| `team.maxMembers` | `8` | 团队组员名单上限（含失败的添加） |
| `team.maxActive` | `4` | 同时运行的组员上限；满员时新信在收信箱排队，等有组员空闲时投递 |
| `team.mailbox.maxUnreadPerTarget` / `maxMessageBytes` | `64` / `65536` | 单个收信箱未读上限 / 单条信字节上限，超限投递方收到 error 结果 |
| `team.taskBoard.maxTasks` | `64` | 任务板总量上限（含终态任务），超限建任务报错 |
| `skills.evolution.{enabled, idleMinutes}` | `true` / `10` | 技能进化（暂存制自改进）的总开关与空闲窗口（见 [skills](./skills.md)）：`false` 时功能整体关闭（run 收尾不排提炼检查、调度器不处理、`skill_create` 返回固定关闭文案，已有暂存条目文件照常可列出）；`idleMinutes` 是 run 结束后到提炼检查可触发的空闲分钟数（与 `memory.write.idleMinutes` 相互独立，`0` 关闭延迟补查，只剩 `skill_create` 一条暂存路径）。加载时逐字段校验：`enabled` 非布尔值回退 `false` 并告警，`idleMinutes` 负数/非整数回退 `10` 并告警 |
| `skills.curator.{enabled, staleDays, archiveDays, hour}` | `true` / `14` / `30` / `4` | 技能 curator（学习循环的生命周期半场，见 [skills](./skills.md)）：按使用遥测对「AI 自建」的全局技能做陈旧标记（连续未使用 `staleDays` 天）与归档（连续未使用 `archiveDays` 天后整目录移入 `<skillsDir>/.archive/`，移动不是删除，可随时移回；用户手写技能、pin 技能与复用链接豁免）；`hour` 是每日巡检的本地小时（过了该点且今天未运行过则执行，负值关闭）。加载时逐字段校验，非法值回退默认并告警 |
| `goals.judge` | `""` | `/goal` 判定器使用的 provider 条目名（见 [goal](./goal.md)），空 = 回退会话模型线（会话级 model → 默认条目）；循环的硬性上限（轮数/token budget 等）是代码内常量，不进 config |
| `server.port` | 无（临时端口） | daemon 的固定监听端口（1-65535）：固定后 WebUI 地址跨重启稳定，不配则每次启动由操作系统分配临时端口。bin 的 `--port` 旗标优先于此字段；固定端口被占用是硬错误（报一行原因后退出，绝不静默换端口：固定端口就是为了让地址不变），非法值回退到临时端口并告警。见 [daemon](../server/daemon.md) |
| `notify.channels` | `[]` | 定时任务终态通知渠道列表；为空即关闭（零开销）。条目 `{ name?, type, url, template? }`，`type` 三种：`bark`（POST JSON `{title, body}`）、`serverchan`（POST 表单 `title`+`desp`）、`webhook`（POST JSON，正文含 title/body 及全部 cron 字段）。`template` 占位符：`{{cron}}` `{{statusText}}` `{{status}}` `{{summary}}` `{{sessionId}}` `{{sessionUrl}}`，未知占位符渲染为空串 |
| `notify.timeoutMs` | `10000` | 单次推送请求超时；推送失败只记日志、不重试 |
| `hooks.timeoutMs` | `5000` | 单个 hook 处理函数的执行 budget（毫秒），超时按失败处理（用户 hook skip、内置 hook fatal，见 [hooks](./hooks.md)）；可选字段，默认值在 hook 链构建处补齐 |
| `workspace` | `process.cwd()` | 工具的工作目录；daemon 的 cwd 由启动方决定，单个会话可经 `meta.workdir` 覆盖 |

团队协作的状态目录在工作区 `.kclaw/teams/<队名>/`（团队记录 + 组员名单 + 收信箱）与 `.kclaw/tasks/<队名>/`（任务快照 + 进行中锁），与项目档权限规则共用 `.kclaw` 根；目录结构、对账与崩溃恢复语义见 [agent-team](./agent-team.md)。

读（`loadConfig(paths)`）：`config.json` 存在 → 按 JSON 解析；缺失或内容为空 → 返回默认值的克隆。解析失败抛出错误（`invalid json in <path>: ...`），内容不是对象映射也抛出错误；其余 → `deepMerge(默认值克隆, 文件内容)`，随后合并 `credentials.json` 里的密钥（见设计决策：凭据文件优先）。合并之后只有以下几处做结构校验，非法值都按字段回退并告警一行：`permissions` 整节不是映射时回退默认节、`permissions.defaultMode` 非五档时回退到 `"default"`；压缩阈值线经 `validateWaterlineConfig` 校验（触发四线整组、省略线单独，见 [compaction](./compaction.md)）；压缩实现档经 `validateCompactStrategyConfig` 硬校验——`compactStrategy` 非法或 single 两占比越界时直接抛错、daemon 拒绝启动（"从不抛错"纪律的有意破例，理由见 [compaction](./compaction.md) 的配置节）；`providers.entries.*.promptCache` 非 `"auto"`/`"off"` 时回退 auto；`team.*` 各上限非正整数时回退默认；skills 两节（evolution/curator）逐字段校验；`daily` 整节不是映射时回退默认节，`daily.hour` 越出 0-23（负整数是合法的关闭表达）或 `daily.intervalDays` 非正整数时回退默认；`server.port` 越出 1-65535 时回退到临时端口；`goals.judge` 不是字符串时回退到会话模型。其余字段不校验：多余字段原样保留，字段类型写错要到使用方读取时才暴露。

写（`saveConfig(paths, config)`）：把**深合并后的整份 config** 拆成两份写入（含全部默认字段，首次生成的 `config.json` 也包含全部字段）：密钥字段（provider apiKey、tavilyApiKey）先写进 `credentials.json`，其余整文件原子重写到 `config.json`（密钥位置留空串），两个文件的权限都是 0600；凭据文件**始终**重写（含空对象，provider 删除后 key 同步离开磁盘）。两份都走 `writeFileAtomic`（`storage/atomic.ts`：先以指定权限写 `<path>.tmp` 再 rename，POSIX 同目录 rename 是原子的）。MCP server 不经 `saveConfig` 写入，唯一管理源是全局 `mcp.json` 与各项目的 `.kclaw/mcp.json`（见 [mcp](./mcp.md)）。CLI wizard 自己不写配置文件，它经 daemon 的 `/providers` 路由保存，最终也是这里的 `saveConfig`（见 [onboarding](../cli/onboarding.md)）。

---

## 数据与接口

```ts
// packages/core/src/storage/paths.ts
export interface KclawPaths {
  home: string                    // 根目录：显式参数 > KCLAW_HOME env > ~/.kclaw
  configJson: string              // <home>/config.json —— 形态配置
  credentialsJson: string         // <home>/credentials.json —— 密钥文件（0600，与 config.json 分家）
  agentsMd: string                // <home>/AGENTS.md
  skillsDir: string               // <home>/skills —— 全局技能目录（见 skills.md）
  hooksDir: string                // <home>/hooks —— 用户 hook 目录（见 hooks.md）
  memoryDir: string               // <home>/memory
  sessionsDir: string             // <home>/sessions（每会话一个子目录）
  cronDb: string                  // <home>/cron.db
  usageDb: string                 // <home>/usage.db
  searchDb: string                // <home>/search.db —— 跨会话消息全文索引（SQLite FTS5）
  attachmentsDir: string          // <home>/attachments（每会话一个子目录）
  spillDir: string                // <home>/spill
  logsDir: string                 // <home>/logs
  processNotices: string          // <home>/process-notices.jsonl —— 后台进程未送达通知日志（daemon 重启时补发）
}

// packages/core/src/storage/config.ts
export function loadConfig(paths: KclawPaths): KclawConfig
export function saveConfig(paths: KclawPaths, config: KclawConfig): void
export function renameProviderEntry(config: KclawConfig, from: string, to: string): void
// 条目改名统一入口：挪动 entries 的键，并把 PROVIDER_ENTRY_REFERENCES 里
// 指向旧名的配置级引用（providers.default、memory.extractModel、
// memory.embedding.provider、goals.judge）一并改写；会话级引用保持旧名、下个 run 改用默认条目

// packages/core/src/storage/config-notifier.ts
export type ConfigSection = "providers" | "mcp" | "channels"
export interface ConfigNotifier {
  publish(section: ConfigSection): void
  subscribe(section: ConfigSection, listener: () => void): () => void
}
export function createConfigNotifier(): ConfigNotifier
// 配置分节变更的进程内通知：provider 管理路由在持久化后 publish("providers")，
// 常驻的订阅方（daemon 的 resolver）订阅后清自己的缓存。同步、逐监听者隔离
//（一个监听者抛出错误不影响其余），mcp/channels 是留给其他子系统的占位取值

// packages/core/src/storage/jsonl.ts
export function repairTornTail(file: string): void
export function appendJsonlLine(file: string, value: unknown): string
export function splitLinesCanonical(raw: string): { lines: string[]; tornTail: boolean }
export function readCompleteLines(file: string): string[]
export function readJsonl(file: string): unknown[]
```

`KclawPaths` 每个字段的用途见上文目录树。`memoryDir` 是记忆系统的根（MemorySystem 在它下面建 `global/` 与 `projects/`，见 [memory](./memory.md)）。

---

## 会话目录与 events.jsonl

每个会话一个目录 `<sessionsDir>/<id>/`，固定三个文件，由 `SessionStore`（`packages/core/src/session/store.ts`）统一管理。三个文件的分工：**events.jsonl 是唯一权威数据，meta.json 是从它推导出来的快速读取摘要，queue.jsonl 是运行态的排队消息。**

- **`events.jsonl`（唯一权威数据）**：只追加的事件流，一行一个 `SessionEvent`（JSON 序列化），共 28 种事件（每行另带一个持久层私有的 `$prev` 字段，用于哈希链防篡改，见下文「事件流哈希链」）：
  - 会话生命周期 6 种：`session.created`（含创建时固化的初始权限模式 `mode`；subagent 会话还带 `parentSessionId`）、`session.renamed`、`session.deleted`、`session.restored`、`session.set`（model / mode / disposition 的会话级设置）、`session.forked`（fork 血缘：来源会话、分叉点消息、初始标题，只写在新会话流上，投影出 `meta.forkedFrom`；fork 复制的历史段本身经 `writeEventsRaw` 直写，不走这条常规追加路径，见下文 fork 小节）。
  - 内容类 7 种：`message`（一条消息）、`message.truncated`（编辑重试/重新生成的截断标记：从 `fromMessageId` 起的所有消息退出对话视图；事件流只追加这条标记、不改写任何历史行，可见性由读取端投影决定）、`compaction`（一次压缩的审计）、`memory`（一次记忆写入的审计）、`skill`（一条技能暂存审计：暂存条目的产生与治理状态流转各写入一条，只做记录，权威数据在 `.proposals/` 的暂存条目文件，见 [skills](./skills.md)）、`system`（一条系统提示词审计，每次对话运行写入一条，附带 stable/live 两段拼装文本）、`sandbox.checked`（一条沙箱状态审计：每次对话运行检测后写入一条 `{enabled, available, unavailableReason?}`）。
  - 运行档案 3 种：`run.started`（起点带本次 run 的 `model?` / `provider?` / `permissionMode?` 快照，直接读这一条就能知道"这次 run 在什么配置下运行"；旧事件没有这三个字段）/ `run.ended`（与 `run.started` 成对，标出该 run 消息事件的边界；失败的 run 也写入 `run.ended`，有起点必有终点）、`permission.decided`（每次人工确认裁决的记录；被中止的确认不写入）。<br>运行档案与 `system` / `sandbox.checked` 一样只写事件流、不进 meta 投影、不推进 `updatedAt`。`message.truncated` 的处理不同：它是用户可见的会话动作，会推进 `updatedAt`；截断起点越过压缩锚点（`compaction.upto`）时，部分已压缩的历史被丢弃，压缩投影随之一并清除，摘要无法再代替被隐藏的消息。不越过锚点的尾部截断是常规路径，不改动压缩投影。
  - 协作 7 种（`team.created` / `team.member.provisioned` / `team.member.settled` / `team.message.queued` / `team.message.delivered` / `team.task.created` / `team.task.updated`）：agent 团队协作的审计记录，只追加在**组长**的事件流上（以团队目录为准，见 [agent-team](./agent-team.md)）；尽力而为（写失败降为警告、团队操作照常），与运行档案一样不进投影、不推进 `updatedAt`。
  - 目标循环 3 种（`goal.set` / `goal.checked` / `goal.cleared`）：`/goal` 目标循环的全部写路径（见 [goal](./goal.md)）。`goal.set`（快照全量替换，含 create/edit/pause/resume/state 五种 op）与 `goal.cleared` 进 meta 投影（写/删 `goal` 字段）并推进 `updatedAt`；`goal.checked`（每轮检查的验收输出 + 判定裁决记录）只审计，不进投影、不推进 `updatedAt`。
  - todo 清单 1 种：`todo.written`（模型经 `todo_list_write` 维护的会话级任务清单，每次写入一条全量快照、后写的生效，投影出 `meta.todo`；除这项投影外不改动其他状态、不推进 `updatedAt`，见 [tools](./tools.md)）。
  - 钩子审计 1 种：`hook`（每条**实际执行**的钩子一条：`name` / `position` / `origin`（builtin/user）/ `outcome`（ok/failed/timeout）/ `durationMs` / `runId?`。零投影效果、不推进 `updatedAt`。run-after 等收尾位置的钩子在 `run.ended` 写入磁盘之后执行，事件物理位置在 run 边界之外，归属由 `runId` 确定；实现是 hook runner 的 `onExecuted` 回调接 `SessionStore.appendHook`，见 [hooks](./hooks.md)）。

  所有写入都先追加事件，再把事件汇入 meta.json 摘要（见下）。
- **`meta.json`（派生摘要）**：类型 `SessionMeta`，由事件流经 `applyEvent` 逐条推导得出。它只是「摘要」，权威数据在事件流：删除或损坏都能从事件流完整重建（`meta()` 发现缺失或损坏时自动 `rebuildMeta`）。崩溃恢复时允许它暂时落后于事件流（落后不会丢数据），落后的部分由下一次追加自动补齐：`appendEvent` 比对摘要的 `chainLength` 与事件文件实际行数，不一致（上次"事件已写入、摘要未写"的两步写入中途中断）就先 `rebuildMeta` 重放整条流再追加，缺掉的投影效果（如 compaction 状态、会话级设置）不会因这次追加而永久丢失。重建按尽力而为处理：行数差异也可能来自文件损坏，此时重放无法读取全文，就退回旧摘要照常追加（追加路径不处理文件损坏，损坏会在读取 run 历史与 `verifyChain` 时暴露）。meta.json 整文件原子重写（`updateMeta` 合并 patch，`undefined` 键表示删除；`message` / `message.truncated` / `compaction` / `session.forked` / `goal.set` / `goal.cleared` 事件会推进摘要的 `updatedAt`，`memory` / `skill` / `system` / `sandbox.checked` / `goal.checked` / `todo.written` 事件不推进，审计类事件不算会话「更新」）。两条特殊的推导规则：`system` 事件把全文 upsert 进摘要的 `systemBaseline`（系统提示词的冻结基线，见下文），`compaction` 事件把 `systemBaseline` 清除（压缩改写了消息历史，提示词缓存必然全部失效，正是重新组装、重新冻结的时机）；`message.truncated` 在截断起点越过压缩锚点（`compaction.upto`）时一并清除压缩投影（部分被压缩的历史已随截断丢弃，摘要不能再代替它们）。
- **`queue.jsonl`（运行态）**：排队中的消息（`{ messageId, disposition, text, trigger, attachments?, note?, uiAction?, enqueuedAt }`，顺序即执行顺序，见 [run-manager](../server/run-manager.md) 的消息队列）。与事件流不同，`replaceQueue` 每次整文件重写，不追加；不参与 meta.json。

`meta.json` 的全部字段：

| 字段 | 含义 |
|------|------|
| `id` / `title` / `createdAt` / `updatedAt` | 会话标识、标题、创建/更新时间 |
| `cronId?` | 创建本会话的定时任务；普通会话没有 |
| `workdir?` | 会话的工作目录覆盖 |
| `model?` | 会话级模型覆盖；空或默认回退到 daemon 默认 |
| `mode?` | 会话权限模式，`"readonly" \| "default" \| "acceptEdits" \| "trusted" \| "auto"` 五档，默认 default（见 [permissions](./permissions.md)） |
| `parentSessionId?` | subagent 会话的父会话标识；普通会话没有。引擎侧一切 subagent 特化行为都从它派生（见 [subagents](./subagents.md)） |
| `forkedFrom?` | fork 血缘（`session.forked` 事件投影，单边：只有 fork 出的新会话带）：`sessionId` 来源会话、`messageId` 用户所点的分叉点（全量复制空会话时省略）。fork 出的会话是完全独立的普通会话（删除互不级联），与 `parentSessionId` 的 subagent 语义无关；复制段经 `writeEventsRaw` 直写（不经过追加回调：不发总线帧、不写入检索索引），记忆提取进度在 fork 时播种到分叉点 |
| `compaction?` | 分层压缩状态 `{ segments, top, upto }`（语义见 [compaction](./compaction.md)），由 `compaction` 事件推导（每次压缩把新段汇入 `segments`；`updateMeta` 不直接修改它） |
| `dispositionOverride?` | 会话级发送处置覆盖（`"steer" \| "wait" \| "interrupt"`），优先于 `sessions.defaultDisposition`。服务端路由接受三个值的写入；Web 与 CLI 的 interrupt 都是一次性动作、不写会话级覆盖（见 [webui](../web/webui.md) 与 [run-manager](../server/run-manager.md)） |
| `goal?` | 会话级目标快照（`/goal`，`GoalSnapshot` 全量：目标文本、验收命令、状态机、轮数与 token 计数、最近判定摘要），由 `goal.set` 事件全量替换、`goal.cleared` 删除（见 [goal](./goal.md)）。计数字段是检查时刻的展示缓存，权威数据在事件流 |
| `todo?` | 会话级 todo 清单（`todo_list_write` 写入的最新快照，`TodoItem[]`：`content` + `status`），由 `todo.written` 事件全量替换、后写的生效；跨 run 保留，压缩后可经 `todo_list_read` 读回；不推进 `updatedAt`（见 [tools](./tools.md)） |
| `uiPending?` | 待拍板 UI 卡清单（`{cardCallId, messageId}[]`，web 会话列表角标的计数来源）：`message` 事件折叠维护：tool 消息里带按钮/表单节点的 UI 卡按 callId 登记（chart 是提问类，不登记），user 消息带决策类 `uiAction`（`decision: true`，按钮点击/表单提交）时按 cardCallId 移除对应条目（折线点位追问是提问类，不影响投影）；`message.truncated` 按 `messageId`（消息 id 是 `msg_` 前缀的单调 ULID，字典序即时间序）清理越界条目，清空即删字段。与会话列表刷新的联动见 [webui](../web/webui.md) |
| `chainHead?` / `chainLength?` | 事件流哈希链锚定（见下文「事件流哈希链」）：最新一行原文的 SHA-256 与文件总行数。写入路径维护；崩溃窗口允许暂时落后（事件已写、meta 未写），校验不视其为断裂，下次追加时补齐 |
| `deleted?` / `deletedAt?` | 软删除标记（`session.deleted` / `session.restored` 事件投影，回收站与恢复都落在这一对字段上） |
| `systemBaseline?` | 冻结的系统提示词基线，双段独立 `{ stable: {text, frozenAt}, live?: {text, frozenAt} }`。作用：每 run 两段都重新计算，再与基线逐段比对，哪段文本变了就重冻结哪段（`frozenAt` 记录这份文本成为基线的时刻），没变的沿用基线；`system-before` 链每 run 都执行，`system-after` 链只在至少一段变化时才执行（提示词缓存的稳定性策略，详见 [hooks](./hooks.md)）。推导规则：`system` 事件按段 upsert、`compaction` 事件清除（压缩改写了消息历史，缓存必然全部失效，正是基线重置的时机），都不推进 `updatedAt` |

`Message`（`packages/core/src/protocol/messages.ts`）的基础字段是 `{ id, sessionId, role: "user" \| "assistant" \| "tool", blocks, createdAt }`；assistant 消息额外带 `{ model, usage, stopReason }`，tool 消息额外带 `{ grantedBy? }`（callId → 放行原因），user 消息可选带 `llmText?`（技能指名与 `@` 文件引用隐式包装的模型视图文本标记，随消息持久化、气泡与事件流不显示，见 [agent-loop](./agent-loop.md) 的包装标记重放）与 `uiAction?`（UI 卡交互来源标记，仅作展示与徽标，不作权限判定依据）。id 前缀 `msg_` / `ses_`，ULID 格式。会话的消息列表和压缩列表都是事件流的只读视图：`readMessages` 从事件流过滤出 `message` 事件并按 `message.truncated` 标记隐藏被截断的消息（编辑重试/重新生成的过滤点，见下）、`readCompactions` 过滤出 `compaction` 事件，`readQueue` 读 `queue.jsonl`。

### 事件流哈希链（防篡改）

`events.jsonl` 的每行写入时携带前一行**原文文本**的 SHA-256 摘要（`$prev` 字段），首行接链创世摘要（创世值绑定会话 id，目录改名/文件置换可检出）；`meta.json` 的 `chainHead` / `chainLength` 锚定链头与总行数（检出删尾）。摘要按行原文计算、不做重新序列化：`JSON.stringify` 键序是插入序，同数据经不同构造路径可能得到不同文本，重新序列化会造成假的断裂。设计动机与边界（参照 IETF 草案，明确不做外部锚定）见 `docs/superpowers/agent-traceability-research.md`（本地调研记录）。

- **读取时删掉**：`readEvents` / `readEventsFrom` 返回前删掉 `$prev`，该字段只属于持久化层，不进领域模型、总线与 HTTP 响应。
- **崩溃窗口自愈**：新行的 `$prev` 始终以文件末行为准（不取 meta 记录的链头：事件已写、meta 未写的窗口里，末行才是已生效的历史）；meta 链字段允许落后：校验时文件比 meta 记录的行数长不算错，记录的链头只要出现在文件各行的摘要集合里即通过，文件比记录短才报断裂；下次追加即补齐。撕裂尾按崩溃痕迹处理（校验报 `torn-tail`，不判为篡改；追加时自动修复并续上链）。
- **fork**：`writeEventsRaw` 建新流时逐行重新链接：复制段是一条**独立的新链**（创世值绑定新会话 id），与源流的链互不相连（源流在源会话里有自己的链）；篡改 fork 会话的复制段，在本会话校验即可检出。
- **旧会话**：升级前的行没有 `$prev`，校验从第一条带链行起验（`partial`，前缀如实标注无链）；纯旧会话报 `not-chained`，不作废、不迁移。
- **校验入口**：`SessionStore.verifyChain(id)` 返回结构化结果（`ok` / `partial` / `not-chained` / `torn-tail` / `broken`，`broken` 带断裂行号与嫌疑行）；HTTP `GET /sessions/:id/verify`（见 [http-api](../server/http-api.md)）、CLI `kclaw session verify --id <id> | --all`（退出码 0/1 可脚本化）、审计页标题旁的链状态标记（点击现算）。校验按需执行，不在读会话时自动运行。
- **检出能力**：改写、删除、插入、调换任意行（断裂点精确定位）；截尾（行数对不上）；整目录置换（创世 + `meta.id` 双重核对）；meta 链字段被改。**不防**持写权限者重写整条链并同步改 meta（需外部锚定，明确不做，见调研记录）。

崩溃安全由两个策略函数承担（`packages/core/src/storage/jsonl.ts`），事件流与队列共用：

- `readJsonl(file)`：文件缺失返回 `[]`；去掉末尾空行后逐行 `JSON.parse`；**最后一行**解析失败视为断尾崩溃产物，丢弃并停止；**中间任何一行**解析失败则抛出错误：崩溃不可能产生中间的坏行，出现即意味着 bug 或外部破坏，静默跳过等于掩盖问题。
- `readJsonlFrom(file, since)`：`readJsonl` 的尾部读变体，供增量拉取（`SessionStore.readEventsFrom` / 审计页 `?since=`）。文件仍整体读入（JSONL 没有行偏移索引），但下标 `< since` 的行**不解析、不构建**，增量开销只随返回条数增长、与流的总长无关；已解析区域的损坏语义与 `readJsonl` 一致，跳过区的损坏不可见。`readJsonl` 就是 `readJsonlFrom(file, 0)`。
- `repairTornTail(file)` + `appendJsonlLine(file, value)`：每次追加前检查文件的最后一个字节：是 `\n` 说明上次写入完整结束；否则**先截断到上一个换行再追加**。截断点按**字节偏移**找（`Buffer.lastIndexOf(0x0a)`）：UTF-8 的多字节序列内部不会出现 0x0a（续字节都 ≥ 0x80），所以单字节检测可靠；如果改用解码后字符串的 indexOf，得到的是 UTF-16 码元下标，切点可能落在多字节字符中间，反而破坏上一行。文件不存在时修复是空操作。`appendJsonlLine` 返回实际写盘的行原文，`$prev` 链摘要取这个返回值，写盘文本与摘要出自同一次 `JSON.stringify`，不存在第二个序列化来源。
- `splitLinesCanonical(raw)` + `readCompleteLines(file)`："什么算写到一半的坏行"的唯一定义与它的行文本读取。`splitLinesCanonical` 把文件原文拆成完整行加撕裂标记（末行缺 `\n` 即撕裂），值读取（`readJsonlFrom`）、链校验（`integrity.ts` 的 `verifyEventChain`）与行读取三方共用这一份判定；对撕裂残迹各自的处理是：值读取与链校验只丢弃解析失败的那一行（可解析的末行仍算数），`readCompleteLines` 则无条件丢弃，丢弃的正是 `repairTornTail` 追加前会截断的内容，链尾读取（`SessionStore` 的追加续链与投影重建）因此与追加修复看到同一套行。

会话的删除语义在 `SessionStore`：`delete()` 软删除（追加 `session.deleted` 事件，摘要置 `deleted: true, deletedAt`），`restore()` 恢复（追加 `session.restored` 事件），`purge()` 物理删除整个目录，`purgeExpired(ttlMs)` 清理过期的软删除会话（由 scheduler tick 周期调用）。

一条消息的完整持久化路径：

1. agent 循环产出消息 → run 组装（core `executeRun`）的 `onMessage` hook 调 `sessions.appendMessage(sessionId, m)`。
2. `appendMessage` 经 `appendEvent` 往 events.jsonl 追加一条 `message` 事件：先 `repairTornTail`（末字节不是 `\n` 就按字节截断到上一个换行），再 `appendFileSync(JSON.stringify(event) + "\n")`，随后把事件汇入 meta.json 摘要（`applyEvent`）。
3. 回读时 `readMessages` 读全部事件后过滤出 `message` 事件，并**按 `message.truncated` 标记倒序收缩**：从流尾向前走，最近的截断标记就是"该消息之后第一个截断"，消息 id 不小于它即被丢弃（重试追加在标记之后的新消息不受旧起点约束）。这是唯一的过滤点，聊天视图、run 上下文组装、压缩与记忆提取全部继承同一份可见历史。`readMessages` 先丢弃断尾行，逐行解析成 `Message` 数组，作为下次运行的历史（run 组装在追加用户消息**之前**读历史，避免同一条消息发送两次）。

```mermaid
flowchart TD
    A["agent 循环产出消息"] --> B["onMessage（run 组装注入）"]
    B --> C["SessionStore.appendMessage"]
    C --> D["repairTornTail：末字节不是换行就截断到上一行"]
    D --> E["events.jsonl 追加一条 message 事件"]
    E --> F["applyEvent 汇入 meta.json 投影"]
    E --> G["readMessages（下次 run 组装读历史）"]
    G --> H["过滤出 message 事件"]
    H --> I["按 message.truncated 标记倒序收缩"]
    I --> J["可见历史：聊天视图 / 组装 / 压缩 / 记忆提取共用"]
```

### 会话 fork（`session/fork.ts`）

`forkSession` 把一个已有会话的历史复制成全新独立会话（web 对话页每条气泡的「fork」按钮、`POST /sessions/:id/fork`）：

1. **复制区间**：源流从头复制到分叉点（用户所点消息）所属 run 的 `run.ended` 处：用户选的是消息，实际写入的切点归一化到 run 边界，不产生半截对话；流被崩溃截断、没有收尾记录时，复制到流尾为止（有多少复制多少）。省略分叉点 = 复制全部历史。消息 id 是全局唯一的 ULID，复制不用改 id；压缩记录、系统提示词基线、模型/模式/工作目录等全部随事件重放自动继承。
2. **写入路径**：复制段经 `writeEventsRaw` **整体直写** events.jsonl，不走 `appendEvent`，因此不会逐条发送 `session.appended` 通知帧、不写入检索索引、不逐条汇入 meta；随后经常规 `appendEvent` 写入 `session.forked` 血缘事件（新会话的直播与增量拉取从这条开始），最后对整条流执行 `rebuildMeta` 重建摘要。复制段在源会话已被记忆提取与检索覆盖过：新会话的提取进度标记经 `seedWatermarksForFork` 直接推进到最后一条复制消息，检索索引对新会话整体标记已回填（backfilled、不写入复制段），都不重复处理。附件文件按块里的绝对路径复制进新会话目录并改写 `source.path`（路径越界源会话目录的引用保持原样）。
3. **血缘与独立性**：血缘只单边记录：只有新会话带 `meta.forkedFrom`，源会话一字节不动；新会话是完全独立的普通会话（改名、删除、继续对话互不影响，删除不级联），与 subagent 的 `parentSessionId`（隐藏列表、记忆跳过、用量归父）语义无关。标题取原标题 + ` · fork` 后缀（重名递增序号）。任一步失败都会清除未完成的部分（会话目录经 `purge` 删除，复制到一半的附件目录一并删除），不留残缺的会话。

---

## 保存的权限规则（decided-rules）

用户在人工确认里选「总是允许」后保存下来的**收紧 allow 规则**（收紧与保存机制见 [permissions](./permissions.md)），**独立于会话目录**，保存在两个 YAML 文件（`packages/core/src/storage/decided-rules.ts`）：

| 文件 | 作用域 | 写入方 |
|------|--------|--------|
| `<home>/permissions.yaml` | 全局档，任何工作区生效 | run 组装的 `resolveConfirmation`（`packages/core/src/agent/run-assembly.ts`，global 裁决时写入） |
| `<workspace>/.kclaw/permissions.yaml` | 项目档，只对该工作区的会话生效；首次保存时自动建 `.kclaw` 目录、把 `.kclaw/permissions.yaml` 追加进工作区 `.gitignore`（重复执行无副作用） | 同上（project 裁决）；auto 模式归纳的 `source:"auto"` 规则也在 run 组装层写入同一文件 |

格式（每条是一个 `DecidedRuleEntry`）：

```yaml
rules:
  - rule: "bash:git push*"        # 收紧后的规则（bash = 首词+子命令前缀；路径工具 = realpath 精确路径；其余 = 工具级）
    decidedAt: "2026-09-07T08:00:00.000Z"   # ISO-8601
    origin:                        # 触发裁决的出处
      tool: "bash"
      argsJson: '{"command":"git push origin main"}'
      sessionId: "ses_…"
    source: "auto"                 # 可选：auto 模式归纳（默认/缺失 = 人工「总是允许」）
```

文件权限 0600、`writeFileAtomic` 原子写入。沉淀规则只写在这两个 permissions.yaml；配置文件（`config.json`）的写入只发生在 CLI wizard 与 Model 页 provider 管理路由（均经 `saveConfig`），规则的增删与配置文件互不相干。`source` 字段区分规则的两种来源：人工选「总是允许」记 `manual`（默认），auto 模式连续 `once` 裁决后的自动归纳记 `auto`（见 [permissions](./permissions.md) 第 5 节）。它只是溯源标记，规则引擎不读它，加载与生效路径和手工规则完全一致。每个 run 由 `loadDecidedRulesForRun` 读入并合并成规则串数组传给权限 gate：全局档总是加载；项目档只在工作区已定义、文件存在且**未被 git 跟踪**时加载（`isGitTracked` 用 `git ls-files --error-unmatch` 检测，被 git 跟踪即整体忽略并在 daemon 日志告警，防止克隆来的仓库夹带一份预授权清单）。删掉文件里的条目（或整个文件）即收回授权，对下一个 run 立即生效。管理入口：`GET`/`DELETE /permissions/rules`（见 [http-api](../server/http-api.md)）与 WebUI「权限」页。

---

## 项目 mcp.json（`storage/mcp-config.ts`）

每个项目的 MCP server 配置保存在该项目 `.kclaw/mcp.json`，取用时与全局 `mcp.json` 按名合并（项目条目整体覆盖同名全局条目，见 [mcp](./mcp.md)）：

- **读**（`loadProjectMcpServers(workspace)`）：文件缺失或形状不对读作 `{}`（与全局 `loadMcpJson` 同一永不抛出错误契约，损坏文件告警后忽略）；**被 git 跟踪时整体忽略并告警**：克隆来的仓库不能自带一份会在连接时执行本地进程的 MCP 配置（与 decided-rules 的 `isGitTracked` 防御同一动机，复用同一个检测函数）。
- **写**（`saveProjectMcpJson(workspace, servers)`）：0600 原子写；首次写入前先执行防御措施（`ensureProjectMcpDefenses`）：建 `.kclaw` 目录、把 `.kclaw/mcp.json` 追加进工作区 `.gitignore`（幂等），文件从此只在本地保留。
- **同路径判断**（`projectMcpCollidesWithGlobal(workdir, home)`）：daemon 主目录嵌在某个项目里时（工作目录就是用户主目录的形态），该项目的 `.kclaw/mcp.json` 与全局 `mcp.json` 是同一个文件。这样的目录没有独立的项目层：daemon 的项目发现与组装用这个函数把它整体排除，不进项目组、不注册 watch，两层才不会读写同一份文件互相污染（见 [mcp](./mcp.md)）。
- **热生效**：daemon 的项目发现模块对每个已知项目各注册一个两阶段文件 watch，手工编辑经 `McpManager.reconcileProject` 重新调整该项目组（机制见 [mcp](./mcp.md) 与 [daemon](../server/daemon.md)）。


---

## 用量记录（`storage/usage.ts`）

`UsageStore` 是一张只追加、不修改的 SQLite 记录表（`<home>/usage.db`，表 `usage` + `at` 列索引）：daemon 每结束一个 run 就记一行 `{sessionId, runId, model, kind, inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?, at}`，行主键为 `u_<sessionId>_<runId>`。`kind` 列区分记录口径：`run`（主 run，usage-ledger 钩子）/ `compaction` / `autoname` / `memory` / `skill` / `daily`（后台调用，runId 前缀同名）/ `goal`（判定器），`GET /usage?by=kind` 按此聚合，存量库经启动时检列 `ALTER TABLE ADD COLUMN kind TEXT NOT NULL DEFAULT 'run'` 迁移（旧行都是主 run）。除 run 本体（usage-ledger 钩子）与 /goal 判定器（runId 前缀 `goal-judge-`）外，五条后台 LLM 调用通道也把花费记进同一张表：压缩摘要（每次压缩两段调用）、会话自动命名、记忆提取与沉淀、技能提炼、日报生成，runId 以通道名为前缀（`compaction-`/`autoname-`/`memory-`/`skill-`/`daily-`）；无归属会话、流中断（拿不到 usage）或全零 token 的调用不记。两个缓存列（`cache_read_tokens`/`cache_write_tokens`）可空：NULL = 供应商未返回该指标（**未知**，不能当作未命中）；旧库经启动时 `PRAGMA table_info(usage)` 检列 + `ALTER TABLE ADD COLUMN` 迁移（做法与 crons 表的 model 列相同），新建库 SCHEMA 直接含列。记录失败不影响业务本身：写入是同步调用，由调用方自行处理错误。run 本体的记录在 usage-ledger 内建钩子里包了 try/catch，四条后台调用的记录在 server 的 chore-usage.ts 里同样包了 try/catch，usage.db 故障（磁盘满、文件损坏）时只打印一行错误日志，run 照常收尾，后台调用照常进行。

```ts
// UsageAgg / UsageTotal / UsageBody（GET /usage 响应）的类型出处是 protocol/usage.ts
export interface UsageAgg { key: string; inputTokens: number; outputTokens: number; cacheReadTokens: number | null; cacheWriteTokens: number | null; costUsd: number }

class UsageStore {
  record(row: Omit<UsageRow, "id">): void
  aggregate(by: "day" | "session" | "model" | "kind", prices, from?, to?): UsageAgg[]
  total(prices, from?, to?): { inputTokens; outputTokens; cacheReadTokens: number | null; cacheWriteTokens: number | null; costUsd }
  close(): void
}
```

- **四种聚合口径**：`day`（按 `at` 的本地日历日 `YYYY-MM-DD`）、`session`（按 sessionId，**只统计 `kind='run'` 的行**：记忆提取、压缩摘要、自动命名、技能提炼等后台调用虽归属会话名下，但请求与主对话没有可比的前缀，混进会话分组会让主对话的缓存命中率失真；后台花费在 `day`/`model`/`kind` 维度照常可见）、`model`（按模型名）、`kind`（按记录口径，即上文的 kind 列枚举）；时间区间 `[from, to)` 对 ISO 格式的 `at` 字符串做比较，结果按 key 升序。
- **成本公式**（`costUsd(row, model, prices)`）：基式 `(input/1e6)·inputPerM + (output/1e6)·outputPerM`，价格来自 `config.usage.prices`（美元 / 百万 token）；**模型没有价格条目时成本恒为 0**（token 数照常显示）。模型价目带 `cacheReadPerM`/`cacheWritePerM` 且该行**任一**缓存字段非 NULL 时走分列式：`非缓存输入·inputPerM + 读·cacheReadPerM + 写·cacheWritePerM + 输出·outputPerM`（非缓存输入 = `inputTokens − 已知缓存字段之和`；缺失的缓存字段按 0 token 参与计算：OpenAI 兼容行只有 cacheRead，若要求两个字段都非 NULL 才走分列式，cached_tokens 就会一直按 input 单价计费）。两字段全 NULL 的行（含旧行）沿用基式按 input 单价对总输入计，不猜缓存单价。每组成本逐行累加，每行用它自己模型的价格，即使分组键是日期或会话。
- **bucket 级 NULL 语义**：`aggregate`/`total` 的缓存字段类型 `number | null`：桶内所有行该列都是 NULL → `null`（未知，页面与 JSON 显示 "—"，不得显示 0 或命中率 0%；端点不返回缓存指标的情况很常见）；行内混合 → 已知值之和（无值的行跳过，未知值不当作 0）。

HTTP 出口与展示见 [http-api](../server/http-api.md) 的 `GET /usage` 与 [webui](../web/webui.md) 的用量页。

---

## daemon.json 与 token（`packages/server/src/daemon.ts` / `auth.ts`）

- **`<home>/daemon.json`**：启动第一步以 `wx` 独占模式认领（先写占位 `{ port: 0, pid, startedAt, starting: true }`；发现存活 pid 就拒绝二次启动，发现死 pid 就回收文件重新认领），监听成功后回填真实 `{ port, pid, startedAt }`（startedAt 不变，移除 `starting`）。它是「该 home 下存在一个运行中的 daemon 及其端口」的存活标识。`stop()` 正常结束时删除；若某个停机步骤超时（默认 `DEFAULT_STOP_TIMEOUT_MS = 60000`），`stop()` 抛出错误且 daemon.json **保留**：进程还在运行，保留一条如实的记录比清理干净目录更有用（CLI 靠它判断 daemon 状态，见 [daemon](../server/daemon.md)）。
- **`<home>/token`**：daemon 的 Bearer token（HTTP/WS 鉴权用；Bearer token 是放在请求头 `Authorization: Bearer <值>` 里的访问令牌）。`loadOrCreateToken` 读它，不存在则生成一个新 UUID 写入，**文件权限 0600（仅属主可读写）**。跨重启复用同一个 token，daemon 的稳定身份，重启后已登录的客户端无需重新走引导流程。校验用 `timingSafeEqual` 常数时间比较（`bearerMatches`），不泄露比较耗时信息（防时序侧信道）。

---

## 限制

- **config 按字段校验，没有整体 schema**：文件级语法错误（JSON 解析失败、根不是映射）启动即抛出错误；少数会写进事件流或影响 daemon 能否运行的字段在加载时逐字段校验（`permissions` 整节与 `defaultMode`、压缩阈值线、压缩实现档（`compactStrategy` 与 single 两占比非法时抛错拒绝启动，其余校验都是回退默认）、`providers.entries.*.promptCache`、`team.*`、skills 两节、`server.port`、`goals.judge`，除注明抛错的以外都回退到默认并告警一行，清单见上文"config.json 全量字段"之后的读取说明）；其余字段不做结构校验，写错类型要到运行时的读取处才以意外方式失败。
- **SQLite 未开 WAL**：cron.db、记忆的 `vectors.db`（每项目与全局各一个）与 usage.db 都用默认日志模式。单 daemon 进程同步访问（better-sqlite3）下安全；多进程并发写同一个 home 是明确不支持的用法。进程内的同一个 vectors.db 也只有 MemoryPipeline 一个连接（检索方借用句柄）。
- **KCLAW_HOME 只在 `resolvePaths` 读取一次**：核心层不缓存，但各调用方持有自己的解析结果；daemon 启动后改环境变量不影响已创建的路径。

## 错误处理

- **meta.json 原子写**：`writeMeta` 经 `writeFileAtomic`（临时文件 + rename）写入，meta.json 本身不会被截断；崩溃最坏残留一个 `<meta.json>.tmp` 临时文件，不影响读取。

## Reference

- [cron](./cron.md)：cron.db 的表结构与轮询
- [compaction](./compaction.md)：压缩状态的存放位置（meta.compaction 摘要 + 事件流里的 compaction 事件）与压缩配置字段
- [memory](./memory.md)：memory 目录的两层结构布局（文件是权威数据、vectors.db 是派生物）
- [protocol](./protocol.md)：Message / Block 的完整定义（message 事件的内容就是一个 Message）
- [daemon](../server/daemon.md)：daemon.json 的写入时机与停机流程、token 的鉴权链路
