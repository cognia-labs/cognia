jest.mock("@/lib/execution/run-authority", () => ({
  ...jest.requireActual("@/lib/execution/run-authority"),
  resolveRunAuthority: jest.fn(async () => ({})),
}))
jest.mock("@/lib/execution/acting-authority", () => ({
  startToolExecutionRun: jest.fn(async (_sessionId, options) => ({ id: options.runId })),
  finishToolExecutionRun: jest.fn(async () => undefined),
  activeToolExecutionRunId: jest.fn(() => undefined),
  snapshotActingAuthority: jest.fn(async () => undefined),
  observeActingAuthority: jest.fn(async () => ({ ok: true })),
}))
import {
  observeActingAuthority,
  snapshotActingAuthority,
  activeToolExecutionRunId,
  startToolExecutionRun,
  finishToolExecutionRun,
} from "@/lib/execution/acting-authority"
import { startDispatchRun, resolveCaller, loadNesting, type ResolvedCaller } from "./dispatch-run"
import { dispatchSubagent } from "@/lib/plugin/agent-sdk/dispatch"
import { getDispatchableSubagentDef } from "@/lib/agent/builtin-catalog/projection"
import { getSettings } from "@/lib/db/settings"
import { getSession } from "@/lib/db/sessions"
import { getExecutionRun } from "@/lib/db/execution-runs"
import { getBackgroundTaskRecord } from "@/lib/db/background-tasks"
import { captureBackgroundDispatchRecovery } from "@/lib/background-tasks/redispatch"
import { resolveSessionCwd } from "@/lib/workspace/session-cwd"
import {
  journalRendererForegroundRun,
  startAcceptedRendererBackgroundRun,
} from "@/lib/background-tasks/renderer-subagent-registry"
import {
  registerDispatchContext,
  __clearAllDispatchContextsForTesting,
} from "./dispatch-context-registry"
import {
  declareRootRunBudget,
  declareRunBudget,
  readRunBudget,
  runBudgetRefusal,
} from "@/lib/execution/run-ledger"
import {
  requestCancelSubagentRun,
  __liveSubagentRunCountForTesting,
} from "./subagent-cancel-registry"
import { useSubagentRuntimeStore } from "@/stores/agent/subagent-runtime-store"
import type { PluginSubagentDispatchResult } from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import {
  registerKnowledgeAccessForSession,
  clearKnowledgeReaderForSession,
} from "@/lib/knowledge-base/runtime/session-reader"

jest.mock("@/lib/plugin/agent-sdk/dispatch", () => ({
  __esModule: true,
  dispatchSubagent: jest.fn(),
}))
jest.mock("@/lib/agent/builtin-catalog/projection", () => ({
  __esModule: true,
  getDispatchableSubagentDef: jest.fn(),
}))
const mockRunCompleted = jest.fn(async (_event: unknown) => undefined)
jest.mock("@/lib/scheduler/event-integration", () => ({
  emitRunCompleted: (event: unknown) => mockRunCompleted(event),
}))
const mockSchedulesBehind = jest.fn(async (_ref: unknown): Promise<readonly string[]> => [])
jest.mock("@/lib/scheduler/run-cause", () => ({
  schedulesBehind: (ref: unknown) => mockSchedulesBehind(ref),
}))
jest.mock("@/lib/db/settings", () => ({
  __esModule: true,
  getSettings: jest.fn(),
}))
jest.mock("@/lib/db/sessions", () => ({
  __esModule: true,
  getSession: jest.fn(),
}))
jest.mock("@/lib/db/execution-runs", () => ({
  getExecutionRun: jest.fn(async () => undefined),
}))
jest.mock("@/lib/execution/run-ledger", () => ({
  declareRootRunBudget: jest.fn(async () => true),
  declareRunBudget: jest.fn(async () => async () => undefined),
  readRunBudget: jest.fn(async () => undefined),
  runBudgetRefusal: jest.fn(async () => undefined),
}))
jest.mock("@/lib/workspace/session-cwd", () => ({
  __esModule: true,
  resolveSessionCwd: jest.fn(async () => undefined),
}))
jest.mock("@/lib/background-tasks/renderer-subagent-registry", () => ({
  __esModule: true,
  journalRendererForegroundRun: jest.fn(),
  startAcceptedRendererBackgroundRun: jest.fn(),
}))

const mockAdmission = jest.fn(async () => ({
  journal: { recordStart: jest.fn(), recordSettle: jest.fn() },
  markDispatched: jest.fn(async (): Promise<void> => undefined),
  requestCancel: jest.fn(async (): Promise<void> => undefined),
}))
jest.mock("@/lib/db/background-tasks", () => ({
  admitBackgroundDispatch: (...args: unknown[]) => mockAdmission(...(args as [])),
  getBackgroundTaskRecord: jest.fn(async () => undefined),
}))
jest.mock("@/lib/background-tasks/redispatch", () => ({
  captureBackgroundDispatchRecovery: jest.fn(async (input) => ({
    version: 1,
    phase: "accepted",
    namespaceId: "test",
    hostId: "host",
    contextFingerprint: "fingerprint",
    ...input,
    sideEffect: input.toolsEnabled ? "non-idempotent" : "none",
  })),
}))

const mockDispatch = dispatchSubagent as jest.MockedFunction<typeof dispatchSubagent>
afterEach(() => clearKnowledgeReaderForSession("knowledge-parent"))

it("inherits verified public knowledge authority and frozen revisions into nested dispatch", async () => {
  nesting()
  registerKnowledgeAccessForSession("knowledge-parent", {
    knowledgeBaseIds: ["kb-bound"],
    knowledgeAccess: {
      entrypoint: "http",
      triggeredBy: { source: "api", initiator: { authenticated: true, principalId: "subject-1" } },
      revisionBindings: { "kb-bound": ["gen-frozen"] },
    },
  })
  const resolved = await resolveCaller("knowledge-parent")
  expect(resolved.knowledgeAccess).toMatchObject({
    entrypoint: "http",
    allowedKnowledgeBaseIds: ["kb-bound"],
    revisionBindings: { "kb-bound": ["gen-frozen"] },
  })
  await startDispatchRun({
    subagentId: "coder",
    prompt: "read",
    toolsEnabled: true,
    background: false,
    parentSessionId: "knowledge-parent",
    caller: resolved,
  })
  expect(mockDispatch).toHaveBeenCalledWith(
    expect.anything(),
    "read",
    expect.objectContaining({ _knowledgeAccess: resolved.knowledgeAccess })
  )
})

it("gives an unknown caller an empty knowledge ceiling", async () => {
  nesting()
  expect((await resolveCaller("missing-knowledge-parent")).knowledgeAccess).toEqual({
    allowedKnowledgeBaseIds: [],
  })
})

it("retains the caller's earlier authority revision for subsequent child launch", async () => {
  jest.mocked(snapshotActingAuthority).mockResolvedValueOnce({ runId: "parent", revision: 4 })
  const resolved = await resolveCaller("session")
  await Promise.resolve()
  expect(resolved.actingAuthority).toEqual({ runId: "parent", revision: 4 })
  expect(JSON.parse(JSON.stringify(resolved))).not.toHaveProperty("actingAuthority")
  expect(structuredClone(resolved)).not.toHaveProperty("actingAuthority")
})

it("does not wait for observation storage when resolving a caller", async () => {
  jest.mocked(snapshotActingAuthority).mockReturnValueOnce(new Promise(() => {}))
  expect((await resolveCaller("session")).parentDepth).toBe(0)
})
const mockGetDef = getDispatchableSubagentDef as jest.MockedFunction<
  typeof getDispatchableSubagentDef
>
const mockGetSettings = getSettings as jest.MockedFunction<typeof getSettings>
const mockGetSession = getSession as jest.MockedFunction<typeof getSession>
const mockSessionCwd = resolveSessionCwd as jest.MockedFunction<typeof resolveSessionCwd>
const mockForegroundJournal = journalRendererForegroundRun as jest.MockedFunction<
  typeof journalRendererForegroundRun
>
const mockStartBackground = startAcceptedRendererBackgroundRun as jest.MockedFunction<
  typeof startAcceptedRendererBackgroundRun
>

const ok = (text: string): PluginSubagentDispatchResult => ({
  text,
  channel: "sidecar",
  toolsAvailable: true,
})

function nesting(over: Record<string, unknown> = {}) {
  mockGetSettings.mockResolvedValue({
    subagentNesting: { enabled: true, maxDepth: 2, tokenBudget: 0, timeoutMs: 0, ...over },
  } as never)
}

function caller(over: Partial<ResolvedCaller> = {}): ResolvedCaller {
  return {
    parentDepth: 0,
    maxDepth: 2,
    maxConcurrent: 0,
    parentChain: [],
    ...over,
  }
}

const runs = () => Object.values(useSubagentRuntimeStore.getState().subAgents)

it("records a budget stop as incomplete without retrying and preserves its resume handle", async () => {
  nesting({ dispatchMaxRetries: 2 })
  mockDispatch.mockResolvedValueOnce({
    ...ok("partial findings"),
    runId: "capped-run",
    finishReason: "error_max_turns",
  })
  const result = await startDispatchRun({
    runId: "capped-run",
    subagentId: "coder",
    prompt: "investigate",
    toolsEnabled: true,
    background: false,
    parentSessionId: "parent",
    caller: caller(),
  })
  expect(result.text).toContain("incomplete")
  expect(result.text).toContain('resume:"capped-run"')
  expect(mockDispatch).toHaveBeenCalledTimes(1)
  expect(runs()).toEqual([expect.objectContaining({ id: "capped-run", status: "failed" })])
})

it("aborts an admitted background execution on ownership loss without cancelling the new owner", async () => {
  let dispatchedSignal: AbortSignal | undefined
  let onDispatched!: () => void
  const dispatched = new Promise<void>((resolve) => {
    onDispatched = resolve
  })
  mockDispatch.mockImplementation(async (_target, _prompt, options) => {
    dispatchedSignal = options?.abortSignal
    onDispatched()
    return new Promise((resolve) =>
      options?.abortSignal?.addEventListener(
        "abort",
        () => resolve({ ...ok("cancelled"), finishReason: "cancelled" }),
        { once: true }
      )
    )
  })
  await startDispatchRun({
    subagentId: "coder",
    prompt: "work",
    parentSessionId: "chat-1",
    toolsEnabled: false,
    background: true,
    caller: caller(),
  })
  await dispatched
  const controls = mockStartBackground.mock.calls[0]?.[4]
  expect(dispatchedSignal?.aborted).toBe(false)
  controls?.onLeaseLost?.()
  expect(dispatchedSignal?.aborted).toBe(true)
  const admission = await mockAdmission.mock.results[0].value
  expect(admission.requestCancel).not.toHaveBeenCalled()
  await mockStartBackground.mock.calls[0]?.[2]
})

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(getExecutionRun).mockReset().mockResolvedValue(undefined)
  __clearAllDispatchContextsForTesting()
  useSubagentRuntimeStore.getState().clearRuntime()
  mockGetDef.mockReturnValue({ id: "coder", prompt: "task" } as never)
  mockGetSession.mockResolvedValue(undefined)
  nesting()
  mockDispatch.mockResolvedValue(ok("done"))
  mockForegroundJournal.mockImplementation(async (_runId, _meta, producer) => producer)
})

describe("startDispatchRun — success + terminal records", () => {
  it("refuses dispatch when the pinned recovery parent cannot be read", async () => {
    const recovery = await captureBackgroundDispatchRecovery({
      sessionId: "chat-1",
      executionSessionId: "background:original",
      caller: caller(),
      target: { id: "coder", prompt: "task" } as never,
      toolsEnabled: false,
    })
    jest.mocked(getExecutionRun).mockImplementation(async (id) => {
      if (id === "pinned-parent") throw new Error("parent read failed")
      return undefined
    })
    await startDispatchRun({
      subagentId: "coder",
      prompt: "recover",
      toolsEnabled: false,
      background: true,
      parentSessionId: "chat-1",
      caller: caller(),
      recovery: { ...recovery, parentExecutionRunId: "pinned-parent" },
    })
    await mockStartBackground.mock.calls[0][2]
    expect(getExecutionRun).toHaveBeenCalledWith("pinned-parent")
    expect(activeToolExecutionRunId).not.toHaveBeenCalled()
    expect(startToolExecutionRun).not.toHaveBeenCalled()
    expect(mockDispatch).not.toHaveBeenCalled()
  })

  it("resumes a foreground journal using its saved parent instead of a live lookup", async () => {
    jest.mocked(getBackgroundTaskRecord).mockResolvedValueOnce({
      runId: "old-foreground",
      parentExecutionRunId: "original-parent",
    } as never)
    jest
      .mocked(getExecutionRun)
      .mockImplementation(async (id) => (id === "original-parent" ? ({ id } as never) : undefined))
    await startDispatchRun({
      subagentId: "coder",
      prompt: "continue",
      toolsEnabled: false,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
      resumeOfRunId: "old-foreground",
    })
    expect(startToolExecutionRun).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({ parentRunId: "original-parent" })
    )
    expect(mockForegroundJournal).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ parentExecutionRunId: "original-parent" }),
      expect.any(Promise),
      expect.any(Object)
    )
    expect(activeToolExecutionRunId).not.toHaveBeenCalled()
  })

  it("starts nothing when ownership is lost before the child is launched", async () => {
    mockForegroundJournal.mockImplementation(async (runId, _meta, producer, controls) => {
      controls?.onLeaseLost?.()
      return producer
    })
    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "work",
      toolsEnabled: false,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(startToolExecutionRun).not.toHaveBeenCalled()
    expect(handle.text).toBe("[coder] cancelled.")
    expect(runs()).toEqual([expect.objectContaining({ status: "cancelled" })])
  })

  it("rejects late foreground success after ownership loss and keeps the terminal UI fenced", async () => {
    let resolveLate!: (value: PluginSubagentDispatchResult) => void
    let signal: AbortSignal | undefined
    let dispatched!: () => void
    const running = new Promise<void>((resolve) => (dispatched = resolve))
    mockDispatch.mockImplementation((_target, _prompt, options) => {
      signal = options?.abortSignal
      dispatched()
      return new Promise((resolve) => {
        resolveLate = resolve
      })
    })
    mockForegroundJournal.mockImplementation(async (runId, _meta, _producer, controls) => {
      // Ownership is lost while the dispatch runs.
      await running
      controls?.onLeaseLost?.()
      return {
        text: "Background task ownership lost",
        channel: "text",
        toolsAvailable: false,
        runId,
        finishReason: "error",
        errorEnvelope: {
          code: "interrupted",
          retryable: false,
          message: "Background task ownership lost",
        },
      }
    })
    const pending = startDispatchRun({
      subagentId: "coder",
      prompt: "work",
      toolsEnabled: false,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(signal?.aborted).toBe(true)
    resolveLate(ok("late success"))
    const handle = await pending
    await Promise.resolve()
    expect(handle.text).toContain("ownership lost")
    expect(handle.text).not.toContain("late success")
    expect(runs()).toEqual([expect.objectContaining({ status: "failed" })])
    expect(__liveSubagentRunCountForTesting()).toBe(0)
  })

  it("runs a foreground dispatch, records completed, journals the run, and renders the outcome", async () => {
    jest.mocked(activeToolExecutionRunId).mockReturnValueOnce("local-root")
    jest
      .mocked(getExecutionRun)
      .mockImplementation(async (id) => (id === "local-root" ? ({ id } as never) : undefined))
    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "build",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })

    expect(handle.text).toBe("[coder]\ndone")
    expect(startToolExecutionRun).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({ runId: `execution:job:${handle.runId}`, parentRunId: "local-root" })
    )
    expect(finishToolExecutionRun).toHaveBeenCalledWith(`execution:job:${handle.runId}`, false)
    expect(runs()).toEqual([expect.objectContaining({ status: "completed", name: "coder" })])
    expect(mockForegroundJournal).toHaveBeenCalledWith(
      handle.runId,
      expect.objectContaining({
        kind: "subagent",
        subagentId: "coder",
        prompt: "build",
        sessionId: "chat-1",
        host: "renderer",
        toolsEnabled: true,
      }),
      expect.any(Promise),
      expect.objectContaining({ onLeaseLost: expect.any(Function) })
    )
    expect(mockStartBackground).not.toHaveBeenCalled()
    expect(__liveSubagentRunCountForTesting()).toBe(0)
  })

  it("threads resume lineage into the journal meta", async () => {
    await startDispatchRun({
      subagentId: "coder",
      prompt: "again",
      toolsEnabled: false,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
      resumeOfRunId: "orig-1",
      resumeAttempt: 2,
    })
    expect(mockForegroundJournal).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ resumeOfRunId: "orig-1", resumeAttempt: 2, toolsEnabled: false }),
      expect.any(Promise),
      expect.objectContaining({ onLeaseLost: expect.any(Function) })
    )
  })

  it("detaches a background run through the background registry and returns the runId notice", async () => {
    jest.mocked(activeToolExecutionRunId).mockReturnValueOnce("background-local-root")
    jest
      .mocked(getExecutionRun)
      .mockImplementation(async (id) =>
        id === "background-local-root" ? ({ id } as never) : undefined
      )
    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "long task",
      toolsEnabled: true,
      background: true,
      parentSessionId: "chat-1",
      caller: caller(),
    })

    expect(handle.text).toContain(`runId: ${handle.runId}`)
    expect(mockStartBackground).toHaveBeenCalledWith(
      handle.runId,
      expect.objectContaining({ subagentId: "coder", sessionId: "chat-1" }),
      expect.any(Promise),
      expect.objectContaining({ recordSettle: expect.any(Function) }),
      expect.objectContaining({ cancel: expect.any(Function) })
    )
    expect(mockForegroundJournal).not.toHaveBeenCalled()
    // The parked promise still settles the store record.
    const parked = mockStartBackground.mock.calls[0][2]
    await parked
    expect(startToolExecutionRun).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({
        runId: `execution:job:${handle.runId}`,
        parentRunId: "background-local-root",
      })
    )
    expect(finishToolExecutionRun).toHaveBeenCalledWith(`execution:job:${handle.runId}`, false)
    expect(runs()).toEqual([expect.objectContaining({ status: "completed" })])
  })
})

describe("startDispatchRun — retry loop", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    jest.useRealTimers()
  })

  it("retries a transient error then succeeds (one retry recorded, single completed node)", async () => {
    nesting({ dispatchMaxRetries: 1 })
    mockDispatch
      .mockRejectedValueOnce(new Error("429 rate limit exceeded"))
      .mockResolvedValueOnce(ok("recovered"))

    const pending = startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: false,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    await jest.advanceTimersByTimeAsync(10_000)
    const handle = await pending

    expect(handle.text).toBe("[coder]\nrecovered")
    expect(mockDispatch).toHaveBeenCalledTimes(2)
    expect(runs()).toEqual([
      expect.objectContaining({ status: "completed", retryCount: 1, name: "coder" }),
    ])
    expect(runs()[0].logs.some((l) => l.message.includes("Retrying after rate-limit"))).toBe(true)
    // The failed try is not the end of the agent (O19).
    expect(mockRunCompleted).toHaveBeenCalledTimes(1)
    expect(mockRunCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent:completed", outcome: "success" })
    )
  })

  it("tells the end under the schedules that were behind the turn that dispatched it", async () => {
    mockSchedulesBehind.mockResolvedValueOnce(["task-1"])
    mockDispatch.mockRejectedValue(new Error("401 unauthorized: invalid api key"))
    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    await jest.advanceTimersByTimeAsync(10)
    const runId = `execution:job:${handle.runId}`
    expect(mockSchedulesBehind).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chat-1" })
    )
    expect(mockRunCompleted.mock.calls).toEqual([
      [
        {
          type: "agent:completed",
          runId,
          outcome: "failure",
          source: "execution-broker",
          cause: { rootExecutionId: runId, ancestors: ["task-1"] },
          data: { kind: "subagent", agentId: "coder", sessionId: "chat-1" },
        },
      ],
    ])
  })

  it("does not retry tool-capable foreground runs after a transient transport error (F03)", async () => {
    nesting({ dispatchMaxRetries: 2 })
    let sideEffects = 0
    mockDispatch.mockImplementation(async (_target, _prompt, opts) => {
      sideEffects += 1
      opts?._onEvent?.({ type: "tool-call", toolName: "Write", input: { path: "a.txt" } })
      throw new Error("fetch failed: ECONNRESET")
    })

    const pending = startDispatchRun({
      subagentId: "coder",
      prompt: "write file",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    await jest.advanceTimersByTimeAsync(60_000)
    const handle = await pending

    expect(sideEffects).toBe(1)
    expect(mockDispatch).toHaveBeenCalledTimes(1)
    expect(handle.text).toContain("terminated early")
    expect(runs()[0]).toMatchObject({ status: "failed", retryCount: 0 })
  })

  it("does not retry permanent errors", async () => {
    nesting({ dispatchMaxRetries: 2 })
    mockDispatch.mockRejectedValue(new Error("401 unauthorized: invalid api key"))

    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })

    expect(mockDispatch).toHaveBeenCalledTimes(1)
    expect(handle.text).toBe(
      "[coder] Subagent terminated early due to 401 unauthorized: invalid api key"
    )
    expect(runs()).toEqual([
      expect.objectContaining({
        status: "failed",
        errorEnvelope: expect.objectContaining({ code: "auth", retryable: false }),
      }),
    ])
  })

  it("retries sidecar death once (the sidecar respawns) then records failed with the envelope", async () => {
    nesting({ dispatchMaxRetries: 1 })
    class FakeRunAndCaptureError extends Error {
      constructor(readonly code: string) {
        super("sidecar exited mid-run")
      }
    }
    mockDispatch.mockRejectedValue(new FakeRunAndCaptureError("sidecar_exited"))

    const pending = startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: false,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    await jest.advanceTimersByTimeAsync(60_000)
    const handle = await pending

    expect(mockDispatch).toHaveBeenCalledTimes(2)
    expect(handle.text).toContain("terminated early")
    expect(runs()[0]).toMatchObject({
      status: "failed",
      errorEnvelope: expect.objectContaining({ code: "sidecar-exited" }),
      retryCount: 1,
    })
  })

  it("salvages streamed partial text into the failure envelope and cut-off note", async () => {
    nesting({ dispatchMaxRetries: 0 })
    mockDispatch.mockImplementation(async (_t, _p, opts) => {
      opts?._onEvent?.({ type: "text-delta", delta: "half the findings" })
      throw new Error("Provider overloaded_error: Overloaded")
    })

    const handle = await startDispatchRun({
      subagentId: "explore",
      prompt: "p",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })

    expect(handle.text).toContain("half the findings")
    expect(handle.text).toContain("cut off by an error and did not finish")
    expect(runs()[0]).toMatchObject({
      status: "failed",
      errorEnvelope: expect.objectContaining({ partialText: "half the findings" }),
      result: expect.objectContaining({ finalResponse: "half the findings" }),
    })
  })

  it("abort during backoff finalizes as cancelled", async () => {
    nesting({ dispatchMaxRetries: 3 })
    mockDispatch.mockRejectedValue(new Error("fetch failed: ECONNRESET"))

    const pending = startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: false,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    // Let the first attempt fail and enter backoff, then abort mid-sleep.
    await jest.advanceTimersByTimeAsync(100)
    const running = runs().find((r) => r.status === "running")
    expect(running).toBeTruthy()
    expect(requestCancelSubagentRun(running!.id)).toBe(true)
    await jest.advanceTimersByTimeAsync(10)
    const handle = await pending

    expect(mockDispatch).toHaveBeenCalledTimes(1)
    expect(handle.text).toBe("[coder] cancelled.")
    expect(runs()[0].status).toBe("cancelled")
    expect(mockRunCompleted.mock.calls).toEqual([
      [expect.objectContaining({ outcome: "cancelled" })],
    ])
    expect(__liveSubagentRunCountForTesting()).toBe(0)
  })

  it("skips the retry when the subtree deadline cannot fit the backoff", async () => {
    nesting({ dispatchMaxRetries: 2 })
    mockDispatch.mockRejectedValue(new Error("429 rate limit"))

    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: false,
      background: false,
      parentSessionId: "chat-1",
      caller: caller({ deadlineMs: Date.now() + 50 }),
    })

    expect(mockDispatch).toHaveBeenCalledTimes(1)
    expect(runs()[0].status).toBe("failed")
    expect(handle.text).toContain("terminated early")
  })

  it("skips the retry when the run tree's ledger has nothing left", async () => {
    nesting({ dispatchMaxRetries: 2 })
    jest.mocked(runBudgetRefusal).mockResolvedValueOnce("budget_exhausted")
    mockDispatch.mockRejectedValue(new Error("429 rate limit"))

    await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: false,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })

    expect(mockDispatch).toHaveBeenCalledTimes(1)
    expect(runs()[0].status).toBe("failed")
  })

  it("reads a ledger refusal as budget exhaustion, never as a retryable error", async () => {
    nesting({ dispatchMaxRetries: 2 })
    const refusal = Object.assign(new Error("This run's budget is used up."), {
      name: "RunBudgetError",
    })
    mockDispatch.mockRejectedValue(refusal)

    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })

    expect(mockDispatch).toHaveBeenCalledTimes(1)
    expect(handle.text).toContain("budget is used up")
  })

  it("declares a top-level nesting budget on the run the child was launched under", async () => {
    nesting({ tokenBudget: 500, timeoutMs: 60_000 })
    jest
      .mocked(getExecutionRun)
      .mockImplementation(async (id: string) =>
        id === "execution:job:child-1"
          ? ({ id, parentRunId: "execution:turn:1" } as never)
          : undefined
      )
    jest
      .mocked(readRunBudget)
      .mockResolvedValueOnce({ spent: { tokens: 0, costUsd: 0 }, deadlineAt: 4_242 })
    const release = jest.fn(async () => undefined)
    jest.mocked(declareRunBudget).mockResolvedValueOnce(release)

    await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      runId: "child-1",
      caller: caller(),
    })

    expect(declareRunBudget).toHaveBeenCalledWith(
      "execution:turn:1",
      { tokens: 500, deadlineMs: 60_000 },
      { signal: expect.any(AbortSignal) }
    )
    // The child runs to the tree's one absolute deadline.
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({ _deadlineMs: 4_242 })
    // A hold the caps became is released once the child ends.
    expect(release).toHaveBeenCalledTimes(1)
  })

  describe("a template's own time limit (EA81)", () => {
    const start = 1_000_000
    beforeEach(() => {
      jest.useFakeTimers({ now: start })
      mockGetDef.mockReturnValue({
        id: "template:timed",
        name: "timed",
        description: "d",
        prompt: "p",
        timeoutMs: 1_000,
      })
    })
    afterEach(() => jest.useRealTimers())

    const dispatch = (extra: Partial<Parameters<typeof startDispatchRun>[0]> = {}) =>
      startDispatchRun({
        subagentId: "template:timed",
        prompt: "p",
        toolsEnabled: false,
        background: false,
        parentSessionId: "chat-1",
        caller: caller(),
        ...extra,
      })

    it.each([
      ["no limit of the parent's", undefined, 1_000],
      ["a parent with more time", 30_000, 1_000],
      ["a parent with less time", 500, 500],
    ])("under %s", async (_name, parentLeft, expected) => {
      await dispatch({
        caller: caller(parentLeft === undefined ? {} : { deadlineMs: start + parentLeft }),
      })
      expect(mockDispatch.mock.calls[0][2]).toMatchObject({ _deadlineMs: start + expected })
    })

    it("is not replaced by the later deadline of the run tree", async () => {
      jest
        .mocked(readRunBudget)
        .mockResolvedValueOnce({ spent: { tokens: 0, costUsd: 0 }, deadlineAt: start + 60_000 })
      await dispatch()
      expect(mockDispatch.mock.calls[0][2]).toMatchObject({ _deadlineMs: start + 1_000 })
    })

    it("does not start over with a retry", async () => {
      mockGetDef.mockReturnValue({
        id: "template:timed",
        name: "timed",
        description: "d",
        prompt: "p",
        timeoutMs: 600_000,
      })
      nesting({ dispatchMaxRetries: 1 })
      mockDispatch.mockRejectedValueOnce(new Error("429 rate limit"))
      const running = dispatch()
      await jest.runAllTimersAsync()
      await running
      expect(mockDispatch).toHaveBeenCalledTimes(2)
      expect(mockDispatch.mock.calls.map((call) => call[2]?._deadlineMs)).toEqual([
        start + 600_000,
        start + 600_000,
      ])
    })
  })

  it("gives a person's re-run a ledger of its own under the same parent", async () => {
    nesting({ tokenBudget: 500 })
    await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      runId: "rerun-1",
      resumeOfRunId: "orig-1",
      freshBudget: true,
      caller: caller(),
    })
    expect(declareRootRunBudget).toHaveBeenCalledWith(
      "execution:job:rerun-1",
      { tokens: 500, deadlineMs: 0 },
      { fresh: true }
    )
  })

  it("declares nothing for a nested caller: the tree above already holds the budget", async () => {
    nesting({ tokenBudget: 500 })
    await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller({ parentDepth: 1, parentSubagentId: "parent-run" }),
    })
    expect(declareRunBudget).not.toHaveBeenCalled()
    expect(declareRootRunBudget).not.toHaveBeenCalled()
  })

  it("never retries guard rejections (resolved rejection results)", async () => {
    nesting({ dispatchMaxRetries: 2 })
    mockDispatch.mockResolvedValue({
      text: "Dispatch refused — cycle",
      channel: "text",
      toolsAvailable: false,
      finishReason: "rejected",
      rejection: { reason: "cycle", message: "Dispatch refused — cycle" },
      errorEnvelope: {
        code: "rejection-cycle",
        retryable: false,
        message: "Dispatch refused — cycle",
      },
    })

    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })

    expect(mockDispatch).toHaveBeenCalledTimes(1)
    expect(handle.text).toBe("[coder] Dispatch refused — cycle")
    expect(runs()[0].status).toBe("rejected")
  })

  it("tool-free background runs retry inside the parked promise", async () => {
    nesting({ dispatchMaxRetries: 1 })
    mockDispatch
      .mockRejectedValueOnce(new Error("429 rate limit exceeded"))
      .mockResolvedValueOnce(ok("late win"))

    await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: false,
      background: true,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    const parked = mockStartBackground.mock.calls[0][2]
    await jest.advanceTimersByTimeAsync(10_000)
    const settled = await parked

    expect(settled).toMatchObject({ text: "late win" })
    expect(mockDispatch).toHaveBeenCalledTimes(2)
    expect(runs()[0]).toMatchObject({ status: "completed", retryCount: 1 })
  })
})

describe("startDispatchRun — approval route threading", () => {
  it("passes the approval route for the child's ephemeral session", async () => {
    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-9",
      caller: caller(),
    })
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({
      _approvalRoute: {
        parentSessionId: "chat-9",
        rootSessionId: "chat-9",
        runId: handle.runId,
        subagentId: "coder",
        backgrounded: false,
      },
    })
  })

  it("records the root for a subagent dispatched by a subagent", async () => {
    const { registerSubagentApprovalRoute, __clearAllSubagentApprovalRoutesForTesting } =
      await import("./subagent-approval-routes")
    registerSubagentApprovalRoute("eph-parent", {
      parentSessionId: "chat-9",
      runId: "run-parent",
      subagentId: "planner",
      backgrounded: false,
    })
    try {
      await startDispatchRun({
        subagentId: "coder",
        prompt: "p",
        toolsEnabled: true,
        background: false,
        parentSessionId: "eph-parent",
        caller: caller(),
      })
      expect(mockDispatch.mock.calls[0][2]).toMatchObject({
        _approvalRoute: { parentSessionId: "eph-parent", rootSessionId: "chat-9" },
      })
    } finally {
      __clearAllSubagentApprovalRoutesForTesting()
    }
  })

  it("journals the root of a backgrounded grandchild and honours an explicit one", async () => {
    const handle = await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: true,
      parentSessionId: "eph-gone",
      rootSessionId: "chat-9",
      caller: caller(),
    })
    expect(mockStartBackground).toHaveBeenCalledWith(
      handle.runId,
      expect.objectContaining({ sessionId: "eph-gone", rootSessionId: "chat-9" }),
      expect.any(Promise),
      expect.anything(),
      expect.anything()
    )
    await mockStartBackground.mock.calls[0][2]
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({
      _approvalRoute: { parentSessionId: "eph-gone", rootSessionId: "chat-9" },
    })
  })

  it("journals no root for a top-level dispatch", async () => {
    await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: true,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    expect(mockStartBackground.mock.calls[0][1]).not.toHaveProperty("rootSessionId")
    await mockStartBackground.mock.calls[0][2]
  })
})

describe("resolveCaller / loadNesting", () => {
  it("derives the top-level caller from settings (incl. retry knob default)", async () => {
    nesting({ timeoutMs: 60_000 })
    const c = await resolveCaller("chat-1")
    expect(c).toMatchObject({ parentDepth: 0, maxDepth: 2, parentChain: [] })
    // The deadline is the run tree's, bound when the first child launches.
    expect(c.deadlineMs).toBeUndefined()
    await expect(loadNesting()).resolves.toMatchObject({ dispatchMaxRetries: 1 })
  })

  it("resolves a running subagent's registered context", async () => {
    registerDispatchContext("sub-session", {
      depth: 1,
      maxDepth: 3,
      parentChain: ["root"],
      selfRunId: "run-A",
    })
    await expect(resolveCaller("sub-session")).resolves.toMatchObject({
      parentDepth: 1,
      maxDepth: 3,
      parentChain: ["root"],
      parentSubagentId: "run-A",
    })
  })

  it("falls back to defaults when settings are unreadable", async () => {
    mockGetSettings.mockRejectedValue(new Error("no db"))
    await expect(loadNesting()).resolves.toMatchObject({
      maxDepth: 2,
      dispatchMaxRetries: 1,
    })
  })
})

describe("resolveCaller / loadNesting, concurrency cap", () => {
  it("defaults the cap to 0 (unlimited) and normalises junk values", async () => {
    nesting({})
    await expect(loadNesting()).resolves.toMatchObject({ maxConcurrent: 0 })
    nesting({ maxConcurrent: -4 })
    await expect(loadNesting()).resolves.toMatchObject({ maxConcurrent: 0 })
    nesting({ maxConcurrent: 3.7 })
    await expect(loadNesting()).resolves.toMatchObject({ maxConcurrent: 3 })
  })

  it("threads the cap to the top-level caller and to a nested caller alike", async () => {
    nesting({ maxConcurrent: 2 })
    await expect(resolveCaller("chat-cap")).resolves.toMatchObject({ maxConcurrent: 2 })
    registerDispatchContext("sub-cap", {
      depth: 1,
      maxDepth: 3,
      parentChain: ["root"],
      selfRunId: "run-B",
    })
    await expect(resolveCaller("sub-cap")).resolves.toMatchObject({
      parentDepth: 1,
      maxConcurrent: 2,
    })
  })

  it("falls back to an unlimited cap when settings are unreadable", async () => {
    mockGetSettings.mockRejectedValue(new Error("no db"))
    await expect(loadNesting()).resolves.toMatchObject({ maxConcurrent: 0 })
  })
})

describe("startDispatchRun, per-call model override", () => {
  const caller: ResolvedCaller = {
    parentDepth: 0,
    maxDepth: 2,
    parentChain: [],
    maxConcurrent: 0,
  }

  it("overlays the model on the resolved definition for this run only", async () => {
    mockGetDef.mockReturnValue({
      id: "coder",
      name: "coder",
      description: "d",
      prompt: "p",
      model: "base",
      provider: "openai",
      cogniaModel: { providerId: "p", modelId: "m" },
      modelRoles: { version: 1, slots: { "subagent.default": { kind: "inherit-primary" } } },
    })
    await startDispatchRun({
      subagentId: "coder",
      prompt: "x",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller,
      model: "fast",
    })
    expect(mockDispatch.mock.calls[0][0]).toMatchObject({
      id: "coder",
      model: "fast",
      provider: "openai",
      cogniaModel: { providerId: "p", modelId: "m" },
      modelRoles: { version: 1, slots: { "subagent.default": { kind: "inherit-primary" } } },
    })
    // The registry's definition is untouched for the next run.
    expect(mockGetDef.mock.results[0].value).toMatchObject({ model: "base" })
  })

  it("cannot overlay a model on a bare SDK id, so the id passes through unchanged", async () => {
    mockGetDef.mockReturnValue(undefined)
    await startDispatchRun({
      subagentId: "sdk-only",
      prompt: "x",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller,
      model: "fast",
    })
    expect(mockDispatch.mock.calls[0][0]).toBe("sdk-only")
  })
})

describe("resolveCaller / cwd inheritance", () => {
  it("carries the caller session's working directory so every child inherits it", async () => {
    mockSessionCwd.mockResolvedValueOnce("/repo/parent")
    await expect(resolveCaller("chat-1")).resolves.toMatchObject({ cwd: "/repo/parent" })
    expect(mockSessionCwd).toHaveBeenCalledWith("chat-1")

    registerDispatchContext("sub-session", {
      depth: 1,
      maxDepth: 3,
      parentChain: ["root"],
      selfRunId: "run-A",
    })
    mockSessionCwd.mockResolvedValueOnce("/repo/child")
    await expect(resolveCaller("sub-session")).resolves.toMatchObject({ cwd: "/repo/child" })
  })

  it("leaves cwd absent when the session names no directory or the read fails", async () => {
    mockSessionCwd.mockResolvedValueOnce(undefined)
    expect(await resolveCaller("chat-1")).not.toHaveProperty("cwd")
    mockSessionCwd.mockRejectedValueOnce(new Error("dexie closed"))
    expect(await resolveCaller("chat-1")).not.toHaveProperty("cwd")
  })

  it("hands the caller's cwd to the dispatched child", async () => {
    await startDispatchRun({
      subagentId: "coder",
      prompt: "build",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller({ cwd: "/repo/parent" }),
    })
    expect(mockDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ id: "coder" }),
      "build",
      expect.objectContaining({ cwd: "/repo/parent" })
    )
    mockDispatch.mockClear()
    await startDispatchRun({
      subagentId: "coder",
      prompt: "build",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    expect(mockDispatch.mock.calls[0][2]).not.toHaveProperty("cwd")
  })
})

describe("durable background admission", () => {
  it("never dispatches or reports started if admission persistence fails", async () => {
    mockAdmission.mockRejectedValueOnce(new Error("journal unavailable"))
    const result = await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: true,
      background: true,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    expect(result.error).toBe("journal unavailable")
    expect(mockDispatch).not.toHaveBeenCalled()
    expect(mockStartBackground).not.toHaveBeenCalled()
    expect(__liveSubagentRunCountForTesting()).toBe(0)
  })

  it("waits for the durable dispatch marker before starting the runtime", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    mockAdmission.mockResolvedValueOnce({
      journal: { recordStart: jest.fn(), recordSettle: jest.fn() },
      markDispatched: jest.fn(() => gate),
      requestCancel: jest.fn(async (): Promise<void> => undefined),
    })
    const result = await startDispatchRun({
      subagentId: "coder",
      prompt: "p",
      toolsEnabled: false,
      background: true,
      parentSessionId: "chat-1",
      caller: caller(),
    })
    expect(result.error).toBeUndefined()
    expect(mockDispatch).not.toHaveBeenCalled()
    release()
    await mockStartBackground.mock.calls[0][2]
    expect(mockDispatch).toHaveBeenCalledWith(
      expect.any(Object),
      "p",
      expect.objectContaining({ _sessionId: `background:${result.runId}` })
    )
  })
})

it("does not retry a background tool-capable attempt after an ambiguous transport failure", async () => {
  nesting({ dispatchMaxRetries: 2 })
  mockDispatch.mockRejectedValueOnce(new Error("429 rate limit exceeded"))
  await startDispatchRun({
    subagentId: "coder",
    prompt: "mutate",
    toolsEnabled: true,
    background: true,
    parentSessionId: "chat-1",
    caller: caller(),
  })
  await mockStartBackground.mock.calls[0][2]
  expect(mockDispatch).toHaveBeenCalledTimes(1)
  expect(runs()[0].status).toBe("failed")
})

it("observes the caller's earlier revision and dispatches while observation is pending", async () => {
  const seen = { runId: "parent", revision: 2 }
  jest.mocked(observeActingAuthority).mockReturnValueOnce(new Promise(() => {}))
  const handle = await startDispatchRun({
    subagentId: "coder",
    prompt: "build",
    toolsEnabled: true,
    background: false,
    parentSessionId: "chat-1",
    caller: { ...caller(), actingAuthority: seen },
  })
  expect(handle.text).toBe("[coder]\ndone")
  expect(observeActingAuthority).toHaveBeenCalledWith("parent", 2, "child-launch")
  expect(mockDispatch).toHaveBeenCalledWith(
    expect.anything(),
    "build",
    expect.objectContaining({ _actingAuthority: seen })
  )
})

describe("resolveCaller / remote workspace inheritance (ADR-0082 D1.2)", () => {
  const BINDING = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }
  const remoteRow = {
    id: "chat-ssh",
    executionContext: {
      location: "local",
      workspaceBinding: BINDING,
      projectId: "",
      projectRoot: "",
      taskWorkspace: { taskId: "t", workspaceKey: "ssh:ssh-1:/srv/app" },
    },
  }

  it("carries the caller's remote folder, a room member's from its room", async () => {
    mockGetSession.mockImplementation(async (id: string) =>
      id === "chat-ssh" || id === "room-1" ? ({ ...remoteRow, id } as never) : undefined
    )
    await expect(resolveCaller("chat-ssh")).resolves.toMatchObject({ remoteWorkspace: BINDING })
    await expect(resolveCaller("room-1::char::coder::turn-1")).resolves.toMatchObject({
      remoteWorkspace: BINDING,
    })
    expect(await resolveCaller("local-chat")).not.toHaveProperty("remoteWorkspace")
  })

  it("refuses to resolve a caller whose row cannot be read, so no child starts locally", async () => {
    mockGetSession.mockRejectedValue(new Error("database closed"))
    await expect(resolveCaller("chat-ssh")).rejects.toMatchObject({
      code: "remote_workspace_inheritance_failed",
    })
  })

  it("hands the folder to the dispatched child, foreground and background", async () => {
    await startDispatchRun({
      subagentId: "coder",
      prompt: "build",
      toolsEnabled: true,
      background: false,
      parentSessionId: "chat-ssh",
      caller: caller({ remoteWorkspace: BINDING }),
    })
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({ _remoteWorkspace: BINDING })
    expect(mockDispatch.mock.calls[0][2]).not.toHaveProperty("cwd")

    mockDispatch.mockClear()
    const background = await startDispatchRun({
      subagentId: "coder",
      prompt: "build",
      toolsEnabled: false,
      background: true,
      parentSessionId: "chat-ssh",
      caller: caller({ remoteWorkspace: BINDING }),
    })
    await mockStartBackground.mock.calls[0][2]
    // The frozen recovery input keeps the folder, so a recovery keeps it too.
    expect((mockAdmission.mock.calls[0] as unknown[])[0]).toMatchObject({
      recovery: { caller: { remoteWorkspace: BINDING } },
    })
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({
      _remoteWorkspace: BINDING,
      _sessionId: `background:${background.runId}`,
    })
  })
})
