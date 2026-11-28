import { EventEmitter } from "node:events"

import { createHookRunner } from "./hook-runner"
import { quoteHookArg } from "@/lib/ai/agent/execution/hooks/builtin-hooks"
import type { CaptureStreamEvent } from "@/lib/ai/agent/execution/capture-types"

/** A minimal fake child process: emits `close` with the given code next tick. */
function fakeChild(code: number, stdinData?: string[]) {
  const child = new EventEmitter() as EventEmitter & {
    stdin: { write: (d?: unknown) => void; end: () => void; on: () => void }
    unref: () => void
  }
  child.stdin = {
    write: (d?: unknown) => {
      if (stdinData && typeof d === "string") stdinData.push(d)
    },
    end: () => {},
    on: () => {},
  }
  child.unref = () => {}
  queueMicrotask(() => child.emit("close", code))
  return child as never
}

/** Let the spawns behind the runner's own awaits happen: a macrotask turn. */
const flush = () => new Promise((resolve) => setImmediate(resolve))

function settings(hooks: Record<string, unknown>): string {
  return JSON.stringify({ hooks })
}

describe("createHookRunner", () => {
  function harness(
    configHooks: Record<string, unknown>,
    exitCode = 0,
    opts: { sdkNativeHooks?: boolean } = {}
  ) {
    const spawned: string[] = []
    const payloads: string[] = []
    const spawn = ((cmd: string) => {
      spawned.push(cmd)
      return fakeChild(exitCode, payloads)
    }) as never
    const readFile = (p: string): string | null =>
      p.endsWith("config.json") ? settings(configHooks) : null
    // Every built-in defaults off, so these tests see only the user config.
    //
    // `sdkNativeHooks: false` keeps this runner active. In production the CLI
    // injects the same config into `sendOptions.hooks` so the sidecar runs it
    // SDK-natively, and this runner stands down (see the dedicated describe
    // block below). These cases pin the fallback path that still serves a rail
    // which cannot inject.
    const runner = createHookRunner({
      home: "/home/.cognia",
      osHome: "/home",
      spawn,
      settingsFs: { readFile },
      managedDir: null,
      readDir: () => [],
      sdkNativeHooks: opts.sdkNativeHooks ?? false,
    })
    return { spawned, payloads, runner }
  }

  const toolResult: CaptureStreamEvent = {
    type: "tool-result",
    id: "t1",
    name: "Edit",
    input: { file_path: "/x" },
    result: "ok",
  } as unknown as CaptureStreamEvent

  it("fires PostToolUse command hooks on a tool-result capture event", async () => {
    const { spawned, runner } = harness({
      PostToolUse: [{ hooks: [{ type: "command", command: "post.sh" }] }],
    })
    runner.onCapture(toolResult)
    await flush()
    expect(spawned).toContain("post.sh")
  })

  it("is a no-op when no hooks are configured for the event", async () => {
    const { spawned, runner } = harness({})
    runner.onCapture(toolResult)
    runner.onStop(true)
    runner.onPrompt("hi")
    await flush()
    expect(spawned).toHaveLength(0)
  })

  it("merges an opted-in built-in hook under user config", async () => {
    const spawned: string[] = []
    const spawn = ((cmd: string) => {
      spawned.push(cmd)
      return fakeChild(0)
    }) as never
    // No user hooks at all — only the opted-in built-in should fire.
    // `sdkNativeHooks: false` because in production built-ins are INJECTED
    // into the sidecar instead: this runner never parses a hook's output.
    const runner = createHookRunner({
      home: "/home/.cognia",
      osHome: "/home",
      spawn,
      settingsFs: {
        readFile: (p) =>
          p === "/home/.cognia/config.json"
            ? JSON.stringify({ builtinHookOverrides: { "pii-safety-guard": true } })
            : null,
      },
      managedDir: null,
      readDir: () => [],
      sdkNativeHooks: false,
      builtinHooksDir: "/bundle/hooks/builtin",
      builtinHookLauncher: ["/opt/node/bin/node"],
    })
    runner.onPrompt("hi")
    // The spawn waits behind the personal-egress wrapper's own awaits; one
    // microtask is not enough, a macrotask turn is.
    await new Promise((resolve) => setImmediate(resolve))
    expect(spawned).toContain(
      ["/opt/node/bin/node", "/bundle/hooks/builtin/pii-safety-guard.mjs"]
        .map((word) => quoteHookArg(word, process.platform))
        .join(" ")
    )
  })

  it("runs no built-in hook on a fresh install", async () => {
    const spawned: string[] = []
    const spawn = ((cmd: string) => {
      spawned.push(cmd)
      return fakeChild(0)
    }) as never
    // Without the flag this would pass for the wrong reason: the runner would
    // stand down anyway. Keep it active so the assertion really tests the
    // defaults.
    const runner = createHookRunner({
      home: "/home/.cognia",
      osHome: "/home",
      spawn,
      settingsFs: { readFile: () => null },
      managedDir: null,
      readDir: () => [],
      sdkNativeHooks: false,
      builtinHooksDir: "/bundle/hooks/builtin",
      builtinHookLauncher: ["/opt/node/bin/node"],
    })
    runner.onPrompt("hi")
    await new Promise((resolve) => setImmediate(resolve))
    expect(spawned).toHaveLength(0)
  })

  it("fires Stop on success and StopFailure on error", async () => {
    const stop = harness({ Stop: [{ hooks: [{ type: "command", command: "stop.sh" }] }] })
    stop.runner.onStop(true)
    await flush()
    expect(stop.spawned).toContain("stop.sh")

    const fail = harness({ StopFailure: [{ hooks: [{ type: "command", command: "fail.sh" }] }] })
    fail.runner.onStop(false)
    await flush()
    expect(fail.spawned).toContain("fail.sh")
  })

  it("fires UserPromptSubmit on a prompt", async () => {
    const { spawned, runner } = harness({
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "prompt.sh" }] }],
    })
    runner.onPrompt("do a thing")
    await flush()
    expect(spawned).toContain("prompt.sh")
  })

  it("denies a tool when a PreToolUse command exits non-zero", async () => {
    const { runner } = harness(
      { PreToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "guard.sh" }] }] },
      2
    )
    const decision = await runner.preToolUse("Edit", { file_path: "/x" })
    expect(decision.deny).toBe(true)
  })

  it("attaches tool_provenance to tool-scoped payloads, never to session events", async () => {
    const { runner, payloads } = harness({
      PreToolUse: [{ hooks: [{ type: "command", command: "pre.sh" }] }],
      PostToolUse: [{ hooks: [{ type: "command", command: "post.sh" }] }],
      Stop: [{ hooks: [{ type: "command", command: "stop.sh" }] }],
    })
    await runner.preToolUse("mcp__github__create_issue", { title: "t" })
    // The shared fixture carries `name`, but the real `tool-result` shape uses
    // `toolName` — provenance resolves off it, so this test needs the real key.
    runner.onCapture({
      type: "tool-result",
      toolName: "Edit",
      input: { file_path: "/x" },
      result: "ok",
    })
    runner.onStop(true)
    await flush()
    expect(payloads).toHaveLength(3)
    const [pre, post, stop] = payloads.map((p) => JSON.parse(p))
    expect(pre.tool_provenance).toEqual({
      kind: "mcp",
      source: "github",
    })
    expect(post.tool_provenance).toEqual({
      kind: "builtin",
      source: "cognia",
      declared_by: "builtin-tools-data.json",
    })
    expect(stop).not.toHaveProperty("tool_provenance")
  })

  it("allows a tool when no PreToolUse hooks are configured", async () => {
    const { runner } = harness({})
    expect(await runner.preToolUse("Edit", {})).toEqual({ deny: false })
  })

  it("fires SessionStart and SessionEnd", async () => {
    const start = harness({ SessionStart: [{ hooks: [{ type: "command", command: "start.sh" }] }] })
    start.runner.onSessionStart("ses-1")
    await flush()
    expect(start.spawned).toContain("start.sh")

    const end = harness({ SessionEnd: [{ hooks: [{ type: "command", command: "end.sh" }] }] })
    end.runner.onSessionEnd("ses-1")
    await flush()
    expect(end.spawned).toContain("end.sh")
  })

  it("fires PermissionRequest AND Notification on a permission request", async () => {
    const { spawned, runner } = harness({
      PermissionRequest: [{ hooks: [{ type: "command", command: "perm.sh" }] }],
      Notification: [{ hooks: [{ type: "command", command: "notify.sh" }] }],
    })
    runner.onPermissionRequest("Bash", { command: "ls" })
    await flush()
    expect(spawned).toContain("perm.sh")
    expect(spawned).toContain("notify.sh")
  })

  it("fires PermissionDenied on a denial", async () => {
    const { spawned, runner } = harness({
      PermissionDenied: [{ hooks: [{ type: "command", command: "denied.sh" }] }],
    })
    runner.onPermissionDenied("Bash", "user rejected")
    await flush()
    expect(spawned).toContain("denied.sh")
  })
})

describe("createHookRunner — standing down for SDK-native hooks", () => {
  function harness(configHooks: Record<string, unknown>, deps: { sdkNativeHooks?: boolean } = {}) {
    const spawned: string[] = []
    const spawn = ((cmd: string) => {
      spawned.push(cmd)
      return fakeChild(0)
    }) as never
    const readFile = (p: string): string | null =>
      p.endsWith("config.json") ? settings(configHooks) : null
    const runner = createHookRunner({
      home: "/home/.cognia",
      osHome: "/home",
      spawn,
      settingsFs: { readFile },
      managedDir: null,
      readDir: () => [],
      ...deps,
    })
    return { spawned, runner }
  }

  const userHooks = {
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "prompt.sh" }] }],
    PreToolUse: [{ hooks: [{ type: "command", command: "pre.sh" }] }],
  }

  it("defaults to standing down when there is a group to inject", async () => {
    // The CLI injects exactly when a group exists, so the presence of one means
    // the sidecar already owns the event — firing here would double-run it.
    const { spawned, runner } = harness(userHooks)
    runner.onPrompt("hello")
    runner.onSessionStart("s1")
    runner.onStop(true)
    await flush()
    expect(spawned).toEqual([])
  })

  it("stands down for the blocking PreToolUse path too", async () => {
    const { spawned, runner } = harness(userHooks)
    // The sidecar's SDK-native PreToolUse denies before `canUseTool`; a second
    // deny here would double-prompt the user.
    await expect(runner.preToolUse("Bash", {})).resolves.toEqual({ deny: false })
    expect(spawned).toEqual([])
  })

  it("still runs when there is nothing to inject and the flag is off", async () => {
    const { spawned, runner } = harness(userHooks, { sdkNativeHooks: false })
    runner.onPrompt("hello")
    await flush()
    expect(spawned).toContain("prompt.sh")
  })

  it("an empty config is inert either way", async () => {
    const { spawned, runner } = harness({})
    runner.onPrompt("hello")
    await flush()
    expect(spawned).toEqual([])
  })
})
