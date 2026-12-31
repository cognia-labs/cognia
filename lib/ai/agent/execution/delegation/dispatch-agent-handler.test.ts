jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalDerivedHistory: jest.fn(async (_sessionId: unknown, messages: unknown[]) => ({
    messages,
    visibilityDigest: "test-visibility",
    withheldMessageIds: [],
    readers: [],
  })),
}))
import { preparePersonalDerivedHistory } from "@/lib/execution/personal-visibility"

import { runDispatchAgentTool, releaseDispatchStateForSession } from "./dispatch-agent-handler"
import { dispatchSubagent } from "@/lib/plugin/agent-sdk/dispatch"
import {
  registerKnowledgeAccessForSession,
  getKnowledgeAccessForSession,
} from "@/lib/knowledge-base/runtime/session-reader"
import { getDispatchableSubagentDef } from "@/lib/agent/builtin-catalog/projection"
import { getSettings } from "@/lib/db/settings"
import { getSession } from "@/lib/db/sessions"
import {
  registerDispatchContext,
  recordResolvedPermissionCeiling,
  getResolvedPermissionCeiling,
  __clearAllDispatchContextsForTesting,
} from "./dispatch-context-registry"
import {
  __clearRendererBackgroundRunsForTesting,
  cancelRendererBackgroundRun,
  countRunningRendererBackgroundRuns,
} from "@/lib/background-tasks/renderer-subagent-registry"
import { useSubagentRuntimeStore } from "@/stores/agent/subagent-runtime-store"
import {
  requestCancelSubagentRun,
  __liveSubagentRunCountForTesting,
} from "./subagent-cancel-registry"
import type { PluginSubagentDispatchResult } from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import { startToolExecutionRun } from "@/lib/execution/acting-authority"
import { getExecutionRun } from "@/lib/db/execution-runs"
import { getExecutionBroker } from "@/lib/execution/broker"

// These routing tests have no browser database. Real journal/identity/Lark
// behavior is exercised by dispatch-run.identity.test.ts.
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
jest.mock("@/lib/db/execution-runs", () => ({
  getExecutionRun: jest.fn(async () => undefined),
}))
// The run tree's ledger is exercised by run-ledger.test.ts and dispatch-run.test.ts.
jest.mock("@/lib/execution/run-ledger", () => ({
  declareRootRunBudget: jest.fn(async () => true),
  declareRunBudget: jest.fn(async () => async () => undefined),
  readRunBudget: jest.fn(async () => undefined),
  runBudgetRefusal: jest.fn(async () => undefined),
}))

/** Spin the event loop until `pred()` is truthy or attempts run out. */
async function waitFor<T>(pred: () => T | undefined, attempts = 100): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    const v = pred()
    if (v) return v
    await new Promise((r) => setTimeout(r, 0))
  }
  throw new Error("waitFor: condition never met")
}

jest.mock("@/lib/plugin/agent-sdk/dispatch", () => ({
  __esModule: true,
  dispatchSubagent: jest.fn(),
}))
jest.mock("@/lib/agent/builtin-catalog/projection", () => ({
  __esModule: true,
  getDispatchableSubagentDef: jest.fn(),
}))
jest.mock("@/lib/db/settings", () => ({
  __esModule: true,
  getSettings: jest.fn(),
}))
jest.mock("@/lib/db/sessions", () => ({
  __esModule: true,
  getSession: jest.fn(),
}))
// The caller's cwd resolver reads the session row too. Mocked so the ceiling
// tests can keep asserting that the ceiling path itself never touches Dexie.
jest.mock("@/lib/workspace/session-cwd", () => ({
  __esModule: true,
  resolveSessionCwd: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/registries/subagent-registry", () => {
  const getSubagent = (id: string) => ({
    id,
    name: id,
    description: "Test agent",
    prompt: "Test prompt",
  })
  return { getSubagent, getSubagentEntry: (id: string) => ({ entry: getSubagent(id) }) }
})
jest.mock("@/lib/background-tasks/redispatch", () => ({
  captureBackgroundDispatchRecovery: jest.fn(async (input) => ({
    version: 1,
    phase: "accepted",
    namespaceId: "test-db",
    hostId: "test-host",
    contextFingerprint: "test-context",
    sideEffect: "non-idempotent",
    ...input,
  })),
}))
jest.mock("@/lib/db/background-tasks", () => ({
  __esModule: true,
  admitBackgroundDispatch: jest.fn(async () => ({
    journal: { recordStart: jest.fn(), recordSettle: jest.fn(async () => undefined) },
    markDispatched: jest.fn(async () => undefined),
    requestCancel: jest.fn(async () => undefined),
  })),
  createDexieBackgroundTaskJournal: () => ({
    recordStart: jest.fn(),
    recordSettle: jest.fn(),
    list: jest.fn(async () => []),
    get: jest.fn(async () => undefined),
    update: jest.fn(async () => undefined),
    clearSettled: jest.fn(async () => undefined),
  }),
  getBackgroundTaskRecord: jest.fn(),
  updateBackgroundTaskRecord: jest.fn(async () => undefined),
  listBackgroundTaskRecords: jest.fn(async () => []),
  interruptBackgroundTasksOnBoot: jest.fn(async () => []),
}))
import {
  admitBackgroundDispatch,
  getBackgroundTaskRecord,
  updateBackgroundTaskRecord,
} from "@/lib/db/background-tasks"
const mockGetRecord = getBackgroundTaskRecord as jest.MockedFunction<typeof getBackgroundTaskRecord>
const mockUpdateRecord = updateBackgroundTaskRecord as jest.MockedFunction<
  typeof updateBackgroundTaskRecord
>

const mockDispatch = dispatchSubagent as jest.MockedFunction<typeof dispatchSubagent>
const mockGetDef = getDispatchableSubagentDef as jest.MockedFunction<
  typeof getDispatchableSubagentDef
>
const mockGetSettings = getSettings as jest.MockedFunction<typeof getSettings>
const mockGetSession = getSession as jest.MockedFunction<typeof getSession>

const ok = (text: string, runId = "child-1"): PluginSubagentDispatchResult => ({
  text,
  channel: "sidecar",
  toolsAvailable: true,
  runId,
})

beforeEach(() => {
  jest.clearAllMocks()
  __clearAllDispatchContextsForTesting()
  __clearRendererBackgroundRunsForTesting()
  useSubagentRuntimeStore.getState().clearRuntime()
  mockGetDef.mockReturnValue(undefined)
  mockGetSettings.mockResolvedValue({
    subagentNesting: { enabled: true, maxDepth: 2, tokenBudget: 0, timeoutMs: 0 },
  } as never)
  mockGetSession.mockResolvedValue(undefined)
  mockDispatch.mockResolvedValue(ok("done"))
})

describe("runDispatchAgentTool — call modes", () => {
  it("checks the consuming root after a child completes, including a requester joining mid-child", async () => {
    let secondRequester = false
    mockDispatch.mockImplementationOnce(async () => {
      secondRequester = true
      return ok("PRIVATE_CHILD_RESULT")
    })
    jest.mocked(preparePersonalDerivedHistory).mockImplementationOnce(
      async (_session, messages) =>
        ({
          messages: messages.map((message) =>
            secondRequester
              ? { ...message, content: "[Withheld: personal content of Host owner]" }
              : message
          ),
          visibilityDigest: "changed",
          withheldMessageIds: [],
          readers: [],
        }) as never
    )
    const result = await runDispatchAgentTool({
      sessionId: "chat-1",
      executionRunId: "consumer",
      args: { subagentId: "coder", prompt: "read" },
    })
    expect(result).toBe("[Withheld: personal content of Host owner]")
    expect(preparePersonalDerivedHistory).toHaveBeenLastCalledWith(
      "chat-1",
      expect.any(Array),
      expect.objectContaining({
        executionRunId: "consumer",
        runIds: [expect.stringMatching(/^execution:job:/)],
      })
    )
  })

  it("forwards the Host-correlated execution run into dispatch admission", async () => {
    // The launcher reads the child's own row first, then the issuing parent's.
    jest
      .mocked(getExecutionRun)
      .mockImplementation(async (id: string) =>
        id === "issuing-run" ? ({ id } as never) : undefined
      )
    await runDispatchAgentTool({
      sessionId: "chat-1",
      executionRunId: "issuing-run",
      args: { subagentId: "coder", prompt: "build" },
    })
    expect(startToolExecutionRun).toHaveBeenCalledWith(
      "chat-1",
      expect.objectContaining({ parentRunId: "issuing-run" })
    )
  })

  it("errors on unusable args", async () => {
    const out = await runDispatchAgentTool({ sessionId: "s", args: {} })
    expect(out).toMatch(/provide/i)
    expect(mockDispatch).not.toHaveBeenCalled()
  })

  it("dispatches a single subagent at top level (depth 0, empty chain)", async () => {
    const out = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "build" },
    })
    expect(mockDispatch).toHaveBeenCalledTimes(1)
    const [target, prompt, opts] = mockDispatch.mock.calls[0]
    expect(target).toBe("coder") // no inline def → raw id
    expect(prompt).toBe("build")
    expect(opts).toMatchObject({ _depth: 0, _maxDepth: 2, _parentChain: [] })
    // Live-progress sink is wired so the subagent card updates mid-run.
    expect(typeof (opts as { _onEvent?: unknown })._onEvent).toBe("function")
    expect(out).toContain("done")
  })

  it("threads the caller's registered nesting context (depth + parent chain + edge)", async () => {
    registerDispatchContext("sub-session", {
      depth: 1,
      maxDepth: 3,
      parentChain: ["root-agent"],
      selfRunId: "run-A",
    })
    await runDispatchAgentTool({
      sessionId: "sub-session",
      args: { subagentId: "coder", prompt: "x" },
    })
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({
      _depth: 1,
      _maxDepth: 3,
      _parentChain: ["root-agent"],
    })
    // The store run links to the caller's run id as its tree edge.
    const runs = Object.values(useSubagentRuntimeStore.getState().subAgents)
    expect(runs.some((r) => r.parentSubagentId === "run-A" && r.depth === 2)).toBe(true)
  })

  it("threads the top-level caller's resolved permission ceiling to the child", async () => {
    // The chat session resolved to a Read-only ceiling this turn.
    recordResolvedPermissionCeiling("chat-1", { allowedTools: ["Read"], permissionMode: "plan" })
    await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "build" },
    })
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({
      _permissionCeiling: { allowedTools: ["Read"], permissionMode: "plan" },
    })
  })

  it("threads a running subagent caller's resolved ceiling (depth ≥ 1)", async () => {
    registerDispatchContext("sub-session", {
      depth: 1,
      maxDepth: 3,
      parentChain: ["root-agent"],
    })
    recordResolvedPermissionCeiling("sub-session", { allowedTools: ["Read", "Grep"] })
    await runDispatchAgentTool({
      sessionId: "sub-session",
      args: { subagentId: "coder", prompt: "x" },
    })
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({
      _depth: 1,
      _permissionCeiling: { allowedTools: ["Read", "Grep"] },
    })
  })

  it("omits the ceiling when the caller recorded none (no restriction)", async () => {
    await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "build" },
    })
    expect(mockDispatch.mock.calls[0][2]).not.toHaveProperty("_permissionCeiling")
  })

  it("falls back to the session row's permissionMode when no ceiling was recorded", async () => {
    // Belt-and-braces: the parent send never ran resolveSendOptions' ceiling
    // recorder (early return / missing session.id), but the session row itself
    // says plan — the child must still inherit the plan clamp.
    mockGetSession.mockResolvedValue({ id: "chat-1", permissionMode: "plan" } as never)
    await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "build" },
    })
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({
      _permissionCeiling: { permissionMode: "plan" },
    })
  })

  it("a recorded ceiling wins over a divergent session-row mode", async () => {
    recordResolvedPermissionCeiling("chat-1", { permissionMode: "acceptEdits" })
    mockGetSession.mockResolvedValue({ id: "chat-1", permissionMode: "plan" } as never)
    await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "build" },
    })
    // The recorded ceiling is post-clamp and authoritative — never overridden.
    expect(mockDispatch.mock.calls[0][2]).toMatchObject({
      _permissionCeiling: { permissionMode: "acceptEdits" },
    })
    // The row is read once, for the folder the caller works in (ADR-0082
    // D1.2), never for the mode.
    expect(mockGetSession).toHaveBeenCalledTimes(1)
  })

  it("does not synthesize a ceiling from an `auto` session mode (no ACP equivalent)", async () => {
    mockGetSession.mockResolvedValue({ id: "chat-1", permissionMode: "auto" } as never)
    await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "build" },
    })
    expect(mockDispatch.mock.calls[0][2]).not.toHaveProperty("_permissionCeiling")
  })

  it("uses the resolved inline def when available (projected ids)", async () => {
    mockGetDef.mockReturnValue({
      id: "template:x",
      name: "X",
      description: "d",
      prompt: "p",
      allowNesting: true,
    })
    await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "template:x", prompt: "go" },
    })
    expect(mockDispatch.mock.calls[0][0]).toMatchObject({ id: "template:x", allowNesting: true })
  })

  it("fans out in parallel and joins results", async () => {
    mockDispatch.mockImplementation(async (_id, prompt) => ok(`R:${prompt}`))
    const out = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: {
        dispatches: [
          { subagentId: "a", prompt: "one" },
          { subagentId: "b", prompt: "two" },
        ],
      },
    })
    expect(mockDispatch).toHaveBeenCalledTimes(2)
    expect(out).toContain("R:one")
    expect(out).toContain("R:two")
    expect(out).toContain("---")
  })

  it("backgrounds a run and returns a runId, collectable later", async () => {
    let resolveDispatch!: (r: PluginSubagentDispatchResult) => void
    mockDispatch.mockReturnValue(
      new Promise<PluginSubagentDispatchResult>((res) => {
        resolveDispatch = res
      })
    )
    const started = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "long", background: true },
    })
    expect(started).toMatch(/background/i)
    const runIdMatch = started.match(/runId: ([\w-]+)/)
    expect(runIdMatch).toBeTruthy()
    const runId = runIdMatch![1]

    resolveDispatch(ok("late result", runId))
    const collected = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { collect: runId },
    })
    expect(collected).toContain("late result")
  })

  it.each([
    ["until it is done", {}, "late result"],
    ["for a moment, which is only a look", { timeoutMs: 5 }, "still running"],
  ])("lends the turn's place to an agent it collects %s", async (_wait, window, answer) => {
    const broker = getExecutionBroker()
    const lane = { label: "leg", providerId: "p", providerLimit: 1 }
    const chat = await broker.acquire({ kind: "chat", sessionId: "chat-1", ...lane })
    mockDispatch.mockImplementation(async (_target, _prompt, options) => {
      const dispatchRunId = options?._approvalRoute?.runId
      const lease = await broker.acquire({
        kind: "subagent",
        sessionId: "child-1",
        dispatchRunId,
        ...lane,
      })
      lease.release("ok")
      return ok("late result", dispatchRunId)
    })
    const started = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "long", background: true },
    })
    await waitFor(() => broker.list().some((leg) => leg.state === "queued"))
    const collect = started.match(/runId: ([\w-]+)/)![1]
    const collected = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { collect, ...window },
    })
    expect(collected).toContain(answer)
    chat.release("ok")
  })

  it("threads a cancellable abort signal into background dispatches", async () => {
    mockDispatch.mockReturnValue(new Promise<PluginSubagentDispatchResult>(() => {}))
    const started = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "long", background: true },
    })
    const runId = started.match(/runId: ([\w-]+)/)?.[1]
    expect(runId).toBeTruthy()
    // The launcher claims the child before it starts it (X10), so the
    // dispatch begins a few ticks after the tool answered.
    const call = await waitFor(() => mockDispatch.mock.calls[0])
    const signal = call[2]?.abortSignal
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal?.aborted).toBe(false)

    expect(cancelRendererBackgroundRun(runId!)).toBe(true)
    await waitFor(() => signal?.aborted)
    expect(signal?.aborted).toBe(true)
  })

  it("registers every foreground run in the cancel registry and aborting marks it cancelled", async () => {
    // Dispatch hangs until its abort signal fires, then rejects — mirroring a
    // user-cancelled run.
    mockDispatch.mockImplementation(
      (_id, _prompt, opts) =>
        new Promise<PluginSubagentDispatchResult>((_res, rej) => {
          const signal = (opts as { abortSignal?: AbortSignal }).abortSignal
          signal?.addEventListener("abort", () => rej(new Error("aborted by user")))
        })
    )
    const pending = runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "long" },
    })

    // The foreground run is registered (Abort button can reach it) and running.
    // (__liveSubagentRunCountForTesting is process-global; assert the delta, not an absolute.)
    const running = await waitFor(() =>
      Object.values(useSubagentRuntimeStore.getState().subAgents).find(
        (r) => r.status === "running"
      )
    )
    const liveBefore = __liveSubagentRunCountForTesting()
    expect(liveBefore).toBeGreaterThanOrEqual(1)

    expect(requestCancelSubagentRun(running.id)).toBe(true)
    const out = await pending
    // Cancellation renders as a terse model-facing note (v2.1.199 semantics),
    // not the raw abort error text.
    expect(out).toMatch(/\[coder\] cancelled\./)

    // Aborted → cancelled, NOT failed; and the registry entry is cleaned up.
    const runs = Object.values(useSubagentRuntimeStore.getState().subAgents)
    expect(runs.some((r) => r.status === "cancelled")).toBe(true)
    expect(runs.some((r) => r.status === "failed")).toBe(false)
    expect(__liveSubagentRunCountForTesting()).toBe(liveBefore - 1)
  })

  it("returns a clear message when collecting an unknown run", async () => {
    const out = await runDispatchAgentTool({ sessionId: "chat-1", args: { collect: "ghost" } })
    expect(out).toMatch(/no background run/i)
  })

  describe("resume mode", () => {
    const finishedRecord = (over: Record<string, unknown> = {}) =>
      ({
        runId: "orig-1",
        kind: "subagent",
        subagentId: "coder",
        prompt: "audit the auth flow",
        sessionId: "chat-1",
        host: "renderer",
        status: "done",
        startedAt: 1000,
        settledAt: 2000,
        resultText: "found 3 issues",
        toolsEnabled: false,
        ...over,
      }) as never

    it.each(["error_max_turns", "error_max_budget_usd"])(
      "collects and resumes budget-exhausted background work (%s)",
      async (finishReason) => {
        mockGetDef.mockReturnValue({
          id: "coder",
          name: "coder",
          description: "d",
          prompt: "investigate",
        } as never)
        mockDispatch.mockImplementationOnce(async (_target, _prompt, opts) => ({
          ...ok("verified entrypoint; callers unchecked", opts?._runId),
          finishReason,
        }))
        const started = await runDispatchAgentTool({
          sessionId: "chat-1",
          args: { subagentId: "coder", prompt: "trace callers", background: true },
        })
        const runId = started.match(/runId: ([^)]+)/)?.[1]
        expect(runId).toBeDefined()
        const collected = await runDispatchAgentTool({
          sessionId: "chat-1",
          args: { collect: runId },
        })
        expect(collected).toContain("incomplete")
        expect(collected).toContain(`resume:${JSON.stringify(runId)}`)
        expect(Object.values(useSubagentRuntimeStore.getState().subAgents)).toEqual([
          expect.objectContaining({
            id: runId,
            status: "failed",
            errorEnvelope: expect.objectContaining({ code: "budget-exhausted" }),
          }),
        ])
        mockGetRecord.mockResolvedValue(
          finishedRecord({ runId, status: "error", prompt: "trace callers", resultText: collected })
        )
        const resumed = await runDispatchAgentTool({
          sessionId: "chat-1",
          args: { resume: runId, prompt: "continue checking callers" },
        })
        expect(resumed).toContain("done")
        expect(mockDispatch.mock.calls[1][1]).toContain("verified entrypoint; callers unchecked")
        expect(mockDispatch.mock.calls[1][1]).toContain("trace callers")
      }
    )

    it.each(["done", "error"])(
      "resumes a %s run with the prior prompt + partial findings",
      async (status) => {
        mockGetRecord.mockResolvedValue(finishedRecord({ status, mode: "foreground" }))
        mockGetDef.mockReturnValue({ id: "coder", name: "coder", description: "d" } as never)
        mockDispatch.mockResolvedValue(ok("follow-up outcome"))

        const out = await runDispatchAgentTool({
          sessionId: "chat-1",
          args: { resume: "orig-1", prompt: "fix issue 2" },
        })

        expect(out).toContain("follow-up outcome")
        expect(out).toContain("[coder (resumed)]")
        const [, framedPrompt, opts] = mockDispatch.mock.calls[0]
        expect(framedPrompt).toContain("You previously worked on this task:")
        expect(framedPrompt).toContain("audit the auth flow")
        expect(framedPrompt).toContain("found 3 issues")
        expect(framedPrompt).toContain("fix issue 2")
        // The original run's tool flag is inherited when not overridden.
        expect(opts).toMatchObject({ toolsEnabled: false })
        // Provenance: original row linked to the continuation.
        expect(mockUpdateRecord).toHaveBeenCalledWith(
          "orig-1",
          expect.objectContaining({ resumedByRunId: expect.any(String) })
        )
      }
    )

    it.each([true, false])(
      "leaves the original recoverable when the continuation never began (background: %s)",
      async (background) => {
        mockGetRecord.mockResolvedValue(finishedRecord({ status: "interrupted" }))
        mockGetDef.mockReturnValue({ id: "coder", name: "coder", description: "d" } as never)
        if (background) {
          jest.mocked(admitBackgroundDispatch).mockRejectedValueOnce(new Error("disk full"))
        } else jest.mocked(startToolExecutionRun).mockRejectedValueOnce(new Error("disk full"))
        const out = await runDispatchAgentTool({
          sessionId: "chat-1",
          args: { resume: "orig-1", prompt: "go on", background },
        })
        expect(out).toContain("disk full")
        expect(mockDispatch).not.toHaveBeenCalled()
        expect(mockUpdateRecord).not.toHaveBeenCalledWith(
          "orig-1",
          expect.objectContaining({ resumedByRunId: expect.anything() })
        )
      }
    )

    it("refuses to resume unknown / running / def-less runs with readable messages", async () => {
      mockGetRecord.mockResolvedValue(undefined)
      expect(
        await runDispatchAgentTool({ sessionId: "chat-1", args: { resume: "ghost", prompt: "x" } })
      ).toMatch(/no background run "ghost"/i)

      mockGetRecord.mockResolvedValue(finishedRecord({ status: "running" }))
      expect(
        await runDispatchAgentTool({ sessionId: "chat-1", args: { resume: "orig-1", prompt: "x" } })
      ).toMatch(/still running/i)

      mockGetRecord.mockResolvedValue(finishedRecord())
      mockGetDef.mockReturnValue(undefined)
      expect(
        await runDispatchAgentTool({ sessionId: "chat-1", args: { resume: "orig-1", prompt: "x" } })
      ).toMatch(/no longer available/i)
      expect(mockDispatch).not.toHaveBeenCalled()
    })

    it("resume without a prompt surfaces the parse error", async () => {
      const out = await runDispatchAgentTool({ sessionId: "chat-1", args: { resume: "orig-1" } })
      expect(out).toMatch(/requires a non-empty `prompt`/)
    })
  })

  it("surfaces a rejection result and records it as rejected", async () => {
    mockDispatch.mockResolvedValue({
      text: "Dispatch refused — max nesting depth (2) reached.",
      channel: "text",
      toolsAvailable: false,
      runId: "child-1",
      rejection: {
        reason: "max-depth",
        message: "Dispatch refused — max nesting depth (2) reached.",
      },
      depthExhausted: true,
    })
    const out = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "deep" },
    })
    expect(out).toMatch(/max nesting depth/i)
    const runs = Object.values(useSubagentRuntimeStore.getState().subAgents)
    expect(runs.some((r) => r.status === "rejected")).toBe(true)
  })

  it("records a thrown dispatch as failed and surfaces the error", async () => {
    mockDispatch.mockRejectedValue(new Error("kaboom"))
    const out = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "x" },
    })
    expect(out).toContain("kaboom")
    const runs = Object.values(useSubagentRuntimeStore.getState().subAgents)
    expect(runs.some((r) => r.status === "failed")).toBe(true)
  })

  it("releaseDispatchStateForSession drops the knowledge scope AND the resolved ceiling", () => {
    registerKnowledgeAccessForSession("chat-xyz", { knowledgeBaseIds: ["kb"] })
    recordResolvedPermissionCeiling("chat-xyz", { allowedTools: ["Read"] })
    expect(getResolvedPermissionCeiling("chat-xyz")).toBeDefined()
    releaseDispatchStateForSession("chat-xyz")
    expect(getResolvedPermissionCeiling("chat-xyz")).toBeUndefined()
    expect(getKnowledgeAccessForSession("chat-xyz")).toBeUndefined()
  })
})

describe("runDispatchAgentTool — fan-out concurrency", () => {
  // Track peak concurrent dispatches so we can distinguish serialized from
  // parallel fan-out without depending on wall-clock timing.
  const trackingDispatch = () => {
    let active = 0
    let peak = 0
    mockDispatch.mockImplementation(async (_id, prompt) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 0))
      active -= 1
      return ok(`R:${prompt}`)
    })
    return () => peak
  }

  const twoDispatches = {
    dispatches: [
      { subagentId: "a", prompt: "one" },
      { subagentId: "b", prompt: "two" },
    ],
  }

  it("keeps fan-out parallel under a token budget: siblings meet on the run's ledger instead", async () => {
    mockGetSettings.mockResolvedValue({
      subagentNesting: { enabled: true, maxDepth: 2, tokenBudget: 100, timeoutMs: 0 },
    } as never)
    const peak = trackingDispatch()
    const out = await runDispatchAgentTool({ sessionId: "chat-finite", args: twoDispatches })
    expect(peak()).toBe(2)
    expect(out).toContain("R:one")
    expect(out).toContain("R:two")
  })

  it("keeps parallel fan-out without a budget (peak concurrency 2)", async () => {
    // Default beforeEach settings carry tokenBudget: 0 (unlimited).
    const peak = trackingDispatch()
    await runDispatchAgentTool({ sessionId: "chat-unlimited", args: twoDispatches })
    expect(peak()).toBe(2)
  })
})

describe("runDispatchAgentTool, cancel / multi-collect / model / width", () => {
  const startBackground = async (sessionId = "chat-1"): Promise<string> => {
    const started = await runDispatchAgentTool({
      sessionId,
      args: { subagentId: "coder", prompt: "long", background: true },
    })
    const runId = started.match(/runId: ([\w-]+)/)?.[1]
    expect(runId).toBeTruthy()
    return runId!
  }

  it("cancel aborts a live background run and reports it", async () => {
    // Like the real executor, the dispatch settles (rejects) once its signal
    // aborts, which is what lets the background registry retire the run.
    mockDispatch.mockImplementation(
      (_id, _prompt, opts) =>
        new Promise<PluginSubagentDispatchResult>((_resolve, reject) => {
          opts?.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")))
        })
    )
    const runId = await startBackground()
    const call = await waitFor(() => mockDispatch.mock.calls[0])
    const signal = call[2]?.abortSignal
    expect(signal?.aborted).toBe(false)
    const out = await runDispatchAgentTool({ sessionId: "chat-1", args: { cancel: runId } })
    expect(out).toContain(`Cancelled run "${runId}"`)
    expect(signal?.aborted).toBe(true)
    expect(useSubagentRuntimeStore.getState().subAgents[runId]?.status).toBe("cancelled")
    // The aborted dispatch settles on its own and the registry retires the run.
    await waitFor(() => (countRunningRendererBackgroundRuns() === 0 ? true : undefined))
    // A second cancel finds nothing live.
    const again = await runDispatchAgentTool({ sessionId: "chat-1", args: { cancel: runId } })
    expect(again).toContain("Could not cancel background run")
  })

  it("cancel with an unknown id is a readable line, not a throw", async () => {
    const out = await runDispatchAgentTool({ sessionId: "chat-1", args: { cancel: ["ghost"] } })
    expect(out).toContain('Could not cancel background run "ghost"')
  })

  it("collect with a timeout reports still-running runs as pending, then answers later", async () => {
    const resolvers: Array<(r: PluginSubagentDispatchResult) => void> = []
    mockDispatch.mockImplementation(
      () =>
        new Promise<PluginSubagentDispatchResult>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const first = await startBackground()
    const second = await startBackground()
    const pending = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { collect: [first, second], timeoutMs: 5 },
    })
    expect(pending).toContain(`Run "${first}" is still running`)
    expect(pending).toContain(`Run "${second}" is still running`)
    expect(pending).toContain(`cancel:"${second}"`)

    resolvers[0](ok("first done", first))
    const partial = await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { collect: [first, second], timeoutMs: 20 },
    })
    expect(partial).toContain("first done")
    expect(partial).toContain(`Run "${second}" is still running`)
    // Order follows the model's list, not settle order.
    expect(partial.indexOf("first done")).toBeLessThan(partial.indexOf(second))
    resolvers[1](ok("second done", second))
  })

  it("collect of several ids without a timeout awaits all of them", async () => {
    mockDispatch.mockResolvedValue(ok("quick"))
    const a = await startBackground()
    const b = await startBackground()
    const out = await runDispatchAgentTool({ sessionId: "chat-1", args: { collect: [a, b] } })
    expect(out.split("---").length).toBe(2)
    expect(out).toContain("quick")
  })

  it("overlays a per-call model onto the resolved definition for that run only", async () => {
    mockGetDef.mockReturnValue({
      id: "coder",
      name: "coder",
      description: "writes code",
      prompt: "You write code.",
      model: "default-model",
    })
    await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "x", model: "fast-model" },
    })
    expect(mockDispatch.mock.calls[0][0]).toMatchObject({ id: "coder", model: "fast-model" })
    await runDispatchAgentTool({ sessionId: "chat-1", args: { subagentId: "coder", prompt: "y" } })
    expect(mockDispatch.mock.calls[1][0]).toMatchObject({ id: "coder", model: "default-model" })
  })

  it("leaves an SDK-registered id untouched when no inline definition exists to overlay", async () => {
    mockGetDef.mockReturnValue(undefined)
    await runDispatchAgentTool({
      sessionId: "chat-1",
      args: { subagentId: "coder", prompt: "x", model: "fast-model" },
    })
    expect(mockDispatch.mock.calls[0][0]).toBe("coder")
  })

  it("bounds fan-out width by subagentNesting.maxConcurrent", async () => {
    mockGetSettings.mockResolvedValue({
      subagentNesting: {
        enabled: true,
        maxDepth: 2,
        tokenBudget: 0,
        timeoutMs: 0,
        maxConcurrent: 1,
      },
    } as never)
    let active = 0
    let peak = 0
    mockDispatch.mockImplementation(async (_id, prompt) => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise((r) => setTimeout(r, 0))
      active -= 1
      return ok(`R:${prompt}`)
    })
    const out = await runDispatchAgentTool({
      sessionId: "chat-width",
      args: {
        dispatches: [
          { subagentId: "a", prompt: "one" },
          { subagentId: "b", prompt: "two" },
          { subagentId: "c", prompt: "three" },
        ],
      },
    })
    expect(peak).toBe(1)
    expect(out).toContain("R:three")
  })

  it("refuses cross-session cancel and collect without touching the owning run (F01, F02)", async () => {
    let resolveRun!: (r: PluginSubagentDispatchResult) => void
    let aborted = false
    mockDispatch.mockImplementationOnce(
      (_id, _prompt, opts) =>
        new Promise((resolve) => {
          opts?.abortSignal?.addEventListener("abort", () => {
            aborted = true
          })
          resolveRun = resolve
        })
    )

    const started = await runDispatchAgentTool({
      sessionId: "session-owner",
      args: { subagentId: "coder", prompt: "secret task", background: true },
    })
    const runId = started.match(/runId: ([^\s)]+)/)![1]
    await waitFor(() => resolveRun)

    // Unrelated session cannot cancel
    const deniedCancel = await runDispatchAgentTool({
      sessionId: "session-other",
      args: { cancel: runId },
    })
    expect(deniedCancel).toContain("Could not cancel")
    expect(aborted).toBe(false)

    // Resolve the run, then verify unrelated session cannot collect or consume it
    resolveRun(ok("owner-only-result"))
    const deniedCollect = await runDispatchAgentTool({
      sessionId: "session-other",
      args: { collect: runId },
    })
    expect(deniedCollect).toContain(`No background run "${runId}" found.`)

    // Owner still collects its live result intact
    const ownerCollect = await runDispatchAgentTool({
      sessionId: "session-owner",
      args: { collect: runId },
    })
    expect(ownerCollect).toContain("owner-only-result")
  })

  it("allows same-tree nested child to cancel/collect while refusing unrelated execution root (F01, F02)", async () => {
    const mockGetRun = getExecutionRun as jest.MockedFunction<typeof getExecutionRun>
    mockGetRun.mockImplementation(async (id) => {
      if (id === "root-A") return { id: "root-A", sessionId: "chat-A" } as never
      if (id === "execution:job:child-A1")
        return { id: "execution:job:child-A1", parentRunId: "root-A", sessionId: "sub-A1" } as never
      if (id === "execution:job:grandchild-A2")
        return {
          id: "execution:job:grandchild-A2",
          parentRunId: "execution:job:child-A1",
          sessionId: "sub-A1",
        } as never
      if (id === "root-B") return { id: "root-B", sessionId: "chat-B" } as never
      return undefined
    })

    let resolveGrandchild!: (r: PluginSubagentDispatchResult) => void
    mockDispatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGrandchild = resolve
        })
    )
    registerDispatchContext("sub-A1", {
      depth: 1,
      maxDepth: 3,
      parentChain: ["root-agent"],
      selfRunId: "child-A1",
    })
    const started = await runDispatchAgentTool({
      sessionId: "sub-A1",
      executionRunId: "execution:job:child-A1",
      args: { subagentId: "coder", prompt: "nested work", background: true },
    })
    const runId = started.match(/runId: ([^\s)]+)/)![1]
    await waitFor(() => resolveGrandchild)
    resolveGrandchild(ok("nested-output"))

    // Unrelated root-B cannot collect
    const denied = await runDispatchAgentTool({
      sessionId: "chat-B",
      executionRunId: "root-B",
      args: { collect: runId },
    })
    expect(denied).toContain(`No background run "${runId}" found.`)

    // Empty unverified executionRunId fails closed
    const emptyDenied = await runDispatchAgentTool({
      sessionId: "chat-A",
      executionRunId: "",
      args: { collect: runId },
    })
    expect(emptyDenied).toContain(`No background run "${runId}" found.`)

    // Root-A (same execution tree) can collect
    const allowed = await runDispatchAgentTool({
      sessionId: "chat-A",
      executionRunId: "root-A",
      args: { collect: runId },
    })
    expect(allowed).toContain("nested-output")
  })
})
