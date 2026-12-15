/** @jest-environment jsdom */

const getPlan = jest.fn()
const registerAbortController = jest.fn(() => jest.fn())
const failInSessionStep = jest.fn().mockResolvedValue(null)
jest.mock("@/lib/agent/plan/runtime", () => ({
  getPlanRuntime: () => ({
    getPlan: (...args: unknown[]) => getPlan(...args),
    registerAbortController: (...args: unknown[]) => registerAbortController(...(args as [])),
    failInSessionStep: (...args: unknown[]) => failInSessionStep(...args),
  }),
}))
const resolvePlanStrategy = jest.fn(() => "in_session")
jest.mock("@/lib/agent/plan/strategy", () => ({
  resolvePlanStrategy: (...args: unknown[]) => resolvePlanStrategy(...(args as [])),
}))
const handlePlanTurnComplete = jest.fn()
jest.mock("@/lib/agent/plan/turn-driver", () => ({
  handlePlanTurnComplete: (...args: unknown[]) => handlePlanTurnComplete(...args),
  chatPlanStepHooks: async (planId: string, sessionId: string) => ({
    hookContext: { agentKind: "plan-step", agentRef: planId, sessionId, cwd: "/repo" },
  }),
}))
const commitMessageDeltaMock = jest.fn().mockResolvedValue(undefined)
const persistMessagesMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/messages", () => ({
  commitMessageDelta: (...args: unknown[]) => commitMessageDeltaMock(...args),
  persistMessages: (...args: unknown[]) => persistMessagesMock(...args),
}))

import { useChatStore } from "@/stores/chat"
import {
  bindPlanStepTurn,
  driveInSessionPlanAfterTurn,
  haltInSessionPlanOnTurnFailure,
  resetPlanStepTurnsForTest,
  takePlanStepTurn,
} from "./plan-turn-settle"

const plan = {
  id: "plan-1",
  sessionId: "s1",
  title: "Ship it",
  status: "executing",
  generationId: "gen-7",
  currentStepId: "step-2",
  steps: [
    { id: "step-1", title: "one", status: "completed" },
    { id: "step-2", title: "two", status: "in_progress" },
  ],
}

const stepTwo = { planId: "plan-1", stepId: "step-2", generationId: "gen-7" }

beforeEach(() => {
  jest.clearAllMocks()
  resetPlanStepTurnsForTest()
  getPlan.mockResolvedValue(plan)
  resolvePlanStrategy.mockReturnValue("in_session")
  useChatStore.setState({ activeSessionId: "s1", messages: [], sessions: {} })
})

describe("driveInSessionPlanAfterTurn", () => {
  it("completes the step the turn was sent for and dispatches the next one with its identity", async () => {
    handlePlanTurnComplete.mockResolvedValue({
      kind: "continue",
      stepId: "step-3",
      userMessage: "Step 3: go",
    })
    const dispatchNextStep = jest.fn()
    const dispatched = await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: stepTwo,
      lastResponse: "done with two",
      isActiveSession: () => true,
      dispatchNextStep,
    })
    expect(getPlan).toHaveBeenCalledWith("plan-1")
    expect(handlePlanTurnComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        planId: "plan-1",
        lastResponse: "done with two",
        capturedGenerationId: "gen-7",
        expectedStepId: "step-2",
        hookContext: expect.objectContaining({
          agentKind: "plan-step",
          sessionId: "s1",
          cwd: "/repo",
        }),
      })
    )
    expect(dispatchNextStep).toHaveBeenCalledWith("Step 3: go", {
      planId: "plan-1",
      stepId: "step-3",
      generationId: "gen-7",
    })
    expect(dispatched).toBe(true)
  })

  it("leaves the plan alone for a turn that was not a plan step", async () => {
    // An ordinary message in a conversation whose plan is executing.
    const dispatched = await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: undefined,
      lastResponse: "unrelated answer",
      isActiveSession: () => true,
      dispatchNextStep: jest.fn(),
    })
    expect(dispatched).toBe(false)
    expect(getPlan).not.toHaveBeenCalled()
    expect(handlePlanTurnComplete).not.toHaveBeenCalled()
  })

  it("settles nothing for a turn dispatched under an earlier generation", async () => {
    // The plan was paused and resumed (or refined) while the turn was out.
    getPlan.mockResolvedValue({ ...plan, generationId: "gen-8" })
    await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: stepTwo,
      lastResponse: "late",
      isActiveSession: () => true,
      dispatchNextStep: jest.fn(),
    })
    expect(handlePlanTurnComplete).not.toHaveBeenCalled()
  })

  it("settles nothing for a plan that is not executing or belongs to another conversation", async () => {
    getPlan.mockResolvedValueOnce({ ...plan, status: "paused" })
    await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: stepTwo,
      lastResponse: "",
      isActiveSession: () => true,
      dispatchNextStep: jest.fn(),
    })
    getPlan.mockResolvedValueOnce({ ...plan, sessionId: "s9" })
    await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: stepTwo,
      lastResponse: "",
      isActiveSession: () => true,
      dispatchNextStep: jest.fn(),
    })
    getPlan.mockResolvedValueOnce(undefined)
    await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: stepTwo,
      lastResponse: "",
      isActiveSession: () => true,
      dispatchNextStep: jest.fn(),
    })
    expect(handlePlanTurnComplete).not.toHaveBeenCalled()
  })

  it("posts the exit card instead of dispatching when the plan finished", async () => {
    handlePlanTurnComplete.mockResolvedValue({
      kind: "exit",
      status: "completed",
      reason: "all done",
    })
    const dispatchNextStep = jest.fn()
    const dispatched = await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: stepTwo,
      lastResponse: "",
      isActiveSession: () => true,
      dispatchNextStep,
    })
    expect(dispatched).toBe(false)
    expect(dispatchNextStep).not.toHaveBeenCalled()
    const card = useChatStore.getState().messages.at(-1)
    expect(card).toMatchObject({ role: "system" })
    // One row appended, never a whole-transcript replace.
    expect(commitMessageDeltaMock).toHaveBeenCalledWith("s1", { upserts: [card] })
    expect(persistMessagesMock).not.toHaveBeenCalled()
  })

  it("posts the exit card into the plan's own session when another one has focus", async () => {
    handlePlanTurnComplete.mockResolvedValue({
      kind: "exit",
      status: "completed",
      reason: "all done",
    })
    const focused = [{ id: "b-1", role: "user" as const, parts: [] }]
    useChatStore.setState({ activeSessionId: "s2", messages: focused, sessions: {} })
    await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: stepTwo,
      lastResponse: "",
      isActiveSession: () => false,
      dispatchNextStep: jest.fn(),
    })
    // The focused conversation is untouched, and nothing is written as s1's
    // whole transcript from it.
    expect(useChatStore.getState().messages).toEqual(focused)
    expect(persistMessagesMock).not.toHaveBeenCalled()
    expect(commitMessageDeltaMock).toHaveBeenCalledTimes(1)
    const [sessionId, delta] = commitMessageDeltaMock.mock.calls[0] as [
      string,
      { upserts: Array<{ role: string }> },
    ]
    expect(sessionId).toBe("s1")
    expect(delta.upserts).toEqual([expect.objectContaining({ role: "system" })])
    // s1's slice was not loaded here, so none is fabricated for it.
    expect(useChatStore.getState().sessions.s1).toBeUndefined()
  })

  it("does not send the next step into a session that lost focus", async () => {
    handlePlanTurnComplete.mockResolvedValue({
      kind: "continue",
      stepId: "step-3",
      userMessage: "next",
    })
    const dispatchNextStep = jest.fn()
    await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: stepTwo,
      lastResponse: "",
      isActiveSession: () => false,
      dispatchNextStep,
    })
    expect(dispatchNextStep).not.toHaveBeenCalled()
  })

  it("leaves an orchestrated plan to its workflow runtime", async () => {
    resolvePlanStrategy.mockReturnValue("orchestrated")
    await driveInSessionPlanAfterTurn({
      sessionId: "s1",
      step: stepTwo,
      lastResponse: "",
      isActiveSession: () => true,
      dispatchNextStep: jest.fn(),
    })
    expect(handlePlanTurnComplete).not.toHaveBeenCalled()
  })

  it("never throws into the chat turn when plan bookkeeping fails", async () => {
    handlePlanTurnComplete.mockRejectedValue(new Error("db closed"))
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    await expect(
      driveInSessionPlanAfterTurn({
        sessionId: "s1",
        step: stepTwo,
        lastResponse: "",
        isActiveSession: () => true,
        dispatchNextStep: jest.fn(),
      })
    ).resolves.toBe(false)
    warn.mockRestore()
  })
})

describe("haltInSessionPlanOnTurnFailure", () => {
  it("halts the plan on the step the turn was sent for, under its generation", async () => {
    await haltInSessionPlanOnTurnFailure({
      sessionId: "s1",
      step: { planId: "plan-1", stepId: "step-1", generationId: "gen-6" },
      cause: "not_started",
      detail: "agentProcessBusy: Agent pi:s1 is already running",
    })
    // The identity it was dispatched with — never the step the plan has in
    // progress now (`step-2`) — so the runtime's guards refuse a late failure.
    expect(failInSessionStep).toHaveBeenCalledWith("plan-1", {
      stepId: "step-1",
      cause: "not_started",
      detail: "agentProcessBusy: Agent pi:s1 is already running",
      capturedGenerationId: "gen-6",
    })
  })

  it("is a no-op for a turn that was not a plan step", async () => {
    await haltInSessionPlanOnTurnFailure({
      sessionId: "s1",
      step: undefined,
      cause: "turn_failed",
      detail: "x",
    })
    expect(getPlan).not.toHaveBeenCalled()
    expect(failInSessionStep).not.toHaveBeenCalled()
  })

  it("is a no-op for a plan that is gone or belongs to another conversation", async () => {
    getPlan.mockResolvedValueOnce(undefined)
    await haltInSessionPlanOnTurnFailure({
      sessionId: "s1",
      step: stepTwo,
      cause: "turn_failed",
      detail: "x",
    })
    getPlan.mockResolvedValueOnce({ ...plan, sessionId: "s9" })
    await haltInSessionPlanOnTurnFailure({
      sessionId: "s1",
      step: stepTwo,
      cause: "turn_failed",
      detail: "x",
    })
    expect(failInSessionStep).not.toHaveBeenCalled()
  })
})

describe("plan step turn binding", () => {
  it("hands a built-in turn's step back once, by the ids its frames carry", () => {
    bindPlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a2" }, stepTwo)
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a2" })).toEqual(stepTwo)
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a2" })).toBeUndefined()
  })

  it("does not let an earlier attempt of the same turn claim the next step", () => {
    // Steps re-run the last user turn, so step 2 and step 3 share its id.
    bindPlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a2" }, stepTwo)
    const stepThree = { ...stepTwo, stepId: "step-3" }
    bindPlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a3" }, stepThree)
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a2" })).toBeUndefined()
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a3" })).toEqual(stepThree)
  })

  it("finds no step for another turn, another session, or a frame without a turn id", () => {
    bindPlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a1" }, stepTwo)
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-2", attemptId: "a1" })).toBeUndefined()
    expect(takePlanStepTurn({ sessionId: "s2", turnId: "u-1", attemptId: "a1" })).toBeUndefined()
    expect(takePlanStepTurn({ sessionId: "s1", attemptId: "a1" })).toBeUndefined()
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a1" })).toEqual(stepTwo)
  })

  it("matches on the turn id alone when either side has no attempt id", () => {
    bindPlanStepTurn({ sessionId: "s1", turnId: "u-1" }, stepTwo)
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a4" })).toEqual(stepTwo)
    bindPlanStepTurn({ sessionId: "s1", turnId: "u-1", attemptId: "a5" }, stepTwo)
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-1" })).toEqual(stepTwo)
  })

  it("drops the oldest binding past the cap", () => {
    for (let i = 0; i < 65; i += 1) {
      bindPlanStepTurn({ sessionId: "s1", turnId: `u-${i}` }, { ...stepTwo, stepId: `step-${i}` })
    }
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-0" })).toBeUndefined()
    expect(takePlanStepTurn({ sessionId: "s1", turnId: "u-64" })).toMatchObject({
      stepId: "step-64",
    })
  })
})
