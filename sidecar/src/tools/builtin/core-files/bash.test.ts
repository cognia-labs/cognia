import { test, beforeEach, type TestContext } from "node:test"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type { ChildProcess, spawn } from "node:child_process"
import assert from "node:assert/strict"
import os from "node:os"
import fsp from "node:fs/promises"

import {
  hasSessionForegroundGroups,
  hasSessionForegroundProcesses,
  disposeForegroundGroups,
  retireForegroundGroups,
} from "../../state/foreground-groups.ts"
import {
  createBashTool as rawCreateBashTool,
  createBashOutputTool,
  createKillShellTool,
  createListShellsTool,
  resolveShellInvocation,
  bashToolDescription,
  tailTruncate,
  composeBashBody,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
} from "./bash.ts"
import { findDangerousShellFragment } from "../../../policy/shell/ast-scan.ts"
import {
  formatRecoverableRef,
  leadingRecoverableRef,
} from "../../../shared/text/recoverable-ref.ts"
import { createBgShellRegistry as rawCreateBgShellRegistry } from "../../state/background-shells.ts"
import { createHostBgShellRegistry } from "../../state/host-background-shells.ts"
import { resolveShellDescriptor, activeShellDescriptor } from "../../../platform/process/shell.ts"
import type { SessionBgShellRegistry } from "../../state/host-background-shells.ts"
import { createReadTool } from "./read.ts"
import { createLsTool } from "./ls.ts"
import { createGlobTool } from "./glob.ts"
import { createGrepTool } from "./grep.ts"
import { createBashSpillStore } from "../../state/bash-spill.ts"
import { asCallable } from "../../../../test-support/tool-result.ts"
import type { CallableTool } from "../../../../test-support/tool-result.ts"

let fixtureContext: TestContext
let fixtureSequence = 0
beforeEach((t) => {
  fixtureContext = t as TestContext
})
function createBashTool(options: Parameters<typeof rawCreateBashTool>[0]) {
  const sessionId = options.sessionId ?? `bash-fixture-${++fixtureSequence}`
  const controller = new AbortController()
  fixtureContext.after(async () => {
    controller.abort()
    await disposeForegroundGroups(sessionId).catch(() => undefined)
    retireForegroundGroups(sessionId)
  })
  return rawCreateBashTool({
    ...options,
    sessionId,
    processSignal: options.processSignal
      ? AbortSignal.any([controller.signal, options.processSignal])
      : controller.signal,
  })
}
function createBgShellRegistry(...args: Parameters<typeof rawCreateBgShellRegistry>) {
  const registry = rawCreateBgShellRegistry(...args)
  fixtureContext.after(() => registry.killAll().catch(() => undefined))
  return registry
}

// Pin a deterministic shell for command-executing tests: cmd.exe on Windows
// (lookup returns null → no PowerShell), /bin/sh elsewhere. This keeps the
// plumbing assertions (spill, workdir, background) independent of whatever shell
// the runner machine happens to have on PATH. Shell-selection itself is covered
// by src/platform/process/shell.test.ts.
const legacyShell = resolveShellDescriptor({ lookup: () => null })

function textOf(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text).join("\n")
}

function extractShellId(text: string): string | null {
  const m = text.match(/background shell started: (\S+)/)
  return m ? m[1]! : null
}

async function pollUntil(
  outputTool: CallableTool,
  shellId: string | null,
  predicate: (text: string, all: string) => boolean,
  timeoutMs = 10_000
) {
  const deadline = Date.now() + timeoutMs
  let acc = ""
  while (Date.now() < deadline) {
    const res = await outputTool.handler({ shellId }, {})
    acc += textOf(res)
    if (predicate(textOf(res), acc)) return acc
    await new Promise((r) => setTimeout(r, 25))
  }
  return acc
}

test("bash runs a command and returns its output", async () => {
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const res = await tool.handler({ command: "echo core-bash-ok" }, {})
  assert.ok(!res.isError, textOf(res))
  assert.match(textOf(res), /core-bash-ok/)
})

test("bash connects child stdin to a pipe instead of the null device", async () => {
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const command = `${JSON.stringify(process.execPath)} -e "process.stdout.write(String(require('node:fs').fstatSync(0).isCharacterDevice()))"`
  const res = await tool.handler({ command }, {})
  assert.ok(!res.isError, textOf(res))
  assert.equal(textOf(res), "false")
})

test("bash surfaces non-zero exit codes as errors", async () => {
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const res = await tool.handler({ command: "exit 3" }, {})
  assert.equal(res.isError, true)
  assert.match(textOf(res), /exit code 3/)
  assert.equal(res._meta?.["cognia/failure"]?.kind, "execution-failed")
  assert.equal(res._meta?.["cognia/failure"]?.effects, "unknown")
})

test("bash kills on timeout and says so", async () => {
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const sleepCmd = process.platform === "win32" ? "ping -n 30 127.0.0.1 >nul" : "sleep 30"
  const res = await tool.handler({ command: sleepCmd, timeout: 500 }, {})
  assert.equal(res.isError, true)
  assert.match(textOf(res), /timed out after 500 ms/)
  assert.equal(res._meta?.["cognia/failure"]?.kind, "timeout")
  assert.match(textOf(res), /Inspect.*before retrying/i)
})

test("bash uses its configured ceiling in the schema and points only to available tools", () => {
  const bash = createBashTool({
    shell: legacyShell,
    bgShells: createBgShellRegistry(),
    delivery: { sessionId: "background" },
    bashPolicy: { maxTimeoutMs: 3_600_000, hasBashOutput: false, hasTerminalRepl: false },
  })
  assert.equal(bash.inputSchema.timeout.safeParse(3_600_000).success, true)
  assert.equal(bash.inputSchema.timeout.safeParse(3_600_001).success, false)
  assert.match(bash.description, /3600000/)
  assert.doesNotMatch(bash.description, /terminal_repl|bash_output|kill_shell/)
  assert.doesNotMatch(bash.inputSchema.run_in_background.description!, /bash_output|kill_shell/)
  assert.doesNotMatch(bash.inputSchema.notify.description!, /bash_output|kill_shell/)
  assert.match(bash.inputSchema.notify.description!, /on_exit/)
})

test("bash checks the live run deadline at execution and refuses an expired turn", async () => {
  let remaining = 60_000
  const bash = asCallable(
    createBashTool({
      cwd: os.tmpdir(),
      shell: legacyShell,
      bashPolicy: { maxTimeoutMs: 3_600_000, deadlineAt: () => Date.now() + remaining },
    })
  )
  remaining = 0
  const refused = await bash.handler({ command: "echo should-never-start" }, {})
  assert.equal(refused.isError, true)
  assert.match(textOf(refused), /deadline/)
  remaining = 210
  const command = process.platform === "win32" ? "ping -n 30 127.0.0.1 >nul" : "sleep 30"
  const result = await bash.handler({ command, timeout: 3000 }, {})
  assert.equal(result._meta?.["cognia/failure"]?.kind, "timeout")
  assert.match(textOf(result), /timed out after 2\d\d ms.*deadline/)
})

test("bash hard-rejects destructive chaining patterns", async () => {
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const res = await tool.handler({ command: "echo hi && rm -rf /" }, {})
  assert.equal(res.isError, true)
  assert.match(textOf(res), /rejected/)
  assert.match(textOf(res), /&& rm/)
})

test("bash allows safe device sinks and quoted shell-looking text", async () => {
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  // Linux cannot reopen Node socket-backed stderr through /dev/stderr.
  // Test that path at the policy seam; duplicate fd 2 for execution below.
  assert.equal(findDangerousShellFragment("printf safe > /dev/stderr"), null)
  for (const command of [
    "printf safe >/dev/null && printf ok",
    "printf safe 2>/dev/null",
    "printf safe &>/dev/null",
    "printf safe >&2",
    "printf '%s' '>/dev/sda'",
    'printf "%s" "&& rm -rf /"',
  ]) {
    const res = await tool.handler({ command }, {})
    assert.equal(res.isError, undefined, `${command}: ${textOf(res)}`)
  }
})

test("bash rejects actual writes to device nodes but not the same text in an argument", async () => {
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const res = await tool.handler({ command: "printf unsafe >/dev/sda" }, {})
  assert.equal(res.isError, true)
  assert.match(textOf(res), /device redirect/)
  assert.match(textOf(res), />\/dev\/sda/)
})

test("bash redirects an interactive command to a PTY and never spawns it", async () => {
  // The interactive guard returns before any spawn: assert the PTY-redirect
  // message (only the early guard can produce it) and that no spill file is
  // created — a structural proof that execution never reached `spawn`.
  const tmp = os.tmpdir()
  const countSpills = async () =>
    (await fsp.readdir(tmp)).filter((f) => f.startsWith("cognia-bash-")).length
  const before = await countSpills()
  const tool = asCallable(createBashTool({ cwd: tmp, shell: legacyShell }))
  for (const command of ["vim notes.txt", "python", "ssh example.com", "git rebase -i main"]) {
    const res = await tool.handler({ command }, {})
    assert.equal(res.isError, true, command)
    assert.match(textOf(res), /interactive and needs a TTY/, command)
    assert.match(textOf(res), /terminal_repl_spawn/, command)
  }
  assert.equal(await countSpills(), before, "interactive commands must never spawn (no spill)")
})

test("bash does NOT intercept an interactive command in background mode", async () => {
  // run_in_background is exempt from the interactive guard. With no background
  // registry the call falls through to the background branch (not the guard),
  // proving the guard was bypassed.
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const res = await tool.handler({ command: "python", run_in_background: true }, {})
  assert.equal(res.isError, true)
  assert.match(textOf(res), /background execution is not available/)
  assert.doesNotMatch(textOf(res), /interactive and needs a TTY/)
})

test("bash detach describes the session's ordinary or durable lifetime", async () => {
  for (const durable of [false, true]) {
    const bgShells = createHostBgShellRegistry({
      sessionId: "session",
      ...(durable ? { processOrigin: { childRunId: "child", dispatchEpoch: 1 } } : {}),
      hostRpc: {
        async call() {
          return { id: "dev-server", status: "running" }
        },
      },
    })
    const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell, bgShells }))
    const result = await tool.handler(
      { command: "pnpm dev", run_in_background: true, detach: true },
      {}
    )
    assert.ok(!result.isError, textOf(result))
    assert.match(
      textOf(result),
      durable
        ? /explicit disposal of this session still stops it/
        : /It will keep running after this session ends, until the app exits\./
    )
  }
})

test("bash still runs a normal command whose argument merely mentions an editor", async () => {
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const res = await tool.handler({ command: "echo vim" }, {})
  assert.ok(!res.isError, textOf(res))
  assert.match(textOf(res), /vim/)
})

test("bash respects workdir", async () => {
  const tool = asCallable(createBashTool({ cwd: os.homedir(), shell: legacyShell }))
  const printCwd = process.platform === "win32" ? "cd" : "pwd"
  const res = await tool.handler({ command: printCwd, workdir: os.tmpdir() }, {})
  const out = textOf(res).toLowerCase()
  // Compare path tails — Windows `cd` prints the resolved 8.3-free path.
  assert.ok(out.includes(os.tmpdir().split(/[\\/]/).pop()!.toLowerCase()))
})

test("tailTruncate keeps the tail and flags truncation", () => {
  const { text, truncated } = tailTruncate("a".repeat(100), 10)
  assert.equal(truncated, true)
  assert.match(text, /earlier characters dropped/)
  assert.ok(text.endsWith("a".repeat(10)))
  assert.deepEqual(tailTruncate("short", 10), { text: "short", truncated: false })
})

test("composeBashBody inlines small output and previews large spilled output", () => {
  // Small / no spill → inline.
  const small = composeBashBody({ head: "", tail: "hello", total: 5, fullPath: null })
  assert.deepEqual(small, { body: "hello", truncated: false })

  // Large + spilled → head/tail preview that names the file.
  const head = "H".repeat(12_000)
  const tail = "T".repeat(18_000)
  const big = composeBashBody({ head, tail, total: 50_000, fullPath: "/tmp/x.log" })
  assert.equal(big.truncated, true)
  // The reference is the first line, in the shared shape every later cut keeps.
  assert.equal(big.body.split("\n")[0], formatRecoverableRef("/tmp/x.log", 50_000))
  assert.equal(leadingRecoverableRef(big.body), formatRecoverableRef("/tmp/x.log", 50_000))
  assert.match(big.body, /characters omitted/)
  assert.ok(big.body.includes(`\n${head}\n`))
  assert.ok(big.body.endsWith(tail))
})

test("bash spills oversized output to a temp file and previews it", async () => {
  const spillStore = createBashSpillStore({ sessionId: "bash-spill-preview" })
  const tool = asCallable(
    createBashTool({ cwd: os.tmpdir(), shell: legacyShell, bashSpillStore: spillStore })
  )
  try {
    // Emit ~80k chars of output, well over MAX_OUTPUT_CHARS.
    const n = 80_000
    const cmd = `node -e "process.stdout.write('x'.repeat(${n}))"`
    const res = await tool.handler({ command: cmd }, {})
    assert.ok(!res.isError, textOf(res))
    const text = textOf(res)
    assert.match(text, /\[full output: .+cognia-bash-.+\.log/)
    // The named spill file exists and holds the complete output.
    const m = text.match(/\[full output: (\S+\.log)/)
    assert.ok(m, "expected a spill path")
    const full = await fsp.readFile(m[1]!, "utf-8")
    assert.equal(full.length, n)
    // Session owner can read its own spill log; another session is denied.
    const ownerRead = asCallable(createReadTool({ cwd: os.tmpdir(), bashSpillStore: spillStore }))
    const ownerRes = await ownerRead.handler({ file_path: m[1]!, limit: 1 }, {})
    assert.ok(!ownerRes.isError, textOf(ownerRes))

    const otherStore = createBashSpillStore({ sessionId: "bash-spill-other" })
    const otherRead = asCallable(createReadTool({ cwd: os.tmpdir(), bashSpillStore: otherStore }))
    const deniedRes = await otherRead.handler({ file_path: m[1]!, limit: 1 }, {})
    assert.equal(deniedRes.isError, true)
    assert.equal(deniedRes._meta?.["cognia/failure"]?.kind, "permission-denied")
    assert.match(textOf(deniedRes), /not owned by this session/)

    // Sibling core tools (ls/glob/grep) and reading the spill root itself must
    // enforce the same session boundary instead of leaking other sessions' logs.
    const rootRead = await otherRead.handler({ file_path: spillStore.rootDir }, {})
    assert.equal(rootRead.isError, true)
    assert.equal(rootRead._meta?.["cognia/failure"]?.kind, "permission-denied")

    const otherLs = asCallable(createLsTool({ cwd: os.tmpdir(), bashSpillStore: otherStore }))
    const deniedLsRoot = await otherLs.handler({ path: spillStore.rootDir }, {})
    assert.equal(deniedLsRoot.isError, true)
    assert.equal(deniedLsRoot._meta?.["cognia/failure"]?.kind, "permission-denied")
    const deniedLsDir = await otherLs.handler({ path: spillStore.sessionDir }, {})
    assert.equal(deniedLsDir.isError, true)
    assert.equal(deniedLsDir._meta?.["cognia/failure"]?.kind, "permission-denied")

    const otherGlob = asCallable(createGlobTool({ cwd: os.tmpdir(), bashSpillStore: otherStore }))
    const deniedGlob = await otherGlob.handler(
      { pattern: "**/*.log", path: spillStore.rootDir },
      {}
    )
    assert.equal(deniedGlob.isError, true)
    assert.equal(deniedGlob._meta?.["cognia/failure"]?.kind, "permission-denied")

    const otherGrep = asCallable(createGrepTool({ cwd: os.tmpdir(), bashSpillStore: otherStore }))
    const deniedGrep = await otherGrep.handler(
      { pattern: "x", path: m[1]!, output_mode: "content" },
      {}
    )
    assert.equal(deniedGrep.isError, true)
    assert.equal(deniedGrep._meta?.["cognia/failure"]?.kind, "permission-denied")

    // The owning session can still search its own spill log.
    const ownerGrep = asCallable(createGrepTool({ cwd: os.tmpdir(), bashSpillStore: spillStore }))
    const allowedGrep = await ownerGrep.handler(
      { pattern: "xxx", path: m[1]!, output_mode: "files_with_matches" },
      {}
    )
    assert.ok(!allowedGrep.isError, textOf(allowedGrep))
    await otherStore.dispose()
  } finally {
    await spillStore.dispose()
  }
})

test("bash handles write-stream backpressure by pausing stdout until drain", async () => {
  const spillStore = createBashSpillStore({ sessionId: "bash-backpressure" })
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 999991,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
  })
  let pauseCount = 0
  let resumeCount = 0
  const origPause = fakeChild.stdout.pause.bind(fakeChild.stdout)
  const origResume = fakeChild.stdout.resume.bind(fakeChild.stdout)
  fakeChild.stdout.pause = () => {
    pauseCount++
    return origPause()
  }
  fakeChild.stdout.resume = () => {
    resumeCount++
    return origResume()
  }
  const streamEvents = new EventEmitter()
  let writeCalls = 0
  let resolveSpawned!: () => void
  const spawned = new Promise<void>((r) => {
    resolveSpawned = r
  })
  const tool = asCallable(
    createBashTool({
      cwd: os.tmpdir(),
      shell: legacyShell,
      bashSpillStore: spillStore,
      groupProofSupported: false,
      spawnProcess: (() => {
        resolveSpawned()
        return fakeChild as unknown as ChildProcess
      }) as unknown as typeof spawn,
      createSpillStream: () => ({
        destroyed: false,
        write() {
          writeCalls++
          return false // simulate slow disk requesting backpressure
        },
        end(cb?: () => void) {
          cb?.()
        },
        destroy() {},
        on(event, listener) {
          streamEvents.on(event, listener)
        },
        once(event, listener) {
          streamEvents.once(event, listener)
        },
      }),
    })
  )
  try {
    const runPromise = tool.handler({ command: "echo slow-disk" }, {})
    await spawned
    // Push > MAX_OUTPUT_CHARS to trigger openSpill() and backpressure.
    fakeChild.stdout.emit("data", Buffer.from("a".repeat(35_000)))
    assert.ok(writeCalls >= 1, "expected spill write")
    assert.ok(pauseCount >= 1, "stdout must pause when write() returns false")
    const resumesBeforeDrain = resumeCount
    streamEvents.emit("drain")
    assert.ok(resumeCount > resumesBeforeDrain, "stdout must resume on drain")
    fakeChild.emit("close", 0, null)
    const res = await runPromise
    assert.ok(!res.isError, textOf(res))
  } finally {
    await spillStore.dispose()
  }
})

test("bash degrades cleanly on disk-full (ENOSPC) spill error without hanging", async () => {
  const spillStore = createBashSpillStore({ sessionId: "bash-enospc" })
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 999992,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
  })
  const streamEvents = new EventEmitter()
  let resolveSpawned!: () => void
  const spawned = new Promise<void>((r) => {
    resolveSpawned = r
  })
  const tool = asCallable(
    createBashTool({
      cwd: os.tmpdir(),
      shell: legacyShell,
      bashSpillStore: spillStore,
      groupProofSupported: false,
      spawnProcess: (() => {
        resolveSpawned()
        return fakeChild as unknown as ChildProcess
      }) as unknown as typeof spawn,
      createSpillStream: () => ({
        destroyed: false,
        write() {
          queueMicrotask(() => {
            streamEvents.emit(
              "error",
              Object.assign(new Error("no space left"), { code: "ENOSPC" })
            )
          })
          return false
        },
        end(cb?: () => void) {
          cb?.()
        },
        destroy() {},
        on(event, listener) {
          streamEvents.on(event, listener)
        },
        once(event, listener) {
          streamEvents.once(event, listener)
        },
      }),
    })
  )
  try {
    const runPromise = tool.handler({ command: "echo disk-full" }, {})
    await spawned
    fakeChild.stdout.emit("data", Buffer.from("z".repeat(40_000)))
    await new Promise((r) => setTimeout(r, 15))
    fakeChild.emit("close", 0, null)
    const res = await runPromise
    assert.ok(!res.isError, textOf(res))
    assert.match(textOf(res), /output truncated — only the tail is shown/)
    assert.doesNotMatch(textOf(res), /\[full output: /)
  } finally {
    await spillStore.dispose()
  }
})

test("bash reports exact retained range when output exceeds single-file spill limit", async () => {
  const spillStore = createBashSpillStore({
    sessionId: "bash-file-limit",
    limits: { maxFileBytes: 40_000, maxSessionBytes: 100_000, maxSessionFiles: 4 },
  })
  const tool = asCallable(
    createBashTool({ cwd: os.tmpdir(), shell: legacyShell, bashSpillStore: spillStore })
  )
  try {
    const n = 70_000
    const cmd = `node -e "process.stdout.write('m'.repeat(${n}))"`
    const res = await tool.handler({ command: cmd }, {})
    assert.ok(!res.isError, textOf(res))
    const text = textOf(res)
    assert.match(text, /retained first 40000 of 70000 characters; 30000 omitted by spill limit/)
    const m = text.match(/\[full output: (\S+\.log)/)
    assert.ok(m, "expected a spill path")
    const onDisk = await fsp.readFile(m[1]!, "utf-8")
    assert.match(onDisk, /retained first 40000 of 70000 bytes/)
  } finally {
    await spillStore.dispose()
  }
})

test("bash inlines output under the limit without leaving a spill file", async () => {
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const res = await tool.handler({ command: "echo small-inline" }, {})
  assert.ok(!res.isError, textOf(res))
  assert.match(textOf(res), /small-inline/)
  assert.doesNotMatch(textOf(res), /\[full output: /)
})

test("bash never creates a temp spill file for small output", async () => {
  // Lazy-spill: under the inline budget no temp file should be created at all
  // (not created-then-unlinked). Snapshot the cognia-bash-* temp files before
  // and after; the count must not grow.
  const tmp = os.tmpdir()
  const countSpills = async () =>
    (await fsp.readdir(tmp)).filter((f) => f.startsWith("cognia-bash-")).length
  const before = await countSpills()
  const tool = asCallable(createBashTool({ cwd: tmp, shell: legacyShell }))
  for (let i = 0; i < 3; i++) {
    const res = await tool.handler({ command: "echo no-spill-please" }, {})
    assert.ok(!res.isError, textOf(res))
  }
  assert.equal(await countSpills(), before, "small runs must not create spill files")
})

test("timeout bounds are sane", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 120_000)
  assert.equal(MAX_TIMEOUT_MS, 600_000)
})

// End-to-end proofs that PowerShell actually DRIVES execution on a PowerShell
// host (not just that argv is shaped right). Auto-skipped on hosts without
// PowerShell on PATH (Linux/macOS CI, bare Windows) so the suite stays hermetic.
const psHost = ["pwsh", "powershell"].includes(activeShellDescriptor().kind)

test(
  "bash executes native PowerShell syntax when the host shell is PowerShell",
  { skip: !psHost },
  async () => {
    const tool = asCallable(createBashTool({ cwd: os.tmpdir() })) // real host descriptor
    // `'ab' * 2` is PowerShell string repetition (→ abab); cmd.exe would error.
    const res = await tool.handler({ command: "Write-Output ('ab' * 2)" }, {})
    assert.ok(!res.isError, textOf(res))
    assert.match(textOf(res), /abab/)
  }
)

test("bash scrubs PSModulePath from the PowerShell child env", { skip: !psHost }, async () => {
  const prev = process.env.PSModulePath
  process.env.PSModulePath = "D:\\sentinel-evil-modules"
  try {
    const tool = asCallable(createBashTool({ cwd: os.tmpdir() }))
    const res = await tool.handler({ command: "Write-Output $env:PSModulePath" }, {})
    assert.ok(!res.isError, textOf(res))
    // The poisoned value must not survive into the child; PowerShell recomputes
    // its safe default path instead.
    assert.doesNotMatch(textOf(res), /sentinel-evil-modules/)
  } finally {
    if (prev === undefined) delete process.env.PSModulePath
    else process.env.PSModulePath = prev
  }
})

test("bashToolDescription embeds the PowerShell syntax hint", () => {
  const d = resolveShellDescriptor({
    platform: "win32",
    lookup: (n) => (n.startsWith("pwsh") ? n : null),
  })
  const desc = bashToolDescription(d)
  assert.match(desc, /\$env:VAR/)
  assert.match(desc, /run_in_background/)
})

test("bashToolDescription falls back to a 'Runs <label>' note for sh", () => {
  const d = resolveShellDescriptor({ platform: "linux" })
  const desc = bashToolDescription(d)
  assert.match(desc, /Runs POSIX sh/)
})

test("bashToolDescription steers interactive programs to terminal_repl_*", () => {
  const desc = bashToolDescription(resolveShellDescriptor({ platform: "linux" }))
  assert.match(desc, /Interactive programs.*terminal_repl/)
})

test("resolveShellInvocation returns a platform shell + argv", () => {
  const { shell, shellArgs, isWin } = resolveShellInvocation("echo hi")
  assert.equal(typeof shell, "string")
  assert.ok(shellArgs.includes("echo hi"))
  assert.equal(isWin, process.platform === "win32")
})

test("resolveShellInvocation honors an injected descriptor (pwsh argv + scrubbed env)", () => {
  const descriptor = {
    isWin: true,
    bin: "pwsh.exe",
    buildArgs: (cmd: string) => ["-NoProfile", "-NonInteractive", "-Command", cmd],
    sanitizeEnv: <E extends Record<string, string | undefined>>(env: E): E => {
      const { PSModulePath: _drop, ...rest } = env
      return rest as E
    },
  }
  const inv = resolveShellInvocation("Get-ChildItem", descriptor)
  assert.equal(inv.shell, "pwsh.exe")
  assert.deepEqual(inv.shellArgs, ["-NoProfile", "-NonInteractive", "-Command", "Get-ChildItem"])
  // env is the scrubbed copy of process.env — PSModulePath removed if present.
  assert.ok(!("PSModulePath" in inv.env))
})

test("bash run_in_background returns a shellId and does not block", async () => {
  const bgShells = createBgShellRegistry()
  const bash = asCallable(createBashTool({ cwd: os.tmpdir(), bgShells, shell: legacyShell }))
  const longCmd = process.platform === "win32" ? "ping -n 30 127.0.0.1 >nul" : "sleep 30"
  const res = await bash.handler({ command: longCmd, run_in_background: true }, {})
  assert.ok(!res.isError, textOf(res))
  const id = extractShellId(textOf(res))
  assert.ok(id, "expected a shellId in the output")
  // Clean up the long-running shell.
  await bgShells.killAll()
})

// ADR-0249: a background job reports its end into the conversation, so the
// model is told not to poll — unless it asked for no report.
test("bash run_in_background tells the model whether the end will be delivered", async () => {
  const delivery = { sessionId: "chat-1" }
  const notified = new Map<string, string | undefined>()
  const bgShells = createBgShellRegistry({
    delivery,
    onSettled: (settlement) => notified.set(settlement.jobId, settlement.delivery?.notify),
  })
  const bash = asCallable(
    createBashTool({ cwd: os.tmpdir(), bgShells, shell: legacyShell, delivery })
  )
  const delivered = await bash.handler({ command: "echo hi", run_in_background: true }, {})
  assert.match(textOf(delivered), /delivered into this conversation/)
  const quiet = await bash.handler(
    { command: "echo hi", run_in_background: true, notify: "none" },
    {}
  )
  assert.doesNotMatch(textOf(quiet), /delivered into this conversation/)
  const quietId = extractShellId(textOf(quiet))
  assert.ok(quietId)
  const deadline = Date.now() + 10_000
  while (!notified.has(quietId) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(notified.get(quietId), "none")

  const noConversation = asCallable(
    createBashTool({ cwd: os.tmpdir(), bgShells: createBgShellRegistry(), shell: legacyShell })
  )
  const local = await noConversation.handler({ command: "echo hi", run_in_background: true }, {})
  assert.doesNotMatch(textOf(local), /delivered into this conversation/)
})

test("bash run_in_background errors without a registry", async () => {
  const bash = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  const res = await bash.handler({ command: "echo hi", run_in_background: true }, {})
  assert.equal(res.isError, true)
  assert.match(textOf(res), /not available/)
})

test("bash_output follows a background shell to completion", async () => {
  const bgShells = createBgShellRegistry()
  const bash = asCallable(createBashTool({ cwd: os.tmpdir(), bgShells, shell: legacyShell }))
  const output = asCallable(createBashOutputTool({ bgShells }))
  const start = await bash.handler({ command: "echo follow-me", run_in_background: true }, {})
  const id = extractShellId(textOf(start))
  const acc = await pollUntil(output, id, (_t, all) => /exited/.test(all))
  assert.match(acc, /follow-me/)
  assert.match(acc, /exited/)
})

test("bash_output can wait for output and cap each returned chunk", async () => {
  const bgShells = createBgShellRegistry()
  const bash = asCallable(createBashTool({ cwd: os.tmpdir(), bgShells, shell: legacyShell }))
  const output = asCallable(createBashOutputTool({ bgShells }))
  const command =
    process.platform === "win32"
      ? "ping -n 2 127.0.0.1 >nul && echo 1234567890"
      : "sleep 0.1; printf 1234567890"
  const start = await bash.handler({ command, run_in_background: true }, {})
  const id = extractShellId(textOf(start))
  const first = await output.handler({ shellId: id, wait_ms: 2000, max_chars: 4 }, {})
  assert.match(textOf(first), /^1234/)
  const second = await output.handler({ shellId: id, max_chars: 20 }, {})
  assert.match(textOf(second), /^567890/)
})

test("list_shells inventories running and completed background commands", async () => {
  const bgShells = createBgShellRegistry()
  const bash = asCallable(createBashTool({ cwd: os.tmpdir(), bgShells, shell: legacyShell }))
  const list = asCallable(createListShellsTool({ bgShells }))
  const command = process.platform === "win32" ? "ping -n 30 127.0.0.1 >nul" : "sleep 30"
  const start = await bash.handler({ command, run_in_background: true }, {})
  const id = extractShellId(textOf(start))
  const result = await list.handler({}, {})
  const payload = JSON.parse(textOf(result))
  assert.equal(payload.shells[0].id, id)
  assert.equal(payload.shells[0].status, "running")
  await bgShells.killAll()
})

test("bash_output reports no-new-output and unknown ids", async () => {
  const bgShells = createBgShellRegistry()
  const output = asCallable(createBashOutputTool({ bgShells }))
  const bash = asCallable(createBashTool({ cwd: os.tmpdir(), bgShells, shell: legacyShell }))
  const start = await bash.handler({ command: "echo once", run_in_background: true }, {})
  const id = extractShellId(textOf(start))
  await pollUntil(output, id, (_t, all) => /exited/.test(all))
  const again = await output.handler({ shellId: id }, {})
  assert.match(textOf(again), /no new output/)
  const missing = await output.handler({ shellId: "nope" }, {})
  assert.equal(missing.isError, true)
})

test("kill_shell terminates a background shell and is idempotent", async () => {
  const bgShells = createBgShellRegistry()
  const bash = asCallable(createBashTool({ cwd: os.tmpdir(), bgShells, shell: legacyShell }))
  const kill = asCallable(createKillShellTool({ bgShells }))
  const longCmd = process.platform === "win32" ? "ping -n 30 127.0.0.1 >nul" : "sleep 30"
  const start = await bash.handler({ command: longCmd, run_in_background: true }, {})
  const id = extractShellId(textOf(start))
  const k1 = await kill.handler({ shellId: id }, {})
  assert.ok(!k1.isError, textOf(k1))
  assert.match(textOf(k1), /killed background shell/)
  const k2 = await kill.handler({ shellId: id }, {})
  assert.ok(!k2.isError)
  const missing = await kill.handler({ shellId: "nope" }, {})
  assert.equal(missing.isError, true)
})

test("bash_output / kill_shell / list_shells error without a registry", async () => {
  const output = asCallable(createBashOutputTool({}))
  const kill = asCallable(createKillShellTool({}))
  const list = asCallable(createListShellsTool({}))
  assert.equal((await output.handler({ shellId: "x" }, {})).isError, true)
  assert.equal((await kill.handler({ shellId: "x" }, {})).isError, true)
  assert.equal((await list.handler({}, {})).isError, true)
})

test("bash fails closed without the configured sandbox launcher for foreground and background", async () => {
  let spawned = false
  const bash = asCallable(
    createBashTool({
      cwd: process.cwd(),
      shell: legacyShell,
      builtinProcessSandbox: {
        launcher: "",
        writableRoots: [process.cwd()],
        readableRoots: [],
        network: false,
      },
      // A stub registry: this path must fail before it spawns anything.
      bgShells: {
        spawnBackground() {
          spawned = true
        },
      } as unknown as SessionBgShellRegistry,
    })
  )
  for (const run_in_background of [false, true]) {
    const result = await bash.handler({ command: "echo hello", run_in_background })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /launcher is unavailable/)
  }
  assert.equal(spawned, false)
})

test("bash background jobs retain supervision and launch through the sandbox", async () => {
  let request: { shell: string; shellArgs: string[] } | undefined
  const bash = asCallable(
    createBashTool({
      cwd: process.cwd(),
      shell: legacyShell,
      builtinProcessSandbox: {
        launcher: process.execPath,
        writableRoots: [process.cwd()],
        readableRoots: [],
        network: false,
      },
      // A stub registry recording the spawn request; only spawnBackground is reached.
      bgShells: {
        spawnBackground(input: { shell: string; shellArgs: string[] }) {
          request = input
          return { id: "bg1" }
        },
      } as unknown as SessionBgShellRegistry,
    })
  )
  const result = await bash.handler({ command: "echo hello", run_in_background: true })
  assert.notEqual(result.isError, true)
  assert.equal(request!.shell, process.execPath)
  assert.ok(request!.shellArgs.includes("--writable"))
  assert.equal(request!.shellArgs.includes("--network"), false)
  assert.ok(request!.shellArgs.includes("echo hello"))
})

test("bash foreground and host background jobs receive the final workdir lease", async () => {
  const { withProcessSandbox } = await import("../../../platform/process/exec.ts")
  const { createHostBgShellRegistry } = await import("../../state/host-background-shells.ts")
  const trusted = { COGNIA_PORT: "41000", COGNIA_PORT_COUNT: "10", PORT: "41000" }
  const jobs: Record<string, unknown>[] = []
  const hostRpc = {
    async call(method: string, params: unknown) {
      if (method === "workspace.portEnv") return trusted
      assert.equal(method, "jobs.spawn")
      jobs.push(params as Record<string, unknown>)
      return { id: "ports-job", startedAtMs: 1 }
    },
  }
  const bgShells = createHostBgShellRegistry({ hostRpc, sessionId: "ports" })
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell, bgShells }))
  await withProcessSandbox(
    undefined,
    process.cwd(),
    async () => {
      const command = `${JSON.stringify(process.execPath)} -e "console.log(process.env.COGNIA_PORT,process.env.COGNIA_PORT_COUNT,process.env.PORT)"`
      const foreground = await tool.handler({ command }, {})
      assert.match(textOf(foreground), /41000 10 41000/)
      const background = await tool.handler({ command, run_in_background: true }, {})
      assert.equal(background.isError, undefined)
      const env = jobs[0]!.env as Record<string, string>
      for (const [key, value] of Object.entries(trusted)) assert.equal(env[key], value)
    },
    { hostRpc, sessionId: "ports" }
  )
})

test("bash refuses foreground and background execution on host lease error", async () => {
  const { withProcessSandbox } = await import("../../../platform/process/exec.ts")
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell }))
  for (const run_in_background of [false, true]) {
    const result = await withProcessSandbox(
      undefined,
      os.tmpdir(),
      () => tool.handler({ command: "echo must-not-run", run_in_background }, {}),
      {
        hostRpc: {
          call: async () => {
            throw new Error("lease exhausted")
          },
        },
      }
    )
    assert.equal(result.isError, true)
    assert.match(textOf(result), /lease exhausted/)
  }
})

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test(
  "delayed callbacks from a reaped Bash child never signal a reused PID's new owner",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const fakeChild = () =>
      Object.assign(new EventEmitter(), {
        pid: 12345,
        exitCode: null as number | null,
        signalCode: null,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => assert.fail("raw child signal"),
      })
    const old = fakeChild(),
      fresh = fakeChild()
    let empty = false
    const signals: (NodeJS.Signals | number | undefined)[] = []
    t.mock.method(process, "kill", (_pid: number, signal?: NodeJS.Signals | number) => {
      if (empty) throw Object.assign(new Error("gone"), { code: "ESRCH" })
      if (signal) signals.push(signal)
      return true
    })
    const children = [old, fresh]
    const spawnProcess = (() => children.shift() as unknown as ChildProcess) as typeof spawn
    const controller = new AbortController()
    const oldTool = asCallable(createBashTool({ sessionId: "old-pid", spawnProcess }))
    const newTool = asCallable(createBashTool({ sessionId: "new-pid", spawnProcess }))
    let oldRun: Promise<unknown> | undefined, newRun: Promise<unknown> | undefined
    try {
      oldRun = oldTool.handler({ command: "old" }, { signal: controller.signal })
      const deadline = Date.now() + 10_000
      while (children.length === 2 && Date.now() < deadline) await new Promise(setImmediate)
      assert.equal(children.length, 1)
      old.exitCode = 0
      empty = true
      old.emit("exit", 0, null)
      empty = false
      newRun = newTool.handler({ command: "fresh" }, {})
      while (children.length && Date.now() < deadline) await new Promise(setImmediate)
      assert.equal(children.length, 0)
      controller.abort()
      old.emit("close", 0, null)
      await oldRun
      assert.deepEqual(signals, [])
      assert.equal(hasSessionForegroundGroups("new-pid"), true)
      fresh.exitCode = 0
      empty = true
      fresh.emit("exit", 0, null)
      fresh.emit("close", 0, null)
      await newRun
    } finally {
      empty = true
      controller.abort()
      for (const child of [old, fresh]) {
        child.exitCode = 0
        child.emit("exit", 0, null)
        child.emit("close", 0, null)
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
      }
      await Promise.allSettled([oldRun, newRun])
      retireForegroundGroups("old-pid")
      retireForegroundGroups("new-pid")
    }
  }
)

test(
  "bash stops the command and the processes it started when the call is interrupted",
  { skip: process.platform === "win32" },
  async () => {
    // LC-01: the shell forks a long-lived worker (the trailing `; true` keeps
    // `sh` from exec-ing it), so killing only the shell left the worker alive.
    const dir = await fsp.mkdtemp(`${os.tmpdir()}/bash-abort-`)
    const pidFile = `${dir}/worker.pid`
    const worker = `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000)" ${JSON.stringify(pidFile)}; true`
    const tool = asCallable(createBashTool({ cwd: dir, shell: legacyShell }))
    const controller = new AbortController()
    let workerPid = 0
    try {
      const pending = tool.handler({ command: worker }, { signal: controller.signal })
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        const raw = await fsp.readFile(pidFile, "utf-8").catch(() => "")
        if (raw) {
          workerPid = Number(raw)
          break
        }
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.ok(workerPid > 0, "worker never started")
      controller.abort()
      const res = await pending
      assert.equal(res.isError, true)
      assert.match(textOf(res), /interrupted by the user/)
      assert.doesNotMatch(textOf(res), /terminated by signal/)
      assert.equal(processAlive(workerPid), false, "worker survived the interrupt")
    } finally {
      controller.abort()
      if (workerPid) {
        try {
          process.kill(workerPid, "SIGKILL")
        } catch {
          /* exited */
        }
      }
      await fsp.rm(dir, { recursive: true, force: true })
    }
  }
)

test("bash refuses to start a command whose call was already interrupted", async () => {
  const dir = await fsp.mkdtemp(`${os.tmpdir()}/bash-preabort-`)
  const tool = asCallable(createBashTool({ cwd: dir, shell: legacyShell }))
  const controller = new AbortController()
  controller.abort()
  try {
    const res = await tool.handler({ command: "echo ran > ran.txt" }, { signal: controller.signal })
    assert.equal(res.isError, true)
    assert.match(textOf(res), /never ran/)
    await assert.rejects(fsp.stat(`${dir}/ran.txt`), { code: "ENOENT" })
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
})

test(
  "bash timeout also stops the processes the command started",
  { skip: process.platform === "win32" },
  async () => {
    const dir = await fsp.mkdtemp(`${os.tmpdir()}/bash-timeout-tree-`)
    const pidFile = `${dir}/worker.pid`
    const worker = `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000)" ${JSON.stringify(pidFile)}; true`
    const tool = asCallable(createBashTool({ cwd: dir, shell: legacyShell }))
    try {
      const res = await tool.handler({ command: worker, timeout: 1500 }, {})
      assert.match(textOf(res), /timed out after 1500 ms/)
      const workerPid = Number(await fsp.readFile(pidFile, "utf-8"))
      assert.ok(workerPid > 0)
      assert.equal(processAlive(workerPid), false, "worker survived the timeout")
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  }
)

for (const groupProofSupported of [true, false]) {
  test(
    `foreground lifecycle settles independently of group proof (${groupProofSupported})`,
    { skip: process.platform === "win32" },
    async () => {
      const sessionId = `bash-proof-${groupProofSupported}`
      const tool = asCallable(
        createBashTool({ cwd: os.tmpdir(), shell: legacyShell, sessionId, groupProofSupported })
      )
      let descendant: number | undefined
      try {
        const result = await tool.handler(
          {
            command: groupProofSupported
              ? "sleep 20 </dev/null >/dev/null 2>&1 & echo $!"
              : "exit 0",
          },
          {}
        )
        if (groupProofSupported) descendant = Number(textOf(result).trim())
        assert.ok(!result.isError, textOf(result))
        assert.equal(hasSessionForegroundProcesses(sessionId), false)
        assert.equal(hasSessionForegroundGroups(sessionId), true)
        // Disposal signals the still-live group after its shell exited, so the
        // surviving descendant stops; only a supported group can then prove it.
        await disposeForegroundGroups(sessionId)
        if (descendant) assert.equal(processAlive(descendant), false, "descendant survived")
        assert.equal(retireForegroundGroups(sessionId), groupProofSupported)
        assert.equal(
          hasSessionForegroundGroups(sessionId),
          false,
          "global process bookkeeping retired"
        )
      } finally {
        if (descendant) {
          try {
            process.kill(descendant, "SIGKILL")
          } catch {
            /* exited */
          }
        }
        retireForegroundGroups(sessionId)
      }
    }
  )
}

test("bash refuses an unenforceable background timeout and directs detached stops to Job Center", async () => {
  let starts = 0
  const bgShells = createHostBgShellRegistry({
    sessionId: "executor",
    hostRpc: {
      async call() {
        starts++
        return { id: "dev", status: "running" }
      },
    },
  })
  const tool = asCallable(createBashTool({ cwd: os.tmpdir(), shell: legacyShell, bgShells }))
  const args = { command: "echo output", run_in_background: true }
  const invalid = await tool.handler({ ...args, timeout: 1000 })
  assert.equal(invalid.isError, true)
  assert.match(textOf(invalid), /foreground/)
  assert.equal(starts, 0)
  const detached = await tool.handler({ ...args, detach: true })
  assert.match(textOf(detached), /Job Center/)
  assert.doesNotMatch(textOf(detached), /kill_shell/)
  const local = asCallable(
    createBashTool({ cwd: os.tmpdir(), shell: legacyShell, bgShells: createBgShellRegistry() })
  )
  assert.equal((await local.handler({ ...args, detach: true })).isError, true)
})
