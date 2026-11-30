# sandbox — bash 沙箱 provider

给 bash 工具的子进程包一层操作系统沙箱：命令即使获准运行，也只能在受控范围内读写。本篇讲平台布局、可用性检测与降级行为；沙箱化是否免审归权限引擎，见 [permissions](./permissions.md)。

## 作用

`packages/core/src/sandbox/provider.ts` 的 `createBashSandbox` 是 bash 沙箱的专门模块：给 `bash` 工具的子进程包一层操作系统沙箱，作为权限确认之下的多层防御（一层失守还有下一层）：命令即使获准运行，也被限制在受控范围内（模型被提示词注入攻击时，人工确认无法约束命令内部的动作，由沙箱保底）。模块只做两件事：**平台可用性检测** 与 **spawn 包装**，不做任何业务判定。"沙箱化是否免审"归权限引擎（`permissions/engine.ts` 由被包装工具集推导可用性），由 run 组装（core `executeRun`）用同一次检测结果交给两个使用方：

1. `createBuiltinTools` 的 `bash.sandbox`（只有可用才注入，bash 工具本身不检测平台）；
2. `ConfigPermissionGate` 的 `sandboxedTools` 集合（集合非空即沙箱可用：命令类工具无规则命中时 `allow {reason:"sandboxed"}`）。

单一来源保证 **"sandboxed" 放行的命令必然真被沙箱包住**，反之沙箱不可用时 bash 维持人工确认（fail-closed：出问题落到更安全的一侧，绝不放行无沙箱直接执行）。

## 数据与接口

```ts
export interface SandboxConfig {          // config.json 的 sandbox 节
  enabled: boolean                        // 整体开关，默认 true
  writeRoots: string[]                    // 追加写白名单（realpath 形态），默认 []
  network?: "allow" | "deny"              // 沙箱内网络开关，默认 "allow"；deny 时 bash 子进程
                                          // 不可建出站/入站连接（web 工具在 daemon 进程内执行、不受影响）
  maskReadPaths?: string[]                // 读遮蔽路径列表（评测专用，日常不设；遮蔽目录不得包含 workspace）
}

export interface BashSandboxSpawn {      // spawn 契约；组首不变量写在 interface 文档里
  spawn(command: string, opts: { cwd: string; env?: Record<string, string> }): ChildProcess
  // env（可选）= 子进程的完整环境；不传 = 原样继承 daemon 环境
  // 返回的子进程必须是进程组组长（detached / bwrap --new-session --die-with-parent），
  // 否则 bash 工具超时时的 kill(-pid) 只终止 shell 本体，孙进程静默漏网
}

export interface BashSandbox extends BashSandboxSpawn {
  readonly available: boolean
  readonly unavailableReason?: string     // 不可用原因（可用时无）
}

export function createBashSandbox(
  cfg: SandboxConfig,
  o?: { workspace?; home?; tmpDirs?; which? }   // which/tmpDirs 可注入（测试）
): BashSandbox
```

bash 工具使用的 spawn 契约（`BashSandboxSpawn`）与沙箱面（`BashSandbox`）都声明在 `sandbox/provider.ts` 一处，`tools/bash.ts` import 使用；`createBashSandbox` 的返回值同时满足两者（可用时）。组首不变量（超时终止整棵进程树的承重约定）是契约文档的一部分，换实现的人从接口上就能看到。

## 平台布局

| 平台 | 工具 | 布局 | 凭据隔离 | 写范围 |
|------|------|------|----------|--------|
| macOS | `sandbox-exec`（/usr/bin，系统自带） | SBPL profile：`(import "system.sb")` + 读全放行（除 `~/.kclaw`）+ 写白名单 + `(deny file-write*)` 作为最终拒绝规则 | `~/.kclaw` 读拒绝（SBPL 规则先匹配生效，拒绝规则在宽放行之前） | 工作区 + 系统临时目录 + config writeRoots |
| Linux | `bwrap`（bubblewrap，非特权 user namespaces） | 整个根 `--ro-bind / /` + `~/.kclaw` tmpfs 屏蔽 + `/tmp`、`/var/tmp` tmpfs + 工作区 `--bind` 可写 + `--die-with-parent --new-session` + `--chdir` 工作区 | `~/.kclaw` 被 tmpfs 换成空目录（不可见） | 工作区 + `/tmp` + config writeRoots |

两平台共同点：

- **路径一律 realpath 形态**：`/tmp` 在 macOS 真实路径是 `/private/tmp`，词面匹配可被符号链接绕开（实测中真实遇到过）。`realpathWithin`（来自 permissions/engine.ts）统一解析。
- **环境经 spawn 的 env 参数透传**：bash 工具把会话身份变量（`KCLAW_SESSION_ID`/`KCLAW_WORKSPACE`）合并进 daemon 环境得到的完整环境，经 spawn 的 `env` 参数递给包装器，包装器原样交给 sandbox-exec/bwrap；不传 = 继承 daemon 环境。
- **网络默认允许，可配 deny**：默认（`sandbox.network: "allow"`）bwrap 不加 `--unshare-net`、seatbelt profile 放行 `network*`，git clone / npm install / curl 照常工作。`sandbox.network: "deny"` 时 bash 子进程不可建出站/入站连接：Seatbelt 换成 `(deny network-outbound)` + `(deny network-inbound)`（实测裸 `(deny network*)` 过宽：通配符连 shell 启动要用的内部操作一起拦截，进程直接无法启动；outbound/inbound 恰好拦截 `connect()`/`accept()` 而进程可用），bwrap 加 `--unshare-net`。**web_search/web_fetch 不受影响**：它们在 daemon 进程内执行、不走 bash 子进程，断网沙箱因此不需要沙箱外代理，这是架构上顺带的好处。
- **进程组语义保留**：包装器 spawn 时 `detached: true`，bash 工具的超时 `kill(-pid)` 照旧波及整棵进程树；bwrap 的 `--new-session --die-with-parent` 双保险。
- **越界表现为命令的普通失败**：沙箱内访问放行集外路径得到 Operation not permitted / Read-only file system 之类错误，bash 以 error result 透传，命令"被沙箱拒绝"与"启动失败"都 fail-closed。

## 降级链

两平台同一套检测链，每 run 组装各执行一次：

```mermaid
flowchart TD
    A["每 run 组装时检测一次"] --> B{"二进制存在，且真实试运行通过？"}
    B -->|"是"| C["完整文件系统沙箱"]
    B -->|"否"| D["不可用：回退到人工确认"]
```

- 文件存在不能说明可用：新版 macOS 镜像保留已被禁用的 `sandbox-exec`，部分 Linux 镜像的 `bwrap` 没有 user namespaces，只查文件会虚报可用。macOS 试运行 `sandbox-exec -p '(version 1)(allow default)' /bin/sh -c true`，Linux 试运行 `bwrap --die-with-parent true`，都带 5 秒超时，通过才算可用。
- **Landlock 保底是后续项**：纯 Node 无法发起 `landlock_create_ruleset` syscall，也没有成熟 CLI 包装工具。降级为"不可用 → 人工确认"是 fail-closed 方向，安全不降级。
- macOS 的 `sandbox-exec` 被 Apple 标注 deprecated，部分新版系统已把它禁用（文件还在、无法执行）；长期迁移到 libsandbox C API 不在本文档范围内。
- `sandbox.enabled: false` 关闭整个特性：bash 恢复无沙箱直接执行、gate 的被包装工具集为空（所有 bash 走既有判定链）。

## 配置

```json
{
  "sandbox": {
    "enabled": true,
    "writeRoots": [],
    "network": "allow",
    "maskReadPaths": []
  }
}
```

各值即默认值：`enabled` 整体开关，默认开；`writeRoots` 追加写白名单（realpath 形式），如 npm 缓存目录；`network` 取 `allow | deny`，deny 时 bash 子进程断网（web 工具不受影响）。`maskReadPaths` 读遮蔽路径列表（评测专用，日常配置不设置，运行器写入哪些路径见 [eval](../cli/eval.md)）：bash 子进程读不到列出的目录与文件——Seatbelt 在宽读放行前插 `deny file-read*`、bwrap 对目录挂空 `--tmpfs`、对单个文件用 `/dev/null` 覆盖。**遮蔽目录不得包含 workspace**：实测 Seatbelt 的 deny 优先于 allow（显式放行子路径也救不回来），遮蔽父目录会连 workspace 一起挡掉——评测遮蔽的是题库根目录与评测 home 里的敏感文件（token 等），workspace 与它们同层不同路径。daemon 级基础设施配置（非会话偏好），不进会话 meta。npm 等工具在沙箱内需要可写缓存：把 `npm_config_cache` 指到工作区或临时目录，或把缓存路径加进 `writeRoots` 白名单。

## 测试策略

- **纯函数**：`seatbeltProfile` / `bwrapArgs` 断言布局形状（写白名单含工作区与 writeRoots、`~/.kclaw` 屏蔽、默认无 unshare-net、deny 才有、命令经 `/bin/sh -c`）。
- **注入点**：`createBashSandbox` 的 `which`/`tmpDirs` 可注入；bash 工具的沙箱参数用 fake sandbox（放行 / 失败 / 超时）驱动，`tools/bash.test.ts`。
- **真实环境冒烟**（smoke test：用真实环境验证关键路径的慢速测试）：macOS 本机真 `sandbox-exec`（写工作区成功、写家目录被拒、读 `~/.kclaw` 被拒、网络 socket 可建；network deny 时出站 connect 得 EPERM 而文件操作照常），Linux CI ubuntu runner 真 bwrap（写工作区成功、家目录只读、`~/.kclaw` 屏蔽）。冒烟是否执行与 provider 用同一条判据（真实试运行通过），CI 镜像的沙箱残缺时自动跳过，避免检测虚报可用、冒烟强行执行后崩溃的假失败。冒烟用注入的**假 home**（tmp 或真 home 下的临时目录），不触碰真实 `~/.kclaw`。

## 限制

- **沙箱不可用一律回人工确认（fail-closed）**：找不到沙箱程序、真实试运行不过、`sandbox.enabled: false` 三种情况下都不放行无沙箱直接执行：bash 回到既有判定链（逐次确认），gate 的被包装工具集为空。
- **network deny 的已知问题**：SBPL 直接写 `(deny network*)` 连 shell 启动要用的内部操作一起拦截，进程直接无法启动，要用 `(deny network-outbound)` + `(deny network-inbound)`（见平台布局一节的实测结论）。
- **macOS 的 sandbox-exec 被 Apple 标注 deprecated**：部分新版系统已把它禁用（文件还在、无法执行），可用性以真实试运行为准；长期迁移到 libsandbox C API 不在本文档范围。Linux 侧 Landlock 保底是后续项（纯 Node 无法发起 landlock_create_ruleset syscall），当前降级方向是"不可用 → 人工确认"，安全不降级。
- **检测每 run 做一次**：平台可用性在每次 run 组装时重新检测，检测到不可用时该 run 回退为人工确认。

## 错误处理

- **越界表现为命令的普通失败**：沙箱内访问放行集外路径得到 Operation not permitted 或 Read-only file system 之类的错误，bash 以 error result 透传；对模型来说"被沙箱拒绝"与"命令自己失败"不可区分。

## Reference

- [permissions](./permissions.md)：`sandboxed` 放行的判定位置与被包装工具集
- [tools](./tools.md)：bash 工具如何注入沙箱、超时 kill 进程组
- [storage](./storage.md)：`sandbox.enabled` / `writeRoots` / `network` 配置字段
- [agent-loop](./agent-loop.md)：run 组装把同一次检测结果交给工具与 gate 两个使用方
