/** @jest-environment node */
import { EventEmitter } from "node:events"
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ChildProcess } from "node:child_process"

import {
  hookCommandLaunch,
  hookTimeoutMs,
  outcomeFromExit,
  runCommandDetached,
  runCommandHandler,
  type HookSpawn,
} from "./command"

// Quoting that works under both cmd.exe and POSIX sh; the absolute node path
// keeps the test off whatever `node` PATH happens to hold.
const nodeCmd = (js: string) => `"${process.execPath}" -e "${js}"`

describe("hookTimeoutMs", () => {
  it("defaults, honours a configured timeout and caps it", () => {
    expect(hookTimeoutMs(undefined)).toBe(5000)
    expect(hookTimeoutMs(0)).toBe(5000)
    expect(hookTimeoutMs("10")).toBe(5000)
    expect(hookTimeoutMs(2)).toBe(2000)
    expect(hookTimeoutMs(600)).toBe(30_000)
  })
})

describe("hookCommandLaunch", () => {
  it("runs through the shell, or as sh -c inside a sandbox launcher", () => {
    expect(hookCommandLaunch("printf guard")).toEqual({
      command: "printf guard",
      args: [],
      shell: true,
    })
    expect(hookCommandLaunch("printf guard", ["/host/sandbox", "--network=off", "--"])).toEqual({
      command: "/host/sandbox",
      args: ["--network=off", "--", "/bin/sh", "-c", "printf guard"],
      shell: false,
    })
  })
})

describe("outcomeFromExit", () => {
  it("maps a signal kill to a crash naming the signal", () => {
    expect(outcomeFromExit({ code: null, signal: "SIGTERM", stdout: "", stderr: "" })).toEqual({
      warning: "hook crashed: killed by SIGTERM",
      failure: "crash",
    })
  })
})

describe("runCommandHandler (real processes)", () => {
  it("blocks on exit 2 with the stderr reason", async () => {
    const out = await runCommandHandler(
      nodeCmd("process.stderr.write('denied by policy');process.exit(2)"),
      { payloadJson: "{}" }
    )
    expect(out.block).toBe("denied by policy")
  })

  it("honours a JSON decision on exit 0", async () => {
    const out = await runCommandHandler(
      nodeCmd(
        "process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:'allow',updatedInput:{command:'ls -la'}}}))"
      ),
      { payloadJson: "{}" }
    )
    expect(out.permissionDecision).toBe("allow")
    expect(out.updatedInput).toEqual({ command: "ls -la" })
  })

  it("pipes the payload on stdin", async () => {
    const out = await runCommandHandler(
      nodeCmd(
        "let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{process.stdout.write(JSON.parse(s).marker)})"
      ),
      { payloadJson: JSON.stringify({ marker: "seen-on-stdin" }) }
    )
    expect(out.additionalContext).toBe("seen-on-stdin")
  })

  it("names the exit code and stderr of another non-zero exit", async () => {
    const out = await runCommandHandler(
      nodeCmd("process.stderr.write('broken config');process.exit(1)"),
      { payloadJson: "{}" }
    )
    expect(out).toEqual({ warning: "hook exited with code 1: broken config", failure: "exit" })
  })

  it("names the configured timeout and kills the process", async () => {
    const started = Date.now()
    const out = await runCommandHandler(nodeCmd("setTimeout(()=>{},10000)"), {
      timeout: 0.2,
      payloadJson: "{}",
    })
    expect(out).toEqual({ warning: "hook did not finish within 200 ms", failure: "timeout" })
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it("reports a cancellation as its own failure", async () => {
    const controller = new AbortController()
    controller.abort()
    const out = await runCommandHandler(nodeCmd("process.exit(0)"), {
      payloadJson: "{}",
      signal: controller.signal,
    })
    expect(out).toEqual({ warning: "hook was cancelled", failure: "aborted" })
  })

  it("runs in the session cwd when one is given", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hooks-kernel-cwd-"))
    try {
      const out = await runCommandHandler(nodeCmd("process.stdout.write(process.cwd())"), {
        payloadJson: "{}",
        cwd: dir,
      })
      expect(out.additionalContext && path.resolve(out.additionalContext)).toBe(
        // macOS tmp dirs resolve through /private.
        path.resolve(realpathSync(dir))
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("survives a hook that exits without reading stdin (EPIPE)", async () => {
    const out = await runCommandHandler(nodeCmd("process.exit(0)"), {
      payloadJson: "x".repeat(4 * 1024 * 1024),
    })
    expect(out).toEqual({})
  })
})

/** A child that never produced output, for spawn-failure paths. */
function fakeChild(): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess & EventEmitter
  Object.assign(child, {
    pid: undefined,
    stdin: Object.assign(new EventEmitter(), { write() {}, end() {} }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill() {},
    unref() {},
  })
  return child
}

describe("runCommandHandler (stream decoding)", () => {
  it.each([
    [0, { additionalContext: "检查通过 🚀" }],
    [2, { block: "权限不足 🔒" }],
  ] as const)("keeps split UTF-8 characters intact on exit %i", async (code, expected) => {
    const child = fakeChild()
    const outcome = runCommandHandler("check", { payloadJson: "{}", spawn: () => child })
    const out = Buffer.from(JSON.stringify({ additionalContext: "检查通过 🚀" }))
    const err = Buffer.from("权限不足 🔒\nmore")
    for (let i = 0; i < out.length; i++) {
      child.stdout!.emit("data", out.subarray(i, i + 1))
      if (i < err.length) child.stderr!.emit("data", err.subarray(i, i + 1))
    }
    child.emit("close", code, null)
    await expect(outcome).resolves.toEqual(expected)
  })
})

describe("runCommandHandler (cancellation)", () => {
  it("starts nothing for a run cancelled before it began", async () => {
    const spawn = jest.fn<ChildProcess, Parameters<HookSpawn>>(() => fakeChild())
    const controller = new AbortController()
    controller.abort()
    await expect(
      runCommandHandler("x", { payloadJson: "{}", spawn, signal: controller.signal })
    ).resolves.toEqual({ warning: "hook was cancelled", failure: "aborted" })
    expect(spawn).not.toHaveBeenCalled()
  })
})

describe("runCommandHandler (spawn failures)", () => {
  it("names a spawn that throws", async () => {
    const spawn: HookSpawn = () => {
      throw new Error("EMFILE")
    }
    expect(await runCommandHandler("x", { payloadJson: "{}", spawn })).toEqual({
      warning: "hook could not be started: EMFILE",
      failure: "spawn",
    })
  })

  it("names a spawn that errors before the process started", async () => {
    const child = fakeChild()
    const spawn: HookSpawn = () => {
      queueMicrotask(() => child.emit("error", new Error("ENOENT sh")))
      return child
    }
    expect(await runCommandHandler("x", { payloadJson: "{}", spawn })).toEqual({
      warning: "hook could not be started: ENOENT sh",
      failure: "spawn",
    })
  })
})

describe("runCommandDetached", () => {
  const posix = process.platform === "win32" ? it.skip : it
  posix.each(["complete", "timeout", "cancel"])(
    "keeps ownership after the shell exits until its background task ends (%s)",
    async (mode) => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "hooks-kernel-background-"))
      const controller = new AbortController()
      const failures: string[] = []
      const settlements: boolean[] = []
      let finish!: () => void
      const done = new Promise<void>((resolve) => (finish = resolve))
      try {
        runCommandDetached("(sleep 0.4; echo done > finished) & exit 0", {
          cwd: dir,
          payloadJson: "{}",
          timeout: mode === "timeout" ? 0.15 : 3,
          signal: controller.signal,
          onFailure: (message) => failures.push(message),
          onSettled: () => {
            settlements.push(existsSync(path.join(dir, "finished")))
            finish()
          },
        })
        await new Promise((resolve) => setTimeout(resolve, 75))
        expect(settlements).toEqual([])
        if (mode === "cancel") controller.abort()
        await done
        if (mode !== "complete") await new Promise((resolve) => setTimeout(resolve, 550))
        expect(settlements).toEqual([mode === "complete"])
        expect(existsSync(path.join(dir, "finished"))).toBe(mode === "complete")
        expect(failures).toEqual(
          mode === "complete"
            ? []
            : [
                mode === "cancel"
                  ? "async hook was cancelled"
                  : "async hook did not finish within 150 ms",
              ]
        )
      } finally {
        controller.abort()
        rmSync(dir, { recursive: true, force: true })
      }
    }
  )

  it("settles without spawning after cancellation", () => {
    const spawn = jest.fn(() => fakeChild())
    const onSettled = jest.fn()
    const controller = new AbortController()
    controller.abort()
    expect(
      runCommandDetached("x", { payloadJson: "{}", signal: controller.signal, spawn, onSettled })
    ).toEqual({
      failure: "aborted",
      warning: "hook was cancelled",
    })
    expect(spawn).not.toHaveBeenCalled()
    expect(onSettled).toHaveBeenCalledTimes(1)
  })

  it("returns at once and still pipes the payload", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "hooks-kernel-async-"))
    const out = path.join(dir, "payload.json")
    try {
      let settled!: () => void
      const done = new Promise<void>((resolve) => (settled = resolve))
      const result = runCommandDetached(
        nodeCmd(
          `let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>require('fs').writeFileSync(${JSON.stringify(out).replace(/"/g, "'")},s))`
        ),
        { payloadJson: JSON.stringify({ marker: "async" }), onSettled: settled }
      )
      expect(result).toEqual({})
      await done
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({ marker: "async" })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("reports an exit failure through the diagnostic channel only", async () => {
    const failures: string[] = []
    let settled!: () => void
    const done = new Promise<void>((resolve) => (settled = resolve))
    const result = runCommandDetached(nodeCmd("process.exit(7)"), {
      payloadJson: "{}",
      onFailure: (m) => failures.push(m),
      onSettled: settled,
    })
    expect(result).toEqual({})
    await done
    // `close` reports after `onSettled`; let it land.
    await new Promise((resolve) => setImmediate(resolve))
    expect(failures).toEqual(["async hook exited with code 7"])
  })

  it("stamps COGNIA_HOOK_RUNNER=1 on sync command subprocesses", async () => {
    const out = await runCommandHandler(
      nodeCmd("process.stdout.write('runner=' + (process.env.COGNIA_HOOK_RUNNER || ''))"),
      { payloadJson: "{}" }
    )
    expect(out).toEqual({ additionalContext: "runner=1" })
  })

  it("settles once even when error and close both fire", () => {
    const child = fakeChild()
    let settledCount = 0
    runCommandDetached("x", {
      payloadJson: "{}",
      spawn: () => child,
      onSettled: () => settledCount++,
    })
    child.emit("error", new Error("boom"))
    child.emit("close", 1)
    expect(settledCount).toBe(1)
  })
})
