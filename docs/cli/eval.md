# eval — 评测系统：题库驱动的一场端到端评测

`kclaw eval run [题名...]` 用一条命令完成一场评测（一场也叫一个"场"）：从仓库根的题库 `evals/` 读题，按「变体 × 模型条目」组合逐个启动与停止评测专用的 daemon，每道题的每次运行走 setup → 提交 → 判分 → 收指标四步，结束后产出机器可读的 JSON 记录和一份人读的 markdown 报告。评测回答的问题是"换一种机制实现、或换一个模型，结果差多少"（机制消融与模型对比，见 ADR-0005）；判定只看结果，机制有没有按预期触发归测试检查，永不影响判定。

## 作用

运行器全部在 `packages/cli/src/eval-cmd.ts`（题库加载与校验、组合规划、评测目录组装、config 写入与回读比对、trial 执行、指标收集、记录与报告）；命令面在 `packages/cli/src/index.ts`（`eval` 命令树）。评测复用引擎的既有能力：会话经普通 HTTP/WS 提交（run 生命周期状态机见 [run-manager](../server/run-manager.md)），判分与 setup 脚本经 bash 沙箱执行（见 [sandbox](../core/sandbox.md)），隔离手段是三件运行器持有的 config 键（模型条目面、`trusted` 权限模式、沙箱读遮蔽）。

判定只有四种：`pass`（判分脚本退出 0）/ `fail`（判分脚本退出非 0）/ `timeout`（超过题目限时，或取消后宽限期内没有结束帧）/ `error`（评测链路自身故障：setup 失败、daemon 请求抛错、连接断开等）。

## 设计决策

- **结果优先的判定**：verdict 只由判分脚本的退出码与 run 的结局决定；机制行为（比如压缩触发了几次）进 `metric_events` 计数列，供消融时对比，但计数多少都不改变判定。判定被过程指标污染的评测比不出真实差距。
- **评测数据在仓库外，报告在仓库内**：评测目录默认 `~/.kclaw-eval/<时间戳>/`，日常会话、`git clean` 都碰不到它；运行级记录与报告写在仓库根 `evals/reports/`，记录里带 `gitCommit`，结论能归因到具体提交。
- **每个组合一份 config、一个专用 daemon**：config 是 daemon 启动时加载的，变体的意义就是换 config 值——组合之间必须重启 daemon，复用上一个组合的 daemon 会让后面的变体顶着前面的配置运行。运行器在 `finally` 里停止 daemon；收到 SIGINT/SIGTERM 时先取消进行中的 run、再停 daemon，已完成的部分照常写入记录（退出码 130/143）。
- **程序生成的配置必须快速失败**：评测 config 是运行器按变体声明程序生成的，静默回退会让消融在错误配置下静默运行。三处有意破例都出自这个理由：压缩实现档与 single 两占比非法时 `loadConfig` 抛错拒绝启动（其余 config 键从不抛错）；scripted 条目启动即校验脚本文件，坏脚本拒绝启动；运行器自己的题库校验全部硬失败停场。
- **写进去的每个键都要回读比对**：config 写完后经 daemon 同一个加载器（`loadConfig`）读回，按"期望 ⊆ 加载结果"逐键断言。直接读文件只看得见写进去的字节，看不见加载器的静默回退（越界的阈值线比例被删字段回默认）——不比对就会顶着默认值运行完整场，报告里还标着变体名。
- **判分与 setup 进沙箱**：两个脚本都在 bash 沙箱里执行，带独立超时，超时与中断信号按进程组终止（整个进程树一起结束）。评测会话是 `trusted` 权限模式，bash 必须进沙箱：宿主机没有可用沙箱时整场直接停掉（每个 trial 都会无声失败，先停场比静默运行完诚实）。
- **后台进程面从源头关掉**：评测 config 恒写 `bash.runInBackground = false`，`process_*` 三件套不进工具清单、bash 的后台分支由执行器守卫拒绝（先于任何进程创建）——超时取消与停 daemon 时不存在逃过清理的遗留进程。
- **daemon 侧的故障必须进报告**：评测 daemon 的 stdout/stderr 追加写入评测目录的 `logs/daemon.log`（daemon-ctl 的 spawn 恒定如此，日常 daemon 同样写入该路径）。运行器记下每个 trial 起点的日志偏移，判「错误」或「超时」的 trial 把这段日志尾部（4 KiB 上限）附进明细层，markdown 报告的异常题节在判分输出尾部之后一并打印，daemon 侧的故障（压缩摘要失败、钩子异常、后台调用报错）一旦发生，原因直接出现在报告里，不需要再开一轮诊断。

## 流程

### 1. 场准备

读题库级配置 `evals/eval.config.toml`（省略的字段全取内置默认）→ 装载题库并逐题校验（下文"题库校验"）→ 按「变体 × 模型条目」规划组合（同名同配置的变体共享一个组合）→ 清理残留目录（`~/.kclaw-eval/` 下运行器进程已死的目录，超出保留条数的最旧的先删；正在运行的兄弟场只报告、不触碰；清理时若目录的 `daemon.json` 指向的进程按命令行比对确认是它自己的 daemon，先 SIGTERM 再删目录）→ 建评测目录（独占创建，同秒并发自动加序号后缀；`--eval-home` 传入已有目录则复用——复用前先停掉目录里残留的 daemon，运行器被强杀时 daemon 会带着旧 config 存活，不停掉它第一个组合就顶着旧配置运行；`daemon.json` 指向的进程活着却按命令行比对确认不是这个目录的 daemon 时停场，由人核对后再重试）→ 把自检脚本拷进评测目录 → 写 `runner.json`（运行器进程号，残留目录判定与保留策略的依据）→ bash 沙箱可用性预检。

### 2. 组合循环

对每个组合依次执行：写该组合的 `config.json`（组装规则见下文"config 组装"）→ 回读比对 → 经 CLI 的 `ensureDaemon` 启动评测 daemon（健康实例复用，所以组合之间必须显式停掉）→ 逐题逐 trial 运行。全部组合结束后停 daemon、写汇总层与两份产物（记录 + 报告）。某个组合运行中发现 daemon 进程已死：整场终止，已完成的 trial 留在记录里，原因写进 `abortReason`——崩溃是环境问题，继续运行只会让后面的组合也报错。

### 3. 单个 trial

1. **建 workspace**：`<评测目录>/workspaces/<题名>/<变体>@<条目>-<序号>/`，独占创建（同名残留先删后建，trial 必须从空目录开始，判分的前提才成立）。
2. **setup**：在沙箱里执行题目的 `setup/run.sh`（工作目录 = workspace，环境变量带 `KCLAW_EVAL_HOME` / `KCLAW_EVAL_WORKSPACE` / `KCLAW_EVAL_SESSION_DIR`，超时取 `grader_timeout_sec`）。失败即判 `error`。
3. **提交**：`POST /sessions` 建会话（`workdir` = workspace；权限模式取 config 的 `permissions.defaultMode`，评测写的就是 `trusted`），把题面 `instruction.md` 全文作为一条用户消息发进 run。run 的生命周期由 CLI 的 run 状态机驱动：题目 `timeout_sec` 到点先发 `run.cancel`（run 恰在超时前自然完成的按正常完成进入判分），取消生效返回 `aborted` 或宽限期 `cancel_grace_sec` 内仍未收到结束帧都判 `timeout`。
4. **判分**：沙箱里执行 `tests/run.sh`，环境变量额外带 `KCLAW_EVAL_SESSION_ID` 与 `KCLAW_EVAL_EVENTS`（事件流路径），判分脚本据此核对会话产物；退出 0 即 `pass`，非 0 或超时即 `fail`。脚本输出保留末尾 4 KiB 进记录，失败时看得见原因。
5. **收指标**：从会话事件流统计——模型用量（最后一次 `run.ended` 的 usage）、步数（assistant 消息数）、`metric_events` 声明的各事件类型计数、压缩前后的用量合计（`compaction` 事件的 tokensBefore/After）、耗时（末条事件时间减首条事件时间）。
6. **清理与写入磁盘**：删掉本 trial 的 workspace（崩溃残留最多留一个 trial 的量），运行级记录按 trial 原子重写（临时文件 + rename，运行器被强杀最多丢最后一个 trial，记录本身不丢）。

中断（SIGINT/SIGTERM）落在任意一步都让本 trial 以"未完成"处理：不进记录、workspace 删除，已完成的 trial 照常保留。

### 4. 记录与报告

运行级记录（`evals/reports/<时间戳>.json`）分两层：**汇总层**（kclaw 版本、题目类别集合、git commit 与工作区是否干净、评测目录磁盘占用、起止时间、判定聚合与模型用量合计、`abortReason?`）与**明细层**（每 trial 一条：题名、类别、变体、条目、序号、会话 id、判定、判分输出尾部、daemon 日志尾部（判「错误」/「超时」的 trial 附带，其余为空）、用量、步数、机制事件计数、压缩前后用量、token 上限、耗时、事件流相对路径）加**组合层**（每组合的 daemon 进程号与汇总行：通过数、有效数、四项均值、机制事件合计、压缩前后用量合计、是否含错误 trial）。汇总行的口径：错误 trial 是评测链路故障，不进通过率的分母；机制事件与压缩用量的合计记全量——错误 trial 里真实发生过的事件仍然是事件。markdown 报告由记录派生：判定表（每 trial 一行，带上一场同题判定对照）与异常题清单（会话 id、判分输出尾部、daemon 日志尾部、回看命令 `kclaw web --home <评测目录>` 再开审计页）；工作区不干净（评测期间改过题库）与提前结束都会在报告头部标注。

## 数据与接口

### 题目目录（`evals/<题名>/`）

| 文件 | 必需 | 用途 |
|------|------|------|
| `task.toml` | 是 | 元数据与变体声明，字段见下表 |
| `instruction.md` | 是 | 题面全文，原文作为一条用户消息提交 |
| `setup/run.sh` | 是 | 初始化脚本：铺 workspace 的初始状态 |
| `tests/run.sh` | 是 | 判分脚本：退出码即判定 |
| `solution/` | 否 | 参考解，供出题人对照；运行器不读它 |

当前题库收录四道题：`self-check`（访问日志分析）、`compaction-ablation`（上下文压缩策略消融），以及两道从 Terminal-Bench 逐字引入的开源基准原题 `bank-trans-filter` 与 `assign-seats`（Apache-2.0 许可，仅把容器挂载路径 `/app` 对应到工作区当前目录，出处、许可与适配说明记在各自 `task.toml` 的 `[metadata]` 节；`loadTask` 校验时忽略未知顶层字段）。

`task.toml` 字段：

| 字段 | 校验 | 用途 |
|------|------|------|
| `category` | 必填，四选一：`whole-harness` / `mechanism-ablation` / `model-compare` / `safety` | 题目类别，进记录的 `kinds` |
| `timeout_sec` | 必填，正整数秒 | 单次 run 的限时 |
| `token_limit` | 可选，正数 | 只记录进 trial、不执行取消 |
| `difficulty` | 可选，三选一：`easy` / `medium` / `hard`（写了即校验，错值停场） | 出题难度档（沿用 Terminal-Bench 的字段名），供按难度筛题与解读 |
| `expert_time_estimate_min` / `junior_time_estimate_min` | 可选，正数分钟（写了即校验） | 预计用时（专家/新手两个口径，沿用 Terminal-Bench 的字段名）：判读超时题时先知道这题本该花多久 |
| `metric_events` | 可选，字符串数组，取值必须是会话事件类型（错名停场） | 要计数的机制事件 |
| `[[variant]]` | 至少一条 | 变体声明：`name`（题内唯一）+ `config`（该变体的 config 键覆盖，可省略） |

变体 `config` 的规则：它是 kclaw config 根层的键覆盖表——`[variant.config]` 里写 `sessions.compactStrategy = "single"` 即覆盖 `sessions` 子表的该键（`base_sessions` 作为基线，键级覆盖优先）；装载题库时校验四条：顶层键必须是 kclaw config 的已知节（节名拼错即停场并列出可用的节）；凡默认配置中为表的键，写进去的值也必须是表（逐层下探，标量会穿过合并与加载器，拖到 daemon 启动读取该节时才以 TypeError 崩溃、运行器只看到启动超时）；`providers` / `permissions` / `sandbox` 三节是运行器持有的条目与隔离面，变体不得覆盖；变体名就是组合名，多道题声明同名变体时配置必须逐键相同——相同的共享一个组合、由同一个评测 daemon 依次运行完这些题，不同的即停场。

### 题库级配置（`evals/eval.config.toml`）

版本管理随题库走，全部字段可省略；CLI 参数（`--trials` / `--model`）管单次调用，覆盖这里的值：

| 字段 | 默认 | 用途 |
|------|------|------|
| `trials` | `1` | 每题每组合的默认运行次数（真模型评测配 3，按 pass^k 口径读结果） |
| `entries` | `[]`（只用脚本化自检条目） | 默认模型条目列表 |
| `grader_timeout_sec` | `120` | setup 与判分脚本的独立超时（秒） |
| `cancel_grace_sec` | `60` | `run.cancel` 发出后等待结束帧的有界宽限（秒） |
| `home_retention` | `10` | `~/.kclaw-eval/` 下保留的评测目录条数，超出的死运行器目录在每场开始时清理（最旧的先清） |
| `base_sessions` | `{}` | 写进每个组合 config 的 `sessions` 基线，变体的键级覆盖优先 |

### config 组装与回读

每个组合的 config 由运行器组装：模型条目默认是脚本化自检条目 `self-check`（`format: "scripted"`，脚本从题库拷进评测目录；模型回应来自本机脚本，不花钱，机制见 [provider](../core/provider.md) 的 scripted 格式）；`--model <条目名>` 可重复给出切真模型——条目声明从主目录配置逐项搬运（`model` / `format` / `contextWindow` / `maxOutput` / `promptCache` 这些行为字段原样保留），`baseUrl` / `apiKey` 显式写空串，端点与 key 从进程环境变量解析，真实 key 不进评测目录；条目在主目录配置里不存在、没声明 `model`、或本身是 scripted 格式时停场（`--model` 只接受真实条目）。恒定写入的还有：`permissions.defaultMode = "trusted"`、`bash.runInBackground = false`（变体即使写了 `bash` 节也强制回 false）、`sandbox.maskReadPaths`（题库根目录 + 评测目录里的 `token` / `daemon.json` / `runner.json` / `config.json` 四个敏感文件——被测模型读不到判据、参考解与访问凭证；遮蔽机制见 [sandbox](../core/sandbox.md)）。写完经 daemon 同一个加载器回读比对，被加载器静默改写的键当场停场。

### 评测目录布局

```
~/.kclaw-eval/<时间戳>/
├── config.json          # 当前组合的 config（组合之间重写）
├── runner.json          # 运行器进程号（残留目录判定与保留策略的依据）
├── daemon.json / token  # 评测 daemon 的存活标识与鉴权 token
├── logs/daemon.log      # 评测 daemon 的 stdout/stderr（错误/超时 trial 的日志尾部从这里取）
├── scripts/self-check.mjs  # 从题库拷入的自检脚本
├── sessions/<会话id>/   # 每 trial 一个会话目录（events.jsonl，审计页回看用）
└── workspaces/<题名>/<变体>@<条目>-<序号>/  # 每 trial 一个，判分后删除
```

## 命令面

```
kclaw eval run [题名...]              # 省略题名 = 全部题；题名拼错即报错并列出可用题名
  --variant <名>                      # 只运行指定名字的变体
  --model <条目名>                    # 指定模型条目，可重复给出；省略 = 脚本化自检条目
  --trials <n>                        # 每题每组合运行次数（省略时取 eval.config.toml，再省略为 1）
  --eval-home <path>                  # 评测目录位置（默认 ~/.kclaw-eval/<时间戳>/；传已有目录则复用）
```

评测使用独立数据目录，不接受全局 `--home`。退出码：全部通过为 0；存在失败/超时/错误为 1；收到 SIGINT/SIGTERM 为 130/143；题库校验等停场错误为 1。

## 限制

- **组合之间必须重启 daemon**：config 是 daemon 启动时加载的，这是变体生效的前提，也是每场耗时随组合数线性增长的原因。
- **真模型条目依赖主目录配置与环境变量**：评测目录里只有行为字段，端点与 key 在进程环境里解析；换机器运行评测要先配好同样的条目与环境变量。
- **`token_limit` 只记录不执行**：超 token 的 run 不会被取消，只会带着 `tokenLimit` 进记录。
- **评测期间修改题库违反解读纪律**：记录标注 `workingTreeClean: false`，报告头部出现警示行——同一场里先后的 trial 可能用了不同判据，结论按此口径解读。
- **机制事件计数依赖事件类型名**：`metric_events` 写错名停场，保证计数与回读永远比对得上同一套枚举。

## 错误处理

- **题库校验失败**（缺文件、字段非法、变体冲突等）：抛 `TaskLibraryError`，命令面输出一行原因、退出码 1，场不开始。
- **沙箱不可用**：预检失败即停场（评测会话是 `trusted` 模式，bash 必须进沙箱；没有沙箱的宿主上每个 trial 都会无声失败，先停比静默运行完诚实）。
- **`--eval-home` 的进程号被占用**：`daemon.json` 指向的进程活着却按命令行比对确认不是这个目录的 daemon 时停场——只凭进程号就终止会打到无辜进程，停下来由人核对。
- **config 回读比对失败**：当场停场，报错里带写入值与加载后生效值（多半是越界值被加载器回退）。
- **daemon 崩溃**：整场终止，已完成的 trial 留在记录里，原因进 `abortReason`；不重启 daemon 继续运行。
- **SIGINT/SIGTERM**：取消进行中的 run、停评测 daemon、已完成的部分照常写成记录与报告，退出码 130/143；未完成的 trial 不进记录。

## Reference

- [cli](./cli.md)：命令总表与本命令的位置
- [../adr/0005-switchable-mechanism-implementation-strategies.md](../adr/0005-switchable-mechanism-implementation-strategies.md)：机制实现档与消融的架构决策
- [../core/compaction](../core/compaction.md)：`compactStrategy` 三档与压缩机制
- [../core/sandbox](../core/sandbox.md)：bash 沙箱与读遮蔽（`maskReadPaths`）
- [../core/provider](../core/provider.md)：scripted 格式与线格式注册表
- [../core/hooks](../core/hooks.md)：`pre-request` 位置（single 档的检查位）
- [../core/storage](../core/storage.md)：config 键与默认值、加载校验
- [../server/run-manager](../server/run-manager.md)：run 提交与生命周期（评测的 trial 就是一次普通 run）
- [../superpowers/specs/2026-11-21-eval-framework-spec.md](../superpowers/specs/2026-11-21-eval-framework-spec.md)：原始设计 spec（历史文档，以本文与源码为准）
