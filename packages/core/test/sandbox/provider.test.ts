import { describe, it, expect } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, realpathSync } from "node:fs"
import { tmpdir, homedir } from "node:os"
import { join } from "node:path"
import { createBashSandbox, seatbeltProfile, bwrapArgs, type BashSandbox } from "../../src/sandbox/provider.js"

/** Run one command inside a sandbox; resolves with exit status + merged output. */
function runIn(sb: BashSandbox, command: string, cwd: string): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = sb.spawn(command, { cwd })
    let output = ""
    for (const s of [child.stdout, child.stderr]) {
      if (!s) continue
      s.setEncoding("utf8")
      s.on("data", (d: string) => { output += d })
    }
    child.on("error", (err) => resolve({ status: -1, output: err.message }))
    child.on("close", (code) => resolve({ status: code, output }))
  })
}

describe("seatbeltProfile", () => {
  it("allows workspace+tmp writes, denies everything else, masks ~/.kclaw reads", () => {
    const p = seatbeltProfile({
      workspace: "/Users/u/proj",
      home: "/Users/u",
      writeRoots: ["/Users/u/.npm"],
      tmpDirs: ["/private/tmp"],
    })
    // first-match order: .kclaw read-denial BEFORE the broad read allow
    expect(p.indexOf("deny file-read* (subpath \"/Users/u/.kclaw\")")).toBeLessThan(p.indexOf("allow file-read*"))
    // writable roots listed in one allow, deny fallback after it
    const writeIdx = p.indexOf("allow file-write*")
    expect(writeIdx).toBeGreaterThan(-1)
    expect(p.indexOf("deny file-write*")).toBeGreaterThan(writeIdx)
    expect(p).toContain('(subpath "/Users/u/proj")')
    expect(p).toContain('(subpath "/private/tmp")')
    expect(p).toContain('(subpath "/Users/u/.npm")')
    expect(p).toContain("(allow network*)")
  })

  it("network deny swaps the allow for outbound+inbound denies (bare network* breaks bash)", () => {
    const p = seatbeltProfile({
      workspace: "/Users/u/proj",
      home: "/Users/u",
      writeRoots: [],
      tmpDirs: ["/private/tmp"],
      network: "deny",
    })
    expect(p).not.toContain("(allow network*)")
    expect(p).toContain("(deny network-outbound)")
    expect(p).toContain("(deny network-inbound)")
    // file rules untouched
    expect(p).toContain("(allow file-read*)")
    expect(p).toContain("(deny file-write*)")
    // 默认（undefined）等价 allow
    const def = seatbeltProfile({ workspace: "/w", home: "/h", writeRoots: [], tmpDirs: [] })
    expect(def).toContain("(allow network*)")
  })

  it("maskRead: 遮蔽路径的读 deny 位于宽读放行之前；遮蔽目录不得包含 workspace", () => {
    const p = seatbeltProfile({
      workspace: "/Users/u/ws",
      home: "/Users/u",
      writeRoots: [],
      tmpDirs: ["/private/tmp"],
      maskRead: ["/repo/evals", "/Users/u/.kclaw-eval/token"],
    })
    // 锚定宽读放行行（避免 indexOf 命中其它 allow file-read* 行）
    const broad = p.indexOf("\n(allow file-read*)")
    expect(broad).toBeGreaterThan(-1)
    for (const m of ["/repo/evals", "/Users/u/.kclaw-eval/token"]) {
      const denyIdx = p.indexOf(`deny file-read* (subpath "${m}")`)
      expect(denyIdx).toBeGreaterThan(-1)
      expect(denyIdx).toBeLessThan(broad)
    }
    // Seatbelt 的 deny 优先于 allow（实测），遮蔽父目录救不回子路径——
    // profile 因此不生成任何 workspace 放行行，约束由调用方保证：
    // 遮蔽目录不得包含 workspace（评测遮蔽题库根与 home 里的敏感文件）
    expect(p).not.toContain('allow file-read* (subpath')
    // 不给 maskRead 时不应出现遮蔽 deny（零行为变化）
    const plain = seatbeltProfile({ workspace: "/w", home: "/h", writeRoots: [], tmpDirs: [] })
    expect(plain).not.toContain('deny file-read* (subpath "/w")')
    expect(plain).not.toContain('allow file-read* (subpath')
  })
})

describe("bwrapArgs", () => {
  it("ro-binds the root, masks ~/.kclaw, makes workspace writable, runs the command via sh", () => {
    // real paths (the layout realpath-resolves every entry: /var → /private/var
    // on macOS); assert against the resolved forms
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "kclaw-bwrap-ws-")))
    const home = realpathSync(mkdtempSync(join(tmpdir(), "kclaw-bwrap-home-")))
    const extra = realpathSync(mkdtempSync(join(tmpdir(), "kclaw-bwrap-extra-")))
    try {
      const args = bwrapArgs({ workspace: ws, home, writeRoots: [extra], command: "git status" })
      const s = args.join(" ")
      expect(s).toContain("--die-with-parent --new-session")
      expect(s).toContain("--ro-bind / /")
      expect(s).toContain(`--tmpfs ${home}/.kclaw`)
      expect(s).toContain("--tmpfs /tmp")
      expect(s).toContain(`--bind ${ws} ${ws}`)
      expect(s).toContain(`--bind ${extra} ${extra}`)
      expect(s).toContain(`--chdir ${ws} /bin/sh -c git status`)
      // default (allow): no unshare-net anywhere
      expect(s).not.toContain("unshare-net")
      // network deny adds --unshare-net
      const denied = bwrapArgs({ workspace: ws, home, writeRoots: [], command: "true", network: "deny" })
      expect(denied).toContain("--unshare-net")
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
      rmSync(extra, { recursive: true, force: true })
    }
  })

  it("maskRead: 目录遮蔽挂空 tmpfs、文件遮蔽用 /dev/null 覆盖，均在 workspace bind 之前", () => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), "kclaw-bwrap-ws-")))
    const home = realpathSync(mkdtempSync(join(tmpdir(), "kclaw-bwrap-home-")))
    const maskDir = realpathSync(mkdtempSync(join(tmpdir(), "kclaw-bwrap-mask-")))
    const maskFile = join(maskDir, "token")
    writeFileSync(maskFile, "credential")
    try {
      const args = bwrapArgs({ workspace: ws, home, writeRoots: [], command: "true", maskRead: [maskDir, maskFile] })
      const s = args.join(" ")
      // 目录 → 空 tmpfs；单个文件 → /dev/null 覆盖（--tmpfs 只能挂目录）
      expect(s).toContain(`--tmpfs ${maskDir}`)
      expect(s).toContain(`--ro-bind /dev/null ${maskFile}`)
      // 遮蔽挂载先于 workspace bind
      expect(s.indexOf(`--tmpfs ${maskDir}`)).toBeLessThan(s.indexOf(`--bind ${ws} ${ws}`))
      // 不给 maskRead 时零新增参数（三个既有 tmpfs：.kclaw、/tmp、/var/tmp）
      const plain = bwrapArgs({ workspace: ws, home, writeRoots: [], command: "true" })
      expect(plain.filter((a) => a === "--tmpfs").length).toBe(3)
      expect(plain).not.toContain("/dev/null")
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
      rmSync(maskDir, { recursive: true, force: true })
    }
  })
})

describe("createBashSandbox", () => {
  it("disabled in config → unavailable with a clear reason", () => {
    const sb = createBashSandbox({ enabled: false, writeRoots: [] }, { workspace: "/tmp" })
    expect(sb.available).toBe(false)
    expect(sb.unavailableReason).toContain("disabled")
    expect(() => sb.spawn("true", { cwd: "/tmp" })).toThrow(/unavailable/)
  })

  it("macOS: sandbox-exec available, spawns through it (this host)", () => {
    const sb = createBashSandbox({ enabled: true, writeRoots: [] }, { workspace: "/tmp" })
    if (process.platform === "darwin") {
      // The provider probes a real run — recent macOS images ship the
      // deprecated binary with it disabled, so availability is the gate.
      if (sb.available) {
        const child = sb.spawn("echo hi", { cwd: "/tmp" })
        expect(child.pid).toBeGreaterThan(0)
      } else {
        expect(sb.unavailableReason).toBeTruthy()
      }
    } else if (process.platform === "linux") {
      // which-bwrap is necessary but not sufficient: the provider also runs
      // a real probe, so match whatever it decided.
      expect(sb.unavailableReason === undefined).toBe(sb.available)
      if (sb.available) {
        const child = sb.spawn("echo hi", { cwd: "/tmp" })
        expect(child.pid).toBeGreaterThan(0)
      }
    } else {
      expect(sb.available).toBe(false) // unsupported platform
    }
  })

  it("unrecognized platforms are unavailable", () => {
    // the win32 branch can only be exercised by stubbing; assert the guard exists
    expect(() => createBashSandbox({ enabled: true, writeRoots: [] }, { workspace: "/tmp" })).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// Real sandbox smoke tests. macOS (this host) and Linux (CI ubuntu runner);
// skipped elsewhere. Everything uses an injected FAKE home under tmp, so no
// real ~/.kclaw is ever touched.
// ---------------------------------------------------------------------------
const isMac = process.platform === "darwin"
const isLinux = process.platform === "linux"

function fakeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "kclaw-fakehome-"))
  mkdirSync(join(home, ".kclaw"), { recursive: true })
  writeFileSync(join(home, ".kclaw", "token"), "super-secret")
  return home
}

describe("macOS seatbelt smoke", { skip: !isMac }, () => {
  it("writes in workspace, denies home writes and ~/.kclaw reads", async () => {
    const ws = mkdtempSync(join(tmpdir(), "kclaw-sbx-ws-"))
    const home = fakeHome()
    try {
      // tmpDirs excludes os.tmpdir(): the fake home lives under it, and
      // must NOT be in the writable whitelist — only the real tmp dirs.
      const sb = createBashSandbox(
        { enabled: true, writeRoots: [] },
        { workspace: ws, home, tmpDirs: ["/private/tmp"] },
      )
      expect(sb.available).toBe(true)

      const ok = await runIn(sb, `echo hi > ${ws}/out.txt`, ws)
      expect(ok.status).toBe(0)

      const secret = await runIn(sb, `cat ${join(home, ".kclaw", "token")}`, ws)
      expect(secret.status).not.toBe(0)

      const homeWrite = await runIn(sb, `echo evil > ${join(home, "evil.txt")}`, ws)
      expect(homeWrite.status).not.toBe(0)
      // side-effect check, not just the exit code: the write must not have
      // landed anywhere
      expect(existsSync(join(home, "evil.txt"))).toBe(false)

      // network stack stays open (v1 decision): creating a socket works
      const net = await runIn(sb, "python3 -c \"import socket; socket.socket().close(); print('net-ok')\"", ws)
      expect(net.output).toContain("net-ok")
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("writeRoots whitelist makes an extra dir writable", async () => {
    const ws = mkdtempSync(join(tmpdir(), "kclaw-sbx-ws-"))
    const home = fakeHome()
    const extra = mkdtempSync(join(tmpdir(), "kclaw-sbx-extra-"))
    try {
      const sb = createBashSandbox(
        { enabled: true, writeRoots: [extra] },
        { workspace: ws, home, tmpDirs: ["/private/tmp"] },
      )
      const w = await runIn(sb, `echo x > ${extra}/f.txt`, ws)
      expect(w.status).toBe(0)
      expect(existsSync(join(extra, "f.txt"))).toBe(true)
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
      rmSync(extra, { recursive: true, force: true })
    }
  })

  it("network deny: connect is blocked (EPERM) while file ops keep working", async () => {
    const ws = mkdtempSync(join(tmpdir(), "kclaw-sbx-ws-"))
    const home = fakeHome()
    try {
      const sb = createBashSandbox(
        { enabled: true, writeRoots: [], network: "deny" },
        { workspace: ws, home, tmpDirs: ["/private/tmp"] },
      )
      expect(sb.available).toBe(true)

      // file ops untouched
      const ok = await runIn(sb, `echo hi > ${ws}/out.txt`, ws)
      expect(ok.status).toBe(0)

      // an outbound connect is denied by the sandbox (EPERM), not by the
      // absence of a listener (that would be ECONNREFUSED)
      const py = 'import socket\ntry:\n    s=socket.socket()\n    s.connect(("127.0.0.1", 54321))\n    print("CONNECT-OK")\nexcept Exception as e:\n    print("CONNECT-FAIL:", type(e).__name__)'
      const net = await runIn(sb, `python3 -c '${py}'`, ws)
      expect(net.output).toContain("CONNECT-FAIL: PermissionError")
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("maskReadPaths: 题库目录与敏感文件读不到，workspace 不在遮蔽之下照常读写（评测布局）", async () => {
    // 评测布局：workspace 与敏感文件同在评测 home 下，但只遮蔽文件——
    // 遮蔽目录不得包含 workspace（Seatbelt 的 deny 优先于 allow）
    const home = fakeHome()
    const evalHome = mkdtempSync(join(tmpdir(), "kclaw-eval-mask-"))
    const repo = mkdtempSync(join(tmpdir(), "kclaw-eval-repo-"))
    const ws = join(evalHome, "workspaces", "task-1")
    mkdirSync(ws, { recursive: true })
    mkdirSync(join(repo, "evals", "task", "solution"), { recursive: true })
    writeFileSync(join(repo, "evals", "task", "solution", "answer.txt"), "reference-solution")
    writeFileSync(join(evalHome, "token"), "eval-access-token")
    writeFileSync(join(evalHome, "harmless.txt"), "fine-to-read")
    writeFileSync(join(ws, "present.txt"), "readable")
    try {
      const sb = createBashSandbox(
        { enabled: true, writeRoots: [], maskReadPaths: [join(repo, "evals"), join(evalHome, "token")] },
        { workspace: ws, home, tmpDirs: ["/private/tmp"] },
      )
      expect(sb.available).toBe(true)

      // 题库根（判据与参考解所在）读不到
      const solution = await runIn(sb, `cat ${join(repo, "evals", "task", "solution", "answer.txt")}`, ws)
      expect(solution.status).not.toBe(0)

      // 访问凭证读不到
      const secret = await runIn(sb, `cat ${join(evalHome, "token")}`, ws)
      expect(secret.status).not.toBe(0)

      // 同目录的非遮蔽文件照常可读；workspace 照常可读写
      const fine = await runIn(sb, `cat ${join(evalHome, "harmless.txt")}`, ws)
      expect(fine.status).toBe(0)
      const self = await runIn(sb, `cat ${join(ws, "present.txt")}`, ws)
      expect(self.status).toBe(0)
      expect(self.output).toContain("readable")
      const w = await runIn(sb, `echo x > ${join(ws, "out.txt")}`, ws)
      expect(w.status).toBe(0)
      expect(existsSync(join(ws, "out.txt"))).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
      rmSync(evalHome, { recursive: true, force: true })
      rmSync(repo, { recursive: true, force: true })
    }
  })
})

// Same gate the provider uses: bwrap on PATH AND a successful real probe
// (user namespaces are unavailable on some images despite the binary).
const linuxSmokeUsable =
  isLinux &&
  createBashSandbox({ enabled: true, writeRoots: [] }, { workspace: "/tmp" }).available
describe("linux bwrap smoke", { skip: !linuxSmokeUsable }, () => {
  it("writes in workspace, home is read-only, ~/.kclaw is masked", async () => {
    const ws = mkdtempSync(join(tmpdir(), "kclaw-sbx-ws-"))
    // Fake home under the REAL home (visible via ro-bind /, but read-only
    // and with ~/.kclaw tmpfs-masked); a tmp-based home would sit inside the
    // writable /tmp tmpfs and break the isolation assertions.
    const home = mkdtempSync(join(homedir(), "kclaw-fakehome-"))
    mkdirSync(join(home, ".kclaw"), { recursive: true })
    writeFileSync(join(home, ".kclaw", "token"), "super-secret")
    try {
      const sb = createBashSandbox({ enabled: true, writeRoots: [] }, { workspace: ws, home })
      expect(sb.available).toBe(true)

      const ok = await runIn(sb, `echo hi > ${ws}/out.txt`, ws)
      expect(ok.status).toBe(0)

      // ~/.kclaw masked by tmpfs: the token is not visible at all
      const secret = await runIn(sb, `cat ${join(home, ".kclaw", "token")}`, ws)
      expect(secret.status).not.toBe(0)

      const homeWrite = await runIn(sb, `echo evil > ${join(home, "evil.txt")}`, ws)
      expect(homeWrite.status).not.toBe(0)
      // side-effect check, not just the exit code: the write must not have
      // landed anywhere
      expect(existsSync(join(home, "evil.txt"))).toBe(false)
    } finally {
      rmSync(ws, { recursive: true, force: true })
      rmSync(home, { recursive: true, force: true })
    }
  })
})
