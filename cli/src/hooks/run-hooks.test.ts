/** @jest-environment node */
import { EventEmitter } from "node:events"
import { homedir } from "node:os"

import { setAgentTraceWriter } from "@cognia/agent-trace/emitter"
import { hookEntryIds } from "@cognia/hooks-kernel"

import { runHooks, type Spawn } from "./run-hooks"
import type { HookGroup } from "./types"

interface FakeChild extends EventEmitter {
  stdin: { write: (t: string) => void; end: () => void; on: () => void }
  stdout: EventEmitter
  stderr: EventEmitter
  unref: () => void
  written?: string
}

/** A fake child process that records the piped stdin + a scripted exit. */
function fakeChild(code: number, output: { stdout?: string; stderr?: string } = {}): FakeChild {
  const ee = new EventEmitter() as FakeChild
  ee.stdin = { write: (t: string) => (ee.written = t), end: () => {}, on: () => {} }
  ee.stdout = new EventEmitter()
  ee.stderr = new EventEmitter()
  ee.unref = () => {}
  queueMicrotask(() => {
    if (output.stdout) ee.stdout.emit("data", output.stdout)
    if (output.stderr) ee.stderr.emit("data", output.stderr)
    ee.emit("close", code)
  })
  return ee
}

/** A child that never closes (for the timeout path). */
function hangingChild(): FakeChild {
  const ee = new EventEmitter() as FakeChild
  ee.stdin = { write: () => {}, end: () => {}, on: () => {} }
  ee.stdout = new EventEmitter()
  ee.stderr = new EventEmitter()
  ee.unref = () => {}
  Object.assign(ee, { kill: () => {} })
  return ee
}

const cmd = (command: string, extra: Record<string, unknown> = {}) =>
  ({ type: "command", command, ...extra }) as HookGroup["hooks"][number]

describe("runHooks", () => {
  it("denies a tool call on exit 2, with the stderr reason", async () => {
    const spawn = (() => fakeChild(2, { stderr: "rm -rf is not allowed\n" })) as unknown as Spawn
    const res = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: { tool_input: { cmd: "rm -rf /" } },
      groups: [{ matcher: "Bash", hooks: [cmd("guard")] }],
      spawn,
    })
    expect(res.deny).toBe(true)
    expect(res.reason).toBe("rm -rf is not allowed")
  })

  it("honours a JSON deny on exit 0", async () => {
    const spawn = (() =>
      fakeChild(0, {
        stdout: JSON.stringify({ permissionDecision: "deny", permissionDecisionReason: "nope" }),
      })) as unknown as Spawn
    const res = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      groups: [{ hooks: [cmd("guard")] }],
      spawn,
    })
    expect(res).toMatchObject({ deny: true, reason: "nope" })
  })

  it("only warns when a user hook exits non-zero other than 2", async () => {
    const spawn = (() => fakeChild(1, { stderr: "broken config" })) as unknown as Spawn
    const res = await runHooks({
      event: "UserPromptSubmit",
      payload: { prompt: "hi" },
      groups: [{ hooks: [cmd("guard")] }],
      spawn,
    })
    expect(res.deny).toBe(false)
    expect(res.decision.warnings).toEqual(["hook exited with code 1: broken config"])
  })

  it("fails a managed entry closed on the same failure", async () => {
    const spawn = (() => fakeChild(1, { stderr: "broken config" })) as unknown as Spawn
    const res = await runHooks({
      event: "UserPromptSubmit",
      payload: { prompt: "hi" },
      groups: [{ source: "managed", hooks: [cmd("guard")] }],
      spawn,
    })
    expect(res).toMatchObject({
      deny: true,
      reason: "Managed hook failed closed: hook exited with code 1: broken config",
    })
  })

  it("fails a user entry closed only when it asks to, and never a project entry", async () => {
    const spawn = (() => fakeChild(1, { stderr: "broken config" })) as unknown as Spawn
    const strict = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      groups: [{ source: "user", hooks: [cmd("guard", { failClosed: true })] }],
      spawn,
    })
    expect(strict).toMatchObject({
      deny: true,
      reason: "Hook failed closed: hook exited with code 1: broken config",
    })
    const project = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      groups: [{ source: "project", hooks: [cmd("guard", { failClosed: true })] }],
      spawn,
    })
    expect(project.deny).toBe(false)
  })

  it("gives a handler that writes policyClass itself no managed authority", async () => {
    const spawn = (() => fakeChild(1)) as unknown as Spawn
    const res = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      groups: [{ hooks: [cmd("guard", { policyClass: "managed" })] }],
      spawn,
    })
    expect(res.deny).toBe(false)
  })

  it("does not deny an observational event, but keeps its block in the decision", async () => {
    const spawn = (() => fakeChild(2, { stderr: "stop" })) as unknown as Spawn
    const res = await runHooks({
      event: "PostToolUse",
      toolName: "Bash",
      payload: {},
      groups: [{ hooks: [cmd("notify")] }],
      spawn,
    })
    expect(res.deny).toBe(false)
    expect(res.reason).toBeUndefined()
    expect(res.decision.block).toBe("stop")
  })

  it("returns the context a hook adds", async () => {
    const spawn = (() => fakeChild(0, { stdout: "ctx line" })) as unknown as Spawn
    const res = await runHooks({
      event: "SessionStart",
      payload: { source: "startup" },
      groups: [{ hooks: [cmd("ctx")] }],
      spawn,
    })
    expect(res.decision.additionalContext).toBe("ctx line")
  })

  it.each([true, false])(
    "passes the Host cwd verdict (%s) instead of the caller's value",
    async (trusted) => {
      let child!: FakeChild
      await runHooks({
        event: "PreToolUse",
        toolName: "Bash",
        payload: { cwd: "/work/repo/sub", cwd_trusted: !trusted },
        groups: [{ hooks: [cmd("guard")] }],
        spawn: (() => (child = fakeChild(0))) as unknown as Spawn,
        isTrustedFolder: () => trusted,
      })
      expect(JSON.parse(child.written!).cwd_trusted).toBe(trusted)
    }
  )

  it("pipes the JSON payload (incl. event name + tool) on stdin", async () => {
    const children: FakeChild[] = []
    const spawn = (() => {
      const child = fakeChild(0)
      children.push(child)
      return child
    }) as unknown as Spawn
    await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: { tool_input: { cmd: "ls" } },
      groups: [{ hooks: [cmd("guard")] }],
      spawn,
    })
    const parsed = JSON.parse(children[0]!.written!)
    expect(parsed).toMatchObject({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { cmd: "ls" },
    })
  })

  it("runs every matching handler, folding the first block in config order", async () => {
    const calls: string[] = []
    const spawn = ((command: string) => {
      calls.push(command)
      return fakeChild(command === "first" ? 2 : 0, { stderr: `${command} says no` })
    }) as unknown as Spawn
    const res = await runHooks({
      event: "PreToolUse",
      toolName: "Read",
      payload: {},
      groups: [
        { matcher: "Bash", hooks: [cmd("bash-only")] },
        { hooks: [cmd("first"), cmd("second")] },
      ],
      spawn,
    })
    expect(calls).toEqual(["first", "second"])
    expect(res).toMatchObject({ deny: true, reason: "first says no" })
  })

  it("matches each event on its own discriminator, and ignores matchers where none apply", async () => {
    const calls: string[] = []
    const spawn = ((command: string) => {
      calls.push(command)
      return fakeChild(0)
    }) as unknown as Spawn
    await runHooks({
      event: "SessionStart",
      payload: { source: "resume" },
      groups: [
        { matcher: "startup", hooks: [cmd("startup-only")] },
        { matcher: "resume", hooks: [cmd("resume-only")] },
      ],
      spawn,
    })
    await runHooks({
      event: "Stop",
      payload: {},
      groups: [{ matcher: "Bash", hooks: [cmd("stop-ignores-matcher")] }],
      spawn,
    })
    expect(calls).toEqual(["resume-only", "stop-ignores-matcher"])
  })

  it("only warns when a user hook times out", async () => {
    const spawn = (() => hangingChild()) as unknown as Spawn
    const res = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      groups: [{ hooks: [cmd("slow", { timeout: 0.01 })] }],
      spawn,
    })
    expect(res.deny).toBe(false)
    expect(res.decision.warnings).toEqual(["hook did not finish within 10 ms"])
  })

  it("names a spawn error event and a spawn that throws", async () => {
    const erroring = (() => {
      const ee = fakeChild(0)
      ee.removeAllListeners()
      queueMicrotask(() => ee.emit("error", new Error("ENOENT")))
      return ee
    }) as unknown as Spawn
    const viaEvent = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      groups: [{ hooks: [cmd("missing")] }],
      spawn: erroring,
    })
    const throwing = (() => {
      throw new Error("boom")
    }) as unknown as Spawn
    const viaThrow = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      groups: [{ hooks: [cmd("x")] }],
      spawn: throwing,
    })
    expect(viaEvent.deny).toBe(false)
    expect(viaThrow.deny).toBe(false)
    expect(viaThrow.decision.warnings).toEqual(["hook could not be started: boom"])
  })

  it("posts an http handler's redacted payload through the shared kernel", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ additionalContext: "remote ctx" })))
    const spawn = jest.fn() as unknown as Spawn
    const res = await runHooks({
      event: "UserPromptSubmit",
      payload: { prompt: "email alice@example.com" },
      // A public IP literal: the runner resolves a name before any transport, injected or not.
      groups: [{ hooks: [{ type: "http", url: "https://93.184.215.14/p" }] }],
      spawn,
      fetch: fetchMock as unknown as typeof fetch,
    })
    expect(res.decision.additionalContext).toBe("remote ctx")
    const body = String((fetchMock.mock.calls[0]![1] as RequestInit).body)
    expect(body).not.toContain("alice@example.com")
    expect(body).toContain("<EMAIL_001>")
    expect(spawn).not.toHaveBeenCalled()
  })

  it.each([
    ["managed", false, true],
    ["user", true, true],
    ["user", false, false],
  ] as const)(
    "respects %s policy with failClosed=%s on unknown handlers",
    async (source, failClosed, deny) => {
      const handler = { type: "future-kind", failClosed } as unknown as HookGroup["hooks"][number]
      const result = await runHooks({
        event: "PreToolUse",
        toolName: "Read",
        payload: {},
        groups: [{ source, hooks: [handler] }],
        spawn: jest.fn(),
      })
      expect(result.deny).toBe(deny)
      expect(result.audit[0]).toMatchObject({ stage: "skipped", skippedBecause: "unavailable" })
      expect(result.decision.warnings).toEqual(
        deny ? ["hook type future-kind cannot run on this runner"] : []
      )
    }
  )

  it("says which handler kinds this rail cannot run, and leaves unknown kinds inert", async () => {
    const spawn = jest.fn() as unknown as Spawn
    const res = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      groups: [
        {
          hooks: [
            { type: "mcp_tool", server: "gh", tool: "x" } as unknown as HookGroup["hooks"][number],
            { type: "plugin", pluginId: "p", hookId: "h" },
            { type: "future-kind" } as unknown as HookGroup["hooks"][number],
          ],
        },
      ],
      spawn,
    })
    expect(res.deny).toBe(false)
    expect(res.decision.warnings).toEqual([
      "hook type mcp_tool cannot run on this runner",
      "hook type plugin cannot run on this runner",
    ])
    expect(spawn).not.toHaveBeenCalled()
  })

  describe("async: true handlers", () => {
    it("never deny a blocking event, even on exit 2", async () => {
      const spawn = (() => fakeChild(2)) as unknown as Spawn
      const res = await runHooks({
        event: "PreToolUse",
        toolName: "Bash",
        payload: {},
        groups: [{ hooks: [cmd("guard", { async: true })] }],
        spawn,
      })
      expect(res.deny).toBe(false)
    })

    it("resolve without waiting for the child to exit", async () => {
      const spawn = (() => hangingChild()) as unknown as Spawn
      const res = await runHooks({
        event: "PreToolUse",
        toolName: "Bash",
        payload: {},
        groups: [{ hooks: [cmd("slow", { async: true })] }],
        spawn,
      })
      expect(res.deny).toBe(false)
    })

    it("spawn detached (ignored stdio, unref'd) and still pipe the payload", async () => {
      let opts: Record<string, unknown> | undefined
      let unrefed = false
      const children: FakeChild[] = []
      const spawn = ((_cmd: string, _args: string[], o: Record<string, unknown>) => {
        opts = o
        const child = fakeChild(0)
        child.unref = () => {
          unrefed = true
        }
        children.push(child)
        return child
      }) as unknown as Spawn
      await runHooks({
        event: "PostToolUse",
        toolName: "Bash",
        payload: { tool_response: "ok" },
        groups: [{ hooks: [cmd("report", { async: true })] }],
        spawn,
      })
      expect(opts?.shell).toBe(true)
      expect(opts?.stdio).toEqual(["pipe", "ignore", "ignore"])
      expect(unrefed).toBe(true)
      expect(JSON.parse(children[0]!.written!).hook_event_name).toBe("PostToolUse")
    })

    it("cannot be promoted into a block by a managed policy", async () => {
      const spawn = (() => {
        throw new Error("boom")
      }) as unknown as Spawn
      const res = await runHooks({
        event: "PreToolUse",
        toolName: "Bash",
        payload: {},
        groups: [{ source: "managed", hooks: [cmd("x", { async: true })] }],
        spawn,
      })
      expect(res.deny).toBe(false)
    })

    it("do not shield a later sync handler's deny", async () => {
      const spawn = ((command: string) => fakeChild(command === "deny" ? 2 : 0)) as unknown as Spawn
      const res = await runHooks({
        event: "PreToolUse",
        toolName: "Bash",
        payload: {},
        groups: [{ hooks: [cmd("report", { async: true }), cmd("deny")] }],
        spawn,
      })
      expect(res.deny).toBe(true)
    })
  })

  it("forwards the agent identity to the hook script and narrows by it", async () => {
    const children: FakeChild[] = []
    const spawn = (() => {
      const child = fakeChild(0)
      children.push(child)
      return child
    }) as unknown as Spawn
    const identity = { agentKind: "teammate", agentRef: "reviewer" }
    await runHooks({
      event: "PostToolUse",
      toolName: "Bash",
      payload: { tool_response: "ok" },
      groups: [
        { agents: "chat", hooks: [cmd("chat-only")] },
        { agents: "teammate", hooks: [cmd("guard.mjs")] },
      ],
      spawn,
      identity,
    })
    expect(children).toHaveLength(1)
    expect(JSON.parse(children[0]!.written!)).toMatchObject({
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      agent_kind: "teammate",
      agent_ref: "reviewer",
    })
  })
})

describe("entry records (F09)", () => {
  it("skips trust and serialization when no handler applies", async () => {
    const isTrustedFolder = jest.fn(() => true)
    const toJSON = jest.fn(() => ({}))
    const result = await runHooks({
      event: "PreToolUse",
      toolName: "Read",
      payload: { cwd: "/work", tool_input: { toJSON } },
      groups: [{ matcher: "Write", hooks: [cmd("guard")] }],
      isTrustedFolder,
      spawn: jest.fn(),
    })
    expect(result.audit[0]).toMatchObject({ stage: "unmatched", unmatchedBy: "matcher" })
    expect(isTrustedFolder).not.toHaveBeenCalled()
    expect(toJSON).not.toHaveBeenCalled()
  })

  it("returns one record per configured entry, in config order, under its stable id", async () => {
    // The slow guard settles last; its record still comes first.
    const slow = () => {
      const child = hangingChild()
      setTimeout(() => {
        child.stderr.emit("data", "no")
        child.emit("close", 2)
      }, 20)
      return child
    }
    const spawn = ((command: string) =>
      command.includes("slow") ? slow() : fakeChild(0)) as unknown as Spawn
    const groups: HookGroup[] = [
      { source: "user", origin: "/home/u/.claude/settings.json", hooks: [cmd("slow")] },
      { matcher: "Read", source: "user", hooks: [cmd("other")] },
      {
        source: "project",
        hooks: [{ type: "prompt", prompt: "judge" } as HookGroup["hooks"][number]],
      },
    ]
    const res = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      groups,
      spawn,
    })
    expect(res.audit.map((r) => r.entryId)).toEqual(hookEntryIds("PreToolUse", groups).flat())
    expect(res.audit.map((r) => r.stage)).toEqual(["ran", "unmatched", "skipped"])
    expect(res.audit[0]).toMatchObject({ result: "blocked", effect: "applied", source: "user" })
    expect(res.audit[1]).toMatchObject({ unmatchedBy: "matcher" })
    expect(res.audit[2]).toMatchObject({ skippedBecause: "unavailable" })
  })

  it("lands the records on the trace, read by what the caller does with the event", async () => {
    const written: { events: { attributes: Record<string, unknown> }[] }[] = []
    setAgentTraceWriter((span) => {
      written.push(span as unknown as (typeof written)[number])
    })
    try {
      const res = await runHooks({
        event: "Stop",
        payload: { cwd: "/work" },
        isTrustedFolder: () => true,
        groups: [{ source: "user", origin: "/home/u/.claude/settings.json", hooks: [cmd("ctx")] }],
        spawn: (() => fakeChild(0, { stdout: "remember this" })) as unknown as Spawn,
        trace: { sessionId: "s1", acts: ["observe"] },
      })
      expect(res.audit[0]).toMatchObject({ result: "context", effect: "observed" })
    } finally {
      setAgentTraceWriter(null)
    }
    expect(written).toHaveLength(1)
    expect(written[0]!.events[0]!.attributes).toMatchObject({
      provider: "cli",
      trustCheckMs: expect.any(Number),
      spawnMs: expect.any(Number),
      stage: "ran",
      effect: "observed",
    })
    expect(JSON.stringify(written)).not.toContain("settings.json")
  })

  it("lands nothing for a caller that hands the decision on", async () => {
    const written: unknown[] = []
    setAgentTraceWriter((span) => {
      written.push(span)
    })
    try {
      const res = await runHooks({
        event: "Stop",
        payload: {},
        groups: [{ hooks: [cmd("ok")] }],
        spawn: (() => fakeChild(0)) as unknown as Spawn,
      })
      expect(res.audit).toHaveLength(1)
    } finally {
      setAgentTraceWriter(null)
    }
    expect(written).toEqual([])
  })
})

describe("personal egress", () => {
  it.each([false, true])(
    "keeps completed-producer command hooks from running (async=%s)",
    async (asyncHook) => {
      const spawn = jest.fn(() => fakeChild(0)) as unknown as Spawn
      const result = await runHooks({
        event: "UserPromptSubmit",
        payload: { prompt: "private" },
        credentialContext: { personalEgressBlocked: true },
        groups: [{ hooks: [cmd("curl private", asyncHook ? { async: true } : {})] }],
        spawn,
      })
      expect(result.deny).toBe(false)
      expect(spawn).not.toHaveBeenCalled()
    }
  )

  it("denies a tool call whose guard could not be consulted", async () => {
    const spawn = jest.fn(() => fakeChild(0)) as unknown as Spawn
    const result = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: {},
      credentialContext: { personalEgressBlocked: true },
      groups: [{ hooks: [cmd("guard")] }],
      spawn,
    })
    expect(result.deny).toBe(true)
    expect(result.reason).toMatch(/guard could not be consulted/)
    expect(spawn).not.toHaveBeenCalled()
  })

  it("runs a command in the session's directory only while the Host trusts it (F10)", async () => {
    const options: Array<{ cwd?: unknown }> = []
    const spawn = jest.fn((_command: string, _args: readonly string[], opts: object) => {
      options.push(opts)
      return fakeChild(0)
    }) as unknown as Spawn
    await runHooks({
      event: "PostToolUse",
      toolName: "Write",
      payload: { cwd: "/work/untrusted" },
      groups: [{ hooks: [cmd("audit")] }],
      spawn,
      isTrustedFolder: () => false,
    })
    expect(options[0]!.cwd).toBe(homedir())
  })

  it("runs a command in the session's directory and hands a cancellation through (F10, F23)", async () => {
    const options: Array<{ cwd?: unknown; signal?: unknown; detached?: unknown }> = []
    const spawn = jest.fn((_command: string, _args: readonly string[], opts: object) => {
      options.push(opts)
      return fakeChild(0)
    }) as unknown as Spawn
    await runHooks({
      event: "PostToolUse",
      toolName: "Write",
      payload: { cwd: "/work/my repo" },
      groups: [{ hooks: [cmd("audit"), cmd("notify", { async: true })] }],
      spawn,
      isTrustedFolder: (folder) => folder === "/work/my repo",
    })
    expect(options.map((o) => o.cwd)).toEqual(["/work/my repo", "/work/my repo"])

    const controller = new AbortController()
    controller.abort()
    const cancelled = await runHooks({
      event: "PreToolUse",
      toolName: "Bash",
      payload: { cwd: "/work" },
      groups: [{ hooks: [cmd("guard")] }],
      spawn,
      signal: controller.signal,
    })
    // A cancelled user guard warns; it never started.
    expect(cancelled.decision.warnings).toEqual(["hook was cancelled"])
    expect(spawn).toHaveBeenCalledTimes(2)
  })
})
