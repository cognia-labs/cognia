import { dexieTeamRunStore } from "@/lib/db/agent-team-runtime"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createSquadRunRecords } from "../squad/squad-run-records"
jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  startToolExecutionRun: jest.fn(async () => ({ id: "judge-child" })),
  finishToolExecutionRun: jest.fn(async () => undefined),
}))
import { startToolExecutionRun, finishToolExecutionRun } from "@/lib/execution/acting-authority"
import { contractChild, contractRun } from "@cognia/agent-orchestration/store-contract"
/**
 * Unit tests for the team node implementations installed into the workflow
 * engine's port (ADR-0217): the task dispatch and lead review executors, and
 * the implementation map the port loads. `runTeamNode` and `reconcileTeamRun`
 * have their own focused suites; collaborators here are module-mocked.
 */

import type {
  StepExecutionContext,
  TriggerEvent,
} from "@cognia/plugin-contract/types/workflow/visual"
import { runTeamCompose, runTeamDelegate, runTeamMessage, runTeamStatus } from "./team-ops"
import {
  dispatchTeamTask,
  assertTeamDispatchRetry,
  reconcileTeamRun,
  reviewTeamTask,
  runTeamNode,
  resolveTeamKnowledgeBaseIds,
  teamWorkflowNodes,
} from "./index"

const retryStore = dexieTeamRunStore
jest.mock("../durable/durable-runtime", () => ({
  getDurableTeamCoordinator: () => ({ store: retryStore }),
}))

const getStoredTeam = jest.fn()
const getStoredTeammates = jest.fn()
const getStoredTeamTasks = jest.fn()
const resolveCharacterById = jest.fn()
jest.mock("@/stores/squads/agent-team-store/store", () => ({
  useAgentTeamStore: {
    getState: () => ({
      getTeam: getStoredTeam,
      getTeammates: getStoredTeammates,
      getTeamTasks: getStoredTeamTasks,
    }),
  },
}))
jest.mock("@/lib/db/characters", () => ({
  ...jest.requireActual("@/lib/db/characters"),
  resolveCharacterById: (...args: unknown[]) => resolveCharacterById(...args),
}))

const getTeamRunContext = jest.fn()
jest.mock("@/lib/squads/team-run-context", () => ({
  getTeamRunContext: (...args: unknown[]) => getTeamRunContext(...args),
  visibleTeamDerivedText: async (_ctx: unknown, text: string) => text,
}))

const buildTeammatePrompt = jest.fn()
jest.mock("@/lib/squads/agent-team-runtime-deps", () => ({
  buildTeammatePrompt: (...args: unknown[]) => buildTeammatePrompt(...args),
}))

const dispatchTeammate = jest.fn()
jest.mock("@/lib/squads/teammate/dispatch-teammate", () => {
  class UnavailableRequiredTeammateError extends Error {
    constructor(readonly teammateId: string) {
      super(`required teammate "${teammateId}" is unavailable`)
      this.name = "UnavailableRequiredTeammateError"
    }
  }
  return {
    dispatchTeammate: (...args: unknown[]) => dispatchTeammate(...args),
    UnavailableRequiredTeammateError,
  }
})

const readDependencyResults = jest.fn()
const autoPublishTaskResult = jest.fn()
jest.mock("@/lib/squads/memory/shared-memory-orchestrator", () => ({
  readDependencyResultsForRun: (ctx: { teamId: string }, ids: string[]) =>
    readDependencyResults(ctx.teamId, ids),
  autoPublishTaskResult: (...args: unknown[]) => autoPublishTaskResult(...args),
}))

const buildReviewEvidence = jest.fn()
jest.mock("@/lib/squads/ledger/review-evidence", () => ({
  buildReviewEvidence: (...args: unknown[]) => buildReviewEvidence(...args),
}))

const gitStatus = jest.fn()
jest.mock("@/lib/git/commands", () => ({
  gitStatus: (...args: unknown[]) => gitStatus(...args),
}))

const createScmRuntime = jest.fn()
const scmGitPortsFor = jest.fn()
jest.mock("@/lib/scm/runtime", () => ({
  createScmRuntime: (...args: unknown[]) => createScmRuntime(...args),
  scmGitPortsFor: (...args: unknown[]) => scmGitPortsFor(...args),
}))

const listAgentTeamEvidence = jest.fn()
jest.mock("@/lib/db/agent-team-runtime", () => ({
  ...jest.requireActual("@/lib/db/agent-team-runtime"),
  listAgentTeamEvidence: (...args: unknown[]) => listAgentTeamEvidence(...args),
}))

import {
  REVIEW_REVISION_REQUEST_PROMPT,
  TEAMMATE_UPSTREAM_RESULTS_PROMPT,
} from "@/lib/squads/team-prompts"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import type { PromptDefinitionV1 } from "@/lib/prompts/types"

/** Publish one workspace-scoped override of `def` (ADR-0236). */
function publishWorkspaceOverride(def: PromptDefinitionV1, body: string, revisionId: string) {
  __setPromptOverrideSnapshotForTests(
    buildPromptOverrideSnapshot("test-db", [
      {
        bindingId: "pob",
        promptId: def.id,
        scope: "workspace",
        targetId: "ws-1",
        revisionId,
        body,
        contractVersion: def.contractVersion,
      },
    ])
  )
}

afterEach(() => {
  __setPromptOverrideSnapshotForTests(null)
  __resetPromptVerdictsForTests()
})

const trigger: TriggerEvent = { workflowId: "wf", kind: "trigger.manual", payload: {}, originAt: 1 }

function ctx(
  params: Record<string, unknown>,
  upstream: Record<string, unknown> = {}
): StepExecutionContext {
  return {
    runId: "run-1",
    workflowId: "wf",
    stepId: "step",
    params,
    upstream,
    trigger,
    signal: new AbortController().signal,
    log: () => undefined,
    resolveSecret: async () => undefined,
  } as StepExecutionContext
}

function storeWriter() {
  return { setTaskStatus: jest.fn(), addMessage: jest.fn(), addEvent: jest.fn() }
}

beforeEach(() => {
  jest.clearAllMocks()
  buildTeammatePrompt.mockReturnValue("base prompt")
  readDependencyResults.mockReturnValue([])
  buildReviewEvidence.mockResolvedValue({ commitSha: "abc123" })
  listAgentTeamEvidence.mockResolvedValue([])
})

describe("workflow dispatch retry admission", () => {
  const fixture = createDbTestFixture({ seeded: false })
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it.each(["upstream", "teammate"])(
    "releases a scheduler reservation when a stop races %s preparation",
    async (stage) => {
      await retryStore.createRun({
        ...contractRun({ status: "running" }),
        executionConstraints: undefined,
      })
      const releaseReservation = jest.fn()
      getTeamRunContext.mockReturnValue({
        runId: "run-1",
        teamId: "team-1",
        team: { id: "team-1" },
        storeWriter: { claimTaskForDispatch: () => ({ ok: true, releaseReservation }) },
      })
      const interrupted = stage === "upstream" ? readDependencyResults : dispatchTeammate
      interrupted.mockRejectedValueOnce(new DOMException("Stopping", "AbortError"))
      await expect(dispatchTeamTask(ctx({ teamId: "team-1", taskId: "t1" }))).rejects.toMatchObject(
        {
          name: "AbortError",
        }
      )
      expect(releaseReservation).toHaveBeenCalledTimes(1)
    }
  )

  it.each(["resume", "stop"] as const)(
    "defers the board claim while paused and handles %s without retrying",
    async (action) => {
      await retryStore.createRun({
        ...contractRun({ status: "paused" }),
        executionConstraints: undefined,
      })
      const claimTaskForDispatch = jest.fn(() => ({ ok: true }))
      getTeamRunContext.mockReturnValue({
        runId: "run-1",
        teamId: "team-1",
        team: { id: "team-1" },
        storeWriter: { claimTaskForDispatch },
      })
      dispatchTeammate.mockResolvedValue({ text: "done", teammateId: "mate", teammateName: "Mate" })
      const controller = new AbortController()
      const pending = dispatchTeamTask({
        ...ctx({ teamId: "team-1", taskId: "t1" }),
        signal: controller.signal,
      })
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(claimTaskForDispatch).not.toHaveBeenCalled()
      expect(dispatchTeammate).not.toHaveBeenCalled()
      if (action === "stop") {
        controller.abort()
        await expect(pending).rejects.toMatchObject({ name: "AbortError" })
        expect(claimTaskForDispatch).not.toHaveBeenCalled()
        expect(dispatchTeammate).not.toHaveBeenCalled()
      } else {
        await retryStore.updateRun("run-1", { status: "running" })
        await pending
        expect(claimTaskForDispatch).toHaveBeenCalledTimes(1)
        expect(dispatchTeammate).toHaveBeenCalledTimes(1)
      }
    }
  )

  it.each(["completed", "failed", "cancelled", "terminated"] as const)(
    "leaves a terminal durable %s run alone",
    async (status) => {
      await retryStore.createRun({ ...contractRun({ status }), executionConstraints: undefined })
      getTeamRunContext.mockReturnValue({ runId: "run-1" })
      await expect(
        assertTeamDispatchRetry(ctx({ taskId: "task-1" }), false)
      ).resolves.toBeUndefined()
      expect(await retryStore.getRun("run-1")).toEqual(contractRun({ status }))
    }
  )

  it.each(["requested", "unconfirmed", "confirmed"] as const)(
    "leaves a %s stop alone",
    async (state) => {
      const run = {
        ...contractRun({ stop: { state, epoch: 1, requestedAt: 1 } }),
        executionConstraints: undefined,
      }
      await retryStore.createRun(run)
      getTeamRunContext.mockReturnValue({ runId: run.id })
      const checking = assertTeamDispatchRetry(ctx({ taskId: "task-1" }), false)
      await expect(checking).rejects.toMatchObject({ needsHuman: true, retryable: false })
      expect(await retryStore.getRun(run.id)).toEqual(run)
    }
  )

  it.each(["completed", "failed", "cancelled", "terminated"] as const)(
    "does not use a terminal %s run as child disposal evidence",
    async (status) => {
      const run = { ...contractRun({ status }), executionConstraints: undefined }
      await retryStore.createRun(run)
      await retryStore.createChild(contractChild({ status: "completed" }))
      getTeamRunContext.mockReturnValue({ runId: "run-1" })
      await expect(assertTeamDispatchRetry(ctx({ taskId: "task-1" }))).rejects.toMatchObject({
        needsHuman: true,
        retryable: false,
      })
      expect(await retryStore.getRun("run-1")).toEqual(run)
    }
  )

  it.each(["completed", "failed", "cancelled"] as const)(
    "leaves a run alone when its canonical execution is %s",
    async (status) => {
      await createSquadRunRecords({
        runId: "run-1",
        teamId: "team-1",
        objective: "work",
        origin: "chat",
        startedAt: 1,
      })
      await getDb().executionRuns.update("execution:team:run-1", { status })
      const run = await retryStore.getRun("run-1")
      getTeamRunContext.mockReturnValue({ runId: "run-1" })
      await expect(
        assertTeamDispatchRetry(ctx({ taskId: "task-1" }), false)
      ).resolves.toBeUndefined()
      expect(await retryStore.getRun("run-1")).toEqual(run)
    }
  )

  it.each([false, true])(
    "checks the old teammate's stop proof before pool rotation (proof=%s)",
    async (proof) => {
      await retryStore.createRun({ ...contractRun(), executionConstraints: undefined })
      await retryStore.createChild(
        contractChild({
          status: "failed",
          dispatchEpoch: 1,
          remoteDispatchEpoch: 1,
          teammateId: "old",
          ...(proof
            ? {
                stop: {
                  state: "confirmed" as const,
                  epoch: 1,
                  requestedAt: 1,
                  proof: { kind: "ack" as const, epoch: 1, at: 2 },
                },
              }
            : {}),
        })
      )
      await retryStore.markCheckpoint({
        childRunId: "child-1",
        runId: "run-1",
        decisionVersion: 0,
        trajectorySequence: 0,
        replay: "safe",
        sideEffects: [],
        createdAt: 2,
      })
      getTeamRunContext.mockReturnValue({ runId: "run-1" })
      const operation = assertTeamDispatchRetry(ctx({ teamId: "team-1", taskId: "task-1" }))
      if (proof) await expect(operation).resolves.toBeUndefined()
      else {
        await expect(operation).rejects.toMatchObject({ needsHuman: true, retryable: false })
        expect(await retryStore.getRun("run-1")).toMatchObject({
          status: "needs_input",
          recoveryReason: "stop_unconfirmed",
        })
      }
    }
  )

  it("surfaces stop_unconfirmed when a concurrent stop prevents recovery parking", async () => {
    await retryStore.createRun({ ...contractRun(), executionConstraints: undefined })
    await retryStore.createChild(contractChild({ status: "completed" }))
    getTeamRunContext.mockReturnValue({ runId: "run-1" })
    const read = retryStore.listChildren.bind(retryStore)
    const reading = jest.spyOn(retryStore, "listChildren").mockImplementationOnce(async (runId) => {
      await retryStore.updateRun(runId, {
        stop: { state: "unconfirmed", epoch: 1, requestedAt: 3 },
        updatedAt: 3,
      })
      return read(runId)
    })
    try {
      await expect(assertTeamDispatchRetry(ctx({ taskId: "task-1" }))).rejects.toMatchObject({
        name: "NeedsHumanError",
        needsHuman: true,
        retryable: false,
        message: "stop_unconfirmed",
      })
      expect(await retryStore.getRun("run-1")).toMatchObject({
        status: "running",
        stop: { state: "unconfirmed" },
      })
    } finally {
      reading.mockRestore()
    }
  })

  it("does not substitute a run-level confirmed stop for a completed child's disposal", async () => {
    await retryStore.createRun({
      ...contractRun({ stop: { state: "confirmed", epoch: 1, requestedAt: 1 } }),
      executionConstraints: undefined,
    })
    await retryStore.createChild(contractChild({ status: "completed" }))
    getTeamRunContext.mockReturnValue({ runId: "run-1" })
    await expect(assertTeamDispatchRetry(ctx({ taskId: "task-1" }))).rejects.toMatchObject({
      needsHuman: true,
      retryable: false,
      message: "stop_unconfirmed",
    })
  })
})

describe("teamWorkflowNodes", () => {
  it("maps every port slot to its implementation", () => {
    expect(teamWorkflowNodes).toEqual({
      run: runTeamNode,
      dispatchTask: dispatchTeamTask,
      assertDispatchRetry: assertTeamDispatchRetry,
      reviewTask: reviewTeamTask,
      reconcile: reconcileTeamRun,
      compose: runTeamCompose,
      status: runTeamStatus,
      delegate: runTeamDelegate,
      message: runTeamMessage,
    })
  })
})

describe("resolveTeamKnowledgeBaseIds", () => {
  beforeEach(() => {
    getStoredTeam.mockReturnValue({
      config: { capabilities: { characterPackIds: ["base", "unused"] } },
    })
    getStoredTeammates.mockReturnValue([
      { role: "lead", config: {} },
      {
        role: "teammate",
        config: { capabilities: { characterPackIds: { replace: ["variant", "unused"] } } },
      },
      {
        role: "teammate",
        config: { capabilities: { characterPackIds: { remove: ["base"], add: ["additional"] } } },
      },
      { role: "teammate", config: { capabilities: { characterPackIds: { replace: [] } } } },
      { role: "teammate", config: {} },
    ])
    resolveCharacterById.mockImplementation(async (id: string) => ({
      knowledgeBaseIds:
        id === "base"
          ? ["kb-base", "shared"]
          : id === "variant"
            ? ["kb-variant", "shared"]
            : ["kb-unused"],
    }))
  })

  it("uses dispatch's effective backing characters after team overlays", async () => {
    await expect(resolveTeamKnowledgeBaseIds("team-1")).resolves.toEqual([
      "kb-base",
      "shared",
      "kb-variant",
      "kb-unused",
    ])
    expect(resolveCharacterById.mock.calls.map(([id]) => id)).toEqual(["base", "variant", "unused"])
    expect(getStoredTeammates).toHaveBeenCalledWith("team-1")
  })

  it("rejects missing teams and disappeared backing characters at admission", async () => {
    getStoredTeam.mockReturnValueOnce(undefined)
    await expect(resolveTeamKnowledgeBaseIds("missing")).rejects.toMatchObject({ retryable: false })
    resolveCharacterById.mockResolvedValueOnce(undefined)
    await expect(resolveTeamKnowledgeBaseIds("team-1")).rejects.toMatchObject({
      retryable: false,
      message: expect.stringContaining("base"),
    })
  })

  it("returns no dependencies for teammates with no backing character", async () => {
    getStoredTeam.mockReturnValue({ config: {} })
    getStoredTeammates.mockReturnValue([{ config: {} }])
    await expect(resolveTeamKnowledgeBaseIds("team-1")).resolves.toEqual([])
    expect(resolveCharacterById).not.toHaveBeenCalled()
  })
})

describe("dispatchTeamTask", () => {
  const team = { id: "team-1" }

  it("requires a team and a task, without retrying", async () => {
    await expect(dispatchTeamTask(ctx({ teamId: "team-1" }))).rejects.toMatchObject({
      message: expect.stringContaining("requires 'teamId' and 'taskId'"),
      retryable: false,
    })
  })

  it("fails without a TeamRunContext for the run", async () => {
    getTeamRunContext.mockReturnValue(undefined)
    await expect(dispatchTeamTask(ctx({ teamId: "team-1", taskId: "t1" }))).rejects.toThrow(
      /no TeamRunContext registered for runId=run-1/
    )
    expect(dispatchTeammate).not.toHaveBeenCalled()
  })

  it("prefixes upstream results, normalizes the dispatch shape and publishes the result", async () => {
    const teamCtx = { team, runId: "run-1", teamId: "team-1", storeWriter: {} }
    getTeamRunContext.mockReturnValue(teamCtx)
    readDependencyResults.mockReturnValue([
      { taskId: "dep", taskTitle: "Research", writerName: "Ada", value: "found it" },
    ])
    dispatchTeammate.mockResolvedValue({
      text: "done",
      teammateId: "mate",
      teammateName: "Mate",
      usage: { totalTokens: 5 },
      degradedReason: "fallback rail",
    })

    const result = await dispatchTeamTask(
      ctx({
        teamId: "team-1",
        taskId: "t1",
        title: "Build",
        dependencies: ["dep", "", 7],
        access: "something-else",
        taskKind: "ui",
        repositoryId: "primary",
        fileOwnership: ["src/a.ts", "", 3],
        assignedTo: "mate",
      })
    )

    expect(readDependencyResults).toHaveBeenCalledWith("team-1", ["dep"])
    const [, options] = dispatchTeammate.mock.calls[0]
    expect(options).toMatchObject({
      taskId: "t1",
      access: "write",
      taskKind: "ui",
      repositoryId: "primary",
      fileOwnership: ["src/a.ts"],
      preferTeammateId: "mate",
      validateOutput: true,
      recordToStore: true,
    })
    const prompt = options.prompt({ id: "mate" }, { teamTools: false })
    expect(prompt).toContain("### Research (by Ada)\nfound it")
    expect(prompt.indexOf("base prompt")).toBeGreaterThan(prompt.indexOf("found it"))
    expect(autoPublishTaskResult).toHaveBeenCalledWith(
      { id: "team-1" },
      { id: "t1", title: "Build" },
      "done",
      { id: "mate", name: "Mate" },
      "execution:team:run-1"
    )
    expect(result.output).toEqual({
      text: "done",
      teammateId: "mate",
      teammateName: "Mate",
      access: "write",
      taskKind: "ui",
      repositoryId: "primary",
      fileOwnership: ["src/a.ts"],
      tokenUsage: { totalTokens: 5 },
      attempt: 1,
      degradedReason: "fallback rail",
    })
  })

  describe("a long upstream result", () => {
    const long = `# Findings\n${"x".repeat(9_000)}\nLoad it once.`
    const promptFor = async (
      config: Record<string, unknown>,
      dependents: string[],
      teamTools = true
    ) => {
      getTeamRunContext.mockReturnValue({
        team: { ...team, config },
        runId: "run-1",
        teamId: "team-1",
        storeWriter: {},
      })
      getStoredTeamTasks.mockReturnValue(dependents.map((id) => ({ id, dependencies: ["dep"] })))
      readDependencyResults.mockReturnValue([{ taskId: "dep", taskTitle: "Research", value: long }])
      dispatchTeammate.mockResolvedValue({ text: "done", teammateId: "m", teammateName: "M" })
      await dispatchTeamTask(ctx({ teamId: "team-1", taskId: "t1", dependencies: ["dep"] }))
      return dispatchTeammate.mock.calls[0][1].prompt({ id: "m" }, { teamTools }) as string
    }

    it("comes in brief to a member that can read the rest, when several tasks build on it", async () => {
      const prompt = await promptFor({ longResults: "brief" }, ["t1", "t2"])
      expect(prompt).not.toContain(long)
      expect(prompt).toContain('keys ["task:dep"]')
      expect(prompt).toContain("Load it once.")
    })

    it.each<[string, Record<string, unknown>, string[], boolean]>([
      ["the Squad did not ask for briefs", {}, ["t1", "t2"], true],
      ["only this task builds on it", { longResults: "brief" }, ["t1"], true],
      ["the member has no way to read on", { longResults: "brief" }, ["t1", "t2"], false],
    ])("comes whole when %s", async (_name, config, dependents, teamTools) => {
      expect(await promptFor(config, dependents, teamTools)).toContain(long)
    })
  })

  it("keeps read access, defaults the task kind to code and still completes when publishing fails", async () => {
    getTeamRunContext.mockReturnValue({ team, storeWriter: {} })
    dispatchTeammate.mockResolvedValue({ text: "notes", teammateId: "m", teammateName: "M" })
    autoPublishTaskResult.mockImplementation(() => {
      throw new Error("blackboard offline")
    })

    const result = await dispatchTeamTask(ctx({ teamId: "team-1", taskId: "t1", access: "read" }))

    expect(dispatchTeammate.mock.calls[0][1].prompt({ id: "m" }, { teamTools: false })).toBe(
      "base prompt"
    )
    expect(result.output).toMatchObject({ text: "notes", access: "read", taskKind: "code" })
  })

  it("leaves the publication of a reviewed task to its review (D03)", async () => {
    getTeamRunContext.mockReturnValue({ team, storeWriter: {}, runLeadReview: jest.fn() })
    dispatchTeammate.mockResolvedValue({ text: "draft", teammateId: "m", teammateName: "M" })
    await dispatchTeamTask(ctx({ teamId: "team-1", taskId: "t1" }))
    expect(autoPublishTaskResult).not.toHaveBeenCalled()
  })

  it("does not start a task whose input this run may not read (D11)", async () => {
    getTeamRunContext.mockReturnValue({ team, storeWriter: {} })
    readDependencyResults.mockReturnValue([{ taskId: "dep", value: "[Withheld]", withheld: true }])
    await expect(
      dispatchTeamTask(ctx({ teamId: "team-1", taskId: "t1", dependencies: ["dep"] }))
    ).rejects.toMatchObject({
      message: expect.stringContaining("needs the results of dep"),
      retryable: false,
    })
    expect(dispatchTeammate).not.toHaveBeenCalled()
  })

  it("tells the teammate which finished input is missing from the board", async () => {
    getTeamRunContext.mockReturnValue({ team, storeWriter: {} })
    dispatchTeammate.mockResolvedValue({ text: "done", teammateId: "m", teammateName: "M" })
    await dispatchTeamTask(ctx({ teamId: "team-1", taskId: "t1", dependencies: ["dep"] }))
    const prompt = dispatchTeammate.mock.calls[0][1].prompt({ id: "m" }, { teamTools: false })
    expect(prompt).toContain("### dep\n(The result of this finished task is not available to you.")
  })

  describe("on a plan its members change", () => {
    const retryRun = createDbTestFixture()
    beforeAll(retryRun.initialize)
    afterAll(retryRun.dispose)
    beforeEach(async () => {
      await retryRun.restore()
      await retryStore.createRun({
        ...contractRun({ status: "running" }),
        executionConstraints: undefined,
      })
    })
    const planned = (waitsFor: string[]) => {
      const claimTaskForDispatch = jest.fn(() => ({ ok: true, task: { assignedTo: "bo" } }))
      getTeamRunContext.mockReturnValue({
        team,
        runId: "run-1",
        teamId: "team-1",
        storeWriter: { claimTaskForDispatch },
        desk: {
          tasks: () => [{ id: "t1", dependencies: ["new"] }],
          unmetDependencies: () => waitsFor,
        },
      })
      dispatchTeammate.mockResolvedValue({ text: "done", teammateId: "bo", teammateName: "Bo" })
      return claimTaskForDispatch
    }
    const start = () =>
      dispatchTeamTask(
        ctx({ teamId: "team-1", taskId: "t1", dependencies: ["old"], assignedTo: "ann" })
      )

    it("puts a task off while the plan holds something it now waits for", async () => {
      const claim = planned(["new"])
      await expect(start()).resolves.toEqual({
        output: { putOff: true, taskId: "t1" },
        putOff: true,
      })
      expect(claim).not.toHaveBeenCalled()
      expect(dispatchTeammate).not.toHaveBeenCalled()
      // Its review has nothing to read in this pass either.
      getTeamRunContext.mockReturnValue({ team, runLeadReview: jest.fn(), lead: { id: "lead" } })
      await expect(
        reviewTeamTask({
          ...ctx({ teamId: "team-1", taskId: "t1", dispatchNodeId: "dispatch" }),
          upstream: { dispatch: { putOff: true, taskId: "t1" } },
        })
      ).resolves.toMatchObject({ putOff: true })
    })

    it("starts it with the inputs and the member the plan names by then", async () => {
      planned([])
      await start()
      expect(readDependencyResults).toHaveBeenCalledWith("team-1", ["new"])
      expect(dispatchTeammate.mock.calls[0][1]).toMatchObject({ preferTeammateId: "bo" })
    })
  })

  it("asks a UI task for the screenshot its evidence gate requires", async () => {
    dispatchTeammate.mockResolvedValue({ text: "done", teammateId: "m", teammateName: "M" })
    const promptFor = async (taskKind: string, config: Record<string, unknown> = {}) => {
      dispatchTeammate.mockClear()
      getTeamRunContext.mockReturnValue({ team: { ...team, config }, storeWriter: {} })
      await dispatchTeamTask(ctx({ teamId: "team-1", taskId: "t1", taskKind }))
      return dispatchTeammate.mock.calls[0][1].prompt({ id: "m" }, { teamTools: false })
    }
    expect(await promptFor("ui")).toContain("take a screenshot")
    expect(await promptFor("code")).toBe("base prompt")
    expect(await promptFor("ui", { evidencePolicy: { requireVisualForUi: false } })).toBe(
      "base prompt"
    )
  })

  it("heads upstream results with the project's customized wording, from one frozen snapshot (ADR-0236)", async () => {
    publishWorkspaceOverride(
      TEAMMATE_UPSTREAM_RESULTS_PROMPT,
      "Prior results:",
      "por-upstream-results"
    )
    const scopedTeam = { id: "team-1", projectId: "ws-1" }
    getTeamRunContext.mockReturnValue({ team: scopedTeam, storeWriter: {} })
    readDependencyResults.mockReturnValue([{ taskId: "dep", value: "found it" }])
    dispatchTeammate.mockResolvedValue({ text: "done", teammateId: "m", teammateName: "M" })

    await dispatchTeamTask(ctx({ teamId: "team-1", taskId: "t1", dependencies: ["dep"] }))

    expect(dispatchTeammate.mock.calls[0][1].prompt({ id: "m" }, { teamTools: false })).toBe(
      "Prior results:\n\n### dep\nfound it\n\n\nbase prompt"
    )
    // The teammate prompt is built against the same snapshot the step froze.
    const [, , , options] = buildTeammatePrompt.mock.calls[0]
    expect(options.snapshot?.byPrompt.has(TEAMMATE_UPSTREAM_RESULTS_PROMPT.id)).toBe(true)
  })
})

describe("reviewTeamTask", () => {
  const lead = { id: "lead" }
  const params = { teamId: "team-1", taskId: "t1", title: "Build", dispatchNodeId: "dispatch" }
  const upstream = {
    dispatch: { text: "v1", teammateId: "mate", teammateName: "Mate", access: "read" },
  }

  function reviewCtx(overrides: Record<string, unknown> = {}) {
    const writer = storeWriter()
    const teamCtx = {
      team: { config: {} },
      lead,
      runLeadReview: jest.fn(),
      storeWriter: writer,
      ...overrides,
    }
    getTeamRunContext.mockReturnValue(teamCtx)
    return teamCtx
  }

  it("requires the team, task and dispatch node", async () => {
    await expect(reviewTeamTask(ctx({ teamId: "team-1", taskId: "t1" }))).rejects.toMatchObject({
      retryable: false,
    })
  })

  it("fails closed when no reviewer is wired", async () => {
    reviewCtx({ runLeadReview: undefined })
    await expect(reviewTeamTask(ctx(params, upstream))).rejects.toThrow(
      /no lead\/reviewer is wired/
    )
  })

  it("refuses to review a missing dispatch output", async () => {
    reviewCtx()
    await expect(reviewTeamTask(ctx(params, {}))).rejects.toThrow(
      /no output from dispatch node "dispatch"/
    )
  })

  describe("review base for an isolated workspace", () => {
    const controller = (sourceRoot: string | undefined) => ({
      getDispatchExecutionRoot: () => "/managed/b1/app",
      getDispatchSourceRoot: () => sourceRoot,
    })
    const evidenceInput = () => buildReviewEvidence.mock.calls.at(-1)?.[0]

    beforeEach(() => gitStatus.mockReset())

    it("diffs against the configured base ref", async () => {
      const teamCtx = reviewCtx({
        team: { config: { workspaceIsolation: { baseRef: "release/1" } } },
        workspaceController: controller("/repo/app"),
      })
      teamCtx.runLeadReview.mockResolvedValue({ verdict: "approved", feedback: "" })
      await reviewTeamTask(ctx(params, upstream))
      expect(evidenceInput()).toMatchObject({
        workingDir: "/managed/b1/app",
        workingDirBase: "release/1",
      })
      expect(gitStatus).not.toHaveBeenCalled()
    })

    it("falls back to the branch the source checkout is on", async () => {
      gitStatus.mockResolvedValue({ branch: "main" })
      const teamCtx = reviewCtx({ workspaceController: controller("/repo/app") })
      teamCtx.runLeadReview.mockResolvedValue({ verdict: "approved", feedback: "" })
      await reviewTeamTask(ctx(params, upstream))
      expect(gitStatus).toHaveBeenCalledWith("/repo/app")
      expect(evidenceInput()).toMatchObject({ workingDirBase: "main" })
    })

    it("reviews without a base when the source branch cannot be read", async () => {
      gitStatus.mockRejectedValue(new Error("not a repository"))
      const teamCtx = reviewCtx({ workspaceController: controller("/repo/app") })
      teamCtx.runLeadReview.mockResolvedValue({ verdict: "approved", feedback: "" })
      await reviewTeamTask(ctx(params, upstream))
      expect(evidenceInput()).toEqual({ workingDir: "/managed/b1/app", taskId: "t1" })
    })

    it("reads the base and diffs the member worktree on the host in an SSH workspace", async () => {
      // The trust-gated channel the worktree was cut with, never this desktop's Git.
      const remoteGit = jest.fn()
      const status = jest.fn(async () => ({ branch: "trunk" }))
      const teamCtx = reviewCtx({
        workspaceController: controller("/srv/app"),
        remoteWorkspace: {
          binding: { kind: "ssh", profileId: "box", remoteRoot: "/srv/app" },
          controller: { service: { status }, reviewGit: () => remoteGit },
        },
      })
      teamCtx.runLeadReview.mockResolvedValue({ verdict: "approved", feedback: "" })
      await reviewTeamTask(ctx(params, upstream))
      expect(status).toHaveBeenCalledWith("/srv/app")
      expect(gitStatus).not.toHaveBeenCalled()
      expect(evidenceInput()).toEqual({
        workingDir: "/managed/b1/app",
        workingDirBase: "trunk",
        taskId: "t1",
        git: remoteGit,
      })
    })
  })

  it("only publishes an approved synthesis and fails if it cannot be composed", async () => {
    const acceptWorkflowReview = jest
      .fn()
      .mockResolvedValueOnce("joint")
      .mockRejectedValueOnce(new Error("blocked"))
    const teamCtx = reviewCtx({ acceptWorkflowReview })
    teamCtx.runLeadReview.mockResolvedValue({ verdict: "approved", feedback: "done" })
    expect((await reviewTeamTask(ctx(params, upstream))).output).toMatchObject({
      leadReport: "joint",
      verdict: "approved",
    })
    expect(acceptWorkflowReview).toHaveBeenCalledWith("t1", expect.any(String), "v1")
    await expect(reviewTeamTask(ctx(params, upstream))).rejects.toThrow(
      "Workflow Lead synthesis failed"
    )
  })

  it("approves with the task's durable evidence and completes the card", async () => {
    const teamCtx = reviewCtx()
    listAgentTeamEvidence.mockResolvedValue([
      { id: "ev-1", taskId: "t1" },
      { id: "ev-other", taskId: "t2" },
    ])
    teamCtx.runLeadReview.mockResolvedValue({ verdict: "approved", feedback: "ship it" })

    const result = await reviewTeamTask(ctx(params, upstream))

    expect(listAgentTeamEvidence).toHaveBeenCalledWith("run-1")
    expect(teamCtx.runLeadReview.mock.calls[0][0]).toMatchObject({
      task: { id: "t1", evidenceIds: ["ev-1"] },
      workerOutput: "v1",
      workerName: "Mate",
      revision: 0,
    })
    expect(teamCtx.storeWriter.setTaskStatus).toHaveBeenCalledWith("t1", "completed", "v1")
    expect(autoPublishTaskResult).toHaveBeenCalledWith(
      { id: "team-1" },
      { id: "t1", title: "Build" },
      "v1",
      { id: "mate", name: "Mate" },
      expect.any(String)
    )
    expect(result.output).toEqual({
      text: "v1",
      verdict: "approved",
      revisions: 0,
      reviewedCommitSha: "abc123",
      teammateId: "mate",
      teammateName: "Mate",
    })
  })

  it("hands an approved card to a human when result review is required", async () => {
    const teamCtx = reviewCtx({
      team: { config: { governancePolicy: { approval: { requireResultReview: true } } } },
    })
    teamCtx.runLeadReview.mockResolvedValue({ verdict: "approved", feedback: "ok" })
    await reviewTeamTask(ctx(params, upstream))
    expect(teamCtx.storeWriter.setTaskStatus).toHaveBeenCalledWith("t1", "review", "v1")
  })

  it("sends changes back to the same worker with the same access, then approves", async () => {
    const teamCtx = reviewCtx()
    teamCtx.runLeadReview
      .mockResolvedValueOnce({ verdict: "changes_requested", feedback: "add tests" })
      .mockResolvedValueOnce({ verdict: "approved", feedback: "good" })
    dispatchTeammate.mockResolvedValue({ text: "v2", teammateId: "mate", teammateName: "Mate" })

    const result = await reviewTeamTask(
      ctx(
        { ...params, maxRevisions: 2 },
        {
          dispatch: { ...upstream.dispatch, repositoryId: "other", fileOwnership: ["src/z.ts"] },
        }
      )
    )

    // Same worker, same worktree, same repository and files (D04, D05).
    expect(dispatchTeammate.mock.calls[0][1]).toMatchObject({
      requireTeammateId: "mate",
      workspaceKey: "t1",
      access: "read",
      taskKind: "code",
      repositoryId: "other",
      fileOwnership: ["src/z.ts"],
    })
    // Only the approved version reaches the blackboard (D03).
    expect(autoPublishTaskResult.mock.calls.map((call) => call[2])).toEqual(["v2"])
    expect(dispatchTeammate.mock.calls[0][1].prompt).toContain("add tests")
    expect(teamCtx.runLeadReview.mock.calls[1][0]).toMatchObject({
      workerOutput: "v2",
      revision: 1,
      previousFeedback: "add tests",
    })
    expect(result.output).toMatchObject({ text: "v2", verdict: "approved", revisions: 1 })
  })

  it("asks for the revision with the project's customized wording (ADR-0236)", async () => {
    publishWorkspaceOverride(
      REVIEW_REVISION_REQUEST_PROMPT,
      "Fix {{taskTitle}}: {{feedback}}",
      "por-revision-request"
    )
    const teamCtx = reviewCtx({ team: { config: {}, projectId: "ws-1" } })
    teamCtx.runLeadReview
      .mockResolvedValueOnce({ verdict: "changes_requested", feedback: "add tests" })
      .mockResolvedValueOnce({ verdict: "approved", feedback: "good" })
    dispatchTeammate.mockResolvedValue({ text: "v2", teammateId: "mate", teammateName: "Mate" })

    await reviewTeamTask(ctx({ ...params, maxRevisions: 2 }, upstream))

    expect(dispatchTeammate.mock.calls[0][1].prompt).toBe("Fix Build: add tests")
  })

  it("fails the task when the revision budget runs out", async () => {
    const teamCtx = reviewCtx()
    teamCtx.runLeadReview.mockResolvedValue({ verdict: "changes_requested", feedback: "no" })
    await expect(reviewTeamTask(ctx({ ...params, maxRevisions: 0 }, upstream))).rejects.toThrow(
      /still requested changes after 0 revision\(s\): no/
    )
    expect(dispatchTeammate).not.toHaveBeenCalled()
    expect(teamCtx.storeWriter.setTaskStatus).toHaveBeenCalledWith(
      "t1",
      "failed",
      undefined,
      expect.stringContaining("still requested changes")
    )
    expect(autoPublishTaskResult).not.toHaveBeenCalled()
  })

  it("does not treat a reviewer failure as approval", async () => {
    const teamCtx = reviewCtx()
    teamCtx.runLeadReview.mockRejectedValue(new Error("provider down"))
    await expect(reviewTeamTask(ctx(params, upstream))).rejects.toThrow(
      /could not review this task \(provider down\)/
    )
  })

  it("fails when the original worker can no longer revise", async () => {
    const teamCtx = reviewCtx()
    const { UnavailableRequiredTeammateError } = jest.requireMock(
      "@/lib/squads/teammate/dispatch-teammate"
    ) as { UnavailableRequiredTeammateError: new (id: string) => Error }
    teamCtx.runLeadReview.mockResolvedValue({ verdict: "changes_requested", feedback: "redo" })
    dispatchTeammate.mockRejectedValue(new UnavailableRequiredTeammateError("mate"))
    await expect(reviewTeamTask(ctx({ ...params, maxRevisions: 1 }, upstream))).rejects.toThrow(
      /original worker is no longer available/
    )
  })
})

it("runs reconciliation judging under the Squad Host run", async () => {
  const executeAgent = jest.fn(async () => ({ text: "winner" }))
  jest.doMock("@/lib/ai/agent/agent-executor", () => ({ executeAgent }))
  const reconcile = jest.fn(
    async (options: { judge: (candidates: unknown[]) => Promise<string> }) => {
      expect(await options.judge([{ key: "winner", output: "answer" }])).toBe("winner")
      return { winner: "winner" }
    }
  )
  getTeamRunContext.mockReturnValue({
    runId: "run-1",
    personalExecutionRunId: "execution:team:owner",
    team: { config: {} },
    workspaceController: { reconcile },
  })
  await reconcileTeamRun(ctx({ mode: "select", selectStrategy: "judge" }))
  expect(executeAgent).toHaveBeenCalledWith(expect.any(String), {
    executionIdentity: { runId: "judge-child" },
    // Picking between results is the run's spend like any other turn.
    accounting: expect.objectContaining({ onModelCall: expect.any(Function) }),
  })
  expect(startToolExecutionRun).toHaveBeenCalledWith(undefined, {
    parentRunId: "execution:team:owner",
    title: "Squad reconcile judge",
  })
  expect(finishToolExecutionRun).toHaveBeenCalledWith("judge-child", false)
})

it("integrates a run in a lightweight SSH workspace in the repository on its host", async () => {
  const remoteHost = { listChangesets: jest.fn() }
  const remoteService = { status: jest.fn(), branches: jest.fn() }
  const review = jest.fn(async () => ({ verdict: "approved" }))
  const integrate = jest.fn(async () => ({ kind: "published" }))
  createScmRuntime.mockReturnValue({ review, integrate })
  scmGitPortsFor.mockReturnValue({ gitStatus: "remote-status-port" })
  getStoredTeamTasks.mockReturnValue([{ id: "t2", dependencies: ["t1"] }])
  let mergeAll: Record<string, unknown> | undefined
  const reconcile = jest.fn(async (options: { mergeAll: Record<string, unknown> }) => {
    mergeAll = options.mergeAll
    return { integrated: ["t2"] }
  })
  getTeamRunContext.mockReturnValue({
    runId: "run-1",
    team: {
      id: "team-1",
      projectId: "project-1",
      config: { workspaceIsolation: { integration: { target: "new-branch" } } },
    },
    workspaceController: { reconcile },
    remoteWorkspace: {
      binding: { kind: "ssh", profileId: "box", remoteRoot: "/srv/app" },
      controller: { host: remoteHost, service: remoteService },
    },
  })
  const stepCtx = ctx({ mode: "merge-all" })
  await expect(reconcileTeamRun(stepCtx)).resolves.toEqual({
    output: { reconciled: true, integrated: ["t2"] },
  })
  // One runtime, over the remote host and backend; no acceptance profile on
  // this desktop can run against the host, so it carries no project.
  expect(createScmRuntime).toHaveBeenCalledTimes(1)
  expect(createScmRuntime).toHaveBeenCalledWith(
    expect.objectContaining({ projectId: null, host: remoteHost, service: remoteService })
  )
  expect(scmGitPortsFor).toHaveBeenCalledWith(remoteService)
  expect(mergeAll).toMatchObject({
    config: { target: "new-branch", strategy: "merge", onConflict: "skip", requiredChecks: [] },
    dependencies: { t2: ["t1"] },
    deps: { host: remoteHost, gitStatus: "remote-status-port", signal: stepCtx.signal },
  })
  // Its one repository declares no cross-repository edges.
  expect(mergeAll).not.toHaveProperty("repositoryDependencies")
  const deps = mergeAll?.deps as {
    review: (id: string) => Promise<unknown>
    integrate: (input: unknown) => Promise<unknown>
  }
  await deps.review("cs-1")
  expect(review).toHaveBeenCalledWith("cs-1", stepCtx.signal, undefined)
  await deps.integrate({ changesetIds: ["cs-1"] })
  expect(integrate).toHaveBeenCalledWith({ changesetIds: ["cs-1"] })
})

it("fails the step and leaves the run something to wait on when changes did not land (D08)", async () => {
  createScmRuntime.mockReturnValue({ review: jest.fn(), integrate: jest.fn() })
  scmGitPortsFor.mockReturnValue({})
  getStoredTeamTasks.mockReturnValue([])
  const root = {
    logicalRootId: "app",
    outcome: "nothingToIntegrate",
    awaitingApproval: ["cs-a"],
    changesRequested: [],
    conflicted: [],
    dropped: [],
    failed: [],
    holds: [],
  }
  const teamCtx = {
    runId: "run-1",
    team: { id: "team-1", config: {} },
    workspaceController: {
      reconcile: async () => ({
        mode: "merge-all",
        integration: { roots: [root], changesets: {} },
      }),
    },
    remoteWorkspace: { controller: { host: {}, service: {} } },
    integrationGap: undefined as unknown,
  }
  getTeamRunContext.mockReturnValue(teamCtx)
  await expect(reconcileTeamRun(ctx({ mode: "merge-all" }))).rejects.toThrow(
    "not integrated yet (app: 1 awaiting approval)"
  )
  expect(teamCtx.integrationGap).toMatchObject({ reason: "integration_awaiting_approval" })
})
