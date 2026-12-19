/**
 * @jest-environment node
 */
import {
  type CapturePermissionDecision,
  type RunAndCaptureResult,
  RunAndCaptureError,
} from "@/lib/ai/agent/execution/capture-types"
import type {
  AgentEventEnvelope,
  CanonicalAgentEvent,
} from "@cognia/agent-config-types/agent-execution"

import { createGateController, runTurn, type TurnSession } from "./turn-engine"
import type { TuiAction } from "../state/types"
import { createInitialState } from "../state/initial"
import { tuiReducer } from "../state/reducer"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import { CliDbSnapshotError } from "../../db/bootstrap"
import { resetRenderDiagnostics, snapshotRenderDiagnostics } from "../runtime/render-diagnostics"
import { __clearLiveSubagentsForTesting, listLiveSubagents } from "../../agent/subagent-live-output"
import { WorkerWorkspaceError } from "../../worker/workspace-client"

const okResult = (overrides?: Partial<RunAndCaptureResult>): RunAndCaptureResult => ({
  text: "done",
  messageId: "m",
  a2uiSurfaces: {},
  a2uiSurfaceOrder: [],
  ...overrides,
})

it("does not send when the capture authority refuses a fenced root", async () => {
  const actions: TuiAction[] = []
  const send = jest.fn(async () => okResult())
  const stop = jest.fn(async () => undefined)
  const outcome = await runTurn({
    session: { send },
    prompt: "write",
    dispatch: (action) => actions.push(action),
    gate: async () => ({ decision: "deny" }),
    openWorkspaceCapture: async () => {
      throw new WorkerWorkspaceError(
        "capture_refused",
        "local workspace observation is already active"
      )
    },
    stopWorkspaceCaptureExecutor: stop,
  })
  expect(outcome).toEqual({ ok: false, recoverable: true })
  expect(send).not.toHaveBeenCalled()
  expect(stop).not.toHaveBeenCalled()
  expect(actions).toContainEqual(
    expect.objectContaining({
      type: "TURN_ERROR",
      message: "local workspace observation is already active",
    })
  )
  expect(actions.some((action) => action.type === "TURN_COMMIT")).toBe(false)
})

describe("createGateController", () => {
  it("cancels only one child's approval and ignores its late signal after resolution", async () => {
    const opened: string[] = []
    const gate = createGateController((req) => opened.push(req.toolName))
    const first = new AbortController(),
      second = new AbortController()
    const a = gate.responder({ toolName: "child-a" } as never, first.signal)
    const b = gate.responder({ toolName: "child-b" } as never, second.signal)
    first.abort()
    await expect(a).resolves.toMatchObject({ decision: "deny" })
    expect(gate.peek()?.toolName).toBe("child-b")
    expect(opened).toEqual(["child-a", "child-b"])
    gate.resolve({ decision: "allow" })
    await expect(b).resolves.toEqual({ decision: "allow" })
    const sibling = gate.responder({ toolName: "sibling" } as never)
    second.abort()
    expect(gate.peek()?.toolName).toBe("sibling")
    gate.resolve({ decision: "allow" })
    await expect(sibling).resolves.toEqual({ decision: "allow" })
  })

  it("does not enqueue a cancelled pre-check after it resolves", async () => {
    let finish!: (value: undefined) => void
    const opened = jest.fn()
    const gate = createGateController(opened, () => new Promise((resolve) => (finish = resolve)))
    const controller = new AbortController()
    const pending = gate.responder({ toolName: "child" } as never, controller.signal)
    controller.abort()
    await expect(pending).resolves.toMatchObject({ decision: "deny" })
    finish(undefined)
    await Promise.resolve()
    expect(opened).not.toHaveBeenCalled()
    expect(gate.isPending()).toBe(false)
  })
  it("settles pending pre-checks on cancel and ignores their late approval", async () => {
    let finishCheck!: (value: undefined) => void
    const requests = jest.fn()
    const gate = createGateController(
      requests,
      () =>
        new Promise((resolve) => {
          finishCheck = resolve
        })
    )
    const result = gate.responder({
      type: "permission_request",
      sessionId: "s",
      requestId: "late",
      toolUseID: "late-tool",
      toolName: "Bash",
      input: { command: "pwd" },
    })
    expect(gate.denyAll("cancelled")).toBe(1)
    await expect(result).resolves.toMatchObject({ decision: "deny", message: "cancelled" })
    finishCheck(undefined)
    await Promise.resolve()
    expect(requests).not.toHaveBeenCalled()
    expect(gate.isPending()).toBe(false)
  })
  it("resolves the responder promise when the UI supplies a decision", async () => {
    const requests: string[] = []
    const gate = createGateController((req) => requests.push(req.toolName))
    const decisionP = gate.responder({ toolName: "bash" } as never)
    expect(requests).toEqual(["bash"])
    expect(gate.isPending()).toBe(true)
    const decision: CapturePermissionDecision = { decision: "allow_always" }
    gate.resolve(decision)
    await expect(decisionP).resolves.toEqual(decision)
    expect(gate.isPending()).toBe(false)
  })

  it("resolve is a no-op when nothing is pending", () => {
    const gate = createGateController(() => {})
    expect(() => gate.resolve({ decision: "deny" })).not.toThrow()
  })

  it("peek returns the head request (for attributing a denial), undefined when empty", () => {
    const gate = createGateController(() => {})
    expect(gate.peek()).toBeUndefined()
    void gate.responder({ toolName: "bash" } as never)
    void gate.responder({ toolName: "edit" } as never)
    expect(gate.peek()?.toolName).toBe("bash") // FIFO head
    gate.resolve({ decision: "deny" })
    expect(gate.peek()?.toolName).toBe("edit") // head advances
    gate.resolve({ decision: "allow" })
    expect(gate.peek()).toBeUndefined()
  })

  it("queues concurrent requests in order", async () => {
    const gate = createGateController(() => {})
    const a = gate.responder({ toolName: "a" } as never)
    const b = gate.responder({ toolName: "b" } as never)
    gate.resolve({ decision: "allow" })
    gate.resolve({ decision: "deny" })
    await expect(a).resolves.toEqual({ decision: "allow" })
    await expect(b).resolves.toEqual({ decision: "deny" })
  })

  it("surfaces parallel requests one overlay at a time (head only, then re-pumps)", async () => {
    // Regression: a single assistant message can emit several tool_use blocks in
    // parallel, so the responder is invoked concurrently for all of them. The
    // overlay must show ONE request at a time — firing onRequest for every
    // arrival overwrote the overlay down to the last ask, and the UI resolved a
    // single decision then closed, stranding the other resolvers (their
    // canUseTool promises never settled → the turn hung forever).
    const opened: string[] = []
    const gate = createGateController((req) => opened.push(req.toolName))
    const a = gate.responder({ toolName: "dir_a" } as never)
    const b = gate.responder({ toolName: "dir_b" } as never)
    const c = gate.responder({ toolName: "dir_c" } as never)
    // Only the head opened an overlay; the other two wait their turn.
    expect(opened).toEqual(["dir_a"])
    expect(gate.isPending()).toBe(true)

    gate.resolve({ decision: "allow" }) // dir_a → re-pumps dir_b
    expect(opened).toEqual(["dir_a", "dir_b"])
    gate.resolve({ decision: "allow" }) // dir_b → re-pumps dir_c
    expect(opened).toEqual(["dir_a", "dir_b", "dir_c"])
    gate.resolve({ decision: "allow" }) // dir_c → queue drained, no re-pump
    expect(opened).toEqual(["dir_a", "dir_b", "dir_c"])
    expect(gate.isPending()).toBe(false)

    // Every parallel ask was answered — none stranded.
    await expect(a).resolves.toEqual({ decision: "allow" })
    await expect(b).resolves.toEqual({ decision: "allow" })
    await expect(c).resolves.toEqual({ decision: "allow" })
  })

  it("reset clears pending resolvers so the next request doesn't pop a stale one", async () => {
    const gate = createGateController(() => {})
    // Simulate a timed-out turn: a permission was requested but never resolved.
    const _orphaned = gate.responder({ toolName: "stale" } as never)
    expect(gate.isPending()).toBe(true)
    // The session hook resets the gate after the error.
    gate.reset()
    expect(gate.isPending()).toBe(false)
    // The orphaned promise is never resolved (it will be gc'd).
    // A new turn starts and a fresh permission arrives — it must be the
    // FIRST queued resolver, not the stale one.
    const fresh = gate.responder({ toolName: "fresh" } as never)
    gate.resolve({ decision: "allow" })
    await expect(fresh).resolves.toEqual({ decision: "allow" })
  })
})

describe("createGateController auto-approve", () => {
  it("queues a human checkpoint for the overlay even when every tool is auto-approved", async () => {
    const opened = jest.fn()
    const autoApprove = jest.fn(() => true)
    const gate = createGateController(opened, undefined, autoApprove)
    const request = { toolName: "bash", requiresHumanApproval: true } as never
    const decision = gate.responder(request)
    expect(opened).toHaveBeenCalledWith(request)
    expect(autoApprove).not.toHaveBeenCalled()
    expect(gate.isPending()).toBe(true)
    gate.resolve({ decision: "allow" })
    await expect(decision).resolves.toEqual({ decision: "allow" })
  })
  it("auto-resolves allow without showing the overlay when autoApprove returns true", async () => {
    const requests: string[] = []
    const gate = createGateController(
      (req) => requests.push(req.toolName),
      undefined,
      (req) => req.toolName === "mcp__cognia-tools__bash"
    )
    const decision = await gate.responder({
      toolName: "mcp__cognia-tools__bash",
      input: {},
    } as never)
    expect(decision).toEqual({ decision: "allow" })
    // The overlay never opened and nothing is left pending.
    expect(requests).toEqual([])
    expect(gate.isPending()).toBe(false)
  })

  it("falls through to the overlay when autoApprove returns false", async () => {
    const requests: string[] = []
    const gate = createGateController(
      (req) => requests.push(req.toolName),
      undefined,
      () => false
    )
    const p = gate.responder({ toolName: "Edit", input: {} } as never)
    expect(requests).toEqual(["Edit"])
    expect(gate.isPending()).toBe(true)
    gate.resolve({ decision: "allow" })
    await expect(p).resolves.toEqual({ decision: "allow" })
  })

  it("a PreToolUse deny still wins over an auto-approve", async () => {
    const requests: string[] = []
    const gate = createGateController(
      (req) => requests.push(req.toolName),
      async () => ({ deny: true, reason: "blocked by hook" }),
      () => true
    )
    const decision = await gate.responder({ toolName: "bash", input: {} } as never)
    expect(decision).toEqual({ decision: "deny", message: "blocked by hook" })
    expect(requests).toEqual([])
    expect(gate.isPending()).toBe(false)
  })

  it("auto-approves after the pre-check allows (pre-check precedes auto-approve)", async () => {
    const requests: string[] = []
    const gate = createGateController(
      (req) => requests.push(req.toolName),
      async () => ({ deny: false }),
      () => true
    )
    const decision = await gate.responder({ toolName: "bash", input: {} } as never)
    expect(decision).toEqual({ decision: "allow" })
    expect(requests).toEqual([])
  })
})

describe("runTurn", () => {
  it("acquires the workspace baseline before sending and publishes its settled receipt", async () => {
    const order: string[] = []
    const receipt = {
      available: true as const,
      taskId: "cli:s",
      runId: "r",
      workspaceRoot: "/work",
    }
    const finish = jest.fn(async (state: string, stopped?: boolean) => {
      order.push(`finish:${state}:${stopped}`)
      return receipt
    })
    let acquired!: () => void
    const pending = runTurn({
      session: {
        send: async () => {
          order.push("send")
          return okResult()
        },
      },
      prompt: "edit",
      dispatch: () => {},
      gate: async () => ({ decision: "allow" }),
      openWorkspaceCapture: async () => {
        order.push("begin")
        await new Promise<void>((resolve) => {
          acquired = resolve
        })
        order.push("acquired")
        return { finish }
      },
      onWorkspaceCapture: (value) => {
        expect(value).toEqual(receipt)
        order.push("receipt")
      },
    })
    expect(order).toEqual(["begin"])
    acquired()
    await expect(pending).resolves.toMatchObject({ ok: true })
    expect(order).toEqual(["begin", "acquired", "send", "finish:ready:true", "receipt"])
    expect(finish).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])(
    "stops the failed executor before settling capture (cancel=%s)",
    async (cancel) => {
      const order: string[] = []
      const controller = new AbortController()
      const finish = jest.fn(async (state: string, stopped?: boolean) => {
        order.push(`finish:${state}:${stopped}`)
        return { available: true as const, taskId: "cli:s", runId: "r", workspaceRoot: "/work" }
      })
      const out = await runTurn({
        session: {
          send: async () => {
            order.push("send")
            if (cancel) controller.abort()
            throw new RunAndCaptureError("provider stopped", "session_error")
          },
        },
        prompt: "edit",
        dispatch: () => {},
        gate: async () => ({ decision: "allow" }),
        signal: controller.signal,
        openWorkspaceCapture: async () => ({ finish }),
        stopWorkspaceCaptureExecutor: async () => {
          order.push("closed")
        },
      })
      expect(out).toEqual({ ok: false, recoverable: false })
      expect(order).toEqual(["send", "closed", `finish:${cancel ? "cancelled" : "failed"}:true`])
      expect(finish).toHaveBeenCalledTimes(1)
    }
  )

  it("marks capture unavailable when executor teardown fails without masking the provider error", async () => {
    const reported = jest.fn()
    const finish = jest.fn(async (_state: string, _stopped?: boolean) => ({
      available: false as const,
      reason: "capture-failed" as const,
    }))
    const actions: TuiAction[] = []
    const out = await runTurn({
      session: {
        send: async () => {
          throw new RunAndCaptureError("original provider fault", "session_error")
        },
      },
      prompt: "edit",
      dispatch: (action) => actions.push(action),
      gate: async () => ({ decision: "allow" }),
      openWorkspaceCapture: async () => ({ finish }),
      stopWorkspaceCaptureExecutor: async () => {
        throw new Error("close failed")
      },
      onWorkspaceCapture: reported,
    })
    expect(finish).toHaveBeenCalledWith("failed", false)
    expect(reported).toHaveBeenCalledWith({ available: false, reason: "capture-failed" })
    expect(actions).toContainEqual(
      expect.objectContaining({ type: "TURN_ERROR", message: "original provider fault" })
    )
    expect(out).toEqual({ ok: false, recoverable: false })
  })

  it("does not start the provider if cancelled while capture acquisition is pending", async () => {
    const controller = new AbortController()
    const send = jest.fn(async () => okResult())
    const close = jest.fn(async () => {})
    const finish = jest.fn(async () => ({
      available: true as const,
      taskId: "cli:s",
      runId: "r",
      workspaceRoot: "/work",
    }))
    await runTurn({
      session: { send },
      prompt: "edit",
      dispatch: () => {},
      gate: async () => ({ decision: "allow" }),
      signal: controller.signal,
      openWorkspaceCapture: async () => {
        controller.abort()
        return { finish }
      },
      stopWorkspaceCaptureExecutor: close,
    })
    expect(send).not.toHaveBeenCalled()
    expect(close).not.toHaveBeenCalled()
    expect(finish).toHaveBeenCalledWith("cancelled", true)
  })

  it("keeps the provider result when capture acquisition or settlement fails", async () => {
    for (const acquisitionFails of [false, true]) {
      const reported = jest.fn()
      const out = await runTurn({
        session: { send: async () => okResult() },
        prompt: "edit",
        dispatch: () => {},
        gate: async () => ({ decision: "allow" }),
        openWorkspaceCapture: async () => {
          if (acquisitionFails) throw new Error("capture unavailable")
          return {
            finish: async () => {
              throw new Error("settle unavailable")
            },
          }
        },
        onWorkspaceCapture: reported,
      })
      expect(out).toMatchObject({ ok: true, result: { text: "done" } })
      expect(reported).toHaveBeenCalledWith({ available: false, reason: "capture-failed" })
      expect(reported).toHaveBeenCalledTimes(1)
    }
  })

  it("ignores buffered quota pushes after the turn is cancelled", async () => {
    const controller = new AbortController()
    const actions: TuiAction[] = []
    const session: TurnSession = {
      async send(_prompt, opts) {
        controller.abort()
        opts.onEnvelope?.({
          schemaVersion: 1,
          sequence: 1,
          sessionId: "s",
          runId: "r",
          turnId: "t",
          attemptId: "a",
          hostRef: "cli",
          runtime: "claude-agent-sdk",
          timestamp: new Date(0).toISOString(),
          eventId: "old-quota",
          event: { kind: "rate-limit", status: "rejected" },
        })
        return okResult()
      },
    }
    await runTurn({
      session,
      prompt: "hello",
      dispatch: (a) => actions.push(a),
      gate: async () => ({ decision: "deny" }),
      signal: controller.signal,
    })
    expect(actions.some((a) => a.type === "SET_AGENT_RATE_LIMIT")).toBe(false)
  })
  it("routes canonical envelopes to the reducer, hooks, tool tracking, and diagnostics", async () => {
    resetRenderDiagnostics()
    const actions: TuiAction[] = []
    const captures: string[] = []
    const toolCalls: Array<[string, unknown]> = []
    const session: TurnSession = {
      async send(_prompt, opts) {
        const base = {
          schemaVersion: 1 as const,
          sequence: 0,
          sessionId: "s",
          runId: "r",
          turnId: "t",
          attemptId: "a",
          hostRef: "cli",
          runtime: "claude-agent-sdk",
          timestamp: new Date(0).toISOString(),
        }
        opts.onEnvelope?.({
          ...base,
          eventId: "e1",
          event: { kind: "tool-call", toolName: "Read", input: { path: "a.ts" } },
        })
        opts.onEnvelope?.({
          ...base,
          sequence: 1,
          eventId: "e2",
          event: {
            kind: "content-part",
            partId: "bad",
            operation: "upsert",
            part: { type: "file", name: "secret", uri: "data:text/plain,not-allowed" },
          },
        })
        return okResult()
      },
    }

    await runTurn({
      session,
      prompt: "go",
      dispatch: (action) => actions.push(action),
      gate: async () => ({ decision: "allow" }),
      hooks: { onCapture: (event) => captures.push(event.type), onStop: () => {} },
      onToolCall: (name, input) => toolCalls.push([name, input]),
    })

    expect(actions).toContainEqual(
      expect.objectContaining({ type: "TOOL_CALL", toolName: "Read", input: { path: "a.ts" } })
    )
    expect(actions).toContainEqual(
      expect.objectContaining({ type: "CANONICAL_EVENT_NOTICE", title: "Rejected content part" })
    )
    expect(captures).toContain("tool-call")
    expect(toolCalls).toEqual([["Read", { path: "a.ts" }]])
    expect(snapshotRenderDiagnostics({}).unknownParts).toBe(1)
  })

  it("commits canonical multi-round prose between its tool call and result cells", async () => {
    let state = createInitialState({ ...DEFAULT_RESOLVED_CONFIG, cwd: "/work" }, "s-order")
    const events: CanonicalAgentEvent[] = [
      { kind: "text-delta", delta: "I will inspect the project." },
      { kind: "tool-call", toolCallId: "t1", toolName: "Read", input: {} },
      { kind: "tool-call", toolCallId: "t1", toolName: "Read", input: { path: "README.md" } },
      { kind: "tool-result", toolCallId: "t1", toolName: "Read", result: "readme" },
      { kind: "text-delta", delta: "Next I will inspect the package." },
      { kind: "tool-call", toolCallId: "t2", toolName: "Read", input: { path: "package.json" } },
      { kind: "tool-result", toolCallId: "t2", toolName: "Read", result: "package" },
      { kind: "text-delta", delta: "# Findings\n\nEverything is wired." },
    ]
    const session: TurnSession = {
      async send(_prompt, opts) {
        events.forEach((event, sequence) => {
          const envelope: AgentEventEnvelope = {
            schemaVersion: 1,
            eventId: `s-order:t1:a1:${sequence}`,
            sequence,
            sessionId: "s-order",
            runId: "r1",
            turnId: "t1",
            attemptId: "a1",
            hostRef: "desktop-sidecar",
            runtime: "builtin",
            timestamp: "2026-08-11T00:00:00.000Z",
            event,
          }
          opts.onEnvelope?.(envelope)
        })
        return okResult({ text: "# Findings\n\nEverything is wired." })
      },
    }

    await runTurn({
      session,
      prompt: "inspect",
      dispatch: (action) => {
        state = tuiReducer(state, action)
      },
      gate: async () => ({ decision: "allow" }),
    })

    expect(
      state.cells.map((cell) => {
        if (cell.kind === "assistant") return `assistant:${cell.raw}`
        if (cell.kind === "tool") return `tool:${cell.callKey}:${JSON.stringify(cell.input)}`
        return cell.kind
      })
    ).toEqual([
      "user",
      "assistant:I will inspect the project.",
      'tool:t1:{"path":"README.md"}',
      "assistant:Next I will inspect the package.",
      'tool:t2:{"path":"package.json"}',
      "assistant:# Findings\n\nEverything is wired.",
    ])
  })

  it("projects canonical SDK tasks into the existing agents board registry", async () => {
    __clearLiveSubagentsForTesting()
    const session: TurnSession = {
      async send(_prompt, opts) {
        opts.onEnvelope?.({
          schemaVersion: 1,
          eventId: "s:t:a:0",
          sequence: 0,
          sessionId: "s",
          runId: "r",
          turnId: "t",
          attemptId: "a",
          hostRef: "cli",
          runtime: "claude-agent-sdk",
          timestamp: new Date(0).toISOString(),
          event: {
            kind: "task",
            phase: "started",
            taskId: "native-1",
            subagentType: "worker",
            description: "Run the delegated task",
            status: "running",
          },
        })
        return okResult()
      },
    }

    await runTurn({
      session,
      prompt: "go",
      dispatch: () => {},
      gate: async () => ({ decision: "allow" }),
    })

    expect(listLiveSubagents("s")).toEqual([
      expect.objectContaining({ runtimeTaskId: "native-1", status: "running" }),
    ])
  })

  it("deduplicates canonical delivery and surfaces sequence gaps", async () => {
    const actions: TuiAction[] = []
    const onEnvelopeGap = jest.fn()
    const base = {
      schemaVersion: 1 as const,
      sessionId: "s",
      runId: "r",
      turnId: "t",
      attemptId: "a",
      hostRef: "cli",
      runtime: "claude-agent-sdk",
      timestamp: new Date(0).toISOString(),
    }
    const session: TurnSession = {
      async send(_prompt, opts) {
        const first = {
          ...base,
          eventId: "s:t:a:0",
          sequence: 0,
          event: { kind: "text-delta" as const, delta: "once" },
        }
        opts.onEnvelope?.(first)
        opts.onEnvelope?.(first)
        opts.onEnvelope?.({
          ...base,
          eventId: "s:t:a:2",
          sequence: 2,
          event: { kind: "text-delta", delta: "after-gap" },
        })
        return okResult()
      },
    }

    await runTurn({
      session,
      prompt: "go",
      dispatch: (action) => actions.push(action),
      gate: async () => ({ decision: "allow" }),
      onEnvelopeGap,
    })

    expect(actions.filter((action) => action.type === "INFLIGHT_TEXT")).toEqual([
      { type: "INFLIGHT_TEXT", delta: "once" },
      { type: "INFLIGHT_TEXT", delta: "after-gap" },
    ])
    expect(actions).toContainEqual(
      expect.objectContaining({
        type: "CANONICAL_EVENT_NOTICE",
        title: "Event stream gap",
        summary: "Expected sequence 1, received 2",
      })
    )
    expect(onEnvelopeGap).toHaveBeenCalledTimes(1)
  })

  it("streams capture events into reducer actions and commits", async () => {
    const actions: TuiAction[] = []
    const session: TurnSession = {
      async send(_prompt, opts) {
        opts.onEvent?.({ type: "text-delta", delta: "Hi" })
        opts.onEvent?.({ type: "tool-call", toolName: "bash", input: { command: "ls" } })
        return okResult({ usage: { inputTokens: 3 } })
      },
    }
    const { ok } = await runTurn({
      session,
      prompt: "go",
      dispatch: (a) => actions.push(a),
      gate: async () => ({ decision: "allow" }),
    })
    expect(ok).toBe(true)
    expect(actions.map((a) => a.type)).toEqual([
      "TURN_START",
      "INFLIGHT_TEXT",
      "TOOL_CALL",
      "TURN_COMMIT",
    ])
  })

  it("returns the captured result on success and undefined on error", async () => {
    const result = okResult({ text: "hi", usage: { inputTokens: 10, outputTokens: 5 } })
    const okSession: TurnSession = {
      async send() {
        return result
      },
    }
    const okOut = await runTurn({
      session: okSession,
      prompt: "x",
      dispatch: () => {},
      gate: async () => ({ decision: "allow" }),
    })
    expect(okOut).toEqual({ ok: true, result })

    const errSession: TurnSession = {
      async send() {
        throw new Error("boom")
      },
    }
    const errOut = await runTurn({
      session: errSession,
      prompt: "x",
      dispatch: () => {},
      gate: async () => ({ decision: "allow" }),
    })
    // An unknown (non-RunAndCaptureError) fault is treated as non-recoverable.
    expect(errOut).toEqual({ ok: false, recoverable: false })
  })

  it("surfaces active skills as a NOTICE when showActiveSkills is on", async () => {
    const actions: TuiAction[] = []
    const session: TurnSession = {
      async send(_prompt, opts) {
        opts.onActiveSkills?.(["builtin:web-search", "cli-disk:p:my-skill"])
        return okResult()
      },
    }
    const { ok } = await runTurn({
      session,
      prompt: "go",
      dispatch: (a) => actions.push(a),
      gate: async () => ({ decision: "allow" }),
      showActiveSkills: true,
    })
    expect(ok).toBe(true)
    expect(actions).toContainEqual({
      type: "NOTICE",
      message: "Active skills (2): web-search, my-skill",
    })
  })

  it("appends an unsafe-snapshot error cell after the successful response", async () => {
    const actions: TuiAction[] = []
    const error = new CliDbSnapshotError(
      "Database snapshot is corrupt (invalid JSON). It was preserved at /home/u/.cognia/db.json.corrupt-1; no data was overwritten.",
      "/home/u/.cognia/db.json",
      "/home/u/.cognia/db.json.corrupt-1"
    )
    const session: TurnSession = {
      async send(_prompt, opts) {
        opts.onDatabaseError?.(error)
        return okResult()
      },
    }

    const out = await runTurn({
      session,
      prompt: "go",
      dispatch: (action) => actions.push(action),
      gate: async () => ({ decision: "allow" }),
    })

    expect(out.ok).toBe(true)
    expect(actions.slice(-2)).toEqual([
      { type: "TURN_COMMIT", result: okResult() },
      {
        type: "TURN_ERROR",
        title: "Database restore failed",
        message: error.message,
      },
    ])
  })

  it("reports a repeated recovery error once per session and reports changes or recurrence", async () => {
    const actions: TuiAction[] = []
    let error: CliDbSnapshotError | undefined = new CliDbSnapshotError(
      "Snapshot requires recovery",
      "/db/manifest.json",
      "/db/manifest.json.incompatible-1"
    )
    const session: TurnSession = {
      async send(_prompt, opts) {
        if (error) opts.onDatabaseError?.(error)
        return okResult()
      },
    }
    const turn = (currentSession = session) =>
      runTurn({
        session: currentSession,
        prompt: "go",
        dispatch: (action) => actions.push(action),
        gate: async () => ({ decision: "allow" }),
      })
    const warnings = () => actions.filter((action) => action.type === "TURN_ERROR")

    await turn()
    // A new Error instance with the same recovery details is still the same warning.
    error = new CliDbSnapshotError(error.message, error.snapshotPath, error.preservedPath)
    await turn()
    expect(warnings()).toHaveLength(1)
    expect(actions.filter((action) => action.type === "TURN_COMMIT")).toHaveLength(2)

    error = new CliDbSnapshotError(
      error.message,
      error.snapshotPath,
      "/db/manifest.json.incompatible-2"
    )
    await turn()
    expect(warnings()).toHaveLength(2)
    error = new CliDbSnapshotError(
      "Different recovery problem",
      error.snapshotPath,
      error.preservedPath
    )
    await turn()
    expect(warnings()).toHaveLength(3)

    await turn({ send: session.send })
    expect(warnings()).toHaveLength(4)

    const recoveredError = error
    error = undefined
    await turn()
    expect(warnings()).toHaveLength(4)
    error = recoveredError
    await turn()
    expect(warnings()).toHaveLength(5)
  })

  it("suppresses the active-skills NOTICE by default (showActiveSkills off)", async () => {
    const actions: TuiAction[] = []
    const session: TurnSession = {
      async send(_prompt, opts) {
        opts.onActiveSkills?.(["builtin:web-search"])
        return okResult()
      },
    }
    await runTurn({
      session,
      prompt: "go",
      dispatch: (a) => actions.push(a),
      gate: async () => ({ decision: "allow" }),
    })
    expect(actions.some((a) => a.type === "NOTICE")).toBe(false)
  })

  it("does not dispatch a NOTICE when no skills are active", async () => {
    const actions: TuiAction[] = []
    const session: TurnSession = {
      async send(_prompt, opts) {
        opts.onActiveSkills?.([])
        return okResult()
      },
    }
    const { ok } = await runTurn({
      session,
      prompt: "go",
      dispatch: (a) => actions.push(a),
      gate: async () => ({ decision: "allow" }),
    })
    expect(ok).toBe(true)
    expect(actions.some((a) => a.type === "NOTICE")).toBe(false)
  })

  it("surfaces an attachment summary as a NOTICE", async () => {
    const actions: TuiAction[] = []
    const session: TurnSession = {
      async send(_prompt, opts) {
        opts.onAttachments?.({
          imageCount: 1,
          documentCount: 0,
          injectedFiles: ["spec.md"],
          ocr: [],
          failed: [],
          skipped: [],
        })
        return okResult()
      },
    }
    const { ok } = await runTurn({
      session,
      prompt: "go",
      dispatch: (a) => actions.push(a),
      gate: async () => ({ decision: "allow" }),
    })
    expect(ok).toBe(true)
    expect(actions).toContainEqual({ type: "NOTICE", message: "📎 1 image · 1 file inlined" })
  })

  it("maps a thrown error to TURN_ERROR and returns ok:false", async () => {
    const actions: TuiAction[] = []
    const session: TurnSession = {
      async send() {
        throw new Error("kaboom")
      },
    }
    const { ok } = await runTurn({
      session,
      prompt: "go",
      dispatch: (a) => actions.push(a),
      gate: async () => ({ decision: "allow" }),
    })
    expect(ok).toBe(false)
    // A generic error still carries the classified title (no hint for generic).
    expect(actions.at(-1)).toEqual({
      type: "TURN_ERROR",
      message: "kaboom",
      title: "Error",
      category: "generic",
    })
  })

  it("attaches a remediation hint + category for a classifiable error", async () => {
    const actions: TuiAction[] = []
    const session: TurnSession = {
      async send() {
        throw new Error("Request failed: 401 Unauthorized")
      },
    }
    await runTurn({
      session,
      prompt: "go",
      dispatch: (a) => actions.push(a),
      gate: async () => ({ decision: "allow" }),
    })
    const last = actions.at(-1) as Extract<TuiAction, { type: "TURN_ERROR" }>
    expect(last.type).toBe("TURN_ERROR")
    expect(last.category).toBe("auth")
    expect(last.hint).toMatch(/re-authenticate/i)
  })

  it("maps an aborted turn to TURN_ABORTED and returns ok:false", async () => {
    const actions: TuiAction[] = []
    const controller = new AbortController()
    const session: TurnSession = {
      async send() {
        controller.abort()
        throw new Error("aborted")
      },
    }
    const { ok } = await runTurn({
      session,
      prompt: "go",
      dispatch: (a) => actions.push(a),
      gate: async () => ({ decision: "allow" }),
      signal: controller.signal,
    })
    expect(ok).toBe(false)
    expect(actions.at(-1)).toEqual({ type: "TURN_ABORTED" })
  })

  it("marks a user-aborted turn as recoverable (session kept for the next message)", async () => {
    const controller = new AbortController()
    const session: TurnSession = {
      async send() {
        controller.abort()
        throw new RunAndCaptureError("aborted by signal", "aborted")
      },
    }
    const out = await runTurn({
      session,
      prompt: "go",
      dispatch: () => {},
      gate: async () => ({ decision: "allow" }),
      signal: controller.signal,
    })
    expect(out).toEqual({ ok: false, recoverable: true })
  })

  it.each([
    ["session_error", true],
    ["send_failed", true],
    ["no_assistant_text", true],
    ["sidecar_exited", false],
  ] as const)("maps RunAndCaptureError %s to recoverable=%s", async (code, recoverable) => {
    const session: TurnSession = {
      async send() {
        throw new RunAndCaptureError("boom", code)
      },
    }
    const out = await runTurn({
      session,
      prompt: "go",
      dispatch: () => {},
      gate: async () => ({ decision: "allow" }),
    })
    expect(out).toEqual({ ok: false, recoverable })
  })

  it("drives the gate through to the session", async () => {
    let sawDecision: CapturePermissionDecision | undefined
    const gate = createGateController(() => {})
    const session: TurnSession = {
      async send(_prompt, opts) {
        const p = opts.gate({ toolName: "bash" } as never)
        gate.resolve({ decision: "deny", message: "no" })
        sawDecision = await p
        return okResult()
      },
    }
    await runTurn({ session, prompt: "go", dispatch: () => {}, gate: gate.responder })
    expect(sawDecision).toEqual({ decision: "deny", message: "no" })
  })
})

describe("createGateController barrier", () => {
  const request = (toolName: string) => ({ toolName, input: {} }) as never

  it("holds a pre-approved tool behind a question the user has not answered", async () => {
    // The failure this prevents: an approval on screen while the agent's other
    // calls kept running behind it, so the work the user was deciding whether
    // to allow had already happened by the time they answered.
    const shown: string[] = []
    const gate = createGateController(
      (req) => shown.push(req.toolName),
      undefined,
      (req) => req.toolName === "read"
    )
    let readAnswered = false
    const asked = gate.responder(request("bash"))
    void gate.responder(request("read")).then(() => {
      readAnswered = true
    })
    await Promise.resolve()
    expect(shown).toEqual(["bash"])
    expect(readAnswered).toBe(false)

    gate.resolve({ decision: "allow" })
    await expect(asked).resolves.toEqual({ decision: "allow" })
    await Promise.resolve()
    expect(readAnswered).toBe(true)
    // The pre-approved call still never opened an overlay.
    expect(shown).toEqual(["bash"])
  })

  it("answers a pre-approved tool immediately when nothing is pending", async () => {
    const shown: string[] = []
    const gate = createGateController(
      (req) => shown.push(req.toolName),
      undefined,
      () => true
    )
    await expect(gate.responder(request("read"))).resolves.toEqual({ decision: "allow" })
    expect(shown).toEqual([])
  })

  it("settles immediately when no question is open", async () => {
    const gate = createGateController(() => {})
    await expect(gate.whenSettled()).resolves.toBeUndefined()
  })

  it("settles once the last question is answered", async () => {
    const gate = createGateController(() => {})
    void gate.responder(request("bash"))
    await Promise.resolve()
    let settled = false
    void gate.whenSettled().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    gate.resolve({ decision: "deny", message: "no" })
    await Promise.resolve()
    expect(settled).toBe(true)
  })

  it("settles when an interrupt denies everything, so nothing waits on a dead turn", async () => {
    const gate = createGateController(() => {})
    void gate.responder(request("bash"))
    void gate.responder(request("write"))
    await Promise.resolve()
    let settled = false
    void gate.whenSettled().then(() => {
      settled = true
    })
    expect(gate.denyAll("stopped")).toBe(2)
    await Promise.resolve()
    expect(settled).toBe(true)
  })
})

describe("createGateController PreToolUse pre-check", () => {
  it("denies a tool when the pre-check denies, without showing the overlay", async () => {
    const requests: string[] = []
    const gate = createGateController(
      (req) => requests.push(req.toolName),
      async () => ({ deny: true, reason: "blocked by hook" })
    )
    const decision = await gate.responder({ toolName: "Edit", input: {} } as never)
    expect(decision).toEqual({ decision: "deny", message: "blocked by hook" })
    expect(requests).toEqual([])
    expect(gate.isPending()).toBe(false)
  })

  it("falls through to the overlay when the pre-check allows", async () => {
    const requests: string[] = []
    const gate = createGateController(
      (req) => requests.push(req.toolName),
      async () => ({ deny: false })
    )
    const p = gate.responder({ toolName: "Edit", input: {} } as never)
    await Promise.resolve()
    await Promise.resolve()
    expect(requests).toEqual(["Edit"])
    gate.resolve({ decision: "allow" })
    await expect(p).resolves.toEqual({ decision: "allow" })
  })

  it("falls through to the overlay when the pre-check throws", async () => {
    const requests: string[] = []
    const gate = createGateController(
      (req) => requests.push(req.toolName),
      async () => {
        throw new Error("boom")
      }
    )
    const p = gate.responder({ toolName: "Edit", input: {} } as never)
    await Promise.resolve()
    await Promise.resolve()
    expect(requests).toEqual(["Edit"])
    gate.resolve({ decision: "allow" })
    await expect(p).resolves.toEqual({ decision: "allow" })
  })
})

it("forwards canonicalPrompt to session.send and TURN_START while sending the preprocessed prompt", async () => {
  const actions: TuiAction[] = []
  const send = jest.fn(async () => okResult())
  const session: TurnSession = { send }
  const modelPrompt = '<shell_output command="pwd" exit="0">\n/w\n</shell_output>\n\nBuild it'
  await runTurn({
    session,
    prompt: modelPrompt,
    canonicalPrompt: "Build it",
    dispatch: (action) => actions.push(action),
    gate: async () => ({ decision: "allow" }),
  })
  expect(actions).toContainEqual({ type: "TURN_START", prompt: "Build it" })
  expect(send).toHaveBeenCalledWith(
    modelPrompt,
    expect.objectContaining({ canonicalPrompt: "Build it" })
  )
})

it("forwards a typed turn's origin to session.send and leaves other turns unattributed", async () => {
  const send = jest.fn(async (_prompt: string, _opts: unknown) => okResult())
  const session: TurnSession = { send }
  const base = {
    session,
    dispatch: () => {},
    gate: async () => ({ decision: "allow" as const }),
  }
  await runTurn({ ...base, prompt: "typed", messageOrigin: { kind: "human" } })
  await runTurn({ ...base, prompt: "automated" })
  expect(send).toHaveBeenNthCalledWith(
    1,
    "typed",
    expect.objectContaining({ messageOrigin: { kind: "human" } })
  )
  expect(send.mock.calls[1]?.[1]).not.toHaveProperty("messageOrigin")
})
