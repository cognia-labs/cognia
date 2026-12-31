jest.mock("@/lib/execution/agent-state-bridge", () => ({
  syncGoalExecutionRun: jest.fn(async () => undefined),
}))
jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  startToolExecutionRun: jest.fn(async () => ({ id: "admitted-child" })),
  finishToolExecutionRun: jest.fn(async () => undefined),
}))
import type { GoalPermissionResponder, RunGoalLoopInput } from "./goal-headless-runner"
import type { RunAndCaptureOptions } from "@/lib/ai/agent/execution/capture-types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

/** Answers instead of the real lease while a case sets one. */
const workspaceTurn: { current?: unknown } = {}
jest.mock("@/lib/task-workspace/run-lease", () => {
  const actual = jest.requireActual("@/lib/task-workspace/run-lease")
  return {
    ...actual,
    openSendOptionsWorkspaceTurn: async (...args: unknown[]) =>
      workspaceTurn.current ?? actual.openSendOptionsWorkspaceTurn(...args),
  }
})

const getGoalMock = jest.fn()
const recordGoalUsageMock = jest.fn(async (..._args: unknown[]) => null)
jest.mock("@/lib/db/session-usage", () => ({
  recordGoalUsage: (...a: unknown[]) => recordGoalUsageMock(...a),
  swallowUsageWrite: (p: Promise<unknown>) => void p.catch(() => {}),
}))
const getSessionMock = jest.fn()
const resolveSendOptionsMock = jest.fn()
const runCaptureMock = jest.fn()
const buildJudgeMock = jest.fn()
const handleTurnCompleteMock = jest.fn()
const getAllProjectsMock = jest.fn()
const isWorkspaceTrustedMock = jest.fn(async (_path: string) => true)

jest.mock("@/lib/db/goals", () => ({ getGoal: (...a: unknown[]) => getGoalMock(...a) }))
const parkOutcomeMock = jest.fn(async (): Promise<Record<string, unknown>> => ({ kind: "expired" }))
const parkFinishMock = jest.fn(async (..._args: unknown[]) => undefined)
const createUnattendedParkMock = jest.fn((_options: Record<string, unknown>) => ({
  park: () => parkOutcomeMock(),
  finish: (...args: unknown[]) => parkFinishMock(...args),
  runId: () => null,
}))
jest.mock("@/lib/ai/agent/execution/permissions/unattended-park", () => ({
  createUnattendedPark: (options: Record<string, unknown>) => createUnattendedParkMock(options),
}))
jest.mock("@/lib/db/sessions", () => ({ getSession: (...a: unknown[]) => getSessionMock(...a) }))
jest.mock("@/lib/claude/build-options", () => ({
  resolveSendOptions: (...a: unknown[]) => resolveSendOptionsMock(...a),
}))
jest.mock("@/lib/ai/agent/execution/run-and-capture", () => {
  // Define the error class inside the factory — jest hoists mock factories
  // above module-scope declarations, so an outer class would be uninitialized.
  class FakeRunAndCaptureError extends Error {
    code: string
    constructor(message: string, code: string) {
      super(message)
      this.code = code
    }
  }
  return {
    runAndCaptureAssistantReply: (...a: unknown[]) => runCaptureMock(...a),
    RunAndCaptureError: FakeRunAndCaptureError,
  }
})
jest.mock("@/lib/goal/judge-client", () => ({
  buildGoalJudgeClient: (...a: unknown[]) => buildJudgeMock(...a),
}))
// The goal's wall-clock deadline (F21): whether it already passed, and the
// guard that stops a turn running past it.
const expireGoalMock = jest.fn(async (..._args: unknown[]) => false)
const deadlineStops: Array<() => unknown> = []
const releaseDeadlineMock = jest.fn()
jest.mock("@/lib/goal/runtime", () => ({
  getGoalRuntime: () => ({
    expireGoal: (...a: unknown[]) => expireGoalMock(...a),
    guardTurnDeadline: (_goal: unknown, stop: () => unknown) => {
      deadlineStops.push(stop)
      return releaseDeadlineMock
    },
  }),
}))
jest.mock("@/lib/goal/turn-driver", () => ({
  handleTurnComplete: (...a: unknown[]) => handleTurnCompleteMock(...a),
}))
// The owning workspace is read from Dexie (no project store headlessly).
jest.mock("@/lib/db/projects", () => ({
  getAllProjects: () => getAllProjectsMock(),
}))
// Workspace Trust: the gate runs for real over a stand-in Host, which trusts
// every folder unless a case says otherwise.
jest.mock("@/lib/workspace/host-trust", () => ({
  getHostTrustStatus: async (path: string) => ({
    path,
    canonical: path,
    root: path,
    enforce: true,
    restricted: !(await isWorkspaceTrustedMock(path)),
  }),
}))

import { runGoalLoopHeadless } from "./goal-headless-runner"
import {
  __resetClaimedTurnUsageForTesting,
  isTurnUsageClaimed,
} from "@/lib/usage/claimed-turn-usage"
import { RunAndCaptureError } from "@/lib/ai/agent/execution/capture-types"

const activeGoal = {
  id: "g1",
  status: "active",
  generationId: "gen1",
  safeObjective: "do the thing",
  config: { maxTurns: 20 },
}

function input(overrides: Partial<RunGoalLoopInput> = {}): RunGoalLoopInput {
  return {
    sessionId: "s1",
    goalId: "g1",
    appSettings: null,
    signal: new AbortController().signal,
    ...overrides,
  }
}

beforeEach(() => {
  getGoalMock.mockReset()
  getSessionMock.mockReset()
  resolveSendOptionsMock.mockReset()
  runCaptureMock.mockReset()
  buildJudgeMock.mockReset()
  handleTurnCompleteMock.mockReset()
  recordGoalUsageMock.mockClear()
  __resetClaimedTurnUsageForTesting()
  getAllProjectsMock.mockReset().mockResolvedValue([])
  expireGoalMock.mockReset().mockResolvedValue(false)
  releaseDeadlineMock.mockReset()
  deadlineStops.length = 0
  isWorkspaceTrustedMock.mockReset().mockResolvedValue(true)
  getSessionMock.mockResolvedValue({ id: "s1" })
  buildJudgeMock.mockReturnValue({ id: "judge" })
  resolveSendOptionsMock.mockResolvedValue({ model: "m" })
})

describe("runGoalLoopHeadless", () => {
  it("returns the persisted acceptance hold so the scheduler does not retry it", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    runCaptureMock.mockResolvedValue({ text: "Delivered" })
    handleTurnCompleteMock.mockImplementation(async () => {
      getGoalMock.mockResolvedValue({ ...activeGoal, status: "paused", awaitingAcceptance: true })
      return { kind: "exit", exit: "judge_completed", resultingStatus: "paused" }
    })
    expect(await runGoalLoopHeadless(input())).toMatchObject({
      status: "paused",
      awaitingAcceptance: true,
      lastResponse: "Delivered",
    })
  })
  it("returns stopped when the session is missing", async () => {
    getSessionMock.mockResolvedValue(undefined)
    const r = await runGoalLoopHeadless(input())
    expect(r.status).toBe("stopped")
    expect(r.error).toMatch(/Session not found/)
  })

  it("says where the goal stands when no judge client is available", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    buildJudgeMock.mockReturnValue(null)
    const r = await runGoalLoopHeadless(input())
    expect(r).toMatchObject({ status: "active", turns: 0 })
    expect(r.error).toMatch(/judge client/)
  })

  it("judges with the model and provider the goal names", async () => {
    getGoalMock.mockResolvedValue({
      ...activeGoal,
      config: { ...activeGoal.config, judgeModel: "judge-1", judgeProvider: "acme" },
    })
    buildJudgeMock.mockReturnValue(null)
    await runGoalLoopHeadless(input())
    expect(buildJudgeMock.mock.calls[0]?.[2]).toEqual({ model: "judge-1", provider: "acme" })
  })

  it("drives continue → exit and returns the terminal status", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    runCaptureMock
      .mockResolvedValueOnce({ text: "r1", usage: { inputTokens: 3, outputTokens: 4 } })
      .mockResolvedValueOnce({ text: "r2" })
    handleTurnCompleteMock
      .mockResolvedValueOnce({ kind: "continue", userMessage: "keep going" })
      .mockResolvedValueOnce({
        kind: "exit",
        resultingStatus: "completed",
        exit: "judge_done",
        reason: "done",
      })

    const r = await runGoalLoopHeadless(input())
    expect(r.status).toBe("completed")
    expect(r.turns).toBe(2)
    expect(r.lastResponse).toBe("r2")
    // First turn sends the redacted objective; second sends the continuation.
    expect(runCaptureMock.mock.calls[0][1]).toBe("do the thing")
    expect(runCaptureMock.mock.calls[1][1]).toBe("keep going")
    // Each turn registers a "goal" execution leg with the broker.
    expect(runCaptureMock.mock.calls[0][3]).toMatchObject({ execution: { kind: "goal" } })
    // tokensDelta from usage is forwarded to the driver, which books nothing.
    expect(handleTurnCompleteMock.mock.calls[0][0].tokensDelta).toBe(7)
    expect(handleTurnCompleteMock.mock.calls[0][0]).not.toHaveProperty("usage")
  })

  describe("with the scheduled run's send marker (ADR-0288 §7)", () => {
    const settle = jest.fn(async (..._args: unknown[]) => undefined)
    beforeEach(() => {
      settle.mockReset().mockResolvedValue(undefined)
      getGoalMock.mockResolvedValue(activeGoal)
      handleTurnCompleteMock.mockResolvedValue({
        kind: "exit",
        resultingStatus: "completed",
        exit: "judge_done",
        reason: "done",
      })
      workspaceTurn.current = {
        options: { model: "m" },
        lease: { settle },
        executorStop: Promise.resolve(),
        confirmStop: () => undefined,
      }
    })
    afterEach(() => void delete workspaceTurn.current)

    it("saves the mark at the hand-over and repeats only the workspace's closing step", async () => {
      const begin = jest.fn(async (..._args: unknown[]) => undefined)
      const send: RunGoalLoopInput["send"] = {
        begin,
        finish: async (step) => step().catch(() => step()),
      }
      settle.mockRejectedValueOnce(new Error("busy"))
      runCaptureMock.mockImplementationOnce(
        async (_id: string, _prompt: string, _options: unknown, capture: RunAndCaptureOptions) => {
          await capture.beforeDispatch!()
          return { text: "r1" }
        }
      )
      expect(await runGoalLoopHeadless(input({ send }))).toMatchObject({ status: "completed" })
      expect(begin).toHaveBeenCalledWith({ goalId: "g1", sessionId: "s1" })
      expect(runCaptureMock).toHaveBeenCalledTimes(1)
      expect(settle).toHaveBeenCalledTimes(2)
    })

    it("hands back the finished turn's answer when it could not be saved", async () => {
      settle.mockRejectedValue(new Error("disk full"))
      runCaptureMock.mockResolvedValueOnce({ text: "r1" })
      expect(await runGoalLoopHeadless(input())).toMatchObject({
        notSaved: true,
        lastResponse: "r1",
        error: "disk full",
      })
      expect(handleTurnCompleteMock).not.toHaveBeenCalled()
    })
  })

  it("books each turn once, under the goal, naming who served it (F02)", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    getSessionMock.mockResolvedValue({ id: "s1", projectId: "proj-1" })
    getAllProjectsMock.mockResolvedValue([
      { id: "proj-1", name: "proj-1", roots: [] } as unknown as Project,
    ])
    resolveSendOptionsMock.mockResolvedValue({
      model: "claude-sonnet-5-5",
      provider: "anthropic",
      execution: { runtimeAdapter: "claude-agent-sdk" },
    })
    const usage = { inputTokens: 3, outputTokens: 4, totalCostUsd: 0.01 }
    runCaptureMock.mockResolvedValueOnce({ text: "r1", usage })
    handleTurnCompleteMock.mockResolvedValueOnce({
      kind: "exit",
      resultingStatus: "completed",
      exit: "judge_done",
      reason: "done",
    })

    await runGoalLoopHeadless(input())
    const sent = runCaptureMock.mock.calls[0][2] as { turnId?: string }
    // The desktop chat runtime must not book a second, provider-less row.
    expect(sent.turnId).toEqual(expect.any(String))
    expect(isTurnUsageClaimed("s1", sent.turnId)).toBe(true)
    expect(recordGoalUsageMock).toHaveBeenCalledTimes(1)
    expect(recordGoalUsageMock).toHaveBeenCalledWith({
      goalId: "g1",
      turnId: "admitted-child",
      usage,
      providerId: "anthropic",
      model: "claude-sonnet-5-5",
      projectId: "proj-1",
      runId: "admitted-child",
      costAuthority: true,
    })
  })

  it("books a failed turn's billed usage from what the capture streamed", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    resolveSendOptionsMock.mockResolvedValue({ model: "m", provider: "openai" })
    const streamed = { inputTokens: 50, outputTokens: 2 }
    runCaptureMock.mockImplementationOnce(
      async (_s: string, _p: unknown, _o: unknown, cap: { onEvent?: (e: unknown) => void }) => {
        cap.onEvent?.({ type: "usage", usage: streamed })
        throw new RunAndCaptureError("sidecar exited", "sidecar_exited")
      }
    )
    await runGoalLoopHeadless(input())
    expect(recordGoalUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({ goalId: "g1", usage: streamed, providerId: "openai" })
    )
    expect(handleTurnCompleteMock).not.toHaveBeenCalled()
  })

  it("leaves the booking to an injected sender, which books its own row", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    const sendTurn = jest.fn(async () => ({ text: "r1", usage: { inputTokens: 1 } }))
    handleTurnCompleteMock.mockResolvedValueOnce({
      kind: "exit",
      resultingStatus: "completed",
      exit: "judge_done",
      reason: "done",
    })
    await runGoalLoopHeadless(input({ sendTurn: sendTurn as never }))
    expect(recordGoalUsageMock).not.toHaveBeenCalled()
    const sent = (sendTurn.mock.calls[0] as unknown[])[2] as { turnId?: string }
    expect(sent.turnId).toBeUndefined()
  })

  it("stops driving when the goal is already terminal", async () => {
    getGoalMock
      .mockResolvedValueOnce(activeGoal) // initial hard-cap read
      .mockResolvedValueOnce({ ...activeGoal, status: "completed" }) // loop top
    const r = await runGoalLoopHeadless(input())
    expect(r.status).toBe("completed")
    expect(runCaptureMock).not.toHaveBeenCalled()
  })

  it("returns paused when a turn aborts", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    runCaptureMock.mockRejectedValue(new RunAndCaptureError("aborted", "aborted"))
    const r = await runGoalLoopHeadless(input())
    expect(r.status).toBe("paused")
    expect(r.error).toMatch(/aborted/)
  })

  it("returns early when the signal is already aborted", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    const ac = new AbortController()
    ac.abort()
    const r = await runGoalLoopHeadless(input({ signal: ac.signal }))
    expect(r.status).toBe("paused")
    expect(runCaptureMock).not.toHaveBeenCalled()
  })

  it("delivers each turn's captured text via onTurn", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    runCaptureMock.mockResolvedValueOnce({ text: "r1" }).mockResolvedValueOnce({ text: "r2" })
    handleTurnCompleteMock
      .mockResolvedValueOnce({ kind: "continue", userMessage: "keep going" })
      .mockResolvedValueOnce({
        kind: "exit",
        resultingStatus: "completed",
        exit: "judge_done",
        reason: "done",
      })
    const onTurn = jest.fn()
    await runGoalLoopHeadless(input({ onTurn }))
    expect(onTurn).toHaveBeenNthCalledWith(1, "r1", 1, activeGoal)
    expect(onTurn).toHaveBeenNthCalledWith(2, "r2", 2, activeGoal)
  })

  it("pacing: manualContinue holds — the driver exits active after one turn", async () => {
    const manualGoal = { ...activeGoal, config: { maxTurns: 20, manualContinue: true } }
    getGoalMock.mockResolvedValue(manualGoal)
    runCaptureMock.mockResolvedValue({ text: "r1" })
    handleTurnCompleteMock.mockResolvedValue({ kind: "continue", userMessage: "more" })

    const r = await runGoalLoopHeadless(input({ pacing: { enabled: true } }))
    expect(r.status).toBe("active")
    expect(r.error).toBe("held")
    expect(r.turns).toBe(1)
    expect(runCaptureMock).toHaveBeenCalledTimes(1)
  })

  it("pacing: defers by the min interval, then continues", async () => {
    const pacedGoal = { ...activeGoal, config: { maxTurns: 20, continuationIntervalMs: 10_000 } }
    getGoalMock.mockResolvedValue(pacedGoal)
    runCaptureMock.mockResolvedValueOnce({ text: "r1" }).mockResolvedValueOnce({ text: "r2" })
    handleTurnCompleteMock
      .mockResolvedValueOnce({ kind: "continue", userMessage: "more" })
      .mockResolvedValueOnce({
        kind: "exit",
        resultingStatus: "completed",
        exit: "judge_done",
        reason: "done",
      })
    // Turn 1 continues at t=1000 (baseline). The gate then defers until 11000;
    // the sleep advances the clock past the window so the re-check sends.
    let t = 1000
    const now = jest.fn(() => t)
    const sleep = jest.fn().mockImplementation(async () => {
      t = 11_000
    })

    const r = await runGoalLoopHeadless(input({ pacing: { enabled: true, now, sleep } }))
    expect(r.status).toBe("completed")
    expect(r.turns).toBe(2)
    expect(sleep).toHaveBeenCalledWith(10_000)
  })

  it("pacing: falls back to real Date.now + setTimeout when no clock is injected", async () => {
    // A tiny (20 ms) interval so the default timer path is exercised for real
    // without a slow test — one short defer between the two turns.
    const pacedGoal = { ...activeGoal, config: { maxTurns: 20, continuationIntervalMs: 20 } }
    getGoalMock.mockResolvedValue(pacedGoal)
    runCaptureMock.mockResolvedValueOnce({ text: "r1" }).mockResolvedValueOnce({ text: "r2" })
    handleTurnCompleteMock
      .mockResolvedValueOnce({ kind: "continue", userMessage: "more" })
      .mockResolvedValueOnce({
        kind: "exit",
        resultingStatus: "completed",
        exit: "judge_done",
        reason: "done",
      })
    const r = await runGoalLoopHeadless(input({ pacing: { enabled: true } }))
    expect(r.status).toBe("completed")
    expect(r.turns).toBe(2)
  })
})

describe("runGoalLoopHeadless — wall-clock deadline (F21)", () => {
  it("sends no turn once the deadline passed while the loop waited", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    expireGoalMock.mockResolvedValue(true)
    const r = await runGoalLoopHeadless(input())
    expect(r).toMatchObject({ status: "timed_out", exit: "timed_out", turns: 0 })
    expect(expireGoalMock).toHaveBeenCalledWith("g1", "gen1")
    expect(runCaptureMock).not.toHaveBeenCalled()
  })

  it("aborts a turn that runs past the deadline and reports timed_out, not paused", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    runCaptureMock.mockImplementation(
      (_session: unknown, _prompt: unknown, _options: unknown, call: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          call.signal.addEventListener("abort", () =>
            reject(new RunAndCaptureError("aborted", "aborted"))
          )
          // The deadline passes mid-turn.
          deadlineStops[0]!()
        })
    )
    const r = await runGoalLoopHeadless(input())
    expect(r).toMatchObject({ status: "timed_out", exit: "timed_out" })
    expect(handleTurnCompleteMock).not.toHaveBeenCalled()
    expect(releaseDeadlineMock).toHaveBeenCalled()
  })

  it("does not judge a turn that finished after the deadline ended the goal", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    runCaptureMock.mockImplementation(async () => {
      deadlineStops[0]!()
      return { text: "late" }
    })
    const r = await runGoalLoopHeadless(input())
    expect(r).toMatchObject({ status: "timed_out", turns: 1, exit: "timed_out" })
    expect(handleTurnCompleteMock).not.toHaveBeenCalled()
  })

  it("an abort from the run's own signal still pauses the goal", async () => {
    getGoalMock.mockResolvedValue(activeGoal)
    runCaptureMock.mockRejectedValue(new RunAndCaptureError("aborted", "aborted"))
    const r = await runGoalLoopHeadless(input())
    expect(r.status).toBe("paused")
    expect(releaseDeadlineMock).toHaveBeenCalledTimes(1)
  })
})

describe("runGoalLoopHeadless — owning workspace (ADR-0144)", () => {
  function makeProject(id: string): Project {
    return { id, name: id, rootPath: `/repos/${id}` } as unknown as Project
  }

  /** The `activeProject` each resolveSendOptions call received, in order. */
  function resolvedWorkspaces(): Array<Project | null | undefined> {
    return resolveSendOptionsMock.mock.calls.map(
      (call) => (call[0] as { activeProject?: Project | null }).activeProject
    )
  }

  /** One turn that ends the goal, so each case drives exactly one resolution. */
  function oneTurn() {
    getGoalMock.mockResolvedValue(activeGoal)
    runCaptureMock.mockResolvedValue({ text: "r1" })
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      resultingStatus: "completed",
      exit: "judge_done",
      reason: "done",
    })
  }

  it("resolves every turn against the session's workspace, read once", async () => {
    const owning = makeProject("proj-owning")
    getSessionMock.mockResolvedValue({ id: "s1", projectId: "proj-owning" })
    getAllProjectsMock.mockResolvedValue([makeProject("proj-ui"), owning])
    getGoalMock.mockResolvedValue(activeGoal)
    runCaptureMock.mockResolvedValueOnce({ text: "r1" }).mockResolvedValueOnce({ text: "r2" })
    handleTurnCompleteMock
      .mockResolvedValueOnce({ kind: "continue", userMessage: "keep going" })
      .mockResolvedValueOnce({
        kind: "exit",
        resultingStatus: "completed",
        exit: "judge_done",
        reason: "done",
      })

    const r = await runGoalLoopHeadless(input())
    expect(r.status).toBe("completed")
    expect(resolvedWorkspaces()).toEqual([owning, owning])
    // The goal section still rides along with the workspace.
    expect(resolveSendOptionsMock.mock.calls[0][0]).toMatchObject({ activeGoal })
    expect(getAllProjectsMock).toHaveBeenCalledTimes(1)
  })

  it("resolves a bound session through its binding's workspace", async () => {
    const bound = makeProject("proj-bound")
    getSessionMock.mockResolvedValue({
      id: "s1",
      executionContext: { projectId: "proj-bound", location: "local", projectRoot: "/repos/b" },
    })
    getAllProjectsMock.mockResolvedValue([makeProject("proj-ui"), bound])
    oneTurn()

    await runGoalLoopHeadless(input())
    expect(resolvedWorkspaces()).toEqual([bound])
  })

  it("prefers the session's own projectId over its binding's, like resolveSessionWorkspace", async () => {
    const own = makeProject("proj-session")
    getSessionMock.mockResolvedValue({
      id: "s1",
      projectId: "proj-session",
      executionContext: { projectId: "proj-bound", location: "local", projectRoot: "/repos/b" },
    })
    getAllProjectsMock.mockResolvedValue([makeProject("proj-bound"), own])
    oneTurn()

    await runGoalLoopHeadless(input())
    expect(resolvedWorkspaces()).toEqual([own])
  })

  it("stops, and says to rebind, when the session's workspace was deleted (A10)", async () => {
    getSessionMock.mockResolvedValue({ id: "s1", projectId: "proj-gone" })
    getAllProjectsMock.mockResolvedValue([makeProject("proj-ui")])
    oneTurn()

    const r = await runGoalLoopHeadless(input())
    expect(r).toMatchObject({ status: "stopped", turns: 0 })
    expect(r.error).toContain("proj-gone")
    expect(resolvedWorkspaces()).toEqual([])
    expect(runCaptureMock).not.toHaveBeenCalled()
  })

  it("does not read the workspaces for a session that names none", async () => {
    oneTurn()

    await runGoalLoopHeadless(input())
    expect(resolvedWorkspaces()).toEqual([null])
    expect(getAllProjectsMock).not.toHaveBeenCalled()
  })

  it("still drives the goal, with no workspace, when the workspace read fails", async () => {
    getSessionMock.mockResolvedValue({ id: "s1", projectId: "proj-owning" })
    getAllProjectsMock.mockRejectedValue(new Error("db closed"))
    oneTurn()

    const r = await runGoalLoopHeadless(input())
    expect(r.status).toBe("completed")
    expect(resolvedWorkspaces()).toEqual([null])
    expect(runCaptureMock).toHaveBeenCalledTimes(1)
  })

  it("runs every turn in Restricted Mode when the owning workspace is untrusted", async () => {
    isWorkspaceTrustedMock.mockResolvedValue(false)
    const owning = {
      id: "proj-owning",
      name: "proj-owning",
      roots: [{ id: "r1", path: "/repos/owning", isPrimary: true }],
    } as unknown as Project
    getSessionMock.mockResolvedValue({ id: "s1", projectId: "proj-owning" })
    getAllProjectsMock.mockResolvedValue([owning])
    oneTurn()

    await runGoalLoopHeadless(input())
    expect(isWorkspaceTrustedMock).toHaveBeenCalledWith("/repos/owning")
    expect(resolveSendOptionsMock.mock.calls[0][0]).toMatchObject({
      activeProject: owning,
      workspaceRestricted: true,
      trustedWorkspaceRoots: [],
    })
  })

  it("sends the trust proof for a trusted owning workspace", async () => {
    const owning = {
      id: "proj-owning",
      name: "proj-owning",
      roots: [{ id: "r1", path: "/repos/owning", isPrimary: true }],
    } as unknown as Project
    getSessionMock.mockResolvedValue({ id: "s1", projectId: "proj-owning" })
    getAllProjectsMock.mockResolvedValue([owning])
    oneTurn()

    await runGoalLoopHeadless(input())
    expect(resolveSendOptionsMock.mock.calls[0][0]).toMatchObject({
      workspaceRestricted: false,
      trustedWorkspaceRoots: ["/repos/owning"],
    })
  })

  it("fails closed when the owning workspace cannot be read", async () => {
    getSessionMock.mockResolvedValue({ id: "s1", projectId: "proj-owning" })
    getAllProjectsMock.mockRejectedValue(new Error("db closed"))
    oneTurn()

    await runGoalLoopHeadless(input())
    expect(resolveSendOptionsMock.mock.calls[0][0]).toMatchObject({
      activeProject: null,
      workspaceRestricted: true,
    })
  })

  it('resolves with no workspace when the caller passes workspace: "none"', async () => {
    getSessionMock.mockResolvedValue({ id: "s1", projectId: "proj-owning" })
    getAllProjectsMock.mockResolvedValue([makeProject("proj-owning")])
    oneTurn()

    await runGoalLoopHeadless(input({ workspace: "none" }))
    expect(resolvedWorkspaces()).toEqual([null])
    expect(getAllProjectsMock).not.toHaveBeenCalled()
  })

  it("sends the resolved options untouched, so confinement roots match the cwd", async () => {
    // Unlike a scheduled chat run, nothing on the goal path moves the cwd or
    // additional directories after resolution (no task lease, no payload
    // union). The roots build-options derived from them must reach the turn.
    const resolved = {
      model: "m",
      cwd: "/repos/proj-owning",
      additionalDirectories: ["/extra"],
      confinement: { enabled: true, roots: ["/repos/proj-owning", "/extra"] },
    }
    getSessionMock.mockResolvedValue({ id: "s1", projectId: "proj-owning" })
    getAllProjectsMock.mockResolvedValue([makeProject("proj-owning")])
    resolveSendOptionsMock.mockResolvedValue(resolved)
    oneTurn()

    await runGoalLoopHeadless(input())
    expect(runCaptureMock.mock.calls[0][2]).toBe(resolved)
  })
})

describe("runGoalLoopHeadless — unattended permissions", () => {
  /** A capture that asks for each tool in turn, then replies `text`. */
  function captureAsking(tools: string[], text: string) {
    return async (
      _sessionId: string,
      _prompt: unknown,
      _options: unknown,
      cap: { onPermissionRequest?: (req: unknown) => unknown }
    ) => {
      for (const [i, toolName] of tools.entries()) {
        const decision = await cap.onPermissionRequest?.({
          type: "permission_request",
          sessionId: "s1",
          requestId: `req-${toolName}-${i}`,
          toolUseID: `tu-${i}`,
          toolName,
          input: {},
        })
        decisions.push(decision)
      }
      return { text }
    }
  }
  let decisions: unknown[] = []

  beforeEach(() => {
    decisions = []
    getGoalMock.mockResolvedValue(activeGoal)
  })

  it("denies a permission request at once and tells the model why", async () => {
    runCaptureMock.mockImplementation(captureAsking(["Edit"], "Edit needs approval."))
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      exit: "needs_approval",
      resultingStatus: "paused",
      reason: "no approver attached for: Edit",
    })

    await runGoalLoopHeadless(input())
    expect(decisions).toEqual([
      {
        decision: "deny",
        message: expect.stringContaining('Tool "Edit" needs a human approval'),
        attribution: { authority: "system" },
      },
    ])
    expect((decisions[0] as { message: string }).message).toContain("this goal turn")
  })

  it("hands the turn's denied tools to the turn driver and reports the pause", async () => {
    runCaptureMock.mockImplementation(captureAsking(["Edit", "Bash"], "Blocked on approval."))
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      exit: "needs_approval",
      resultingStatus: "paused",
      reason: "no approver attached for: Edit, Bash",
    })

    const r = await runGoalLoopHeadless(input())
    expect(handleTurnCompleteMock.mock.calls[0][0].needsApproval).toEqual(["Edit", "Bash"])
    expect(r).toMatchObject({
      status: "paused",
      turns: 1,
      exit: "needs_approval",
      error: "needs approval: Edit, Bash",
      lastResponse: "Blocked on approval.",
    })
    expect(r.needsApproval).toEqual([
      expect.objectContaining({ requestId: "req-Edit-0", toolName: "Edit" }),
      expect.objectContaining({ requestId: "req-Bash-1", toolName: "Bash" }),
    ])
  })

  it("passes only the current turn's denials, and reports every denial of the run", async () => {
    // Turn 1 is denied Edit but arms the promise check (the driver continues);
    // turn 2 asks for nothing and completes.
    runCaptureMock
      .mockImplementationOnce(captureAsking(["Edit"], "done, Edit not needed"))
      .mockImplementationOnce(captureAsking([], "<promise>SHIPPED</promise>"))
    handleTurnCompleteMock
      .mockResolvedValueOnce({ kind: "continue", userMessage: "emit the promise" })
      .mockResolvedValueOnce({
        kind: "exit",
        exit: "judge_done",
        resultingStatus: "completed",
        reason: "completion promise confirmed",
      })

    const r = await runGoalLoopHeadless(input())
    expect(handleTurnCompleteMock.mock.calls[0][0].needsApproval).toEqual(["Edit"])
    expect(handleTurnCompleteMock.mock.calls[1][0].needsApproval).toEqual([])
    expect(r.status).toBe("completed")
    expect(r.exit).toBe("judge_done")
    // A completed goal is not an approval failure, but the record stays.
    expect(r.error).toBeUndefined()
    expect(r.needsApproval).toEqual([expect.objectContaining({ toolName: "Edit" })])
  })

  it("keeps the denials when the turn fails after one", async () => {
    runCaptureMock.mockImplementation(async (...args: unknown[]) => {
      await captureAsking(["Write"], "")(...(args as Parameters<ReturnType<typeof captureAsking>>))
      throw new Error("sidecar crashed")
    })

    const r = await runGoalLoopHeadless(input())
    expect(r.error).toBe("sidecar crashed")
    expect(r.needsApproval).toEqual([expect.objectContaining({ toolName: "Write" })])
    expect(handleTurnCompleteMock).not.toHaveBeenCalled()
  })

  it("wires the responder into an injected sender too (the connector path)", async () => {
    const sendTurn = jest.fn(captureAsking(["Bash"], "r1"))
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      exit: "needs_approval",
      resultingStatus: "paused",
      reason: "no approver attached for: Bash",
    })

    const r = await runGoalLoopHeadless(input({ sendTurn: sendTurn as never }))
    expect(sendTurn.mock.calls[0][3]).toEqual(
      expect.objectContaining({ onPermissionRequest: expect.any(Function) })
    )
    expect(r.needsApproval).toEqual([expect.objectContaining({ toolName: "Bash" })])
  })

  it("parks for a person when the scheduler marks the run unattended (ADR-0224 A7)", async () => {
    parkOutcomeMock.mockResolvedValueOnce({ kind: "approved", decision: { decision: "allow" } })
    runCaptureMock.mockImplementation(captureAsking(["Edit"], "Edited."))
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      exit: "judge_done",
      resultingStatus: "completed",
      reason: "done",
    })

    const r = await runGoalLoopHeadless(
      input({
        unattended: { label: "Scheduled task: Ship", permissionProfile: { outbound: "deny" } },
      })
    )
    expect(createUnattendedParkMock).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "scheduler", label: "Scheduled task: Ship" })
    )
    expect(decisions).toEqual([{ decision: "allow", attribution: { authority: "human" } }])
    expect(r.needsApproval).toBeUndefined()
    expect(runCaptureMock.mock.calls[0][3]).toEqual(
      expect.objectContaining({ pauseTimeoutWhileAwaitingPermission: true })
    )
    expect(resolveSendOptionsMock.mock.calls[0][0]).toMatchObject({
      capabilityGrants: [
        {
          schemaVersion: 1,
          source: { kind: "goal", id: activeGoal.id },
          permissionProfile: { outbound: "deny" },
        },
      ],
    })
    expect(parkFinishMock).toHaveBeenCalledWith("completed", undefined)
  })

  it("does not park or carry a profile for a run nobody marked unattended", async () => {
    createUnattendedParkMock.mockClear()
    runCaptureMock.mockResolvedValue({ text: "r1" })
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      exit: "judge_done",
      resultingStatus: "completed",
      reason: "done",
    })
    await runGoalLoopHeadless(input())
    expect(createUnattendedParkMock).not.toHaveBeenCalled()
    expect(resolveSendOptionsMock.mock.calls[0][0]).not.toHaveProperty("capabilityGrants")
  })

  it("adds nothing to the result when no tool asked", async () => {
    runCaptureMock.mockResolvedValue({ text: "r1" })
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      exit: "judge_done",
      resultingStatus: "completed",
      reason: "done",
    })

    const r = await runGoalLoopHeadless(input())
    expect(handleTurnCompleteMock.mock.calls[0][0].needsApproval).toEqual([])
    expect(r).toEqual({ status: "completed", turns: 1, lastResponse: "r1", exit: "judge_done" })
  })
})

describe("runGoalLoopHeadless — caller-supplied permission responder", () => {
  /** A capture that asks for each tool in turn, recording each decision. */
  function captureAsking(tools: string[], text: string) {
    return async (
      _sessionId: string,
      _prompt: unknown,
      _options: unknown,
      cap: { onPermissionRequest?: (req: unknown) => unknown }
    ) => {
      for (const [i, toolName] of tools.entries()) {
        decisions.push(
          await cap.onPermissionRequest?.({
            type: "permission_request",
            sessionId: "s1",
            requestId: `req-${toolName}-${i}`,
            toolUseID: `tu-${i}`,
            toolName,
            input: {},
          })
        )
      }
      return { text }
    }
  }
  let decisions: unknown[] = []

  beforeEach(() => {
    decisions = []
    getGoalMock.mockResolvedValue(activeGoal)
  })

  it("answers every request with the caller's responder, not the unattended one", async () => {
    runCaptureMock.mockImplementation(captureAsking(["Edit"], "edited"))
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      exit: "judge_done",
      resultingStatus: "completed",
      reason: "done",
    })
    const onPermissionRequest = jest.fn(async () => ({ decision: "allow" as const }))

    const r = await runGoalLoopHeadless(input({ onPermissionRequest }))
    expect(onPermissionRequest).toHaveBeenCalledTimes(1)
    expect(onPermissionRequest).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "req-Edit-0", toolName: "Edit" }),
      expect.any(Function)
    )
    expect(decisions).toEqual([{ decision: "allow" }])
    expect(handleTurnCompleteMock.mock.calls[0][0].needsApproval).toEqual([])
    expect(r).toEqual({ status: "completed", turns: 1, lastResponse: "edited", exit: "judge_done" })
  })

  it("treats a human's Deny as a decision: the goal carries on, nothing is recorded", async () => {
    runCaptureMock
      .mockImplementationOnce(captureAsking(["Bash"], "Bash was denied, used Read instead"))
      .mockImplementationOnce(captureAsking([], "finished"))
    handleTurnCompleteMock
      .mockResolvedValueOnce({ kind: "continue", userMessage: "keep going" })
      .mockResolvedValueOnce({
        kind: "exit",
        exit: "judge_done",
        resultingStatus: "completed",
        reason: "done",
      })
    const onPermissionRequest = jest.fn(async () => ({
      decision: "deny" as const,
      message: "denied by the user",
    }))

    const r = await runGoalLoopHeadless(input({ onPermissionRequest }))
    // The model got the human's answer, not the unattended "no approver" text.
    expect(decisions).toEqual([{ decision: "deny", message: "denied by the user" }])
    // No turn was handed a missing approver, so the driver never pauses.
    expect(handleTurnCompleteMock).toHaveBeenCalledTimes(2)
    expect(handleTurnCompleteMock.mock.calls[0][0].needsApproval).toEqual([])
    expect(handleTurnCompleteMock.mock.calls[1][0].needsApproval).toEqual([])
    expect(r).toEqual({
      status: "completed",
      turns: 2,
      lastResponse: "finished",
      exit: "judge_done",
    })
    expect(r.needsApproval).toBeUndefined()
  })

  it("records a request the caller hands to `unattended` and pauses on it", async () => {
    runCaptureMock.mockImplementation(captureAsking(["Edit", "Write"], "blocked"))
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      exit: "needs_approval",
      resultingStatus: "paused",
      reason: "no approver attached for: Write",
    })
    // Edit is decided by a human; the Write card is never answered.
    const onPermissionRequest = jest.fn<
      ReturnType<GoalPermissionResponder>,
      Parameters<GoalPermissionResponder>
    >(async (request, unattended) =>
      request.toolName === "Edit" ? { decision: "deny", message: "no" } : unattended(request)
    )

    const r = await runGoalLoopHeadless(input({ onPermissionRequest }))
    expect(decisions).toEqual([
      { decision: "deny", message: "no" },
      {
        decision: "deny",
        message: expect.stringContaining('Tool "Write" needs a human approval'),
        attribution: { authority: "system" },
      },
    ])
    expect(handleTurnCompleteMock.mock.calls[0][0].needsApproval).toEqual(["Write"])
    expect(r).toMatchObject({
      status: "paused",
      exit: "needs_approval",
      error: "needs approval: Write",
    })
    expect(r.needsApproval).toEqual([
      expect.objectContaining({ requestId: "req-Write-1", toolName: "Write" }),
    ])
  })

  it("hands the caller's responder to an injected sender too (the connector path)", async () => {
    const sendTurn = jest.fn(captureAsking(["Bash"], "r1"))
    handleTurnCompleteMock.mockResolvedValue({
      kind: "exit",
      exit: "judge_done",
      resultingStatus: "completed",
      reason: "done",
    })
    const onPermissionRequest = jest.fn(async () => ({ decision: "allow" as const }))

    await runGoalLoopHeadless(input({ sendTurn: sendTurn as never, onPermissionRequest }))
    expect(runCaptureMock).not.toHaveBeenCalled()
    expect(onPermissionRequest).toHaveBeenCalledTimes(1)
    expect(decisions).toEqual([{ decision: "allow" }])
  })

  it("L02: does not call onTurn when handleTurnComplete reports a stale generation", async () => {
    const onTurn = jest.fn()
    runCaptureMock.mockResolvedValue({
      text: "stale late answer",
      usage: { inputTokens: 10, outputTokens: 5 },
    })
    handleTurnCompleteMock.mockResolvedValue({
      kind: "stale",
      reason: "generation mismatch",
    })
    getGoalMock.mockResolvedValueOnce({ ...activeGoal, status: "active" })
    getGoalMock.mockResolvedValueOnce({ ...activeGoal, status: "active" })
    getGoalMock.mockResolvedValueOnce({ ...activeGoal, status: "stopped" })

    const result = await runGoalLoopHeadless(input({ onTurn }))
    expect(onTurn).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: "stopped",
      stale: true,
      error: "generation mismatch",
    })
  })
})
