import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolveWorkspacePortEnv } from "../workspace-port-env"

jest.mock("../workspace-port-env", () => ({ resolveWorkspacePortEnv: jest.fn(async () => ({})) }))

import type { MicrovmExecPayload } from "@cognia/plugin-sdk/api/sandbox"

import { __resetOsSandboxBridgeForTesting, setOsSandboxExec } from "@/lib/sandbox/os-exec-bridge"
import {
  __resetSandboxSessionRuntimeForTesting,
  HOST_FALLBACK_RUNTIME_REF,
  sandboxSessionRuntime,
} from "@/lib/sandbox/session-runtime"

import {
  createNodeOsSandboxExecutor,
  findSandboxExecBinary,
  formatSandboxError,
  MAX_ENVELOPE_BYTES,
  sandboxExecUnavailableMessage,
  SANDBOX_EXEC_BASE_NAME,
  type SandboxExecChild,
  type SandboxExecSpawn,
} from "./os-sandbox-exec"

interface FakeChildControls {
  emitStdout(text: string | Buffer): void
  emitStderr(text: string): void
  close(code: number | null): void
  fail(error: Error): void
  killed: NodeJS.Signals[]
  stdinChunks: string[]
  stdinEnded: boolean
}

function fakeSpawn(): {
  spawn: SandboxExecSpawn
  calls: Array<{ binary: string; args: string[] }>
  last(): FakeChildControls
} {
  const calls: Array<{ binary: string; args: string[] }> = []
  let controls: FakeChildControls | null = null
  const spawn: SandboxExecSpawn = (binary, args) => {
    calls.push({ binary, args: [...args] })
    const stdoutHandlers: Array<(c: Buffer | string) => void> = []
    const stderrHandlers: Array<(c: Buffer | string) => void> = []
    let onClose: ((code: number | null) => void) | null = null
    let onError: ((err: Error) => void) | null = null
    const killed: NodeJS.Signals[] = []
    const stdinChunks: string[] = []
    const state = { stdinEnded: false }

    const child: SandboxExecChild = {
      stdin: {
        write: (chunk) => {
          stdinChunks.push(chunk)
        },
        end: () => {
          state.stdinEnded = true
        },
      },
      stdout: { on: (_e, cb) => stdoutHandlers.push(cb) },
      stderr: { on: (_e, cb) => stderrHandlers.push(cb) },
      on: (event, cb) => {
        if (event === "close") onClose = cb as (code: number | null) => void
        else onError = cb as (err: Error) => void
      },
      kill: (signal) => {
        killed.push(signal ?? "SIGTERM")
      },
    }
    controls = {
      emitStdout: (text) => stdoutHandlers.forEach((h) => h(text)),
      emitStderr: (text) => stderrHandlers.forEach((h) => h(text)),
      close: (code) => onClose?.(code),
      fail: (error) => onError?.(error),
      killed,
      stdinChunks,
      get stdinEnded() {
        return state.stdinEnded
      },
    }
    return child
  }
  return { spawn, calls, last: () => controls! }
}

const payload = (timeout = 5): MicrovmExecPayload => ({
  tool: "sandbox_bash",
  command: { argv: ["bash", "-lc", "true"], cwd: "/w", env: {}, stdin: null, timeout },
  request: {
    writable: ["/w"],
    readable: [],
    targetFiles: [],
    maxCpuSeconds: 0,
    maxMemoryMb: 0,
    network: "off",
    networkHosts: [],
  },
})

const OK_ENVELOPE = JSON.stringify({
  ok: true,
  result: { exit_code: 0, stdout: "hi\n", stderr: "", duration: 0, timed_out: false },
})

// A separate process exercises the handshake, transport faults and actual pipe lifetimes.
;(process.platform === "win32" ? describe.skip : describe)("runtime-scoped helper", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "helper-wire-"))
  const helper = path.join(dir, "helper")
  const log = path.join(dir, "log")
  const calls = () => fs.readFileSync(log, "utf8").trim().split("\n")
  let executor: ReturnType<typeof createNodeOsSandboxExecutor>
  function setup(body: string) {
    fs.writeFileSync(log, "")
    fs.writeFileSync(
      helper,
      [
        "#!/usr/bin/env node",
        'const log = text => require("node:fs").appendFileSync(' +
          JSON.stringify(log) +
          ', text+"\\n")',
        "log(process.argv[2])",
        "const ok = " + OK_ENVELOPE,
        'if (process.argv[2] === "--exec") {process.stdin.resume(); process.stdin.on("end",()=>console.log(JSON.stringify(ok)))} else {',
        body,
        "}",
      ].join("\n"),
      { mode: 0o700 }
    )
    executor = createNodeOsSandboxExecutor({ binary: helper })
  }
  const ready =
    'console.log("cognia-worker-v1"); require("node:readline").createInterface({input:process.stdin}).on("line",line=>{log("sent"); const {id}=JSON.parse(line);'
  const responds = ready + "console.log(JSON.stringify({id,reply:ok}))})"
  afterEach(async () => {
    jest.restoreAllMocks()
    await executor.dispose?.()
  })
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

  async function waitForLog(count: number) {
    const deadline = Date.now() + 3000
    while (fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).length < count) {
      if (Date.now() > deadline) throw new Error("helper log deadline exceeded")
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  it("prewarms one empty helper, preserves the first scope and releases on retirement", async () => {
    setup(responds + ';log("ready")')
    executor.prewarm!("a", "/w")
    executor.prewarm!("b", "/other")
    await waitForLog(2)
    expect(calls()).toEqual(["--worker", "ready"])
    executor.release!("b")
    await executor.execute(payload(), undefined, "a")
    expect(calls()).toEqual(["--worker", "ready", "sent"])
    executor.release!("a")
    await executor.execute(payload(), undefined, "a")
    expect(calls()).toEqual(["--worker", "ready", "sent", "--worker", "ready", "sent"])
  })

  it("claims a starting helper without waiting for a separate preflight", async () => {
    setup("setTimeout(()=>{" + responds + "}, 80)")
    executor.prewarm!("a", "/w")
    await waitForLog(1)
    await executor.execute(payload(), undefined, "a")
    expect(calls()).toEqual(["--worker", "sent"])
  })

  it("stages a blank helper only on repeated fresh demand and binds it exactly once", async () => {
    // Keep the fake Node helper startup cost out of the slow-dispatch policy.
    jest.spyOn(performance, "now").mockReturnValue(0)
    setup(
      'log("start " + process.pid);' + responds.replace('log("sent")', 'log("sent " + process.pid)')
    )
    const dispatch = async (ref: string) => {
      executor.prewarm!(ref, "/w")
      await executor.execute(payload(), undefined, ref)
      executor.release!(ref)
    }
    await dispatch("first")
    expect(calls()).toHaveLength(3)
    await dispatch("second")
    await waitForLog(8)
    const pids = (prefix: string) =>
      calls()
        .filter((line) => line.startsWith(prefix))
        .map((line) => line.split(" ")[1])
    const spare = pids("start").filter((pid) => !pids("sent").includes(pid))
    expect(spare).toHaveLength(1)
    // No hint means no speculative refill. A used helper can never rejoin the reserve.
    await executor.execute(payload(), undefined, "third")
    expect(pids("sent").at(-1)).toBe(spare[0])
    executor.release!("third")
    await executor.execute(payload(), undefined, "fourth")
    expect(new Set(pids("sent")).size).toBe(4)
  })

  it("discards an expired blank helper even if the idle timer has not run", async () => {
    setup(responds)
    const clock = jest.spyOn(performance, "now").mockReturnValue(0)
    try {
      for (const ref of ["first", "second"]) {
        executor.prewarm!(ref, "/w")
        await executor.execute(payload(), undefined, ref)
        executor.release!(ref)
      }
      await waitForLog(5)
      expect(calls().filter((line) => line === "--worker")).toHaveLength(3)
      clock.mockReturnValue(1001)
      await executor.execute(payload(), undefined, "third")
      expect(calls().filter((line) => line === "--worker")).toHaveLength(4)
    } finally {
      clock.mockRestore()
    }
  })

  it("drops queued replenishment when the event loop stalls beyond the burst window", async () => {
    setup(responds)
    const clock = jest.spyOn(performance, "now").mockReturnValue(0)
    try {
      executor.prewarm!("first", "/w")
      await executor.execute(payload(), undefined, "first")
      executor.release!("first")
      executor.prewarm!("second", "/w")
      const pending = executor.execute(payload(), undefined, "second")
      await Promise.resolve()
      clock.mockReturnValue(1001)
      await pending
      executor.release!("second")
      executor.prewarm!("third", "/w")
      await executor.execute(payload(), undefined, "third")
      expect(calls()).toEqual(["--worker", "sent", "--worker", "sent", "--worker", "sent"])
    } finally {
      clock.mockRestore()
    }
  })

  it("backs off after a slow fresh start even when the next one completes quickly", async () => {
    setup(responds)
    const clock = jest.spyOn(performance, "now").mockReturnValue(0)
    try {
      executor.prewarm!("first", "/w")
      const first = executor.execute(payload(), undefined, "first")
      await Promise.resolve()
      clock.mockReturnValue(150)
      await first
      executor.release!("first")
      for (const ref of ["second", "third"]) {
        executor.prewarm!(ref, "/w")
        await executor.execute(payload(), undefined, ref)
        executor.release!(ref)
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(calls()).toEqual(["--worker", "sent", "--worker", "sent", "--worker", "sent"])
      clock.mockReturnValue(1200)
      for (const ref of ["fourth", "fifth"]) {
        executor.prewarm!(ref, "/w")
        await executor.execute(payload(), undefined, ref)
        executor.release!(ref)
      }
      await waitForLog(11)
      expect(calls().filter((line) => line === "--worker")).toHaveLength(6)
    } finally {
      clock.mockRestore()
    }
  })

  it("does not replenish when a bind hint already gave the worker time to start", async () => {
    setup(responds)
    const clock = jest.spyOn(performance, "now").mockReturnValue(0)
    for (const [index, ref] of ["first", "second"].entries()) {
      executor.prewarm!(ref, "/w")
      await waitForLog(1 + index * 2)
      clock.mockReturnValue(40 * (index + 1))
      await executor.execute(payload(), undefined, ref)
      executor.release!(ref)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(calls()).toEqual(["--worker", "sent", "--worker", "sent"])
  })

  it("strips ambient credentials and drops a spare when the protected-root context changes", async () => {
    jest.spyOn(performance, "now").mockReturnValue(0)
    setup(
      'log(process.env.TEST_HOST_TOKEN ? "inherited" : "clean");' +
        responds.replace('log("sent")', 'log("sent " + process.env.XDG_DATA_HOME)')
    )
    const saved = {
      TEST_HOST_TOKEN: process.env.TEST_HOST_TOKEN,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    }
    try {
      process.env.TEST_HOST_TOKEN = "fixture"
      process.env.XDG_DATA_HOME = dir
      for (const ref of ["first", "second"]) {
        executor.prewarm!(ref, "/w")
        await executor.execute(payload(), undefined, ref)
        executor.release!(ref)
      }
      await waitForLog(8)
      process.env.XDG_DATA_HOME = dir + "-changed"
      await executor.execute(payload(), undefined, "third")
      expect(calls().filter((line) => line === "clean")).toHaveLength(4)
      expect(calls().filter((line) => line.startsWith("sent "))).toEqual([
        "sent " + dir,
        "sent " + dir,
        "sent " + dir + "-changed",
      ])
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  it("cancels a queued warmup and leaves an admitted command running on release", async () => {
    setup(ready + "setTimeout(()=>console.log(JSON.stringify({id,reply:ok})),100)})")
    executor.prewarm!("unused", "/w")
    executor.release!("unused")
    await new Promise((resolve) => setImmediate(resolve))
    expect(fs.readFileSync(log, "utf8")).toBe("")
    const started = executor.execute(payload(), undefined, "a")
    await waitForLog(2)
    executor.release!("a")
    await expect(started).resolves.toMatchObject({ exit_code: 0 })
    await executor.execute(payload(), undefined, "a")
    expect(calls()).toEqual(["--worker", "sent", "--worker", "sent"])
  })

  it.each(["policy", ""])(
    "declines speculation for a supplied proxy policy file (%s)",
    async (name) => {
      setup(responds)
      const key = "COGNIA_SANDBOX_UPSTREAM_PROXY_FILE"
      const saved = process.env[key]
      try {
        process.env[key] = name && path.join(dir, name)
        executor.prewarm!("a", "/w")
        await new Promise((resolve) => setImmediate(resolve))
        await executor.execute(payload(), undefined, "a")
        expect(calls()).toEqual(["--exec"])
      } finally {
        if (saved === undefined) delete process.env[key]
        else process.env[key] = saved
      }
    }
  )

  it("isolates runtimes and workspaces, and never queues concurrent work behind a worker", async () => {
    setup(responds)
    const run = (scope: string) => executor.execute(payload(), undefined, scope)
    await run("a")
    await run("a")
    await run("b")
    const moved = payload()
    moved.command.cwd = "/other"
    await executor.execute(moved, undefined, "b")
    expect(calls()).toEqual(["--worker", "sent", "sent", "--worker", "sent", "--worker", "sent"])
    await Promise.all([run("b"), run("b")])
    expect(calls().slice(7).sort()).toEqual(["--exec", "--worker", "sent"])
  })

  it("keeps unbound, networked, unbounded and input-bearing calls one-shot", async () => {
    setup(responds)
    await executor.execute(payload())
    const networked = payload()
    networked.request.network = "on"
    const input = payload()
    input.command.stdin = "hi"
    const large = payload()
    large.command.argv.push("界".repeat(45_000))
    for (const p of [networked, input, payload(0), large]) await executor.execute(p, undefined, "a")
    expect(calls()).toEqual(Array(5).fill("--exec"))
  })

  it("retires a worker when host paths used by the protected-root policy change", async () => {
    setup(responds)
    const saved = process.env.XDG_DATA_HOME
    try {
      await executor.execute(payload(), undefined, "a")
      process.env.XDG_DATA_HOME = dir
      await executor.execute(payload(), undefined, "a")
      expect(calls()).toEqual(["--worker", "sent", "--worker", "sent"])
    } finally {
      if (saved === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = saved
    }
  })

  it("times out a wedged helper without replaying its command", async () => {
    setup(ready + "})")
    executor = createNodeOsSandboxExecutor({ binary: helper, supervisorGraceMs: 0 })
    await expect(executor.execute(payload(1), undefined, "a")).rejects.toThrow(/worker: deadline/)
    expect(calls()).toEqual(["--worker", "sent"])
  })

  it("retires an idle helper and routes through a new handshake", async () => {
    setup(responds)
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] })
    try {
      await executor.execute(payload(), undefined, "a")
      jest.advanceTimersByTime(5001)
      await executor.execute(payload(), undefined, "a")
      expect(calls()).toEqual(["--worker", "sent", "--worker", "sent"])
    } finally {
      jest.useRealTimers()
    }
  })

  it("refuses an unexpected handshake before writing request bytes", async () => {
    setup('console.log("unknown protocol"); process.stdin.on("data", () => log("sent"))')
    await expect(executor.execute(payload(), undefined, "a")).rejects.toThrow(/invalid handshake/)
    expect(calls()).toEqual(["--worker"])
  })

  it("negotiates old helpers before sending anything and remembers rejection", async () => {
    setup("process.exit(2)")
    for (let i = 0; i < 2; i++) await executor.execute(payload(), undefined, "a")
    expect(calls()).toEqual(["--worker", "--exec", "--exec"])
  })

  it.each([
    "process.exit(1)",
    "console.log('bad')",
    "console.log(JSON.stringify({id:id-1,reply:ok}))",
  ])("never retries a delivered command after %s", async (fault) => {
    setup(ready + fault + "})")
    await expect(executor.execute(payload(), undefined, "a")).rejects.toThrow(/worker/i)
    expect(calls()).toEqual(["--worker", "sent"])
  })
})

describe("formatSandboxError", () => {
  it("reproduces the Rust error strings the desktop already shows", () => {
    // The plugin surfaces these verbatim to the model, so a refusal must read
    // identically on both rails.
    expect(formatSandboxError({ kind: "invalid_policy", reason: "no writable dir" })).toBe(
      "invalid policy: no writable dir"
    )
    expect(formatSandboxError({ kind: "setup_required", reason: "runner missing" })).toBe(
      "sandbox setup required: runner missing"
    )
    expect(formatSandboxError({ kind: "unavailable", reason: "no bwrap" })).toBe(
      "sandbox unavailable: no bwrap"
    )
    expect(formatSandboxError({ kind: "backend_failed", reason: "spawn failed" })).toBe(
      "backend failed: spawn failed"
    )
    expect(formatSandboxError({ kind: "timeout", seconds: 30 })).toBe("timeout after 30s")
  })

  it("still says something when the envelope carries no recognisable error", () => {
    expect(formatSandboxError(undefined)).toMatch(/without a reason/)
    expect(formatSandboxError({ reason: "raw" })).toBe("raw")
  })
})

describe("findSandboxExecBinary", () => {
  it("returns the first executable candidate", () => {
    expect(findSandboxExecBinary(["/a", "/b", "/c"], (c) => c === "/b")).toBe("/b")
  })

  it("returns undefined when nothing is executable", () => {
    expect(findSandboxExecBinary(["/a"], () => false)).toBeUndefined()
  })
})

describe("createNodeOsSandboxExecutor without a helper binary", () => {
  it("refuses the call instead of running it unconfined", async () => {
    const executor = createNodeOsSandboxExecutor({ binary: undefined, devCheckout: false })
    await expect(executor.execute(payload())).rejects.toThrow(sandboxExecUnavailableMessage(false))
  })

  it("probes as unconfined and explains why", async () => {
    const executor = createNodeOsSandboxExecutor({ binary: undefined, devCheckout: true })
    const status = await executor.probe()
    expect(status.confined).toBe(false)
    expect(status.detail).toContain(SANDBOX_EXEC_BASE_NAME)
    // The build hint belongs only to a checkout, where it is actionable.
    expect(status.detail).toContain("pnpm cli:sandbox-exec:build")
  })

  it("omits the maintainer build hint for an installed CLI", () => {
    expect(sandboxExecUnavailableMessage(false)).not.toContain("pnpm")
  })
})

describe("createNodeOsSandboxExecutor on Windows", () => {
  const refusal = async (platform: NodeJS.Platform, error: Record<string, unknown>) => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn, platform })
    const done = executor.execute(payload()).then(
      () => "",
      (err: Error) => err.message
    )
    await Promise.resolve()
    last().emitStdout(JSON.stringify({ ok: false, error }))
    last().close(1)
    return done
  }

  it.each(["setup_required", "unavailable"])(
    "adds the missing setup and the way to turn the sandbox off to a %s refusal",
    async (kind) => {
      const error = { kind, reason: "runner missing" }
      const message = await refusal("win32", error)
      expect(message.split("\n")[0]).toBe(formatSandboxError(error))
      expect(message).toContain("WSL2 with bubblewrap and python3-seccomp")
      expect(message).toContain("cognia-agent config set sandbox.enabled false")
      await expect(refusal("linux", error)).resolves.toBe(formatSandboxError(error))
    }
  )

  it("leaves a failure that setup does not explain as it is", async () => {
    const error = { kind: "invalid_policy", reason: "no writable dir" }
    await expect(refusal("win32", error)).resolves.toBe("invalid policy: no writable dir")
  })

  it("adds it to a missing helper too", async () => {
    const executor = createNodeOsSandboxExecutor({
      binary: undefined,
      devCheckout: false,
      platform: "win32",
    })
    await expect(executor.execute(payload())).rejects.toThrow("WSL2 with bubblewrap")
  })
})

describe("createNodeOsSandboxExecutor", () => {
  it("reports only first activity and preserves split UTF-8 and the final result", async () => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const activity = jest.fn()
    const done = executor.execute(payload(), activity)
    await Promise.resolve()
    last().emitStdout('{"event":"first_')
    expect(activity).not.toHaveBeenCalled()
    last().emitStdout('output"}\n')
    expect(activity).toHaveBeenCalledTimes(1)
    expect(activity).toHaveBeenCalledWith()
    expect(JSON.parse(last().stdinChunks.join("")).reportFirstOutput).toBe(true)
    const body = Buffer.from(OK_ENVELOPE.replace("hi", "输出"))
    const split = body.indexOf("出") + 1
    last().emitStdout(body.subarray(0, split))
    last().emitStdout(body.subarray(split))
    last().close(0)
    await expect(done).resolves.toMatchObject({ stdout: "输出\n" })
    expect(activity).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])(
    "negotiates text stdin before calling the helper once (supported=%s)",
    async (supported) => {
      const { spawn, calls, last } = fakeSpawn()
      const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
      const request = payload()
      const input = "文💡".repeat(4096)
      request.command.stdin = input
      const done = executor.execute(request)
      await Promise.resolve()
      expect(calls[0]?.args).toEqual(["--health"])
      last().emitStdout(
        JSON.stringify({ ok: true, health: {}, ...(supported ? { textStdin: true } : {}) })
      )
      last().close(0)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(calls.map(({ args }) => args)).toEqual([["--health"], ["--exec"]])
      const sent = JSON.parse(last().stdinChunks.join(""))
      expect(sent.command.stdin).toEqual(supported ? input : Array.from(Buffer.from(input)))
      last().emitStdout(OK_ENVELOPE)
      last().close(0)
      await expect(done).resolves.toMatchObject({ exit_code: 0 })
    }
  )

  it("tolerates an old single envelope and a throwing observer without replay", async () => {
    const { spawn, calls, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const activity = jest.fn(() => {
      throw new Error("observer unavailable")
    })
    for (const prefix of ["", '{"event":"first_output"}\n']) {
      const result = executor.execute(payload(), activity)
      await Promise.resolve()
      last().emitStdout(prefix + OK_ENVELOPE)
      last().close(0)
      await expect(result).resolves.toMatchObject({ stdout: "hi\n" })
    }
    expect(activity).toHaveBeenCalledTimes(1)
    expect(calls.map(({ args }) => args)).toEqual([["--exec"], ["--exec"]])
  })

  it("sends trusted ports after caller env for the final sandbox cwd", async () => {
    const { spawn, last } = fakeSpawn()
    const trusted = { COGNIA_PORT: "41030", COGNIA_PORT_COUNT: "10", PORT: "41030" }
    jest.mocked(resolveWorkspacePortEnv).mockResolvedValueOnce(trusted)
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const request = payload()
    request.command.cwd = "/work/nested"
    request.command.env = { COGNIA_PORT: "1", COGNIA_PORT_COUNT: "2", PORT: "3", KEEP: "yes" }
    const promise = executor.execute(request)
    await Promise.resolve()
    const sent = JSON.parse(last().stdinChunks.join(""))
    expect(sent.command.env).toMatchObject({ ...trusted, KEEP: "yes" })
    expect(resolveWorkspacePortEnv).toHaveBeenCalledWith("/work/nested")
    last().emitStdout(OK_ENVELOPE)
    last().close(0)
    await expect(promise).resolves.toMatchObject({ exit_code: 0 })
  })

  it("refuses before spawning the sandbox helper on a host error", async () => {
    const { spawn, calls } = fakeSpawn()
    jest.mocked(resolveWorkspacePortEnv).mockRejectedValueOnce(new Error("port range exhausted"))
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    await expect(executor.execute(payload())).rejects.toThrow("port range exhausted")
    expect(calls).toEqual([])
  })

  it("sends the payload on stdin and returns the result", async () => {
    const { spawn, calls, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.execute(payload())
    await Promise.resolve()
    last().emitStdout(OK_ENVELOPE)
    last().close(0)
    await expect(promise).resolves.toEqual({
      exit_code: 0,
      stdout: "hi\n",
      stderr: "",
      duration: 0,
      timed_out: false,
    })
    expect(calls[0]).toEqual({ binary: "/bin/helper", args: ["--exec"] })
    // Never argv: the payload carries the caller's environment, and argv is
    // readable by any process on the machine.
    expect(JSON.parse(last().stdinChunks.join(""))).toEqual({
      ...payload(),
      command: { ...payload().command, env: process.env.PATH ? { PATH: process.env.PATH } : {} },
    })
    expect(last().stdinEnded).toBe(true)
  })

  it("throws the structured refusal when the envelope says ok:false", async () => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.execute(payload())
    await Promise.resolve()
    last().emitStdout(
      JSON.stringify({ ok: false, error: { kind: "invalid_policy", reason: "no writable dir" } })
    )
    last().close(0)
    await expect(promise).rejects.toThrow("invalid policy: no writable dir")
  })

  it("throws rather than resolving when the helper writes nothing", async () => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.execute(payload())
    await Promise.resolve()
    last().emitStderr("boom")
    last().close(2)
    await expect(promise).rejects.toThrow(/returned no response: boom/)
  })

  it("throws on an unparseable envelope", async () => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.execute(payload())
    await Promise.resolve()
    last().emitStdout("not json")
    last().close(0)
    await expect(promise).rejects.toThrow(/unparseable/)
  })

  it("surfaces a spawn failure as an actionable error", async () => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.execute(payload())
    await Promise.resolve()
    last().fail(new Error("ENOENT"))
    await expect(promise).rejects.toThrow(/failed to start cognia-sandbox-exec: ENOENT/)
  })

  it("kills a helper that overruns the envelope ceiling", async () => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.execute(payload())
    await Promise.resolve()
    last().emitStdout("x".repeat(MAX_ENVELOPE_BYTES + 1))
    last().close(null)
    await expect(promise).rejects.toThrow(/more than \d+ bytes/)
    expect(last().killed).toContain("SIGKILL")
  })

  it("kills a wedged helper after the policy timeout plus the grace", async () => {
    jest.useFakeTimers()
    try {
      const { spawn, last } = fakeSpawn()
      const executor = createNodeOsSandboxExecutor({
        binary: "/bin/helper",
        spawn,
        supervisorGraceMs: 1_000,
      })
      const promise = executor.execute(payload(2))
      await Promise.resolve()
      const assertion = expect(promise).rejects.toThrow(/did not answer within 3000ms/)
      jest.advanceTimersByTime(3_001)
      await assertion
      expect(last().killed).toContain("SIGKILL")
    } finally {
      jest.useRealTimers()
    }
  })

  it("sets no supervisor deadline when the policy asked for none", async () => {
    jest.useFakeTimers()
    try {
      const { spawn, last } = fakeSpawn()
      const executor = createNodeOsSandboxExecutor({
        binary: "/bin/helper",
        spawn,
        supervisorGraceMs: 1_000,
      })
      // `timeout: 0` means "no deadline" on the Rust side. Killing a long build
      // the policy deliberately left unbounded would be the supervisor
      // overriding the policy.
      const promise = executor.execute(payload(0))
      await Promise.resolve()
      jest.advanceTimersByTime(600_000)
      expect(last().killed).toEqual([])
      last().emitStdout(OK_ENVELOPE)
      last().close(0)
      await expect(promise).resolves.toMatchObject({ exit_code: 0 })
    } finally {
      jest.useRealTimers()
    }
  })

  it("probes through the helper's --probe mode", async () => {
    const { spawn, calls, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.probe()
    last().emitStdout(
      JSON.stringify({
        ok: true,
        probe: { backend: "macos-sandbox-exec", confined: true, detail: "ok" },
      })
    )
    last().close(0)
    await expect(promise).resolves.toEqual({
      confined: true,
      backend: "macos-sandbox-exec",
      detail: "ok",
      networkAllowlist: { state: "unknown", detail: "" },
    })
    expect(calls[0]?.args).toEqual(["--probe"])
  })

  it("allows all three active probe deadlines plus cleanup grace before killing the helper", async () => {
    jest.useFakeTimers()
    try {
      const { spawn, last } = fakeSpawn()
      const executor = createNodeOsSandboxExecutor({
        binary: "/bin/helper",
        spawn,
        supervisorGraceMs: 1_000,
      })
      const promise = executor.probe()
      // Linux runs the network handshake probe and two filesystem probes,
      // each with a ten-second deadline, before serializing the report.
      jest.advanceTimersByTime(30_000)
      expect(last().killed).toEqual([])
      jest.advanceTimersByTime(999)
      expect(last().killed).toEqual([])
      jest.advanceTimersByTime(1)
      expect(last().killed).toEqual(["SIGKILL"])
      await expect(promise).resolves.toMatchObject({
        confined: false,
        detail: expect.stringContaining("did not answer within 31000ms"),
        networkAllowlist: { state: "unknown", detail: "" },
      })
    } finally {
      jest.useRealTimers()
    }
  })

  it("preserves the independent allowlist probe from the helper", async () => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.probe()
    const network = { state: "unavailable", detail: "bridge helper missing" }
    last().emitStdout(
      JSON.stringify({ ok: true, probe: { confined: true, network_allowlist: network } })
    )
    last().close(0)
    await expect(promise).resolves.toMatchObject({ confined: true, networkAllowlist: network })
  })

  it("passes per-run network evidence through independently of microVM confinement", async () => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.execute(payload())
    await Promise.resolve()
    const network = {
      requested: { kind: "allowlist", hosts: ["example.com"] },
      effective: { kind: "allowlist", hosts: ["example.com"] },
      mechanism: "netns_unix_proxy",
    }
    last().emitStdout(
      JSON.stringify({
        ...JSON.parse(OK_ENVELOPE),
        result: { ...JSON.parse(OK_ENVELOPE).result, network },
      })
    )
    last().close(0)
    const result = await promise
    expect(result.network).toEqual(network)
    expect(result.confinement).toBeUndefined()
  })

  it("reports unconfined when the probe itself fails", async () => {
    const { spawn, last } = fakeSpawn()
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const promise = executor.probe()
    last().fail(new Error("ENOENT"))
    const status = await promise
    expect(status.confined).toBe(false)
    expect(status.detail).toContain("ENOENT")
  })

  it("runs concurrent calls in separate helper processes", async () => {
    // Each call owns its own process and shares no state, so two tool calls in
    // flight cannot read each other's output.
    const calls: Array<{ binary: string; args: string[] }> = []
    const children: FakeChildControls[] = []
    const spawn: SandboxExecSpawn = (binary, args) => {
      const single = fakeSpawn()
      const child = single.spawn(binary, args)
      calls.push({ binary, args: [...args] })
      children.push(single.last())
      return child
    }
    const executor = createNodeOsSandboxExecutor({ binary: "/bin/helper", spawn })
    const first = executor.execute(payload())
    const second = executor.execute(payload())
    await Promise.resolve()
    children[1].emitStdout(
      JSON.stringify({
        ok: true,
        result: { exit_code: 7, stdout: "second", stderr: "", duration: 0, timed_out: false },
      })
    )
    children[1].close(0)
    children[0].emitStdout(OK_ENVELOPE)
    children[0].close(0)
    await expect(first).resolves.toMatchObject({ stdout: "hi\n" })
    await expect(second).resolves.toMatchObject({ exit_code: 7, stdout: "second" })
    expect(calls).toHaveLength(2)
  })
})

/**
 * The whole path, end to end: the session runtime, the bridge, this executor,
 * the helper binary, and the kernel. Everything above asserts on a fake child,
 * which proves the mapping and nothing about whether a command is confined.
 *
 * Skipped where the helper has not been built (`pnpm cli:sandbox-exec:build`),
 * which is honest about what was checked rather than passing on a stub.
 */
const binary = findSandboxExecBinary()
const maybe = binary ? describe : describe.skip

maybe("end to end through the real helper and the real kernel", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-sbx-e2e-"))
  const host = createNodeOsSandboxExecutor({ binary })
  beforeAll(() => setOsSandboxExec(host))
  afterAll(async () => {
    await host.dispose?.()
    __resetOsSandboxBridgeForTesting()
    __resetSandboxSessionRuntimeForTesting()
    fs.rmSync(ws, { recursive: true, force: true })
  })

  const run = (script: string, writable = [ws]) =>
    sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, {
      tool: "sandbox_bash",
      command: {
        argv: ["/bin/bash", "-c", script],
        cwd: ws,
        env: { PATH: "/usr/bin:/bin", HOME: ws },
        stdin: null,
        timeout: 30,
      },
      request: {
        writable,
        readable: [],
        targetFiles: [],
        maxCpuSeconds: 30,
        maxMemoryMb: 1024,
        network: "off",
        networkHosts: [],
      },
    })

  it("rechecks policy, timeouts and activity on fresh children of one helper", async () => {
    const sessionId = "real-kernel-session"
    const ref = await sandboxSessionRuntime.bindSession({
      sessionId,
      binding: { shellTier: "os", computerTarget: "local" },
      workspaceRoot: ws,
      sandboxEnabled: true,
      computerUseEnabled: false,
      policy: null,
      confine: null,
    })
    const request = payload()
    request.command.cwd = ws
    request.command.env = { PATH: "/usr/bin:/bin", HOME: ws }
    request.request.writable = [ws]
    const notify = jest.fn()
    const runScoped = (script: string, report = true) => {
      request.command.argv = ["/bin/bash", "-c", script]
      return sandboxSessionRuntime.executeSandbox(
        ref,
        request,
        report ? { onFirstOutput: notify } : undefined
      )
    }
    try {
      await runScoped("true")
      expect(notify).not.toHaveBeenCalled()
      await expect(runScoped("printf no-hook", false)).resolves.toMatchObject({ stdout: "no-hook" })
      const child = await runScoped("export PRIVATE=1; printf $$")
      expect(notify).toHaveBeenCalledTimes(1)
      request.request.writable = []
      await expect(runScoped("printf forbidden")).rejects.toThrow(/writable/)
      request.request.writable = [ws]
      request.command.timeout = 1
      await expect(runScoped("/bin/sleep 10")).resolves.toMatchObject({ timed_out: true })
      expect(notify).toHaveBeenCalledTimes(1)
      const next = await runScoped('printf $$; printf "$PRIVATE" >&2')
      expect(next.stdout).toMatch(/^[0-9]+$/)
      expect(next.stdout).not.toEqual(child.stdout)
      expect(next.stderr).toEqual("")
      expect(notify).toHaveBeenCalledTimes(2)
    } finally {
      await sandboxSessionRuntime.releaseSession(sessionId)
    }
  })

  it("delivers activity before the child exits and never fabricates it for a silent child", async () => {
    const request = payload()
    request.command.cwd = ws
    request.command.env = { PATH: "/usr/bin:/bin", HOME: ws }
    request.request.writable = [ws]
    request.command.argv = [
      "/bin/bash",
      "-c",
      "printf started; for i in {1..100}; do [ -f ack ] && exit 0; sleep .02; done; exit 7",
    ]
    const notify = jest.fn(() => fs.writeFileSync(path.join(ws, "ack"), "1"))
    const observed = await sandboxSessionRuntime.executeSandbox(
      HOST_FALLBACK_RUNTIME_REF,
      request,
      { onFirstOutput: notify }
    )
    expect(observed).toMatchObject({ exit_code: 0, stdout: "started" })
    expect(observed.duration).toBeGreaterThan(0)
    expect(notify).toHaveBeenCalledTimes(1)
    request.command.argv = ["/bin/bash", "-c", ":"]
    const silent = await sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, request, {
      onFirstOutput: notify,
    })
    expect(silent).toMatchObject({ exit_code: 0, stdout: "", stderr: "" })
    expect(notify).toHaveBeenCalledTimes(1)
  })

  it("round-trips large text with the same bytes as TextEncoder", async () => {
    const request = payload()
    request.command.cwd = ws
    request.command.env = { PATH: "/usr/bin:/bin", HOME: ws }
    request.request.writable = [ws]
    request.command.argv = ["/bin/bash", "-c", "cat > input"]
    request.command.stdin = "界💡\u0000\ud800".repeat(140000)
    const result = await sandboxSessionRuntime.executeSandbox(HOST_FALLBACK_RUNTIME_REF, request)
    expect(result.exit_code).toBe(0)
    expect(fs.readFileSync(path.join(ws, "input")).equals(Buffer.from(request.command.stdin))).toBe(
      true
    )
  })

  it("runs a command and returns its output", async () => {
    const r = await run("echo end-to-end")
    expect(r.exit_code).toBe(0)
    expect(r.stdout).toContain("end-to-end")
  })

  it("writes inside the workspace", async () => {
    const r = await run(`echo written > ${ws}/f.txt && cat ${ws}/f.txt`)
    expect(r.exit_code).toBe(0)
    expect(r.stdout).toContain("written")
  })

  it("refuses a write outside the workspace", async () => {
    const outside = path.join(os.homedir(), "cognia-sbx-should-not-exist.txt")
    const r = await run(`echo pwned > ${outside}`)
    expect(r.exit_code).not.toBe(0)
    expect(fs.existsSync(outside)).toBe(false)
  })

  it("refuses to read a credential store", async () => {
    const r = await run(`ls ${path.join(os.homedir(), ".ssh")} 2>&1 || true`)
    expect(`${r.stdout}${r.stderr}`).toMatch(/not permitted|No such file/)
  })

  it("has no network when the policy says off", async () => {
    const r = await run("getent hosts example.com 2>&1 || echo NO-DNS")
    expect(`${r.stdout}${r.stderr}`).toMatch(/NO-DNS|not permitted|not found/)
  })

  it("refuses a forbidden writable root before spawning", async () => {
    await expect(run("echo x", ["/etc"])).rejects.toThrow(/protected system/)
  })

  it("reports confinement through the same bridge the status RPC reads", async () => {
    const { __resetCodeSandboxStatus, codeSandboxStatus } =
      await import("@/lib/ai/code-mode/sandbox-status")
    __resetCodeSandboxStatus()
    const status = await codeSandboxStatus()
    expect(status.confined).toBe(true)
    expect(status.backend).toMatch(/sandbox-exec|bwrap|cognia-sandbox/)
  })
})
