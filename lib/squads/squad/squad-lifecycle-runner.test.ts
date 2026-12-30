import { contractChild } from "@cognia/agent-orchestration/store-contract"
import type { AgentTeamChildRun } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
const recoveryChildren = jest.fn(async () => [] as AgentTeamChildRun[])
const getAgentTeamRun = jest.fn(async (_runId: string) => undefined as unknown)
const updateAgentTeamRun = jest.fn(async (_runId: string, _patch: unknown) => true)
const appendAgentTeamTrajectory = jest.fn(async (_event: unknown) => undefined)
jest.mock("@/lib/db/agent-team-runtime", () => ({
  appendAgentTeamTrajectory: (event: unknown) => appendAgentTeamTrajectory(event),
  listAgentTeamChildRuns: () => recoveryChildren(),
  dexieTeamRunStore: {
    listChildren: () => recoveryChildren(),
    getLatestCheckpoint: async (childRunId: string) => ({
      childRunId,
      runId: "run-1",
      replay: "safe",
      sideEffects: [],
      trajectorySequence: 1,
    }),
    listTrajectory: async () => [],
  },
  getAgentTeamRun: (runId: string) => getAgentTeamRun(runId),
  updateAgentTeamRun: (runId: string, patch: unknown) => updateAgentTeamRun(runId, patch),
  updateAgentTeamRunIfCurrent: async (runId: string, current: unknown, patch: unknown) => {
    if ((await getAgentTeamRun(runId)) !== current) return false
    return updateAgentTeamRun(runId, patch)
  },
}))
jest.mock("./squad-run-records", () => ({
  ...jest.requireActual("./squad-run-records"),
  parkActiveSquadRun: (runId: string, reason: string) =>
    updateAgentTeamRun(runId, { status: "needs_input", recoveryReason: reason }),
}))
const settleAgentTeamExecutionRun = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/execution/agent-team-bridge", () => ({
  agentTeamExecutionRunId: (id: string) => `execution:team:${id}`,
  settleAgentTeamExecutionRun: (...args: unknown[]) => settleAgentTeamExecutionRun(...args),
}))
const emitSchedulerEvent = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/scheduler/event-integration", () => ({
  emitSchedulerEvent: (...args: unknown[]) => emitSchedulerEvent(...args),
}))
const prepareAndPublishGithubStack = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("../delivery/github-delivery-adapter", () => {
  class StackPublishHeldError extends Error {
    constructor(readonly reason: "held" | "refused") {
      super(reason)
    }
  }
  return {
    prepareAndPublishGithubStack: (...args: unknown[]) => prepareAndPublishGithubStack(...args),
    StackPublishHeldError,
    STACK_PUBLISH_HELD_REASON: "delivery_awaiting_approval",
    STACK_PUBLISH_REFUSED_REASON: "delivery_refused",
  }
})
const restoreTaskResults = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("../memory/shared-memory-orchestrator", () => ({
  restoreTaskResults: (...args: unknown[]) => restoreTaskResults(...args),
}))
const buildAgentTeamRuntimeDeps = jest.fn((opts?: unknown) => ({
  runLeadPlanning: jest.fn(),
  notifierDeps: { marker: opts ?? "default" },
}))
jest.mock("../agent-team-runtime-deps", () => ({
  buildAgentTeamRuntimeDeps: (opts?: unknown) => buildAgentTeamRuntimeDeps(opts),
}))

import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type {
  AgentTeam,
  AgentTeammate,
  AgentTeamTask,
} from "@cognia/plugin-contract/types/agent/agent-team"
import type { RunTeamLifecycleDeps } from "../agent-team-runtime"
import {
  __resetAgentTeamRuntimeForTesting,
  configureAgentTeamRuntime,
  onSquadRunEnded,
  prepareSquadResume,
  resumeTaskFilter,
  runSquadLifecycle,
  restoreSquadRunInput,
} from "./squad-lifecycle-runner"

function makeTeam(overrides: Partial<AgentTeam> = {}): AgentTeam {
  return {
    id: "t1",
    name: "Team",
    description: "",
    task: "do",
    status: "idle",
    config: {
      maxTeammates: 5,
      maxConcurrentTeammates: 1,
      executionMode: "coordinated",
      displayMode: "compact",
    },
    leadId: "lead-1",
    teammateIds: ["lead-1"],
    taskIds: [],
    messageIds: [],
    progress: 0,
    totalTokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    createdAt: new Date(2026, 0, 1),
    ...overrides,
  }
}

function makeTeammate(id: string, overrides: Partial<AgentTeammate> = {}): AgentTeammate {
  return {
    id,
    teamId: "t1",
    name: id,
    description: "",
    role: "teammate",
    status: "idle",
    config: {},
    completedTaskIds: [],
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    progress: 0,
    createdAt: new Date(),
    ...overrides,
  }
}

function makeTask(id: string, overrides: Partial<AgentTeamTask> = {}): AgentTeamTask {
  return {
    id,
    teamId: "t1",
    title: id,
    description: "",
    status: "pending",
    priority: "normal",
    dependencies: [],
    tags: [],
    createdAt: new Date(),
    order: 0,
    ...overrides,
  }
}

beforeEach(() => {
  useAgentTeamStore.getState().reset()
  __resetAgentTeamRuntimeForTesting()
  jest.clearAllMocks()
  recoveryChildren.mockResolvedValue([])
  updateAgentTeamRun.mockImplementation(async (id, patch) => {
    const current = await getAgentTeamRun(id)
    getAgentTeamRun.mockResolvedValue({ ...(current as object), ...(patch as object) })
    return true
  })
  getAgentTeamRun.mockResolvedValue({
    id: "run-1",
    teamId: "t1",
    status: "running",
    executionConstraints: { version: 1, teamConfig: {} },
  })
})

describe("runSquadLifecycle", () => {
  it("releases only a scheduler reservation still owned by that dispatch", async () => {
    useAgentTeamStore.setState({
      teams: { t1: makeTeam({ taskIds: ["a", "b", "c", "d"] }) },
      tasks: {
        a: makeTask("a"),
        b: makeTask("b"),
        c: makeTask("c"),
        d: { ...makeTask("d"), status: "claimed", claimedBy: "mate", assignedTo: "planned" },
      },
    })
    configureAgentTeamRuntime({ runLeadPlanning: jest.fn(), notifierDeps: {} })
    await runSquadLifecycle(
      { teamId: "t1", runId: "run-1" },
      {
        run: async (teamId, { storeWriter }) => {
          const claims = ["a", "b", "c", "d"].map((id) =>
            storeWriter.claimTaskForDispatch!(teamId, id, { claimantId: `scheduler:run-1:${id}` })
          )
          storeWriter.updateTask!("b", { claimedBy: "mate" })
          storeWriter.setTaskStatus("c", "cancelled")
          for (const claim of claims) claim.releaseReservation?.()
          return { runId: "run-1", status: "cancelled" }
        },
      }
    )
    const { tasks } = useAgentTeamStore.getState()
    expect(tasks.a).toMatchObject({ status: "pending", claimedBy: undefined, startedAt: undefined })
    expect(tasks.b).toMatchObject({ status: "in_progress", claimedBy: "mate" })
    expect(tasks.c.status).toBe("cancelled")
    // A member's own claim is what it was before the scheduler took it.
    expect(tasks.d).toMatchObject({
      status: "claimed",
      claimedBy: "mate",
      assignedTo: "planned",
    })
  })

  it.each(["pausing", "paused", "sleeping", "needs_input"])(
    "keeps %s authoritative when the lifecycle returns cancellation",
    async (status) => {
      useAgentTeamStore.getState().upsertTeam(makeTeam())
      configureAgentTeamRuntime({ runLeadPlanning: jest.fn(), notifierDeps: {} })
      await runSquadLifecycle(
        { teamId: "t1", runId: "run-1" },
        {
          run: async () => {
            getAgentTeamRun.mockResolvedValue({ id: "run-1", teamId: "t1", status })
            return { runId: "run-1", status: "cancelled" }
          },
        }
      )
      expect(settleAgentTeamExecutionRun).not.toHaveBeenCalled()
      expect(useAgentTeamStore.getState().teams.t1.status).toBe("paused")
      expect(emitSchedulerEvent).not.toHaveBeenCalled()
    }
  )
  it.each([false, true])(
    "checks stop proof before re-entering the lifecycle (fence proof=%s)",
    async (fenceCapable) => {
      useAgentTeamStore.getState().upsertTeam(makeTeam())
      recoveryChildren.mockResolvedValue([
        contractChild({
          id: "old",
          runId: "run-1",
          dispatchEpoch: 1,
          status: "failed",
          fenceCapable,
          lastRenewalSentAt: 1,
          leaseTtlMs: 1,
          fenceGraceMs: 1,
        }),
      ])
      const run = jest.fn(async () => ({ runId: "run-1", status: "completed" as const }))
      const result = await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
      if (fenceCapable) expect(run).toHaveBeenCalledTimes(1)
      else {
        expect(run).not.toHaveBeenCalled()
        expect(result.reason).toBe("stop_unconfirmed")
        expect(updateAgentTeamRun).toHaveBeenCalledWith(
          "run-1",
          expect.objectContaining({ recoveryReason: "stop_unconfirmed" })
        )
      }
    }
  )

  it("does not admit automatic recovery when a pause wins during dependency loading", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam({ status: "paused" }))
    getAgentTeamRun
      .mockResolvedValueOnce({
        id: "run-1",
        teamId: "t1",
        status: "recovering",
        executionConstraints: { version: 1, teamConfig: {} },
      })
      .mockResolvedValue({ id: "run-1", teamId: "t1", status: "paused" })
    const run = jest.fn()
    await expect(
      runSquadLifecycle({ teamId: "t1", runId: "run-1", recovery: {} }, { run })
    ).resolves.toMatchObject({
      reason: "recovery_superseded",
    })
    expect(run).not.toHaveBeenCalled()
    expect(useAgentTeamStore.getState().teams.t1.status).toBe("paused")
  })

  it("cancels recovery admission when its account is disposed during dependency loading", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    const controller = new AbortController()
    const record = {
      id: "run-1",
      teamId: "t1",
      status: "recovering",
      executionConstraints: { version: 1, teamConfig: {} },
    }
    getAgentTeamRun.mockResolvedValueOnce(record).mockImplementationOnce(async () => {
      controller.abort(new Error("account disposed"))
      return record
    })
    const run = jest.fn()
    await expect(
      runSquadLifecycle(
        { teamId: "t1", runId: "run-1", recovery: { signal: controller.signal } },
        { run }
      )
    ).rejects.toThrow("account disposed")
    expect(run).not.toHaveBeenCalled()
  })

  it("passes account cancellation into the admitted recovery lifecycle and skips old-account settlement", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "recovering",
      executionConstraints: { version: 1, teamConfig: {} },
    })
    const controller = new AbortController()
    const run = jest.fn(
      async (_teamId: string, _deps: RunTeamLifecycleDeps, signal?: AbortSignal) => {
        expect(signal).toBe(controller.signal)
        controller.abort()
        return { runId: "run-1", status: "cancelled" as const }
      }
    )
    await runSquadLifecycle(
      { teamId: "t1", runId: "run-1", recovery: { signal: controller.signal } },
      { run }
    )
    expect(settleAgentTeamExecutionRun).not.toHaveBeenCalled()
  })

  it("does not fill absent frozen authority fields from caller overrides", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: {
        version: 1,
        teamConfig: {},
        origin: "interactive",
        triggeredFrom: { source: "ui" },
        requirePlanApprovalFloor: false,
      },
    })
    const run = jest.fn(async (_teamId: string, lifecycleDeps: RunTeamLifecycleDeps) => {
      await lifecycleDeps.beforeCompletion?.()
      return { runId: "run-1", status: "completed" as const }
    })
    await runSquadLifecycle(
      {
        teamId: "t1",
        runId: "run-1",
        sessionWorkingDir: "/unexpected-root",
        permissionCeiling: { permissionMode: "bypassPermissions" },
        entryPersona: { id: "injected", name: "Injected", systemPrompt: "replacement authority" },
      },
      { run }
    )
    expect(run).toHaveBeenCalledWith(
      "t1",
      expect.not.objectContaining({ sessionWorkingDir: expect.anything() })
    )
    expect(run).toHaveBeenCalledWith(
      "t1",
      expect.not.objectContaining({ parentPermissionCeiling: expect.anything() })
    )
    expect(buildAgentTeamRuntimeDeps).not.toHaveBeenCalledWith(
      expect.objectContaining({ entryPersona: expect.anything() })
    )
  })
  it("does not execute a lifecycle whose run was already cancelled", async () => {
    getAgentTeamRun.mockResolvedValue({ id: "run-1", teamId: "t1", status: "cancelled" })
    const run = jest.fn()
    expect(await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })).toEqual({
      runId: "run-1",
      status: "cancelled",
    })
    expect(run).not.toHaveBeenCalled()
  })

  it("rechecks cancellation after awaiting runtime dependencies", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    getAgentTeamRun
      .mockResolvedValueOnce({
        id: "run-1",
        teamId: "t1",
        status: "running",
        executionConstraints: { version: 1, teamConfig: {} },
      })
      .mockResolvedValue({ id: "run-1", teamId: "t1", status: "cancelled" })
    const run = jest.fn()
    expect(await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })).toMatchObject({
      status: "cancelled",
    })
    expect(run).not.toHaveBeenCalled()
    expect(useAgentTeamStore.getState().teams.t1.status).not.toBe("executing")
  })

  it("freezes the security configuration without changing the editable team definition", async () => {
    const team = makeTeam()
    team.config.workingDir = "/new-root"
    team.config.sandboxEnabled = false
    team.config.repositories = [{ id: "new", role: "primary", path: "/new-root" }] as never
    useAgentTeamStore.getState().upsertTeam(team)
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: {
        version: 1,
        teamConfig: { workingDir: "/original", sandboxEnabled: true },
      },
    })
    const run = jest.fn(async (_id: string, options: RunTeamLifecycleDeps) => {
      const executing = options.storeReader.getTeam("t1")
      expect(executing?.config).toMatchObject({ workingDir: "/original", sandboxEnabled: true })
      expect(executing?.config.repositories).toBeUndefined()
      return { runId: "run-1", status: "completed" as const }
    })
    await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
    expect(useAgentTeamStore.getState().teams.t1.config.workingDir).toBe("/new-root")
  })
  it("restores the frozen permission ceiling and approval floor on every re-entry", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    const executionConstraints = {
      version: 1,
      teamConfig: {},
      origin: "scheduler",
      triggeredFrom: { source: "ui" },
      permissionCeiling: { permissionMode: "plan", disallowedTools: ["Write"] },
      requirePlanApprovalFloor: true,
      sessionWorkingDir: "/frozen",
      sessionId: "s1",
      entryPersona: { id: "p1", name: "Reviewer", systemPrompt: "Review only" },
    }
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints,
    })
    const restored = await restoreSquadRunInput("t1", "run-1")
    expect(restored).toMatchObject(executionConstraints)
    const run = jest.fn(async (_teamId: string, lifecycleDeps: RunTeamLifecycleDeps) => {
      await lifecycleDeps.beforeCompletion?.()
      return { runId: "run-1", status: "completed" as const }
    })
    await runSquadLifecycle(
      {
        ...restored!,
        permissionCeiling: { permissionMode: "acceptEdits" },
        requirePlanApprovalFloor: false,
      },
      { run }
    )
    expect(run).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({
        parentPermissionCeiling: executionConstraints.permissionCeiling,
        requirePlanApprovalFloor: true,
        origin: "scheduler",
        sessionWorkingDir: "/frozen",
      })
    )
    expect(buildAgentTeamRuntimeDeps).toHaveBeenCalledWith({
      entryPersona: executionConstraints.entryPersona,
    })
  })

  it("keeps a delivery's Host pin on re-entry, and adds none a run never had", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    const frozen = {
      version: 1,
      teamConfig: {},
      origin: "interactive",
      triggeredFrom: { source: "ui" },
      requirePlanApprovalFloor: false,
      colocateTeammates: true,
    }
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: frozen,
    })
    const run = jest.fn(async (_teamId: string, _lifecycleDeps: RunTeamLifecycleDeps) => ({
      runId: "run-1",
      status: "completed" as const,
    }))
    // A caller that forgot the pin still gets it from the frozen record.
    await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
    expect(run).toHaveBeenCalledWith("t1", expect.objectContaining({ colocateTeammates: true }))

    run.mockClear()
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: { ...frozen, colocateTeammates: undefined },
    })
    await runSquadLifecycle({ teamId: "t1", runId: "run-1", colocateTeammates: true }, { run })
    expect(run.mock.calls[0]![1]).not.toHaveProperty("colocateTeammates")
  })

  it("re-enters a run with the task scope it froze at launch", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: {
        version: 1,
        teamConfig: {},
        origin: "interactive",
        triggeredFrom: { source: "ui" },
        requirePlanApprovalFloor: false,
        taskScope: ["t-issue"],
      },
    })
    const run = jest.fn(async (_teamId: string, _lifecycleDeps: RunTeamLifecycleDeps) => ({
      runId: "run-1",
      status: "completed" as const,
    }))
    await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
    expect(run.mock.calls[0]![1]).toMatchObject({ taskScope: ["t-issue"] })
  })

  // ADR-0248: whose run it is rides the launch that named it, not the frozen
  // record, so the launch keeps it and a re-entry from the record is derived.
  it("hands a launch's person origin to the lifecycle, and a re-entry none", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    const frozen = {
      version: 1,
      teamConfig: {},
      origin: "interactive",
      triggeredFrom: { source: "ui" },
      requirePlanApprovalFloor: false,
    }
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: frozen,
    })
    const run = jest.fn(async (_teamId: string, _lifecycleDeps: RunTeamLifecycleDeps) => ({
      runId: "run-1",
      status: "completed" as const,
    }))
    await runSquadLifecycle({ teamId: "t1", runId: "run-1", executionOrigin: "person" }, { run })
    expect(run).toHaveBeenCalledWith("t1", expect.objectContaining({ executionOrigin: "person" }))

    run.mockClear()
    const restored = await restoreSquadRunInput("t1", "run-1")
    expect(restored).not.toHaveProperty("executionOrigin")
    await runSquadLifecycle(restored!, { run })
    expect(run.mock.calls[0]![1]).not.toHaveProperty("executionOrigin")
  })

  it("auto-configures default deps (with a warning) when nothing was configured", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    const run = jest.fn(async (_teamId: string, lifecycleDeps: RunTeamLifecycleDeps) => {
      await lifecycleDeps.beforeCompletion?.()
      return { runId: "run-1", status: "completed" as const }
    })
    await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
    expect(buildAgentTeamRuntimeDeps).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("auto-configured"))
    warn.mockRestore()
  })

  it("uses the configured deps and threads every input onto the lifecycle", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    const runLeadPlanning = jest.fn()
    configureAgentTeamRuntime({ runLeadPlanning, notifierDeps: { marker: "configured" } as never })
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: {
        version: 1,
        teamConfig: {},
        origin: "scheduler",
        triggeredFrom: { source: "ui" },
        ultracode: true,
        requirePlanApprovalFloor: true,
        sessionWorkingDir: "/work",
      },
    })
    const run = jest.fn(async (_teamId: string, lifecycleDeps: RunTeamLifecycleDeps) => {
      await lifecycleDeps.beforeCompletion?.()
      return { runId: "run-1", status: "completed" as const }
    })
    await runSquadLifecycle(
      {
        teamId: "t1",
        runId: "run-1",
        origin: "scheduler",
        triggeredFrom: { source: "ui" },
        ultracode: true,
        requirePlanApprovalFloor: true,
        sessionWorkingDir: "/work",
      },
      { run }
    )
    expect(buildAgentTeamRuntimeDeps).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({
        runId: "run-1",
        runLeadPlanning,
        notifierDeps: { marker: "configured" },
        origin: "scheduler",
        triggeredFrom: { source: "ui" },
        ultracodeOverride: "force",
        requirePlanApprovalFloor: true,
        sessionWorkingDir: "/work",
      })
    )
  })

  it("records the plan and its changes on the run, and stops with it", async () => {
    const store = useAgentTeamStore.getState()
    store.upsertTeam(makeTeam())
    store.upsertTask(makeTask("a", { title: "Read" }))
    store.upsertTask(makeTask("b", { title: "Another run's" }))
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: { version: 1, teamConfig: {}, taskScope: ["a"] },
    })
    const failure = new Error("lifecycle failed")
    const run = jest.fn(async () => {
      useAgentTeamStore.getState().setTaskStatus("a", "completed")
      useAgentTeamStore.getState().setTaskStatus("b", "completed")
      throw failure
    })
    await expect(
      runSquadLifecycle({ teamId: "t1", runId: "run-1", resume: true }, { run })
    ).rejects.toBe(failure)
    useAgentTeamStore.getState().setTaskStatus("a", "failed")
    expect(appendAgentTeamTrajectory.mock.calls.map(([event]) => event)).toMatchObject([
      {
        runId: "run-1",
        kind: "plan_recorded",
        payload: { reason: "resumed", tasks: [{ id: "a", status: "pending" }] },
      },
      {
        runId: "run-1",
        kind: "task_changed",
        payload: { task: { id: "a", status: "completed" }, fields: ["status"] },
      },
    ])
  })

  it("builds persona-bound deps when the caller enters as a Character", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    configureAgentTeamRuntime({ runLeadPlanning: jest.fn(), notifierDeps: {} })
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: {
        version: 1,
        teamConfig: {},
        entryPersona: { id: "c1", name: "Ada", systemPrompt: "be Ada" },
      },
    })
    const run = jest.fn(async (_teamId: string, lifecycleDeps: RunTeamLifecycleDeps) => {
      await lifecycleDeps.beforeCompletion?.()
      return { runId: "run-1", status: "completed" as const }
    })
    await runSquadLifecycle(
      {
        teamId: "t1",
        runId: "run-1",
        entryPersona: { id: "c1", name: "Ada", systemPrompt: "be Ada" },
      },
      { run }
    )
    expect(buildAgentTeamRuntimeDeps).toHaveBeenCalledWith({
      entryPersona: { id: "c1", name: "Ada", systemPrompt: "be Ada" },
    })
  })

  it("mirrors the durable status, settles the execution row and emits the scheduler event", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    const run = jest.fn(async (_teamId: string, lifecycleDeps: RunTeamLifecycleDeps) => {
      await lifecycleDeps.beforeCompletion?.()
      return { runId: "run-1", status: "completed" as const }
    })
    const statuses: string[] = []
    const unsubscribe = useAgentTeamStore.subscribe((state) => {
      const status = state.teams.t1?.status
      if (status && statuses[statuses.length - 1] !== status) statuses.push(status)
    })
    await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
    unsubscribe()
    expect(statuses).toEqual(["executing", "completed"])
    expect(settleAgentTeamExecutionRun).toHaveBeenCalledWith(
      expect.objectContaining({ id: "run-1" }),
      "completed"
    )
    expect(emitSchedulerEvent).toHaveBeenCalledWith(
      "agent-team:completed",
      { teamId: "t1", status: "completed" },
      "agent-team"
    )
  })

  describe("the scheduler event of a finished run (O19)", () => {
    const end = async (
      status: "completed" | "failed" | "cancelled",
      constraints: Record<string, unknown>
    ) => {
      useAgentTeamStore.getState().upsertTeam(makeTeam())
      getAgentTeamRun.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
      getAgentTeamRun.mockResolvedValue({
        id: "run-1",
        teamId: "t1",
        status,
        executionConstraints: { version: 1, teamConfig: {}, ...constraints },
      })
      await runSquadLifecycle(
        { teamId: "t1", runId: "run-1" },
        { run: jest.fn(async () => ({ runId: "run-1", status })) }
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    it("is emitted once for a run that succeeded", async () => {
      await end("completed", { triggeredFrom: { source: "ui" } })
      expect(emitSchedulerEvent.mock.calls).toEqual([
        ["agent-team:completed", { teamId: "t1", status: "completed" }, "agent-team"],
      ])
    })

    it.each(["failed", "cancelled"] as const)("is not emitted for a %s run", async (status) => {
      await end(status, { triggeredFrom: { source: "ui" } })
      expect(emitSchedulerEvent).not.toHaveBeenCalled()
    })

    it("is left to the scheduler for a run its own Agent Team task waits for", async () => {
      await end("completed", { triggeredFrom: { source: "schedule" } })
      expect(emitSchedulerEvent).not.toHaveBeenCalled()
    })

    it("is emitted for a run an issue wakeup started, which no such task waits for", async () => {
      await end("completed", { triggeredFrom: { source: "schedule" }, taskScope: ["task-1"] })
      expect(emitSchedulerEvent).toHaveBeenCalledTimes(1)
    })
  })

  describe("the replay gate of a leg that leaves tasks alone (O15)", () => {
    const parked = (taskId: string, patch: Partial<AgentTeamChildRun>) => ({
      ...contractChild({ id: `child-${taskId}`, runId: "run-1", taskId, startedAt: 1, ...patch }),
    })
    const proven = {
      status: "needs_input" as const,
      dispatchEpoch: 1,
      stop: {
        state: "confirmed" as const,
        epoch: 1,
        requestedAt: 1,
        proof: { kind: "ack" as const, epoch: 1, at: 2 },
      },
    }
    beforeEach(() => {
      useAgentTeamStore.getState().upsertTeam(makeTeam())
      useAgentTeamStore.setState({
        tasks: { retried: makeTask("retried"), held: makeTask("held") },
      })
      getAgentTeamRun.mockResolvedValue({
        id: "run-1",
        teamId: "t1",
        status: "recovering",
        executionConstraints: { version: 1, teamConfig: {} },
      })
      recoveryChildren.mockResolvedValue([
        parked("retried", proven),
        parked("held", { status: "needs_input", dispatchEpoch: 1, stop: undefined }),
      ])
    })
    afterEach(() => {
      recoveryChildren.mockReset().mockResolvedValue([])
      useAgentTeamStore.setState({ tasks: {} })
    })

    it("does not refuse the leg for a task it will not dispatch", async () => {
      const run = jest.fn(async () => ({ runId: "run-1", status: "failed" as const }))
      await runSquadLifecycle(
        { teamId: "t1", runId: "run-1", resume: true, taskFilter: (task) => task.id !== "held" },
        { run }
      )
      expect(run).toHaveBeenCalledTimes(1)
    })

    it("refuses a resume, which would dispatch it", async () => {
      const run = jest.fn(async () => ({ runId: "run-1", status: "failed" as const }))
      await expect(
        runSquadLifecycle(
          { teamId: "t1", runId: "run-1", resume: true, taskFilter: resumeTaskFilter },
          { run }
        )
      ).resolves.toMatchObject({ reason: "stop_unconfirmed" })
      expect(run).not.toHaveBeenCalled()
    })
  })

  it("tells end listeners once the run is settled, and a throwing listener spoils nothing", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    const run = jest.fn(async () => ({ runId: "run-1", status: "completed" as const }))
    const heard: string[] = []
    const stopThrowing = onSquadRunEnded(() => {
      throw new Error("listener broke")
    })
    const stop = onSquadRunEnded((runId) => {
      // Settled first: whoever is owed the run reads its terminal row.
      expect(settleAgentTeamExecutionRun).toHaveBeenCalled()
      heard.push(runId)
    })
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
    expect(heard).toEqual(["run-1"])
    stop()
    stopThrowing()
    await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
    expect(heard).toEqual(["run-1"])
    warn.mockRestore()
  })

  /** A paused or parked run keeps the status the control plane wrote. */
  it.each(["needs_input", "paused"] as const)(
    "does not settle over a durable %s status",
    async (durableStatus) => {
      useAgentTeamStore.getState().upsertTeam(makeTeam())
      getAgentTeamRun.mockResolvedValue({
        id: "run-1",
        teamId: "t1",
        status: durableStatus,
        executionConstraints: { version: 1, teamConfig: {} },
      })
      const run = jest.fn(async (_teamId: string, lifecycleDeps: RunTeamLifecycleDeps) => {
        await lifecycleDeps.beforeCompletion?.()
        return { runId: "run-1", status: "completed" as const }
      })
      await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
      expect(useAgentTeamStore.getState().teams.t1?.status).toBe("paused")
      expect(settleAgentTeamExecutionRun).not.toHaveBeenCalled()
      if (durableStatus === "needs_input") expect(emitSchedulerEvent).not.toHaveBeenCalled()
    }
  )

  it("publishes with a live execution and settles only after successful delivery", async () => {
    useAgentTeamStore.getState().upsertTeam(
      makeTeam({
        config: {
          ...makeTeam().config,
          githubDeliveryPolicy: {
            enabled: true,
            stackedPullRequests: true,
            minLayers: 1,
            maxLayers: 3,
            mergeMode: "approved-bottom-up",
          },
        },
      })
    )
    configureAgentTeamRuntime({ runLeadPlanning: jest.fn(), notifierDeps: {} })
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: {
        version: 1,
        teamConfig: {
          githubDeliveryPolicy: useAgentTeamStore.getState().teams.t1.config.githubDeliveryPolicy,
        },
      },
    })
    const order: string[] = []
    prepareAndPublishGithubStack.mockImplementationOnce(async () => {
      expect(settleAgentTeamExecutionRun).not.toHaveBeenCalled()
      order.push("publish")
    })
    settleAgentTeamExecutionRun.mockImplementationOnce(async () => {
      order.push("settle")
    })
    await runSquadLifecycle(
      { teamId: "t1", runId: "run-1" },
      {
        run: async (_teamId, lifecycleDeps) => {
          expect(lifecycleDeps.beforeCompletion).toBeInstanceOf(Function)
          await lifecycleDeps.beforeCompletion?.()
          return { runId: "run-1", status: "completed" }
        },
      }
    )
    expect(order).toEqual(["publish", "settle"])
  })

  it("parks the run on a delivery_failed CODE when the GitHub stack cannot publish", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    useAgentTeamStore.getState().upsertTeam(
      makeTeam({
        config: {
          maxTeammates: 5,
          maxConcurrentTeammates: 1,
          executionMode: "coordinated",
          displayMode: "compact",
          githubDeliveryPolicy: {
            enabled: true,
            stackedPullRequests: true,
            minLayers: 1,
            maxLayers: 3,
            mergeMode: "approved-bottom-up",
          },
        },
      })
    )
    configureAgentTeamRuntime({ runLeadPlanning: jest.fn(), notifierDeps: {} })
    prepareAndPublishGithubStack.mockRejectedValueOnce(
      new Error("token for alice@example.com expired")
    )
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "running",
      executionConstraints: {
        version: 1,
        teamConfig: {
          githubDeliveryPolicy: useAgentTeamStore.getState().teams.t1.config.githubDeliveryPolicy,
        },
      },
    })
    const run = jest.fn(async (_teamId: string, lifecycleDeps: RunTeamLifecycleDeps) => {
      await lifecycleDeps.beforeCompletion?.()
      return { runId: "run-1", status: "completed" as const }
    })
    await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
    expect(updateAgentTeamRun).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ status: "needs_input", recoveryReason: "delivery_failed" })
    )
    const patch = updateAgentTeamRun.mock.calls[0]?.[1] as { recoveryReason: string }
    expect(patch.recoveryReason).not.toContain("alice")
    expect(useAgentTeamStore.getState().teams.t1?.status).toBe("paused")
    expect(emitSchedulerEvent).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it.each(["cancelled", "terminated", "paused", "pausing", "sleeping"])(
    "preserves %s when control wins during publication",
    async (status) => {
      const team = makeTeam({
        config: {
          ...makeTeam().config,
          githubDeliveryPolicy: {
            enabled: true,
            stackedPullRequests: true,
            minLayers: 2,
            maxLayers: 3,
            mergeMode: "approved-bottom-up",
          },
        },
      })
      useAgentTeamStore.getState().upsertTeam(team)
      configureAgentTeamRuntime({ runLeadPlanning: jest.fn(), notifierDeps: {} })
      const row = {
        id: "run-1",
        teamId: "t1",
        status: "running",
        executionConstraints: { version: 1, teamConfig: team.config },
      }
      getAgentTeamRun.mockResolvedValue(row)
      prepareAndPublishGithubStack.mockImplementationOnce(async () => {
        getAgentTeamRun.mockResolvedValue({ ...row, status })
        throw new Error("provider failed after control")
      })
      await runSquadLifecycle(
        { teamId: "t1", runId: "run-1" },
        {
          run: async (_id, lifecycleDeps) => {
            await lifecycleDeps.beforeCompletion?.()
            return { runId: "run-1", status: "completed" }
          },
        }
      )
      expect(prepareAndPublishGithubStack).toHaveBeenCalled()
      expect(updateAgentTeamRun).not.toHaveBeenCalled()
      expect(await getAgentTeamRun("run-1")).toMatchObject({ status })
    }
  )

  it.each([
    ["held", "delivery_awaiting_approval"],
    ["refused", "delivery_refused"],
  ] as const)(
    "parks the run on %s when the outbound policy stops the publish (ADR-0239)",
    async (reason, code) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
      useAgentTeamStore.getState().upsertTeam(
        makeTeam({
          config: {
            maxTeammates: 5,
            maxConcurrentTeammates: 1,
            executionMode: "coordinated",
            displayMode: "compact",
            githubDeliveryPolicy: {
              enabled: true,
              stackedPullRequests: true,
              minLayers: 1,
              maxLayers: 3,
              mergeMode: "approved-bottom-up",
            },
          },
        })
      )
      configureAgentTeamRuntime({ runLeadPlanning: jest.fn(), notifierDeps: {} })
      const { StackPublishHeldError } = jest.requireMock("../delivery/github-delivery-adapter")
      prepareAndPublishGithubStack.mockRejectedValueOnce(new StackPublishHeldError(reason))
      getAgentTeamRun.mockResolvedValue({
        id: "run-1",
        teamId: "t1",
        status: "running",
        executionConstraints: {
          version: 1,
          teamConfig: {
            githubDeliveryPolicy: useAgentTeamStore.getState().teams.t1.config.githubDeliveryPolicy,
          },
        },
      })
      const run = jest.fn(async (_teamId: string, lifecycleDeps: RunTeamLifecycleDeps) => {
        await lifecycleDeps.beforeCompletion?.()
        return { runId: "run-1", status: "completed" as const }
      })
      await runSquadLifecycle({ teamId: "t1", runId: "run-1" }, { run })
      expect(updateAgentTeamRun).toHaveBeenCalledWith(
        "run-1",
        expect.objectContaining({ status: "needs_input", recoveryReason: code })
      )
      expect(useAgentTeamStore.getState().teams.t1?.status).toBe("paused")
      expect(emitSchedulerEvent).not.toHaveBeenCalled()
      // A policy hold is not a delivery failure.
      expect(warn).not.toHaveBeenCalledWith(
        "[agent-team] GitHub delivery failed",
        expect.anything()
      )
      warn.mockRestore()
    }
  )
})

describe("guardSquadResume", () => {
  it("lets a ready Squad through without parking anything", async () => {
    const { guardSquadResume } = await import("./squad-lifecycle-runner")
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    useAgentTeamStore.setState({
      teams: { t1: { id: "t1", name: "S", config: {} } as never },
      teammates: {},
    } as never)
    const park = jest.fn(async () => undefined)
    const result = await guardSquadResume("t1", "run-1", {
      evaluate: async () => ({ ready: true, blockers: [] }),
      park,
    })
    expect(result).toEqual({ blocked: false, blockers: [] })
    expect(park).not.toHaveBeenCalled()
  })

  it("parks a blocked Squad and reports the blockers", async () => {
    const { guardSquadResume } = await import("./squad-lifecycle-runner")
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    useAgentTeamStore.setState({
      teams: { t1: { id: "t1", name: "S", config: {} } as never },
      teammates: {},
    } as never)
    const park = jest.fn(async () => undefined)
    const result = await guardSquadResume("t1", "run-1", {
      evaluate: async () => ({ ready: false, blockers: [{ code: "missing_environment_ref" }] }),
      park,
    })
    expect(result).toEqual({ blocked: true, blockers: [{ code: "missing_environment_ref" }] })
    expect(park).toHaveBeenCalledWith("run-1", "t1")
  })

  it("does nothing for a Squad the store does not hold", async () => {
    const { guardSquadResume } = await import("./squad-lifecycle-runner")
    const evaluate = jest.fn()
    const result = await guardSquadResume("ghost", "run-1", { evaluate })
    expect(result.blocked).toBe(false)
    expect(evaluate).not.toHaveBeenCalled()
  })
})

describe("prepareSquadResume", () => {
  it("unstrands mid-flight tasks and teammates, and re-seeds the blackboard", async () => {
    const store = useAgentTeamStore.getState()
    store.upsertTeam(makeTeam())
    store.upsertTeammate(makeTeammate("lead-1", { role: "lead" }))
    store.upsertTeammate(makeTeammate("w1", { status: "executing", currentTaskId: "t-mid" }))
    store.upsertTeammate(makeTeammate("w2", { status: "awaiting_approval" }))
    store.upsertTask(
      makeTask("t-done", { status: "completed", result: "shipped", claimedBy: "w1" })
    )
    store.upsertTask(
      makeTask("t-mid", { status: "in_progress", claimedBy: "w1", startedAt: new Date() })
    )
    store.upsertTask(makeTask("t-claimed", { status: "claimed", claimedBy: "w2" }))
    store.upsertTask(makeTask("t-review", { status: "review" }))
    store.upsertTask(makeTask("t-todo"))

    await prepareSquadResume("t1", { runId: "run-1" })

    const after = useAgentTeamStore.getState()
    expect(after.tasks["t-mid"]).toMatchObject({ status: "pending", claimedBy: undefined })
    expect(after.tasks["t-claimed"]).toMatchObject({ status: "pending", claimedBy: undefined })
    expect(after.tasks["t-done"]?.status).toBe("completed")
    expect(after.tasks["t-review"]?.status).toBe("review")
    expect(after.teammates.w1).toMatchObject({ status: "idle", currentTaskId: undefined })
    expect(after.teammates.w2?.status).toBe("idle")
    // Which results may go back, and with which source, is that function's call.
    expect(restoreTaskResults).toHaveBeenCalledWith("t1", expect.arrayContaining(["t-done"]))
    expect(resumeTaskFilter(makeTask("x", { status: "review" }))).toBe(false)
    expect(resumeTaskFilter(makeTask("x", { status: "pending" }))).toBe(true)
  })

  it("resumes only the tasks the run is for, leaving another run's as they were", async () => {
    const store = useAgentTeamStore.getState()
    store.upsertTeam(makeTeam())
    store.upsertTask(makeTask("t-other", { status: "failed" }))
    store.upsertTask(makeTask("t-other-mid", { status: "in_progress" }))
    store.upsertTask(makeTask("t-mine", { status: "in_progress" }))
    store.upsertTask(makeTask("t-added", { metadata: { addedByRunId: "run-2" } }))

    await prepareSquadResume("t1", {
      runId: "run-2",
      taskScope: ["t-mine"],
    })

    const { tasks } = useAgentTeamStore.getState()
    expect(tasks["t-mine"]?.status).toBe("pending")
    expect(tasks["t-other"]?.status).toBe("failed")
    expect(tasks["t-other-mid"]?.status).toBe("in_progress")
  })
})

describe("runSquadLifecycle: a run in a lightweight SSH workspace (ADR-0082, 2026-12-17)", () => {
  const BINDING = { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" } as const

  it("re-enters a run in the folder it froze at launch", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    getAgentTeamRun.mockResolvedValue({
      id: "run-remote",
      teamId: "t1",
      status: "running",
      executionConstraints: { version: 1, teamConfig: {}, remoteWorkspace: BINDING },
    })
    const run = jest.fn(async (_teamId: string, _lifecycleDeps: RunTeamLifecycleDeps) => ({
      runId: "run-remote",
      status: "completed" as const,
    }))
    // The caller names no folder: the frozen record is the authority.
    await runSquadLifecycle({ teamId: "t1", runId: "run-remote" }, { run })
    expect(run).toHaveBeenCalledWith("t1", expect.objectContaining({ remoteWorkspace: BINDING }))
  })

  it("never adds a folder to a run frozen without one", async () => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    const run = jest.fn(async (_teamId: string, _lifecycleDeps: RunTeamLifecycleDeps) => ({
      runId: "run-1",
      status: "completed" as const,
    }))
    await runSquadLifecycle({ teamId: "t1", runId: "run-1", remoteWorkspace: BINDING }, { run })
    expect(run.mock.calls[0]![1]).not.toHaveProperty("remoteWorkspace")
  })

  it.each([
    ["a non-binding", { kind: "local", profileId: "ssh-1", remoteRoot: "/srv/app" }],
    ["an unnormalized root", { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app/" }],
    ["an empty profile", { kind: "ssh", profileId: " ", remoteRoot: "/srv/app" }],
    ["null", null],
  ])("parks a run whose frozen folder is %s instead of running it here", async (_label, value) => {
    useAgentTeamStore.getState().upsertTeam(makeTeam())
    getAgentTeamRun.mockResolvedValue({
      id: "run-bad",
      teamId: "t1",
      status: "running",
      executionConstraints: { version: 1, teamConfig: {}, remoteWorkspace: value },
    })
    const run = jest.fn()
    await expect(runSquadLifecycle({ teamId: "t1", runId: "run-bad" }, { run })).resolves.toEqual({
      runId: "run-bad",
      status: "failed",
      reason: "missing_execution_constraints",
    })
    expect(run).not.toHaveBeenCalled()
    expect(updateAgentTeamRun).toHaveBeenCalledWith(
      "run-bad",
      expect.objectContaining({
        status: "needs_input",
        recoveryReason: "missing_execution_constraints",
      })
    )
  })
})

describe("guardSquadResume: a run in a lightweight SSH workspace", () => {
  const BINDING = { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" } as const

  beforeEach(() => {
    useAgentTeamStore.setState({
      teams: { t1: { id: "t1", name: "S", config: {} } as never },
      teammates: {},
    } as never)
  })

  it("judges readiness for the frozen folder", async () => {
    const { guardSquadResume } = await import("./squad-lifecycle-runner")
    const evaluate = jest.fn(async () => ({ ready: true, blockers: [] }))
    const park = jest.fn(async () => undefined)
    const result = await guardSquadResume("t1", "run-1", {
      evaluate,
      park,
      remoteWorkspace: async () => BINDING,
    })
    expect(result).toEqual({ blocked: false, blockers: [] })
    expect(evaluate).toHaveBeenCalledWith(expect.anything(), [], BINDING)
    expect(park).not.toHaveBeenCalled()
  })

  it("parks a run whose frozen folder is not a binding, without judging it as local", async () => {
    const { guardSquadResume } = await import("./squad-lifecycle-runner")
    const evaluate = jest.fn()
    const park = jest.fn(async () => undefined)
    const result = await guardSquadResume("t1", "run-1", {
      evaluate,
      park,
      remoteWorkspace: async () => "invalid",
    })
    expect(result).toEqual({
      blocked: true,
      blockers: [{ code: "missing_execution_constraints" }],
    })
    expect(evaluate).not.toHaveBeenCalled()
    expect(park).toHaveBeenCalledWith("run-1", "t1")
  })

  it("reads the frozen folder from the run record by default", async () => {
    const { guardSquadResume } = await import("./squad-lifecycle-runner")
    getAgentTeamRun.mockResolvedValue({
      id: "run-1",
      teamId: "t1",
      status: "recovering",
      executionConstraints: { version: 1, teamConfig: {}, remoteWorkspace: BINDING },
    })
    const evaluate = jest.fn(async () => ({
      ready: false,
      blockers: [{ code: "remote_host_unreachable" }],
    }))
    const park = jest.fn(async () => undefined)
    const result = await guardSquadResume("t1", "run-1", { evaluate, park })
    expect(evaluate).toHaveBeenCalledWith(expect.anything(), [], BINDING)
    expect(result).toEqual({ blocked: true, blockers: [{ code: "remote_host_unreachable" }] })
    expect(park).toHaveBeenCalledWith("run-1", "t1")
  })
})
