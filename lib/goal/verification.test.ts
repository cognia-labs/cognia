/** @jest-environment jsdom */

import { setupDbTestFixture } from "@/lib/db/test-fixture"

import { createGoal, getGoal, listGoalEvents, updateGoal } from "@/lib/db/goals"
import { getDb } from "@/lib/db/schema"
import type { Goal, GoalConfig } from "@cognia/plugin-contract/types/goal"
import type { ExecuteDeployedWorkflowResult } from "@/lib/workflow/runtime/execution-authority"
import {
  GOAL_VERIFICATION_INPUT_SCHEMA,
  GOAL_VERIFICATION_OUTPUT_SCHEMA,
  disableGoalVerification,
  isGoalVerificationWorkflowVersion,
  reconcilePendingGoalVerifications,
  verifyGoalCompletion,
} from "./verification"

// The boot scan runs the real executor; tests stand in for the workflow run.
const mockExecuteDeployedWorkflow = jest.fn()
jest.mock("@/lib/workflow/runtime/execution-authority", () => ({
  ...jest.requireActual("@/lib/workflow/runtime/execution-authority"),
  executeDeployedWorkflow: (...args: unknown[]) => mockExecuteDeployedWorkflow(...args),
}))
const mockOnGoalTerminal = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("./completion-linkage", () => ({
  onGoalTerminal: (...args: unknown[]) => mockOnGoalTerminal(...args),
}))

const config: GoalConfig = {
  maxTurns: 20,
  maxTokens: 100_000,
  maxJudgeFailures: 3,
  timeoutMs: 60_000,
  verificationWorkflow: {
    workflowId: "wf-1",
    versionId: "wfv-1",
    deploymentId: "wfd-1",
    deploymentRevision: 1,
    dependencyLock: { workflows: {}, indexes: {} },
  },
}

async function seedGoal(): Promise<Goal> {
  return createGoal({
    id: "goal-1",
    sessionId: "session-1",
    rawObjective: "Ship safely",
    safeObjective: "Ship safely",
    redactionMapEnc: "",
    status: "active",
    turnsUsed: 2,
    tokensUsed: 100,
    judgeFailureCount: 0,
    config,
    generationId: "generation-1",
  })
}

function executionResult(output: unknown): ExecuteDeployedWorkflowResult {
  return {
    invocationId: "inv-1",
    runId: "workflow-run-1",
    reused: false,
    version: {} as never,
    executionBinding: {} as never,
    result: { runId: "workflow-run-1", status: "succeeded", output },
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })

it("removes the verifier but preserves the pending acceptance decision", async () => {
  const goal = await seedGoal()
  await verifyGoalCompletion(
    { goalId: goal.id, candidateSummary: "ready", capturedGenerationId: goal.generationId },
    { execute: async () => executionResult({ passed: true, summary: "Checked" }) }
  )
  const passed = (await getGoal(goal.id))!.verification!
  expect(passed.status).toBe("passed")
  await updateGoal(goal.id, { status: "paused", awaitingAcceptance: true })
  const after = await disableGoalVerification(goal.id)
  expect(after).toMatchObject({
    status: "paused",
    awaitingAcceptance: true,
    generationId: goal.generationId,
  })
  expect(after?.awaitingInstruction).not.toBe(true)
  expect(after?.verification).toEqual({
    ...passed,
    status: "disabled",
    updatedAt: expect.any(Number),
  })
  expect(
    (await listGoalEvents(goal.id)).filter((event) => event.kind === "verification_disabled")
  ).toHaveLength(1)
  expect(after?.config.verificationWorkflow).toBeUndefined()
  expect(await getGoal(goal.id)).toEqual(after)
})

it.each([
  { status: "completed" as const, awaitingAcceptance: false },
  { status: "stopped" as const, awaitingAcceptance: false },
])("cannot resume or re-arm a protected goal by removing a verifier, %j", async (state) => {
  const goal = await seedGoal()
  await updateGoal(goal.id, state)
  const after = await disableGoalVerification(goal.id)
  expect(after).toMatchObject({ ...state, generationId: goal.generationId })
  expect(await getGoal(goal.id)).toEqual(after)
  expect((await listGoalEvents(goal.id)).map((event) => event.kind)).not.toContain(
    "verification_disabled"
  )
})

it("arms a fresh instruction when the verifier is removed from a failed review", async () => {
  const goal = await seedGoal()
  for (let attempt = 1; attempt <= 3; attempt++) {
    await verifyGoalCompletion(
      {
        goalId: goal.id,
        candidateSummary: `candidate ${attempt}`,
        capturedGenerationId: goal.generationId,
      },
      { execute: async () => executionResult({ passed: false, summary: "Incomplete" }) }
    )
  }
  const before = await getGoal(goal.id)
  expect(before).toMatchObject({
    status: "paused",
    verification: { status: "failed", failureCount: 3 },
  })
  const after = await disableGoalVerification(goal.id)
  expect(after).toMatchObject({ status: "active", awaitingInstruction: true })
  expect(after?.config.verificationWorkflow).toBeUndefined()
  expect(after?.generationId).not.toBe(goal.generationId)
  expect(after?.verification).toEqual({
    ...before?.verification,
    status: "disabled",
    generationId: after?.generationId,
    updatedAt: expect.any(Number),
  })
  expect(
    (await listGoalEvents(goal.id)).filter((event) => event.kind === "verification_disabled")
  ).toHaveLength(1)
})

it("refuses to start a second driver when a self-paced loop now owns the conversation", async () => {
  const goal = await seedGoal()
  await updateGoal(goal.id, { status: "paused" })
  await getDb().loops.put({
    id: "loop",
    sessionId: goal.sessionId,
    mode: "self_paced",
    status: "active",
  } as never)
  await expect(disableGoalVerification(goal.id)).rejects.toMatchObject({ name: "GoalLoopConflict" })
  expect(await getGoal(goal.id)).toMatchObject({ status: "paused", config: goal.config })
  expect(await listGoalEvents(goal.id)).toHaveLength(0)
})

beforeEach(async () => {
  await restoreDb()
  mockExecuteDeployedWorkflow.mockReset()
  mockOnGoalTerminal.mockClear()
})

it("accepts only published interfaces that satisfy the verifier contract", () => {
  expect(
    isGoalVerificationWorkflowVersion({
      workflowId: "wf-1",
      id: "wfv-1",
      interface: {
        inputSchema: GOAL_VERIFICATION_INPUT_SCHEMA,
        outputSchema: GOAL_VERIFICATION_OUTPUT_SCHEMA,
      },
    } as never)
  ).toBe(true)
})

it("persists a passed workflow result and immutable idempotency key", async () => {
  await seedGoal()
  const execute = jest.fn(async (input) => {
    input.onAdmitted?.("workflow-run-1")
    return executionResult({ passed: true, summary: "All checks passed" })
  })
  await expect(
    verifyGoalCompletion(
      {
        goalId: "goal-1",
        candidateSummary: "Done for alice@example.com",
        capturedGenerationId: "generation-1",
      },
      { execute }
    )
  ).resolves.toMatchObject({ kind: "passed" })
  expect(execute).toHaveBeenCalledWith(
    expect.objectContaining({
      idempotencyKey: "goal-verification:goal-1:generation-1:1",
      lockedDependency: config.verificationWorkflow,
    })
  )
  expect((await getGoal("goal-1"))?.verification).toMatchObject({
    status: "passed",
    workflowRunId: "workflow-run-1",
  })
})

it("reuses the same admission after reload instead of creating another attempt", async () => {
  await seedGoal()
  await getDb().chatGoals.update("goal-1", {
    verification: {
      attempt: 2,
      status: "running",
      idempotencyKey: "goal-verification:goal-1:generation-1:2",
      generationId: "generation-1",
      workflowRunId: "workflow-run-existing",
      failureCount: 1,
      candidateSummary: "Existing candidate",
      updatedAt: 1,
    },
  })
  const execute = jest.fn(async () => executionResult({ passed: true, summary: "Recovered" }))
  await verifyGoalCompletion(
    {
      goalId: "goal-1",
      candidateSummary: "Must not replace the durable candidate",
      capturedGenerationId: "generation-1",
    },
    { execute }
  )
  expect(execute).toHaveBeenCalledWith(
    expect.objectContaining({ idempotencyKey: "goal-verification:goal-1:generation-1:2" })
  )
  expect((await getGoal("goal-1"))?.verification).toMatchObject({
    attempt: 2,
    candidateSummary: "Existing candidate",
  })
})

it("pauses after three negative verdicts and immediately on contract errors", async () => {
  await seedGoal()
  const rejected = jest.fn(async () => executionResult({ passed: false, summary: "Missing tests" }))
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await verifyGoalCompletion(
      {
        goalId: "goal-1",
        candidateSummary: `Candidate ${attempt}`,
        capturedGenerationId: "generation-1",
      },
      { execute: rejected }
    )
  }
  expect(await getGoal("goal-1")).toMatchObject({
    status: "paused",
    verification: { status: "failed", failureCount: 3 },
  })

  await getDb().chatGoals.update("goal-1", {
    status: "active",
    generationId: "generation-2",
    verification: undefined,
  })
  await verifyGoalCompletion(
    { goalId: "goal-1", candidateSummary: "Candidate", capturedGenerationId: "generation-2" },
    { execute: async () => executionResult({ passed: "yes", summary: "bad" }) }
  )
  expect(await getGoal("goal-1")).toMatchObject({
    status: "paused",
    verification: { status: "error" },
  })
})

describe("a Stop wins over a verifier still running", () => {
  const running = (generationId: string) => ({
    attempt: 1,
    status: "running" as const,
    idempotencyKey: `goal-verification:goal-1:${generationId}:1`,
    generationId,
    workflowRunId: "workflow-run-1",
    failureCount: 0,
    candidateSummary: "Candidate",
    updatedAt: 1,
  })

  it("a verifier error after the person stopped the goal leaves it stopped", async () => {
    await seedGoal()
    const outcome = await verifyGoalCompletion(
      { goalId: "goal-1", candidateSummary: "Candidate", capturedGenerationId: "generation-1" },
      {
        execute: async () => {
          // The person presses Stop while the verifier runs, which then fails.
          await getDb().chatGoals.update("goal-1", {
            status: "stopped",
            generationId: "generation-2",
          })
          throw new Error("verifier crashed")
        },
      }
    )
    expect(outcome).toEqual({ kind: "stale" })
    expect(await getGoal("goal-1")).toMatchObject({ status: "stopped" })
  })

  it("the boot scan never runs a stopped goal's verification again", async () => {
    await seedGoal()
    await getDb().chatGoals.update("goal-1", {
      status: "stopped",
      generationId: "generation-2",
      verification: running("generation-1"),
    })
    mockExecuteDeployedWorkflow.mockResolvedValue(
      executionResult({ passed: true, summary: "Would have passed" })
    )
    await reconcilePendingGoalVerifications()
    expect(mockExecuteDeployedWorkflow).not.toHaveBeenCalled()
    expect(await getGoal("goal-1")).toMatchObject({ status: "stopped" })
    expect(mockOnGoalTerminal).not.toHaveBeenCalled()
  })

  it("the boot scan finishes an interrupted attempt for its own generation", async () => {
    await seedGoal()
    await getDb().chatGoals.update("goal-1", { verification: running("generation-1") })
    mockExecuteDeployedWorkflow.mockResolvedValue(
      executionResult({ passed: true, summary: "Recovered" })
    )
    await reconcilePendingGoalVerifications()
    expect(mockExecuteDeployedWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: "goal-verification:goal-1:generation-1:1" })
    )
    expect(await getGoal("goal-1")).toMatchObject({ status: "completed" })
  })

  it("keeps a verified goal eligible for recovery if its final event fails", async () => {
    await seedGoal()
    await getDb().chatGoals.update("goal-1", {
      verification: { ...running("generation-1"), status: "passed", summary: "Passed" },
    })
    const events = getDb().chatGoalEvents
    const fail = () => {
      throw new Error("audit unavailable")
    }
    events.hook("creating", fail)
    try {
      await expect(reconcilePendingGoalVerifications()).rejects.toThrow("audit unavailable")
      expect((await getGoal("goal-1"))?.status).toBe("active")
      expect(mockOnGoalTerminal).not.toHaveBeenCalled()
    } finally {
      events.hook("creating").unsubscribe(fail)
    }
  })

  it("delivers one completion when two boot scans overlap", async () => {
    await seedGoal()
    await getDb().chatGoals.update("goal-1", {
      verification: { ...running("generation-1"), status: "passed", summary: "Passed" },
    })
    await Promise.all([reconcilePendingGoalVerifications(), reconcilePendingGoalVerifications()])
    expect(mockOnGoalTerminal).toHaveBeenCalledTimes(1)
    expect(mockOnGoalTerminal).toHaveBeenCalledWith(await getGoal("goal-1"))
  })

  it("the boot scan completes an active goal whose verification passed before the crash", async () => {
    await seedGoal()
    await getDb().chatGoals.update("goal-1", {
      verification: { ...running("generation-1"), status: "passed", summary: "All good" },
    })
    await reconcilePendingGoalVerifications()
    expect(mockExecuteDeployedWorkflow).not.toHaveBeenCalled()
    expect(await getGoal("goal-1")).toMatchObject({ status: "completed" })
    expect(mockOnGoalTerminal).toHaveBeenCalledTimes(1)

    // Run again (a second boot): a completed goal is not ended twice.
    await reconcilePendingGoalVerifications()
    expect(mockOnGoalTerminal).toHaveBeenCalledTimes(1)
  })
})
