import { personalEgressFenced } from "@/lib/execution/personal-egress"
jest.mock("@/lib/execution/personal-egress", () => ({
  personalEgressFenced: jest.fn(async () => false),
}))
import { invoke as invokeRaw } from "@tauri-apps/api/core"
import { isTauri as isTauriRaw } from "@/lib/tauri"
import type { ExternalAgentPermissionRequestEvent } from "@cognia/plugin-contract/types/agent/external-agent"
import { setAgentTraceWriter } from "@cognia/agent-trace/emitter"

jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn() }))

const dispatchExternalAgentToolCall = jest.fn()
const dispatchExternalAgentPermissionRequest = jest.fn()
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchExternalAgentToolCall,
    dispatchExternalAgentPermissionRequest,
  }),
}))

jest.mock("@cognia/logging", () => ({
  createLogger: () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}))

const invoke = invokeRaw as jest.Mock
const isTauri = isTauriRaw as jest.Mock

import {
  admitExternalAgentPrompt,
  endExternalAgentSession,
  ExternalPromptBlockedError,
  fireAgentHook,
  liveExternalAgentHookSessions,
  resetExternalAgentHookLifecycles,
  startExternalAgentSession,
  stopFailureKind,
  managedHookEvents,
  nativeClaudeSettingsMode,
  observeExternalAgentEvent,
  gateExternalAgentPermission,
  noticeFromDecision,
  type AgentHookContext,
  type ExternalHookFireNotice,
} from "./agent-hooks"
import {
  installExternalAgentHost,
  type InstalledExternalAgentHookPlane,
} from "./host/installed-host"

const ctx: AgentHookContext = {
  agentId: "a1",
  agentKind: "external",
  sessionId: "s1",
  cwd: "/repo",
}

beforeEach(() => {
  resetExternalAgentHookLifecycles()
  invoke.mockReset()
  isTauri.mockReset()
  dispatchExternalAgentToolCall.mockReset()
  dispatchExternalAgentPermissionRequest.mockReset()
  isTauri.mockReturnValue(true)
  invoke.mockResolvedValue({ block: null, additionalContext: null, warnings: [] })
})

function eventsFor(name: string): unknown[] {
  return invoke.mock.calls.filter((c) => c[0] === "run_agent_hook" && c[1]?.event === name)
}

describe("fireAgentHook", () => {
  it("no-ops on web (isTauri false) and never invokes", async () => {
    isTauri.mockReturnValue(false)
    const res = await fireAgentHook("Stop", ctx)
    expect(res).toBeNull()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("invokes run_agent_hook with the right payload", async () => {
    invoke.mockResolvedValue({ block: null, warnings: [] })
    await fireAgentHook("PostToolUse", ctx, { toolName: "Bash", payload: { tool_name: "Bash" } })
    expect(invoke).toHaveBeenCalledWith("run_agent_hook", {
      event: "PostToolUse",
      sessionId: "s1",
      cwd: "/repo",
      toolName: "Bash",
      agentKind: "external",
      agentRef: "a1",
      payload: { tool_name: "Bash" },
    })
  })

  it("puts the Rust runner's decision through the PII gate before anyone sees it (F24)", async () => {
    invoke.mockResolvedValue({
      block: null,
      additionalContext: "on-call: alice.private@example.com",
      warnings: ["hook exited with code 1: no token for alice.private@example.com"],
    })
    const res = await fireAgentHook("UserPromptSubmit", ctx)
    expect(JSON.stringify(res)).not.toContain("alice.private")
    expect(res).toMatchObject({
      block: "Hook data blocked by the PII redaction gate",
      additionalContext: null,
    })
    expect(res?.warnings[0]).toMatch(/^hook exited with code 1: no token for /)
  })

  it("reads each entry's effect by what the bridge does with the event, and traces it (F09)", async () => {
    const written: { toolName: string; events: { attributes: Record<string, unknown> }[] }[] = []
    setAgentTraceWriter((span) => {
      written.push(span as unknown as (typeof written)[number])
    })
    const record = (event: string, result: string) => ({
      entryId: "hk_0123456789abcdef",
      event,
      stage: "ran",
      source: "user",
      origin: "/Users/someone/.claude/settings.json",
      handlerType: "command",
      result,
      effect: "applied",
      latencyMs: 4,
    })
    try {
      invoke.mockResolvedValueOnce({
        block: "no",
        warnings: [],
        audit: [record("UserPromptSubmit", "blocked")],
      })
      const admitted = await fireAgentHook("UserPromptSubmit", ctx)
      // The bridge carries a prompt block out.
      expect(admitted?.audit?.[0]?.effect).toBe("applied")

      invoke.mockResolvedValueOnce({
        block: null,
        additionalContext: "late",
        warnings: [],
        audit: [record("Stop", "context")],
      })
      const stopped = await fireAgentHook("Stop", ctx)
      // `Stop` arrives after the fact: context there reaches no one.
      expect(stopped?.audit?.[0]?.effect).toBe("observed")

      invoke.mockResolvedValueOnce({
        block: null,
        additionalContext: "joined",
        warnings: [],
        audit: [record("SessionStart", "context")],
      })
      const bracketed = await fireAgentHook("SessionStart", ctx, { acts: () => ["inject"] })
      expect(bracketed?.audit?.[0]?.effect).toBe("applied")
    } finally {
      setAgentTraceWriter(null)
    }
    expect(written.map((span) => span.toolName)).toEqual([
      "UserPromptSubmit",
      "Stop",
      "SessionStart",
    ])
    expect(written[1]!.events[0]!.attributes).toMatchObject({
      entryId: "hk_0123456789abcdef",
      stage: "ran",
      provider: "host",
      policyClass: "user",
      effect: "observed",
    })
    // The trace never carries the entry's origin path.
    expect(JSON.stringify(written)).not.toContain("settings.json")
  })

  it("reports bridge errors without blocking observational hooks", async () => {
    invoke.mockRejectedValue(new Error("ipc down"))
    const res = await fireAgentHook("Stop", ctx)
    expect(res?.warnings).toEqual(["Stop hook execution failed"])
    expect(res?.block).toBeFalsy()
  })

  it("blocks a managed prompt on IPC failure without repeating the launch check", async () => {
    invoke.mockRejectedValue(new Error("ipc down"))
    const managed = { ...ctx, managedEvents: ["UserPromptSubmit"] }
    await expect(admitExternalAgentPrompt(managed, "go")).rejects.toBeInstanceOf(
      ExternalPromptBlockedError
    )
    expect(invoke).toHaveBeenCalledTimes(1)
  })

  it("passes null defaults when cwd + opts are omitted", async () => {
    invoke.mockResolvedValue({ block: null, warnings: [] })
    await fireAgentHook("Stop", { agentId: "a1", agentKind: "external", sessionId: "s1" })
    expect(invoke).toHaveBeenCalledWith("run_agent_hook", {
      event: "Stop",
      sessionId: "s1",
      cwd: null,
      toolName: null,
      agentKind: "external",
      // agentRef falls back to agentId when the caller does not name one.
      agentRef: "a1",
      payload: null,
    })
  })
})

describe("observeExternalAgentEvent", () => {
  it("fires SessionStart on session_start", async () => {
    await observeExternalAgentEvent(ctx, { type: "session_start", timestamp: new Date() })
    expect(eventsFor("SessionStart")).toHaveLength(1)
  })

  it("dispatches the System-A tool-call hook on tool_use_start", async () => {
    await observeExternalAgentEvent(ctx, {
      type: "tool_use_start",
      toolUseId: "t1",
      toolName: "Bash",
      rawInput: { cmd: "ls" },
      timestamp: new Date(),
    })
    expect(dispatchExternalAgentToolCall).toHaveBeenCalledWith("a1", "s1", "Bash", { cmd: "ls" })
  })

  it("defaults rawInput to {} when tool_use_start omits it", async () => {
    await observeExternalAgentEvent(ctx, {
      type: "tool_use_start",
      toolUseId: "t1",
      toolName: "Bash",
      timestamp: new Date(),
    })
    expect(dispatchExternalAgentToolCall).toHaveBeenCalledWith("a1", "s1", "Bash", {})
  })

  it("falls back to 'unknown' tool name on a tool_result without one", async () => {
    await observeExternalAgentEvent(ctx, {
      type: "tool_result",
      toolUseId: "t1",
      result: "ok",
      timestamp: new Date(),
    })
    const call = invoke.mock.calls.find((c) => c[1]?.event === "PostToolUse")
    expect(call?.[1]?.toolName).toBe("unknown")
  })

  it("ignores unrelated event types", async () => {
    await observeExternalAgentEvent(ctx, {
      type: "permission_response",
      response: { requestId: "r", granted: true },
      timestamp: new Date(),
    } as never)
    expect(invoke).not.toHaveBeenCalled()
    expect(dispatchExternalAgentToolCall).not.toHaveBeenCalled()
  })

  it("fires PostToolUse on a successful tool_result", async () => {
    await observeExternalAgentEvent(ctx, {
      type: "tool_result",
      toolUseId: "t1",
      toolName: "Bash",
      result: "ok",
      timestamp: new Date(),
    })
    expect(eventsFor("PostToolUse")).toHaveLength(1)
    expect(eventsFor("PostToolUseFailure")).toHaveLength(0)
  })

  it("fires PostToolUseFailure on an errored tool_result", async () => {
    await observeExternalAgentEvent(ctx, {
      type: "tool_result",
      toolUseId: "t1",
      toolName: "Bash",
      result: "boom",
      isError: true,
      timestamp: new Date(),
    })
    expect(eventsFor("PostToolUseFailure")).toHaveLength(1)
  })

  const payloadOf = (call: unknown) =>
    (call as [string, { payload: Record<string, unknown> }])[1].payload

  // F07: a turn ends in Stop; only the session's end is SessionEnd. The four
  // scenarios: a two-turn session that goes on, a real close, an interrupted
  // turn and a run error.
  it("ends each turn of a session that goes on with Stop, never SessionEnd", async () => {
    await observeExternalAgentEvent(ctx, { type: "session_start", timestamp: new Date() })
    for (let turn = 0; turn < 2; turn++) {
      await observeExternalAgentEvent(ctx, {
        type: "message_start",
        role: "assistant",
        timestamp: new Date(),
      })
      await observeExternalAgentEvent(ctx, { type: "done", success: true, timestamp: new Date() })
    }
    expect(eventsFor("SessionStart")).toHaveLength(1)
    expect(eventsFor("Stop")).toHaveLength(2)
    expect(payloadOf(eventsFor("Stop")[0])).toEqual({
      stop_hook_active: false,
      event_source: "native",
    })
    expect(eventsFor("SessionEnd")).toHaveLength(0)
  })

  it("fires SessionEnd once when the session really ends, natively or by the Host", async () => {
    await observeExternalAgentEvent(ctx, { type: "session_start", timestamp: new Date() })
    expect(liveExternalAgentHookSessions("a1")).toEqual(["s1"])
    await observeExternalAgentEvent(ctx, {
      type: "session_end",
      reason: "completed",
      timestamp: new Date(),
    })
    // The Host's close after the agent's own end adds nothing.
    await endExternalAgentSession(ctx, "closed", "synthesized")
    expect(eventsFor("SessionEnd")).toHaveLength(1)
    expect(payloadOf(eventsFor("SessionEnd")[0])).toEqual({
      reason: "completed",
      event_source: "native",
    })
    expect(liveExternalAgentHookSessions("a1")).toEqual([])

    // An agent that reports no lifecycle: the Host raises both ends.
    const other = { ...ctx, sessionId: "s2" }
    await startExternalAgentSession(other, "resume", "synthesized")
    await observeExternalAgentEvent(other, { type: "session_start", timestamp: new Date() })
    await endExternalAgentSession(other, "closed", "synthesized")
    expect(eventsFor("SessionStart").map(payloadOf)).toEqual([
      { source: "startup", event_source: "native" },
      { source: "resume", event_source: "synthesized" },
    ])
    expect(payloadOf(eventsFor("SessionEnd")[1])).toEqual({
      reason: "closed",
      event_source: "synthesized",
    })
  })

  it("runs no Stop hooks for a turn the user interrupted", async () => {
    await observeExternalAgentEvent(ctx, {
      type: "done",
      success: false,
      stopReason: "cancelled",
      timestamp: new Date(),
    })
    expect(eventsFor("Stop")).toHaveLength(0)
    expect(eventsFor("StopFailure")).toHaveLength(0)
  })

  it("ends a failed turn with one StopFailure that names the kind of error", async () => {
    await observeExternalAgentEvent(ctx, {
      type: "error",
      error: "429 Too Many Requests",
      timestamp: new Date(),
    })
    // The adapter's closing `done` belongs to the same turn.
    await observeExternalAgentEvent(ctx, { type: "done", success: false, timestamp: new Date() })
    expect(eventsFor("StopFailure")).toHaveLength(1)
    expect(eventsFor("Stop")).toHaveLength(0)
    expect(payloadOf(eventsFor("StopFailure")[0])).toEqual({
      error: "rate_limit",
      error_details: "429 Too Many Requests",
      event_source: "native",
    })
  })

  it("ends a turn that stopped at the output limit with StopFailure", async () => {
    await observeExternalAgentEvent(ctx, {
      type: "done",
      success: false,
      stopReason: "max_tokens",
      timestamp: new Date(),
    })
    expect(payloadOf(eventsFor("StopFailure")[0])).toMatchObject({ error: "max_output_tokens" })
  })

  it("never shows a block or context on an observed event as carried out", async () => {
    invoke.mockResolvedValue({ block: "keep going", additionalContext: null, warnings: [] })
    const emit = jest.fn()
    await observeExternalAgentEvent(
      ctx,
      { type: "done", success: true, timestamp: new Date() },
      emit
    )
    expect(emit.mock.calls[0][0]).toMatchObject({
      event: "Stop",
      outcome: "blocked",
      enforcement: "observed",
    })
  })

  it("emits a hook notice when a PostToolUse fire is consequential", async () => {
    invoke.mockResolvedValue({ block: null, additionalContext: null, warnings: ["slow hook"] })
    const emit = jest.fn()
    await observeExternalAgentEvent(
      ctx,
      {
        type: "tool_result",
        toolUseId: "t1",
        toolName: "Bash",
        result: "ok",
        timestamp: new Date(),
      },
      emit
    )
    expect(emit).toHaveBeenCalledTimes(1)
    const notice = emit.mock.calls[0][0] as ExternalHookFireNotice
    expect(notice).toMatchObject({ event: "PostToolUse", toolName: "Bash", outcome: "warning" })
    expect(notice.warnings).toEqual(["slow hook"])
  })

  it("does not emit for a no-op fire", async () => {
    const emit = jest.fn()
    await observeExternalAgentEvent(
      ctx,
      {
        type: "tool_result",
        toolUseId: "t1",
        toolName: "Bash",
        result: "ok",
        timestamp: new Date(),
      },
      emit
    )
    expect(emit).not.toHaveBeenCalled()
  })
})

describe("noticeFromDecision", () => {
  it("returns null for a missing or no-op decision", () => {
    expect(noticeFromDecision("PreToolUse", "Bash", null)).toBeNull()
    expect(
      noticeFromDecision("PreToolUse", "Bash", {
        block: null,
        additionalContext: null,
        warnings: [],
      })
    ).toBeNull()
    expect(
      noticeFromDecision("PreToolUse", "Bash", {
        block: "   ",
        additionalContext: "",
        warnings: [],
      })
    ).toBeNull()
  })

  it("derives outcome by precedence block > context > warning", () => {
    expect(
      noticeFromDecision("PreToolUse", "Bash", {
        block: "no",
        additionalContext: "ctx",
        warnings: ["w"],
      })
    ).toMatchObject({ outcome: "blocked", block: "no" })
    expect(
      noticeFromDecision("PostToolUse", "Bash", {
        block: null,
        additionalContext: "ctx",
        warnings: ["w"],
      })
    ).toMatchObject({ outcome: "context", additionalContext: "ctx" })
    expect(
      noticeFromDecision("Stop", undefined, {
        block: null,
        additionalContext: null,
        warnings: ["w"],
      })
    ).toMatchObject({ outcome: "warning", warnings: ["w"] })
  })
})

describe("gateExternalAgentPermission", () => {
  function permEvent(): ExternalAgentPermissionRequestEvent {
    return {
      type: "permission_request",
      timestamp: new Date(),
      request: {
        id: "req1",
        requestId: "req1",
        toolInfo: { id: "tool", name: "Bash" },
        rawInput: { cmd: "rm -rf /" },
        reason: "destructive",
      },
    }
  }

  it("fires permission hooks and allows the request when not blocked", async () => {
    invoke.mockResolvedValue({ block: null, warnings: [] })
    const deny = jest.fn().mockResolvedValue(undefined)
    const result = await gateExternalAgentPermission(ctx, permEvent(), deny)
    expect(result).toBe("allowed")
    expect(deny).not.toHaveBeenCalled()
    expect(dispatchExternalAgentPermissionRequest).toHaveBeenCalledWith(
      "a1",
      "s1",
      "Bash",
      "destructive"
    )
    expect(eventsFor("PreToolUse")).toHaveLength(1)
    expect(eventsFor("PermissionRequest")).toHaveLength(1)
  })

  it("attaches tool_provenance to every tool-scoped payload", async () => {
    // PreToolUse passes, PermissionRequest blocks: every tool-scoped event fires once.
    invoke.mockImplementation(async (_cmd: string, args: { event: string }) =>
      args.event === "PermissionRequest"
        ? { block: "stop", warnings: [] }
        : { block: null, warnings: [] }
    )
    const deny = jest.fn().mockResolvedValue(undefined)
    await gateExternalAgentPermission(ctx, permEvent(), deny)
    const expectedProvenance = { kind: "agent", source: "a1" }
    for (const name of ["PermissionRequest", "PreToolUse", "PermissionDenied"]) {
      const calls = eventsFor(name)
      expect(calls).toHaveLength(1)
      expect((calls[0] as [string, { payload: Record<string, unknown> }])[1].payload).toMatchObject(
        { tool_name: "Bash", tool_provenance: expectedProvenance }
      )
    }
    invoke.mockReset()
    invoke.mockResolvedValue({ block: "stop", warnings: [] })
    // MCP-namespaced tools still resolve to their server on the external
    // surface — the agent's own mcp config isn't ours, so `declared_by` stays
    // absent.
    invoke.mockClear()
    const mcp = permEvent()
    mcp.request.toolInfo = { id: "tool", name: "mcp__github__create_issue" }
    await gateExternalAgentPermission(ctx, mcp, deny)
    const pre = eventsFor("PreToolUse")[0] as [string, { payload: Record<string, unknown> }]
    expect(pre[1].payload).toMatchObject({
      tool_provenance: { kind: "mcp", source: "github" },
    })
  })

  it("denies the request when PreToolUse blocks", async () => {
    invoke.mockResolvedValue({ block: "policy violation", warnings: [] })
    const deny = jest.fn().mockResolvedValue(undefined)
    const cancel = jest.fn().mockResolvedValue(undefined)
    const result = await gateExternalAgentPermission(ctx, permEvent(), deny, undefined, cancel)
    expect(result).toBe("denied")
    expect(deny).toHaveBeenCalledWith("req1", "policy violation")
    expect(cancel).not.toHaveBeenCalled()
    expect(eventsFor("PermissionDenied")).toHaveLength(1)
  })

  it("stops the turn and reports the failure when the deny cannot be delivered", async () => {
    invoke.mockResolvedValue({ block: "policy", warnings: [] })
    const deny = jest.fn().mockRejectedValue(new Error("adapter gone"))
    const cancel = jest.fn().mockResolvedValue(undefined)
    const emit = jest.fn()
    const result = await gateExternalAgentPermission(ctx, permEvent(), deny, emit, cancel)
    expect(result).toBe("deny_failed")
    // Nothing may approve the waiting request, so the turn is stopped.
    expect(cancel).toHaveBeenCalledTimes(1)
    // The deny never took effect: no PermissionDenied fire claims it did.
    expect(eventsFor("PermissionDenied")).toHaveLength(0)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit.mock.calls[0][0]).toMatchObject({
      event: "PreToolUse",
      outcome: "blocked",
      block: "policy",
      enforcement: "failed",
      warnings: ["deny not delivered: adapter gone"],
    })
  })

  it("says so when neither the deny nor stopping the turn worked", async () => {
    invoke.mockResolvedValue({ block: "policy", warnings: [] })
    const deny = jest.fn().mockRejectedValue(new Error("adapter gone"))
    const cancel = jest.fn().mockRejectedValue(new Error("process unreachable"))
    const emit = jest.fn()
    const result = await gateExternalAgentPermission(ctx, permEvent(), deny, emit, cancel)
    expect(result).toBe("deny_failed")
    expect(emit.mock.calls[0][0]).toMatchObject({
      enforcement: "failed",
      warnings: [
        "deny not delivered: adapter gone",
        "turn could not be stopped: process unreachable",
      ],
    })
  })

  it("denies on a whitespace-only block reason too", async () => {
    invoke.mockResolvedValue({ block: "  ", warnings: [] })
    const deny = jest.fn().mockResolvedValue(undefined)
    const emit = jest.fn()
    expect(await gateExternalAgentPermission(ctx, permEvent(), deny, emit)).toBe("denied")
    expect(deny).toHaveBeenCalledWith("req1", "  ")
    expect(emit.mock.calls[0][0]).toMatchObject({ outcome: "blocked", enforcement: "applied" })
  })

  it("falls back to request.id, 'unknown' tool, and {} input on a sparse request", async () => {
    invoke.mockResolvedValue({ block: "no", warnings: [] })
    const deny = jest.fn().mockResolvedValue(undefined)
    const sparse = {
      type: "permission_request",
      timestamp: new Date(),
      request: { id: "onlyId", toolInfo: {} },
    } as never
    await gateExternalAgentPermission(ctx, sparse, deny)
    expect(deny).toHaveBeenCalledWith("onlyId", "no")
    expect(dispatchExternalAgentPermissionRequest).toHaveBeenCalledWith(
      "a1",
      "s1",
      "unknown",
      undefined
    )
  })

  it("emits a blocked hook notice once the deny reached the agent", async () => {
    invoke.mockResolvedValue({ block: "policy violation", additionalContext: null, warnings: [] })
    let delivered = false
    const deny = jest.fn(async () => {
      delivered = true
    })
    const emit = jest.fn((_notice: ExternalHookFireNotice) => expect(delivered).toBe(true))
    await gateExternalAgentPermission(ctx, permEvent(), deny, emit)
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit.mock.calls[0]![0]).toMatchObject({
      event: "PreToolUse",
      toolName: "Bash",
      outcome: "blocked",
      block: "policy violation",
      enforcement: "applied",
    })
  })

  it("emits a context notice for a non-blocking consequential PreToolUse", async () => {
    invoke.mockImplementation(async (_cmd: string, args: { event: string }) =>
      args.event === "PreToolUse"
        ? { block: null, additionalContext: "extra ctx", warnings: [] }
        : { block: null, warnings: [] }
    )
    const deny = jest.fn().mockResolvedValue(undefined)
    const emit = jest.fn()
    const result = await gateExternalAgentPermission(ctx, permEvent(), deny, emit)
    expect(result).toBe("allowed")
    expect(emit).toHaveBeenCalledTimes(1)
    expect(emit.mock.calls[0][0]).toMatchObject({
      outcome: "context",
      additionalContext: "extra ctx",
    })
  })

  it("runs PermissionRequest only after PreToolUse passed, and its block denies", async () => {
    invoke.mockImplementation(async (_cmd: string, args: { event: string }) =>
      args.event === "PermissionRequest"
        ? { block: "ask the owner first", warnings: [] }
        : { block: null, warnings: [] }
    )
    const deny = jest.fn().mockResolvedValue(undefined)
    const emit = jest.fn()
    expect(await gateExternalAgentPermission(ctx, permEvent(), deny, emit)).toBe("denied")
    expect(deny).toHaveBeenCalledWith("req1", "ask the owner first")
    expect(emit.mock.calls[0][0]).toMatchObject({
      event: "PermissionRequest",
      outcome: "blocked",
      enforcement: "applied",
    })
    const order = invoke.mock.calls.map((call) => (call[1] as { event: string }).event)
    expect(order.indexOf("PreToolUse")).toBeLessThan(order.indexOf("PermissionRequest"))

    invoke.mockReset()
    invoke.mockResolvedValue({ block: "no", warnings: [] })
    expect(await gateExternalAgentPermission(ctx, permEvent(), deny)).toBe("denied")
    expect(eventsFor("PermissionRequest")).toHaveLength(0)
  })

  it("lets only PreToolUse decide a hook-check ask, which no one else hears of (D24)", async () => {
    invoke.mockResolvedValue({ block: null, warnings: [] })
    const deny = jest.fn().mockResolvedValue(undefined)
    const event = permEvent()
    event.request.hookCheck = true
    expect(await gateExternalAgentPermission(ctx, event, deny)).toBe("allowed")
    expect(eventsFor("PreToolUse")).toHaveLength(1)
    expect(eventsFor("PermissionRequest")).toHaveLength(0)
    expect(dispatchExternalAgentPermissionRequest).not.toHaveBeenCalled()
  })

  it("does not emit for a no-op PreToolUse fire", async () => {
    const deny = jest.fn().mockResolvedValue(undefined)
    const emit = jest.fn()
    await gateExternalAgentPermission(ctx, permEvent(), deny, emit)
    expect(emit).not.toHaveBeenCalled()
  })
})

describe("installed external-agent host (ADR-0217)", () => {
  async function withHost(
    hooks: InstalledExternalAgentHookPlane,
    run: () => Promise<void>
  ): Promise<void> {
    const uninstall = installExternalAgentHost({
      kind: "test",
      process: {} as never,
      terminals: {} as never,
      hooks,
    })
    try {
      await run()
    } finally {
      uninstall()
    }
  }

  const permission = {
    type: "permission_request",
    timestamp: new Date(),
    request: {
      id: "p1",
      requestId: "p1",
      toolInfo: { id: "bash", name: "bash" },
      options: [],
      rawInput: { command: "rm -rf /" },
    },
  } as unknown as ExternalAgentPermissionRequestEvent

  it("runs settings hooks through the host's plane instead of run_agent_hook", async () => {
    const run = jest.fn(async () => ({ block: "no", warnings: [] }))
    await withHost({ run, managedEvents: async () => [], pluginHooks: null }, async () => {
      const deny = jest.fn(async () => undefined)
      await expect(gateExternalAgentPermission(ctx, permission, deny)).resolves.toBe("denied")
      expect(run).toHaveBeenCalledWith(
        "PreToolUse",
        ctx,
        expect.objectContaining({ toolName: "bash" })
      )
      expect(deny).toHaveBeenCalledWith("p1", "no")
      expect(invoke).not.toHaveBeenCalled()
      // No plugin event hooks on this host: the app's registry is not consulted.
      expect(dispatchExternalAgentPermissionRequest).not.toHaveBeenCalled()
    })
  })

  it("dispatches plugin event hooks to the host's own registry", async () => {
    const pluginHooks = {
      dispatchExternalAgentToolCall: jest.fn(),
      dispatchExternalAgentPermissionRequest: jest.fn(),
    }
    await withHost(
      { run: async () => null, managedEvents: async () => [], pluginHooks },
      async () => {
        await observeExternalAgentEvent(ctx, {
          type: "tool_use_start",
          toolUseId: "u1",
          toolName: "bash",
          rawInput: { command: "ls" },
          timestamp: new Date(),
        } as never)
        expect(pluginHooks.dispatchExternalAgentToolCall).toHaveBeenCalledWith("a1", "s1", "bash", {
          command: "ls",
        })
        expect(dispatchExternalAgentToolCall).not.toHaveBeenCalled()
      }
    )
  })

  it("asks the host's plane which managed events apply", async () => {
    const managedEvents = jest.fn(async () => ["PreToolUse"])
    await withHost({ run: async () => null, managedEvents, pluginHooks: null }, async () => {
      await expect(managedHookEvents(ctx)).resolves.toEqual(["PreToolUse"])
      expect(managedEvents).toHaveBeenCalledWith(ctx)
      expect(invoke).not.toHaveBeenCalled()
    })
  })

  it.each(["PreToolUse", "PermissionRequest"])("denies a failed managed %s", async (event) => {
    const run = jest.fn(async (name: string) => {
      if (event === name) throw new Error("hook runtime down")
      return null
    })
    await withHost({ run, managedEvents: async () => [event], pluginHooks: null }, async () => {
      const deny = jest.fn(async () => undefined)
      const emit = jest.fn()
      await expect(gateExternalAgentPermission(ctx, permission, deny, emit)).resolves.toBe("denied")
      expect(deny).toHaveBeenCalledTimes(1)
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ event, enforcement: "applied" }))
    })
  })

  it("reports an ordinary hook failure and leaves native approval available", async () => {
    await withHost(
      {
        run: async () => {
          throw new Error("hook runtime down")
        },
        managedEvents: async () => [],
        pluginHooks: null,
      },
      async () => {
        const emit = jest.fn()
        const deny = jest.fn()
        await expect(gateExternalAgentPermission(ctx, permission, deny, emit)).resolves.toBe(
          "allowed"
        )
        expect(deny).not.toHaveBeenCalled()
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({
            outcome: "warning",
            warnings: ["PreToolUse hook execution failed"],
          })
        )
      }
    )
  })
})

it("R2: a marked external producer skips opaque settings hooks without blocking Stop", async () => {
  jest.mocked(personalEgressFenced).mockResolvedValueOnce(true)
  await expect(
    fireAgentHook("Stop", { ...ctx, credentialContext: { executionRunId: "private-external" } })
  ).resolves.toBeNull()
  expect(personalEgressFenced).toHaveBeenCalledWith({ executionRunId: "private-external" })
  expect(invoke).not.toHaveBeenCalled()
})

it("R2: external tool content forwards the producer context through the installed hook contract", async () => {
  const execution = { executionRunId: "external-tool-source" }
  await observeExternalAgentEvent({ ...ctx, credentialContext: execution }, {
    type: "tool_use_start",
    toolName: "Read",
    rawInput: { path: "private.txt" },
  } as never)
  expect(dispatchExternalAgentToolCall).toHaveBeenCalledWith(
    "a1",
    "s1",
    "Read",
    { path: "private.txt" },
    execution
  )
})

describe("admitExternalAgentPrompt", () => {
  it("sends the prompt unchanged when no hook decides", async () => {
    await expect(admitExternalAgentPrompt(ctx, "fix it")).resolves.toBe("fix it")
    expect(invoke).toHaveBeenCalledWith(
      "run_agent_hook",
      expect.objectContaining({ event: "UserPromptSubmit", payload: { prompt: "fix it" } })
    )
  })

  it("appends a hook's context to the prompt the agent receives", async () => {
    invoke.mockResolvedValue({ block: null, additionalContext: "on-call: ana", warnings: [] })
    const emit = jest.fn()
    await expect(admitExternalAgentPrompt(ctx, "who is on call?", emit)).resolves.toBe(
      "who is on call?\n\non-call: ana"
    )
    expect(emit.mock.calls[0][0]).toMatchObject({ event: "UserPromptSubmit", outcome: "context" })
  })

  it("refuses a blocked prompt before the agent sees it", async () => {
    invoke.mockResolvedValue({ block: "not on fridays", warnings: [] })
    const emit = jest.fn()
    const admitted = admitExternalAgentPrompt(ctx, "deploy prod", emit)
    await expect(admitted).rejects.toBeInstanceOf(ExternalPromptBlockedError)
    await expect(admitExternalAgentPrompt(ctx, "deploy prod")).rejects.toMatchObject({
      code: "hook_blocked",
      reason: "not on fridays",
    })
    expect(emit.mock.calls[0][0]).toMatchObject({ outcome: "blocked", block: "not on fridays" })
  })
})

describe("managedHookEvents", () => {
  it("asks the desktop's hook runtime for the agent's managed events", async () => {
    invoke.mockResolvedValue(["PreToolUse", "UserPromptSubmit"])
    await expect(managedHookEvents({ ...ctx, agentRef: "codex" })).resolves.toEqual([
      "PreToolUse",
      "UserPromptSubmit",
    ])
    expect(invoke).toHaveBeenCalledWith("managed_hook_events", {
      cwd: "/repo",
      agentKind: "external",
      agentRef: "codex",
    })
  })

  it("is null where no hook runtime exists", async () => {
    isTauri.mockReturnValue(false)
    await expect(managedHookEvents(ctx)).resolves.toBeNull()
  })
})

describe("stopFailureKind", () => {
  it.each([
    ["rate_limited", "", "rate_limit"],
    [undefined, "HTTP 401 Unauthorized", "authentication_failed"],
    [undefined, "insufficient credit balance", "billing_error"],
    [undefined, "max output tokens reached", "max_output_tokens"],
    [undefined, "400 Bad Request", "invalid_request"],
    [undefined, "upstream 503 overloaded", "server_error"],
    [undefined, "the agent crashed", "unknown"],
  ])("%s / %s reads as %s", (code, message, kind) => {
    expect(stopFailureKind(code, message)).toBe(kind)
  })
})

describe("nativeClaudeSettingsMode & nativeClaudeSettings forwarding", () => {
  it("resolves shared vs isolated native Claude settings mode only for nativeManagedSettings agents", () => {
    expect(nativeClaudeSettingsMode({ nativeManagedSettings: false })).toBeUndefined()
    expect(nativeClaudeSettingsMode({ nativeManagedSettings: true, stateIsolated: false })).toBe(
      "shared"
    )
    expect(nativeClaudeSettingsMode({ nativeManagedSettings: true, stateIsolated: true })).toBe(
      "isolated"
    )
  })

  it("forwards nativeClaudeSettings to run_agent_hook when configured on context", async () => {
    invoke.mockResolvedValue({ block: null, additionalContext: null, warnings: [] })
    await fireAgentHook("PreToolUse", {
      ...ctx,
      nativeClaudeSettings: "shared",
    })
    expect(invoke).toHaveBeenCalledWith(
      "run_agent_hook",
      expect.objectContaining({
        event: "PreToolUse",
        nativeClaudeSettings: "shared",
      })
    )
  })
})

it("keeps the Node hook command runner out of the renderer import graph", () => {
  expect(require.cache[require.resolve("@cognia/hooks-kernel/command")]).toBeUndefined()
})
