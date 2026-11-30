# architecture — 架构总览

## Key Point

五个决定塑造了整个系统的形状。

**单 daemon，多客户端。** kclaw 是运行在本机的个人 AI 助手（agent）。整套系统只有一个承担实际工作的进程：daemon（守护进程，常驻后台的程序）。会话、定时任务、记忆、配置全部由 daemon 一手保管；终端里的 CLI 和浏览器里的 WebUI 只是它的两个客户端，负责输入和显示，自己不保存任何业务数据。CLI 随时可以退出，daemon 不受影响；定时任务在没有客户端连接时照常执行。

**core 是纯库。** `@kclaw/core` 不依赖 fastify、ws、commander 中的任何一个框架，也不知道 HTTP 和 WS（WebSocket：建立后可双向收发消息的长连接，服务器能主动推送）的存在。它需要的外部能力全部由调用方注入：模型调用（`deps.llm`）、工具执行、事件出口（`deps.onEvent`）、持久化（`deps.onMessage`）。因此整个 agent 循环可以用假的依赖（mock）离线测试。

**daemon 只监听本机回环地址。** 回环地址（loopback）是 127.0.0.1，只有本机进程能连上，外部网络访问不到。监听地址在 `packages/server/src/daemon.ts` 与 `packages/cli/src/daemon-ctl.ts` 里各自写死为 `HOST = "127.0.0.1"`；监听端口优先级从高到低：server bin 的 `--port` 旗标 > 配置文件 `server.port` > `0`（让操作系统分配一个空闲临时端口）。固定端口后 WebUI 地址跨重启不变，被占用是硬错误（退出报一行原因，绝不静默换端口）。实际端口与进程号写入 `<home>/daemon.json`。客户端每次请求都带上 `<home>/token` 文件里的 Bearer token（放在 HTTP `Authorization` 请求头里的访问令牌）完成鉴权。详见 [daemon](./server/daemon.md)。

**实时事件不持久化，持久化的是事件流。** WS 上推送的增量事件（text.delta、message.created 等）只用于实时刷新界面：不写入磁盘、断线不补发、不回放。会话真正的持久化形式是每个会话目录下的 events.jsonl 事件流（唯一权威数据，message / compaction / memory / system 等业务事件都记录在这里），以及由它推导出来的 meta.json 摘要（见 [storage](./core/storage.md)）。客户端断线恢复的办法：先用 HTTP 拉一次全量消息，再只订阅新事件（详见 [protocol](./core/protocol.md)）。

**WebUI 是独立构建的静态产物。** `@kclaw/web` 的运行时依赖是 react/react-dom、`@kclaw/core` 的几个纯数据/纯类型子路径出口（`commands`、`protocol`、`mentions`、`client-http`、`permission-modes`、`provider-formats`），以及 react-virtuoso（审计页用的虚拟滚动列表库，见 [webui](./web/webui.md)）与 react-markdown 及其插件（对话页 Markdown 渲染）。`commands` 是 slash 命令的 name/usage 元数据共享表（CLI 与 WebUI 读同一份，见 [extending](./extending.md)），`protocol` 是线上数据形状的类型定义。构建出的静态文件由 daemon 托管（`resolveWebDist` → `packages/web/dist`），不需要额外的文件服务器。

---

## 组成

### 模块地图

```mermaid
graph TD
    K["kclaw 发布包<br/>构建期把 cli、server、web 的产物打包到一起"] --> CLI["@kclaw/cli<br/>对话 REPL、kclaw run、daemon 控制"]
    K --> SRV["@kclaw/server<br/>daemon：Fastify app + RunManager"]
    K --> WEB["@kclaw/web<br/>React SPA，vite 独立构建"]
    CLI --> CORE["@kclaw/core<br/>纯库：agent 引擎"]
    SRV --> CORE
    WEB -->|"子路径出口：commands / protocol / mentions / client-http / permission-modes / provider-formats"| CORE
```

依赖方向唯一：core ← server、core ← cli。web 只依赖 core 的几个子路径出口（`commands`/`protocol`/`mentions`/`client-http`/`permission-modes`/`provider-formats`，纯数据/纯类型，不含 agent 引擎）、react-virtuoso、react-markdown 及其插件（remark-gfm、rehype-highlight），以及改动抽屉使用的 diff 与 highlight.js；发布包 kclaw 只在构建期把 cli、server、web 的产物打包到一起。

### 各包内部结构

**core**（入口 `packages/core/src/index.ts`）统一导出 17 个子目录：

| 子目录 | 内容 |
|--------|------|
| `protocol/` | 消息、块、事件、WS 指令帧、会话事件、ID、团队域、技能暂存、UI 卡 DSL（`ui_render` 的 `data` 通道形状），以及 MCP、goal、usage 与改动记录的 REST 响应类型（GET /mcp 的 `McpSnapshotResponse`、GET /sessions/:id/goal 的 `GoalViewResponse`、GET /usage 的 `UsageBody`、GET /sessions/:id/changes 的 `ChangesView` 与 `/changes/file` 的 `ChangeFileContent`）的定义，是线上数据形状的权威来源，经 `@kclaw/core/protocol` 子路径出口供三端引用 |
| `provider/` | OpenAI 兼容、Anthropic Messages 与 scripted（脚本化：模型回应来自本机 JS 脚本，评测自检用）三种线格式的模型客户端，带重试、内置预设目录与统一的端点/模型解析（resolver，见 [provider](./core/provider.md)）；三种线格式的全部知识（类型、鉴权头、URL 规则、embeddings 能力位、探活请求形状）单源在 `formats.ts` 的 wire-format 注册表 |
| `agent/` | agent 循环、上下文组装、工具契约、单次 run 的组装（`run-assembly.ts` 的 `executeRun`） |
| `prompts/` | 内置提示词文本的统一存放处（系统提示词回退与注入约定、压缩摘要、goal 注入模板、团队人设、记忆提取与沉淀、技能提炼、subagent 精简模板、会话自动命名）；随附守卫测试：实现文件里再出现提示词形态的中文文本即测试失败，防止文本散落回实现文件。仅团队提示词经入口导出，其余由各使用模块直接 import |
| `hooks/` | hook 系统：15 个挂载位置、HookChain 注册接口、用户文件装载、内置 hook（见 [hooks](./core/hooks.md)） |
| `storage/` | 路径解析、配置读取、JSONL（每行一条 JSON 的文本文件）读写；含用量记录 `usage.ts` 与已保存权限规则 `decided-rules.ts` |
| `session/` | SessionStore 与上下文压缩：token 估算、分界、渲染等纯函数、事件流存储、事件流哈希链（`integrity.ts`：每行带前一行摘要，校验函数判定 ok/partial/not-chained/torn-tail/broken，见 [storage](./core/storage.md)）、压缩引擎 `Compactor`、会话自动命名、会话 fork 原语（把截至某条消息的历史复制成独立新会话）；`session_search` 工具直接扫事件流 |
| `permissions/` | ConfigPermissionGate（权限判定）+ ConfirmationBroker（人工确认网关） |
| `memory/` | MemorySystem：L1 项目情节 + L2 全局认知 + FTS5/向量索引（见 [memory](./core/memory.md)） |
| `text/` | 记忆索引与会话检索索引共用的中文分词器与全文检索（FTS）辅助 |
| `tools/` | 41 个内置工具（17 常驻，其中含 UI 卡 `ui_render` 与卡片取回 `ui_read`；24 条件注册：后台进程、定时任务、目标循环、会话 todo、工具检索、subagent 派发/取回、运行中提问、技能暂存与团队工具） |
| `skills/` | 技能解析、双作用域扫描、指定匹配、复用检测与软链接接入、暂存制的技能进化（提炼 pipeline 与暂存存取，见 [skills](./core/skills.md)） |
| `cron/` | CronScheduler（定时任务调度） |
| `mcp/` | MCP（Model Context Protocol：给模型接入外部工具的开放协议）客户端管理器 |
| `team/` | agent 团队的存储（TeamStore：团队目录/收信箱/任务板）与团队工具的接口边界（`facade.ts`：身份规则在 core、实现在 server 团队宿主；见 [agent-team](./core/agent-team.md)） |
| `goal/` | /goal 目标循环的领域模块：快照类型、硬性上限常量、判定契约常量（`contract.ts`：判定器输出上限与"无进展"标记串，判定器与循环侧检测共用）、判定器、验收命令的沙箱执行器（`gate.ts`）、事件派生纯函数（derive.ts）与轮决策纯函数（check.ts：九条停止条件与续轮/收尾判定）；注入文本模板在 `prompts/goal.ts`（调用方在 server 的 goal-loop.ts，见 [goal](./core/goal.md)） |
| `notify/` | 任务完成通知 |

根级另有 `bus.ts`（EventBus，进程内事件分发）与 `client-http.ts`（CLI/WebUI 共享的 HTTP 请求模块：自动附带 Bearer token、提取错误信息、处理 204/空响应，经 `@kclaw/core/client-http` 子路径出口；不 import 任何 Node 专属模块，浏览器可以直接打包）。`mentions.ts`（`@` 文件引用的纯函数层：提取、候选补全与模型侧包装文本，经 `@kclaw/core/mentions` 子路径出口；机制见 [file-mentions](./core/file-mentions.md)）与 `provider/formats.ts`（LLM 线格式注册表：格式类型与校验、鉴权头、端点 URL、embeddings 能力位、探活请求形状，经 `@kclaw/core/provider-formats` 子路径出口；协议实现、探活、配置与 REST 校验、daemon 的 embedding 能力判定、WebUI Model 页的格式下拉都直接读它，各处不另存镜像）同为浏览器可引用的纯模块。`sandbox/`（bash 工具的操作系统级沙箱：Seatbelt/bwrap 检测与包装，见 [sandbox](./core/sandbox.md)）是内部模块，不经入口导出，由 run 组装直接 import。`process/`（后台进程注册表 `ProcessRegistry`：记录 bash 以 `run_in_background` 启动的进程；进程启动与结束都会在 `<home>/process-notices.jsonl` 追加一行，daemon 重启后据此继续跟踪仍在运行的进程、补发尚未送达的结束通知）不单独列入入口，`ProcessRegistry` 经 `tools/` 一并导出，由 daemon 创建。

**server**（入口 `packages/server/src/index.ts`）：`app.ts`（createApp 组装）、`daemon.ts`（launchDaemon）、`auth.ts`（token 鉴权）、`run.ts`（RunManager 队列状态机；单次 run 的组装在 core 的 `executeRun`）、`subagent.ts`（subagent 派生：子会话创建、状态行与确认转发，见 [subagents](./core/subagents.md)）、`team.ts`（团队宿主：身份反查、收信箱投递、自动派活、面板，见 [agent-team](./core/agent-team.md)）、`goal-loop.ts`（/goal 目标循环主机：空闲边缘驱动、验收命令、判定器与续轮，见 [goal](./core/goal.md)）、`command-check.ts`（WS 命令帧的唯一校验点）、`ws.ts`（/ws 协议）、`scheduler-tick.ts`（定时调度 tick）、`memory-scheduler.ts`（记忆调度器：定时 + 跟随保底触发 + 夜间沉淀 + 日报调度）、`skill-scheduler.ts`（技能进化的跟随检查处理方，见 [skills](./core/skills.md)）、`skill-curator.ts`（技能 curator 的每日闲时扫描宿主：陈旧标记与归档，见 [skills](./core/skills.md)）、`session-retention.ts`（spill 目录保留期清理宿主：每小时按文件 mtime 删除存放超过 `sessions.spillRetentionDays` 天的文件，默认 0 = 不清理，见 [storage](./core/storage.md)）、`host-kit.ts`（常驻宿主共享组件：定时宿主的"立即首扫 + interval + 进行中任务记录 + 停机等待"，与两调度器共用的空闲判定 `followGateDue`、skill curator 与记忆夜间沉淀共用的每日一次判定 `dailyGateDue`、记忆日报调度共用的每 N 天一次判定 `intervalGateDue`；goal 循环等无定时器宿主只用其中的进行中记录）、`mcp-projects.ts`（项目发现：从会话记录现算已知项目集合、逐项目注册两阶段配置 watch、每 60s 同步一次，见 [mcp](./core/mcp.md)）、`project-mcp-watch.ts`（项目层 mcp.json 的两阶段文件监视，与 mcp-projects 配套）、`history-search.ts`（history_search 工具与 `/search` 路由共用的检索实现：索引召回 + 标题解析 + 回收站过滤）、`session-fork.ts`（会话 fork 宿主：空闲判定、调 core 原语复制历史、新会话标题与 meta，见 [storage](./core/storage.md)）、`chore-usage.ts`（后台 LLM 调用花费的用量记录）、`feishu/`（飞书频道：频道逻辑 + 传输接入口 + 飞书 SDK 的薄封装，见 [feishu-channel](./server/feishu-channel.md)）、`routes/`（sessions/changes/attachments/cron/config/providers/fs/usage/memory/skills/hooks/permissions/mcp/channel/search 十五组路由）。

**cli**（入口 `packages/cli/src/index.ts`）：commander 命令树（默认进 chat）；`chat.ts`（REPL 编排：连接、订阅、帧泵、重连、slash 注册表、Ctrl+C 升级，显示与收键交给表面）、`chat-surface.ts`（两个终端表面的公共接口）、`chat-readline.ts`（readline 表面：管道与非全 TTY 终端）、`tui/`（ink TUI：stdin 与 stdout 都是终端时的流式界面）、`run-cmd.ts`（一次性的 `kclaw run`）、`run-input.ts`（run 的 stdin 四种状态）、`run-lifecycle.ts`（run 的生命周期：哪些帧属于本次、何时结束、只停止自己的那一次）、`run-output.ts`（run 的三种输出格式）、`eval-cmd.ts`（题库驱动的端到端评测运行器 `kclaw eval run`，见 [eval](./cli/eval.md)）、`frame-view.ts`（daemon 帧到显示内容的归类，chat 两个表面与 run 共用）、`surface-cards.ts`（确认卡/问题卡的选项、裁决行与自动应答行文案正本，readline 表面、ink 卡片与 run 渲染共用）、`color.ts`（颜色判定与第三方颜色库的环境变量）、`client.ts`（KclawClient 与订阅辅助）、`daemon-ctl.ts`（daemon 检测/启动/停止）、`slash.ts`（slash 命令实现）、`session-list.ts`（`kclaw session list` 表格）、`text-width.ts`（终端显示宽度）、`mime.ts`（附件 MIME 推断）、`usage-error.ts`（用法错误）、`wizard.ts`（首次配置 wizard，经由 daemon 检测与保存）、`web-cmd.ts`（`kclaw web` 子命令）。

**web**（入口 `packages/web/src/main.tsx`）：十二个视图（chat/cron/audit/usage/trash/memory/daily/skills/permissions/mcp/model/channel）加 `chat/`（对话视图：消息视图状态机、工具卡/UI 卡渲染、composer 都在这里）、`sessions/`（侧栏会话列表、回收站视图、目录选择器 DirectoryPicker）、`changes/`（改动抽屉）、`daily/`（日报视图）、`ui/`（IconButton 等通用小组件）、共享层 `api.ts`（HTTP 客户端）、`daemon-clients.ts`（api/ws 工厂与会话级拉取骨架）、`ws.ts`（WS 客户端与重连）、`token.ts`（token 引导）、`toast.tsx`（全局通知浮层）、`theme.ts` + `themes/`（主题注册表，见 [themes](./web/themes.md)）、`events.ts`（跨视图窗口事件名）、离线外壳（`sw.js`/manifest/`offlineBanner.tsx`）。

### 进程模型

```mermaid
graph TD
    CLIC["kclaw CLI<br/>REPL，可退出"] -->|HTTP + WS| D
    WEBC["浏览器 WebUI<br/>daemon 托管"] -->|HTTP + WS| D
    subgraph D["kclaw daemon：127.0.0.1:port，唯一状态权威"]
        HTTP["HTTP：/health /status /sessions* /attachments* /cron* /memory* /permissions /skills /hooks /config /providers* /channel* /fs/browse /usage /search /mcp（Bearer）"]
        WS["WS /ws：首帧 auth 或 ?token=；subscribe + 命令 + 事件流"]
        RM["常驻：RunManager（会话串行 run）· scheduler tick（默认 30s）· 记忆调度器（定时 + 跟随，默认 60s 扫）· McpManager（恒定组装，惰性连接）"]
    end
```

**客户端如何启动 daemon。** 任何客户端命令都先经 `KclawClient.connect()` → `ensureDaemon()`（`packages/cli/src/daemon-ctl.ts`），按检测结果分三种情况处理：

- `daemon.json` 记录健康 → 直接使用。
- 文件还在、`/health` 不通且进程号对应的进程已终止（系统返回 ESRCH）→ 判定记录失效，重新分叉启动一个 daemon（detached、unref，stdout/stderr 追加写入 `<home>/logs/daemon.log`，目标脚本由 `resolveServerBin()` 解析到 `packages/server/bin/kclaw-server.mjs`），然后轮询等它健康（总 budget 5 秒、间隔 250 毫秒、单次检测超时 1 秒）。
- 进程还活着但不健康 → 只等待，不重复启动，防止把同一个 daemon 启动出第二份。

**daemon 如何宣告就绪。** `launchDaemon` 第一步以 `wx` 独占模式认领 `<home>/daemon.json`（先写入占位内容 `{port: 0, pid, startedAt, starting: true}`；发现存活 pid 就拒绝二次启动，发现 pid 对应的进程已终止则回收文件重新认领），监听成功后回填 `{port, pid, startedAt}`；启动脚本同时向 stdout 打一行 `{"port":<port>}` 供启动方读取。

**如何停止。** 收到 SIGTERM/SIGINT 后走有界 stop（每一步默认 60 秒超时）；stop 失败时保留 daemon.json：进程还在运行，pid 文件必须如实反映。

**状态全部在 `<home>`。** `<home>` 指 `KCLAW_HOME` 环境变量指定的目录，未设置时为 `~/.kclaw`（`resolvePaths`，`packages/core/src/storage/paths.ts`）。里面有：`config.json`、`credentials.json`（provider apiKey 与 tavily key 的实际存放处，0600，见 [storage](./core/storage.md)）、`AGENTS.md`、`token`、`daemon.json`、`permissions.yaml`（全局的已保存权限规则，见 [permissions](./core/permissions.md)）、`mcp.json`（**全局组**的 MCP server 配置；各项目自己的在 `<项目>/.kclaw/mcp.json`，见 [mcp](./core/mcp.md)）、`feishu.json` 与 `feishu-state.json`（飞书频道的配置与绑定状态，见 [feishu-channel](./server/feishu-channel.md)）、`sessions/`、`memory/`（记忆库：`global/`（persona/wiki/rule 三类认知文件）+ `projects/<id>/`（主题线文件），各带 `vectors.db` 检索索引，见 [memory](./core/memory.md)）、`skills/`（全局技能目录，项目级技能在工作区 `.kclaw/skills/`，见 [skills](./core/skills.md)）、`hooks/`（用户 hook 目录，每个 run 重新扫描，见 [hooks](./core/hooks.md)）、`cron.db`、`usage.db`、`search.db`（跨会话消息全文索引，`history_search` 与 `GET /search` 的数据来源）、`process-notices.jsonl`（后台进程的运行记录与尚未送达的结束通知）、`attachments/`、`spill/`（工具输出被截断时的全量副本，`fs_read` 可直接读取）、`commands/`、`logs/`。

---

## 端到端流程

一条用户消息从输入到回复，沿 agent 循环走完下面这些环节。每个环节带出它用到的子系统，细节在对应分篇。

### 1. 发送与排队

用户在 CLI 或 WebUI 输入文本，客户端经已认证的 WS 连接发一帧 `{type:"send_message", sessionId, text, disposition?, attachments?}`（`packages/server/src/ws.ts`）。服务端先做两项简单检查（确认这个会话存在、核对附件引用），然后立刻回一帧 `send_message_ack {messageId, queued}`，不等回复生成完，长任务不会堵住命令通道。

随后 `RunManager.submit`（`packages/server/src/run.ts`）决定这条消息的去向，每个会话有一条显式队列和自己的驱动循环：

- **空闲直发**：会话没有正在进行的回复，立即开始一次 run（`queued:false`，不发 message.queued 事件）。
- **steer（引导）**：会话正在回复，消息进引导缓冲，广播 message.queued；到当前回复的一个迭代边界再注入给模型。
- **wait（排队）**：排在队尾，当前 run 结束后出队执行。
- **interrupt（中断）**：先中止当前 run，再把这条消息插到队首。

后三种都会广播 message.queued 事件。队列条目持久化在会话目录的 queue.jsonl 里（见 [run-manager](./server/run-manager.md)）。

### 2. run 组装

出队之后，core 的 `executeRun`（`packages/core/src/agent/run-assembly.ts`）把一次 run 需要的全部东西准备好：

1. 附件引用挂载为 attachment 块（多模态、内联文本、fs_read 提示三种形态）。
2. 确定模型：`input.model` → 会话 meta → 默认配置，三级依次回退；条目名翻译成线上模型名。provider 的两套协议与端点解析见 [provider](./core/provider.md)。
3. 记忆检索：拿用户文本的前 200 字符搜项目情节，取前 5 条，作为 note 块注入用户消息；另把 L2 全局认知拼进系统提示（见 [memory](./core/memory.md)）。
4. 扫描技能目录（全局 `<home>/skills` + 工作区 `.kclaw/skills`），把可用技能清单追加进系统提示。系统提示分两段组装：**stable**（人设基础文本 + 注入约定，缓存冻结面）在前，**live**（全局认知 + 技能清单，低频变化面）在后；若消息里出现 `/技能名` 或 `@路径`（任意位置，仅用户消息），把两者的包装文本合并成一份改写后的模型视图文本（见 [skills](./core/skills.md) 与 [file-mentions](./core/file-mentions.md)）。
5. 读会话历史（在读之后才追加新用户消息）→ `createBuiltinTools`（含 skill_read）+ extraTools（MCP 工具，见 [mcp](./core/mcp.md)）→ `ConfigPermissionGate`（readRoots 为附件目录与 spill 目录；权限模式与已保存规则每个 run 都从会话 meta 和磁盘现读，见 [permissions](./core/permissions.md)）。
6. 进入 agent 循环 `runAgent(...)`（`packages/core/src/agent/loop.ts`），下面 3 到 6 步都在这个循环里。

### 3. 进入循环：hook 机制

agent 循环本身只认位置，不认具体行为。用户消息增强、引导注入、压缩判定、模型视图改写这些职责各异的扩展点，统一收进 15 个固定位置；内置逻辑与用户自己写的 hook 挂同一条链，按 `order` 排序执行。位置网格、每个位置的输入输出契约、内置 hook 清单见 [hooks](./core/hooks.md) 与 [reference/hooks](./reference/hooks.md)。

循环开始：

1. 发 `run.started {trigger, model, provider, permissionMode}`。
2. 建用户消息骨架，发 `message.created`。
3. 跑 `run-before` hook 链：内置 hook 做记忆注入、持久化、会话自动命名；用户 hook 可以改写用户消息。
4. `onMessage` 持久化 → `message.completed`。这一步之后，用户消息进入 events.jsonl。

循环体内每一轮模型调用前后各有一组位置：`llm-before` 改写模型视图，`llm-after` 观察调用结果，`llm-retry` 让重试过程可见。工具执行前后是 `tool-before` / `tool-after`，一轮工具批次结束、下一次调用之前是 `turn-boundary`（引导消息从这里注入）。收尾有 `run-after`。压缩相关的三个位置（`compaction-check`、`overflow-rescue`、`compaction-after`）在下一节讲。系统提示词的两个位置（`system-before` / `system-after`）在组装阶段执行，不在循环里。

hook 的失败处理由 hook 自己声明：默认跳过并发出 `hook.failed` 事件，声明 `failure:"deny"` 的 hook 失败时否决所在环节（`tool-before` 上该工具不执行）。内置 hook 之外，用户 hook 放在 `~/.kclaw/hooks/`，每个 run 重新扫描。

### 4. 调用模型：上下文组装与 provider

`llm.stream(await buildMessages())` 是循环里真正发出请求的地方，前面有三层处理：

**上下文组装**（`toProviderMessages`，`packages/core/src/agent/context.ts`）把会话历史翻译成 provider 请求：

- 全量历史直发，不按条数截断。上下文长度由压缩体系统一管理。
- 压缩生效时，把 `upto`（含）之前的原文排除在发送范围外，并在数组最前面注入一条压缩摘要项（交接声明 + `<compacted-summary>` 包装的摘要 + session_search 检索提示）。模型看到的顺序是 persona → 压缩摘要 → 对话（见 [compaction](./core/compaction.md)）。
- 工具输出省略：budget 不够时从最新往回保留工具结果原文，装不下的换成一行占位文字，只影响发出的请求。
- 无配对的 tool 消息丢弃、无配对的 tool_call 剔除，避免 provider 以 400 拒绝。
- 块级转换：text 拼接、note 转 `<system-reminder>` 行、tool 结果按条转换、附件按内容分三种转法。
- 包装标记重放：技能指名与 `@` 文件引用的包装文本记在消息的 `llmText` 字段里，之后每次组装按原字节重放，避免同一条历史在不同 run 组装出不同字节。

**hook 改写**：组装结果交给 `llm-before` 链，链的返回值为最终发送内容。内置的 `skill-wrap` 用 `withLastUserText` 按内容锚定本轮消息，steer 插话不会被误改写。

**provider 适配**：请求带 `promptCache: { key: sessionId }`，OpenAI 兼容协议与 Anthropic Messages 协议各自加缓存标记；瞬时错误在 provider 层 `withRetry` 内部重试 3 次。两种协议的类型、鉴权头、URL 规则都在 `packages/core/src/provider/formats.ts` 的注册表里，见 [provider](./core/provider.md)。

流式返回转成块级三段事件：`created`（块容器）、`delta`（增量字符串）、`completed`（全量块校准）。流结束后才解析工具参数。`llm.completed` 带上 usage、stopReason、延迟与缓存未命中原因。

**循环内压缩**：每轮工具批次之后，`compaction-check` 位置判定要不要中途压缩；上下文超限时 `overflow-rescue` 给它换一个更短的视图整次重发；压缩完成后 `compaction-after` 对外可见。压缩引擎、四条阈值线、分段摘要与后台预压缩见 [compaction](./core/compaction.md)。

### 5. 工具回合：权限、沙箱、确认

`stopReason` 是 `tool_use` 且有调用时进入工具回合（`runToolTurn`）：

1. 建 `role:"tool"` 消息骨架，发 `message.created`。
2. 每个调用先过 `tool-before` hook 检查；声明 `deny` 的 hook 失败时该调用被拒绝，run 继续。
3. 权限裁决（`permissions/engine.ts`）：`allow` 记录放行原因直接执行；`deny` 转成 error 结果加 note 块；`confirm` 发出 `confirmation.requested`，进入三方竞争：人工裁决、确认超时（默认 300 秒）、run 的 abort 信号，谁先到算谁。人工裁决有四个选项：允许本次、本项目内总是允许、全局总是允许、拒绝。后两档会写入 `.kclaw/permissions.yaml`（见 [permissions](./core/permissions.md)）。
4. 调度执行：`concurrency:"parallel"` 的调用并发执行，`"serial"` 的在并行组结束后逐个执行。bash 可以在操作系统级沙箱里运行（工作区与临时目录可写、家目录只读、`~/.kclaw` 被屏蔽），见 [sandbox](./core/sandbox.md)。长命令有超时、输出截断与全量副本存盘（spill）；取消信号传进执行器，bash 会终止整个进程组。
5. 结果按模型给定的顺序组成一条 tool 消息，发三段事件，`onMessage` 持久化 → `message.completed`。同一个工具名加同一组参数连续重复到上限（默认 5 次）时，结果里附一行换策略提醒。
6. 跑 `turn-boundary` 链，把引导缓冲里的消息逐条注入（`message.steered`），然后回到循环顶部。

工具清单与每个工具的 risk、并发属性见 [reference/tools](./reference/tools.md)。

### 6. 收尾

模型输出 `end_turn`、触发上限、被取消或出错时，run 以 `run.completed` 或 `run.failed` 结束。终态保证在 `run.started` 之后必定到达，调用方不需要处理没有终态的 run。

`run-after` 链做收尾：

- 往 usage.db 记一行用量（失败只写日志，不影响 run）。
- `memory.write.idleMinutes>0` 时排一个跟随触发的记忆检查。
- `skills.evolution.enabled` 时对卷入技能的 run 排一个技能提炼的空闲检查。
- 上下文占用到黄线（budget 的 80%）时执行一次收尾压缩。
- 只有用户消息触发的 run 才做自动命名，成功后广播 session.renamed。

每条消息经 `SessionStore.appendMessage` 写入 events.jsonl 并汇入 meta.json 投影；每个事件经 EventBus 序列化后只发给订阅了该会话的 socket。客户端渲染终态，daemon 继续常驻，等待下一条消息或 30 秒一次的调度 tick。

### 一条会改文件的消息

设用户在 CLI 输入：`把 src 里的 TODO 改成 FIXME`。会话 `ses_…` 已存在。整段流转的时序如下：

```mermaid
sequenceDiagram
    autonumber
    participant U as CLI / WebUI
    participant RM as RunManager（server）
    participant A as executeRun（run 组装）
    participant L as runAgent（agent 循环）
    participant P as provider（LLM 接入层）
    participant S as SessionStore（events.jsonl）

    U->>RM: send_message 帧
    RM-->>U: send_message_ack（ack 与 run 解耦，不等回复）
    RM->>A: 空闲直发，组装并驱动一次 run
    A->>L: 依赖就绪（工具、权限 gate、确认网关、压缩视图）
    L->>S: run.started；run-before 链持久化用户消息
    L->>P: 第一轮 llm.stream（全量历史 + 工具清单）
    P-->>L: 流式事件：text_delta / tool_call_started / delta
    L->>L: 流结束才解析参数，stopReason=tool_use
    L->>L: 权限检查：fs_read 直接放行，fs_write 需人工确认
    L->>U: confirmation.requested（经总线广播）
    U->>A: confirmation.resolve（decision=project）
    Note over A,L: raceConfirmation 三方竞争：人工裁决 / 300s 超时 / abort
    L->>P: 第二轮 llm.stream（工具结果入历史）
    P-->>L: 文本总结，stopReason=end_turn
    L->>S: assistant 消息持久化，run.completed
    L-->>A: RunOutcome（stopReason 与累计 usage）
    A->>RM: run-after 链：用量、记忆检查、收尾压缩、自动命名
    RM-->>U: 事件全程实时广播（先持久化后广播）
```

1. **入队**：CLI 经已认证的 WS 发 send_message 帧；`ws.ts` 查 `sessions.meta(sessionId)` 确认会话存在 → 调 `run.submit(sessionId, {userText, trigger:"user"})`，由它同步决定去向（空闲直发/入队/进引导缓冲）→ 立即回 `send_message_ack {messageId, queued}`，不等待 run 完成。
2. **组装**（core 的 `executeRun`）：记忆检索命中 0 条 → 读历史 → 用户消息以纯 text 的空壳形态传入 `RunInput.userMessage`（先建占位消息，内容块随后补全）；run-before hook 链（内置 memory-inject → user-message-land）补上 note 块并调 `appendMessage` 持久化。事件顺序为 `run.started → message.created → note.emitted ×N → message.completed`。
3. **第一轮模型调用**：`llm.started {attempt:1}` → assistant 空壳 `message.created` → 模型流式产出工具调用：`tool_call.created` → 若干 `tool_call.delta` → 流结束 `llm.completed {stopReason:"tool_use"}` → `tool_call.completed`（到此才 `JSON.parse(argsJson)` 解析参数）。
4. **权限检查**：`fs_read` 是 safe 工具，直接放行（`grantedBy:"safe"`）；`fs_write` 命中 confirm → 循环发出 `confirmation.requested {confirmationId:"conf_…", toolCall, risk:"sensitive", expiresAt}` 并等待答复。`raceConfirmation` 同时在三件事上竞争：人工裁决、300 秒超时、run 的 abort 信号，谁先到算谁。
5. **人机回合**：CLI 收到事件，在当前表面弹四项确认卡（允许（仅本次）/ 总是允许（本项目）/ 总是允许（全局）/ 拒绝）：ink TUI 是同树的 ink 卡片，readline 表面是 @clack 确认框。用户选「总是允许（本项目）」→ CLI 回 `confirmation.resolve {confirmationId, decision:"project"}` → ws.ts 调 `broker.resolve` 完成裁决，run 组装的`resolveConfirmation` 随即将这次工具调用收紧成一条具体规则写入项目档 `.kclaw/permissions.yaml` → 循环发出 `confirmation.resolved {decision:"project", by:"cli"}`，工具以 `grantedBy:"confirmed"` 放行（「总是允许」两档的保存机制见 [permissions](./core/permissions.md)）。
6. **执行与结果消息**：`fs_read` 属 parallel 组、`fs_write` 属 serial 组，分组调度：并行组经 `Promise.allSettled` 等全部完成后，串行组逐个执行；每个结果走 `tool_result.created → (delta) → completed`。结果块按模型给定的顺序组成一条 `role:"tool"` 消息，`onMessage` 持久化后广播 message.completed。
7. **第二轮模型调用**：带上完整的工具结果再次调用；模型输出文本总结 → `end_turn` → assistant 消息持久化、message.completed → `run.completed {stopReason:"end_turn", usage:{…累计…}}`。
8. **渲染收尾**：CLI 渲染完终态事件后回到输入（readline 表面回到提示符，TUI 回到输入框）；WebUI 同样只依赖这一串事件。daemon 继续常驻，等待下一条消息或 30 秒一次的调度 tick。

两条不变量贯穿全链：

- **先持久化后广播**：客户端收到的事件，反映的一定是已经写入磁盘的状态。
- **ack 与 run 解耦**：send_message 的确认帧在 run.started 之前就返回。

---

## 故障与限制

**daemon 崩溃。** JSONL 文件兼容尾部残缺行（进程在写入中途终止、只写了一半的行：`repairTornTail`/`readJsonl`，`packages/core/src/storage/jsonl.ts`）。崩溃时进行中的定时任务触发，其下一次执行时间（`next_run_at`）已在认领（`claimDue`）时推进，被终止的这一次不会重放，任务在下个调度点照常触发。「认领即把下次执行时间推进到 now 之后」的语义保证了不会重放积压。

**模型服务彻底失败。** `runAgent` 不抛出异常：已产出的部分内容以 `stopReason:"error"` 持久化，随后 `llm.failed {willRetry:false}` 与 `run.failed` 收尾。瞬时错误由 provider 层的 `withRetry`（3 次尝试）内部消化，外部只能看到 `llm.failed {willRetry:true}` 事件。

**取消。** WS 帧 `run.cancel` → `RunManager.cancel` 只中止当前 run（有活跃 run 就直接 `abort()`，没有则返回 false）→ 循环在下一个检查点以 `stopReason:"aborted"` 终止。**排队中的消息不受 run.cancel 影响**，取消排队一律走 WS `queue.cancel`：wait 状态随时可取消，steer 在注入前可取消，已注入的进入了 JSONL 历史，不删除。确认等待中收到 abort 不算「超时拒绝」（不发 `confirmation.resolved`）。

**已知限制。** bash 的权限规则按归一化命令匹配（空白折叠、命令取文件名，`/bin/rm` 与 `rm` 视为同一个），含接续符（`;` `&&` `||` `|`、换行、命令替换 `$(...)`/反引号）的命令不会命中 allow 规则或会话授权（退回到逐次确认；bash 沙箱可用时改由沙箱接手，见 [permissions](./core/permissions.md) 第 7 节），deny 则对每个子命令分别匹配。但 flag 重排（`-r -f` 与 `-rf`）和引号内的分隔符仍识别不了，规则是尽力而为的防线。真正的运行时保底是 bash 外面套的操作系统级沙箱：工作区与临时目录可写、家目录只读且 `~/.kclaw` 被屏蔽（见 [sandbox](./core/sandbox.md)）。fs 的边界与路径规则已按 realpath（解析符号链接后的真实路径）处理：经 symlink 逃逸出边界的操作转入逐次确认，deny 无法经 symlink 绕过。CLI 的 respawn 目标解析假定源码仓库布局（`packages/cli` 与 `packages/server` 相邻）。独立分发包由 kclaw 包的 esbuild 产物解决。

---

## Reference

想用起来看 [tutorial](./tutorial.md)；想加功能看 [extending](./extending.md)；想查枚举、字段、清单看 [reference](./reference/README.md)。

- [protocol](./core/protocol.md)：Message/Block/Event 三层协议与 ID 体系
- [agent-loop](./core/agent-loop.md)：run 生命周期状态机与工具回合
- [daemon](./server/daemon.md)：daemon 组装序、有界 stop、pidfile 语义
- [run-manager](./server/run-manager.md)：服务端侧的会话串行与确认网关
- [feishu-channel](./server/feishu-channel.md)：飞书 IM 接入（长连接、四态卡片、审批卡、命令）
- [http-api](./server/http-api.md)：92 条业务路由清单（含附件/用量/目录浏览/MCP 管理/记忆管理/技能与复用/暂存治理/hook/权限/团队面板/事件流链校验/改动记录）
- [mcp](./core/mcp.md)：恒定组装、惰性连接的 MCP 工具适配器（分组配置）
- [agent-team](./core/agent-team.md)：agent 团队（组长 + 组员、收信箱投递、任务板协作）
- [goal](./core/goal.md)：/goal 目标循环（独立判定器、验收命令、硬性上限）
- [skills](./core/skills.md)：技能机制（渐进披露、双作用域、指定隐式包装、暂存制的技能进化）
- [hooks](./core/hooks.md)：hook 系统（15 位置网格、HookChain 注册接口、用户文件装载、内置 hook 清单）
- [storage](./core/storage.md)：`<home>` 布局、config 与 usage.db 用量记录
- [webui](./web/webui.md)：WebUI 视图、token 引导与 PWA 外壳
- [cli](./cli/cli.md)：REPL 渲染契约与断线重连
- [eval](./cli/eval.md)：题库驱动的端到端评测运行器（`kclaw eval run`）
- [client-http](./core/client-http.md)：CLI/WebUI 共享的 HTTP 请求模块（`@kclaw/core/client-http`）
