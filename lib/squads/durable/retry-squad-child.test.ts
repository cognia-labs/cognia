/**
 * Retrying one child of a parked Squad run, through the real lifecycle, board,
 * coordinator and Dexie tables. Only the ports a test host does not have are
 * fakes: the model rail, the Registry workspace controller, the environment
 * setup and the twin runtime.
 */

const executeEnvironmentMock = jest.fn(async () => ({ success: true }))
jest.mock("@/lib/project-environment/executor", () => ({
  executeProjectEnvironment: () => executeEnvironmentMock(),
}))
jest.mock("../workspace/registry-controller", () => ({
  AgentTeamRegistryWorkspaceController: class {
    constructor(readonly options: { runId: string; roots: Array<{ sourceRoot: string }> }) {}
    async openDispatch(input: { taskId: string }) {
      const run = {
        runId: `ws-${input.taskId}`,
        taskId: `task:team:${this.options.runId}`,
        executionRoot: `/alias/${input.taskId}`,
      }
      return {
        bundleTurnId: `turn-${input.taskId}`,
        bundleId: `bundle-${input.taskId}`,
        run,
        runs: [{ workspaceId: "workspace-primary", logicalRootIds: ["primary"], run }],
        primaryAlias: run.executionRoot,
        additionalAliases: [],
        settle: async () => [],
        abort: async () => [],
      }
    }
    recordDispatchResult(): void {}
    recordChildResult(): void {}
    getDispatchSourceRoot = () => this.options.roots[0]?.sourceRoot
    getDispatchExecutionRoot = () => undefined
    async recover(): Promise<void> {}
    async reconcile({ mode }: { mode: string }) {
      return { mode, branches: [], handles: [], summary: "reconciled" }
    }
  },
}))
jest.mock("@/lib/ai/agent/agent-executor", () => ({ executeAgent: jest.fn() }))
jest.mock("../teammate/twin-context", () => ({
  resolveTeamTwinRuntime: async () => ({ availableTwins: [] }),
  applyTeammateTwinContext: async (input: { baseSystemPrompt: string }) => ({
    systemPrompt: input.baseSystemPrompt,
    applied: false,
  }),
}))
const readiness = jest.fn(async () => ({
  ready: true,
  blockers: [] as Array<{ code: string }>,
  evaluatedAt: 1,
}))
jest.mock("@/lib/squads/squad-readiness", () => ({
  ...jest.requireActual("@/lib/squads/squad-readiness"),
  evaluateSquadReadiness: () => readiness(),
}))

import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { executeAgent } from "@/lib/ai/agent/agent-executor"
import { agentTeamExecutionRunId } from "@/lib/execution/agent-team-bridge"
import { installRemoteWorkerRuntime } from "@/lib/squads/workers/remote-worker-runtime"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type { AgentTeamChildRun } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type {
  AgentTeam,
  AgentTeammate,
  AgentTeamTask,
} from "@cognia/plugin-contract/types/agent/agent-team"

import { __resetInflightForTesting } from "../agent-team-runtime"
import {
  __resetAgentTeamRuntimeForTesting,
  configureAgentTeamRuntime,
  onSquadRunEnded,
} from "../squad/squad-lifecycle-runner"
import { createSquadRunRecords } from "../squad/squad-run-records"
import { getDurableTeamCoordinator } from "./durable-runtime"
import { retrySquadChild } from "./retry-squad-child"
import { ensureTeamRecoveryInterrupt } from "./team-recovery"

const TEAM = "team-1"
const RUN = "run-retry"

const member = (id: string, role: "lead" | "teammate"): AgentTeammate =>
  ({
    id,
    teamId: TEAM,
    name: id,
    description: "",
    role,
    status: "idle",
    config: {},
    completedTaskIds: [],
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    progress: 0,
    createdAt: new Date(1),
  }) as AgentTeammate

const task = (id: string, dependencies: string[] = [], patch: Partial<AgentTeamTask> = {}) =>
  ({
    id,
    teamId: TEAM,
    title: id,
    description: `work of ${id}.`,
    status: "pending",
    priority: "normal",
    dependencies,
    tags: [],
    createdAt: new Date(1),
    order: 0,
    ...patch,
  }) as AgentTeamTask

const squad = (config: Partial<AgentTeam["config"]> = {}): AgentTeam =>
  ({
    id: TEAM,
    projectId: "project-1",
    name: "Squad",
    description: "",
    task: "do a thing",
    status: "paused",
    config: {
      maxTeammates: 5,
      maxConcurrentTeammates: 2,
      executionMode: "coordinated",
      displayMode: "expanded",
      repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
      environmentRef: { environmentId: "env-1", versionId: "env-1:v1" },
      evidencePolicy: {
        requireActivity: false,
        requireOutcome: false,
        requireCodeDiff: false,
        requireVerification: false,
        requireVisualForUi: false,
      },
      ...config,
    },
    leadId: "lead-1",
    teammateIds: ["lead-1", "w1", "w2"],
    taskIds: [],
    messageIds: [],
    progress: 0,
    totalTokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    createdAt: new Date(1),
  }) as AgentTeam

const board = () => useAgentTeamStore.getState().tasks
const statuses = () =>
  Object.fromEntries(Object.values(board()).map((row) => [row.id, row.status] as const))
const child = (id: string) => getDb().agentTeamChildRuns.get(id)
const run = () => getDb().agentTeamRuns.get(RUN)
const recoveryQuestions = async (status: string) =>
  (
    await getDb()
      .executionRunInterrupts.where("runId")
      .equals(agentTeamExecutionRunId(RUN))
      .toArray()
  ).filter((row) => row.type === "team_recovery" && row.status === status)

/** The tasks the model was asked to do, in order. */
let worked: string[] = []

/** What a parked run leaves behind: its board, its records and its children. */
async function parkRun(
  tasks: AgentTeamTask[],
  config: Partial<AgentTeam["config"]> = {},
  constraints: Record<string, unknown> = {}
): Promise<void> {
  const team = { ...squad(config), taskIds: tasks.map((row) => row.id) }
  useAgentTeamStore.setState({
    teams: { [TEAM]: team },
    teammates: Object.fromEntries(
      [member("lead-1", "lead"), member("w1", "teammate"), member("w2", "teammate")].map((row) => [
        row.id,
        row,
      ])
    ),
    tasks: Object.fromEntries(tasks.map((row) => [row.id, row])),
  })
  await createSquadRunRecords({
    runId: RUN,
    teamId: TEAM,
    objective: team.task,
    origin: "chat",
    startedAt: 1,
    projectId: "project-1",
    executionConstraints: {
      version: 1,
      teamConfig: team.config,
      origin: "chat",
      triggeredFrom: { source: "ui" },
      requirePlanApprovalFloor: false,
      ...constraints,
    },
  })
}

async function addChild(
  taskId: string,
  patch: Partial<AgentTeamChildRun>,
  options: { stopped?: boolean; teammateId?: string } = {}
): Promise<string> {
  const id = `child-${taskId}`
  const { store, ...coordinator } = getDurableTeamCoordinator()
  await coordinator.registerChild({
    runId: RUN,
    childRunId: id,
    teammateId: options.teammateId ?? "w1",
    taskId,
    repositoryId: "primary",
    access: "write",
    runtime: "claude",
    executorRegistry: "unconfirmed",
  })
  await coordinator.checkpoint(id, { replay: "safe", sideEffects: [], trajectorySequence: 0 })
  await store.updateChild(id, {
    startedAt: 1,
    dispatchEpoch: 1,
    settledEpoch: 1,
    ...(options.stopped === false
      ? {}
      : {
          stop: {
            state: "confirmed" as const,
            epoch: 1,
            requestedAt: 1,
            proof: { kind: "ack" as const, epoch: 1, at: 2 },
          },
        }),
    ...patch,
  })
  return id
}

async function park(reason = "uncertain_side_effect"): Promise<void> {
  await getDb().agentTeamRuns.update(RUN, { status: "needs_input", recoveryReason: reason })
  await ensureTeamRecoveryInterrupt(RUN)
}

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 8_000
  while (!(await check())) {
    if (Date.now() > deadline)
      throw new Error(
        `The run made no progress: ${JSON.stringify({ run: await run(), board: statuses(), worked })}`
      )
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const runIs = (status: string) => until(async () => (await run())?.status === status)
/** Lifecycles that ended here, settled. */
let legs = 0
const legEnded = (count = 1) => until(() => legs >= count)

describe("retrySquadChild", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })
  const remoteFlag = process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH

  let stopCounting: () => void

  beforeEach(async () => {
    legs = 0
    stopCounting = onSquadRunEnded(() => void legs++)
    await restoreDb()
    await getDb().projectEnvironmentVersions.put({
      id: "env-1:v1",
      environmentId: "env-1",
      projectId: "project-1",
      version: 1,
      name: "dev",
      setupScript: { default: "" },
      actions: [],
      variables: {},
      keyringReferences: [],
      policy: { requiredRuntimeCapabilities: [] },
      createdAt: 1,
    })
    __resetInflightForTesting()
    configureAgentTeamRuntime({
      notifierDeps: { toast: () => {}, osNotify: async () => {}, log: async () => {} },
    } as never)
    readiness.mockReset().mockResolvedValue({ ready: true, blockers: [], evaluatedAt: 1 })
    executeEnvironmentMock.mockReset().mockResolvedValue({ success: true })
    worked = []
    jest.mocked(executeAgent).mockReset()
    jest.mocked(executeAgent).mockImplementation(async (prompt: string) => {
      const row = Object.values(board()).find(
        (item) => item.status === "in_progress" && prompt.includes(item.description!)
      )
      if (row) worked.push(row.id)
      return { channel: "text", text: `${row?.id ?? "lead"} done` } as never
    })
  })

  afterEach(() => {
    stopCounting()
    __resetInflightForTesting()
    __resetAgentTeamRuntimeForTesting()
    useAgentTeamStore.getState().reset()
    if (remoteFlag === undefined) delete process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH
    else process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = remoteFlag
  })

  describe.each([
    ["as one graph", {}],
    ["wave by wave", { adaptiveReplan: { enabled: true } }],
    ["by its own members", { executionMode: "autonomous", tokenBudget: 100_000 }],
  ] as Array<[string, Partial<AgentTeam["config"]>]>)(
    "a run that works its plan %s",
    (_n, config) => {
      it("runs what waited for the retried task, and completes only after that", async () => {
        await parkRun(
          [
            task("done", [], { status: "completed", result: "earlier" }),
            task("first", ["done"], { status: "in_progress", claimedBy: "w1" }),
            task("next", ["first"]),
            task("last", ["next"]),
          ],
          config
        )
        await addChild("done", { status: "completed" })
        await addChild("first", { status: "needs_input", waitingReason: "recovery_required" })
        await park()

        await expect(retrySquadChild("child-first")).resolves.toEqual({ started: true })
        await runIs("completed")
        await legEnded()

        expect(statuses()).toEqual({
          done: "completed",
          first: "completed",
          next: "completed",
          last: "completed",
        })
        expect(worked).toEqual(["first", "next", "last"])
        // The question the retry answered is not left open on a finished run.
        expect(await recoveryQuestions("pending")).toEqual([])
        expect(await recoveryQuestions("expired")).toHaveLength(1)
      })

      it("leaves a child that waits for its own decision alone, and the run open for it", async () => {
        await parkRun(
          [
            task("first"),
            task("held"),
            task("after-first", ["first"]),
            task("after-both", ["first", "held"]),
          ],
          config
        )
        await addChild("first", { status: "needs_input", waitingReason: "recovery_required" })
        await addChild(
          "held",
          { status: "needs_input", waitingReason: "stop_unconfirmed", settledEpoch: undefined },
          { stopped: false, teammateId: "w2" }
        )
        await park("stop_unconfirmed")

        await expect(retrySquadChild("child-first")).resolves.toEqual({ started: true })
        await until(() => statuses()["after-first"] === "completed")
        await legEnded()
        expect((await run())?.status).toBe("needs_input")

        expect(statuses()).toMatchObject({
          first: "completed",
          held: "pending",
          "after-both": "pending",
        })
        expect(worked).toEqual(["first", "after-first"])
        expect(await child("child-held")).toMatchObject({
          status: "needs_input",
          waitingReason: "stop_unconfirmed",
        })
        expect(await run()).toMatchObject({ recoveryReason: "stop_unconfirmed" })
        expect(await getDb().executionRuns.get(agentTeamExecutionRunId(RUN))).not.toMatchObject({
          status: "completed",
        })
        // Asked again, about the state the run is in now.
        const [question] = await recoveryQuestions("pending")
        expect(question?.subject).toMatchObject({ uncertainChildIds: ["child-held"] })

        // Its executor is proven stopped, and the person retries it as well.
        await getDurableTeamCoordinator().store.updateChild("child-held", {
          settledEpoch: 1,
          stop: {
            state: "confirmed",
            epoch: 1,
            requestedAt: 1,
            proof: { kind: "ack", epoch: 1, at: 2 },
          },
        })
        await expect(retrySquadChild("child-held")).resolves.toEqual({ started: true })
        await runIs("completed")
        await legEnded(2)
        expect(worked).toEqual(["first", "after-first", "held", "after-both"])
      })
    }
  )

  it("keeps the run open for the waiting child when the retried one fails again", async () => {
    await parkRun([task("first"), task("held")], { enableTaskRetry: false })
    await addChild("first", { status: "needs_input", waitingReason: "recovery_required" })
    await addChild(
      "held",
      { status: "needs_input", waitingReason: "recovery_required" },
      { teammateId: "w2" }
    )
    await park()
    jest.mocked(executeAgent).mockImplementation(async (_prompt, config) => {
      // The engine is over, so the attempt failed for good rather than in doubt.
      config?.onExecutorStarted?.(Promise.resolve())
      throw new Error("the model refused")
    })

    await expect(retrySquadChild("child-first")).resolves.toEqual({ started: true })
    await legEnded()
    expect(await child("child-first")).toMatchObject({ status: "failed" })

    expect((await run())?.status).toBe("needs_input")
    expect((await child("child-held"))?.status).toBe("needs_input")
    expect(await recoveryQuestions("pending")).toHaveLength(1)
  })

  it("waits for the chosen device, and says so, instead of running the child here", async () => {
    process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
    const uninstall = installRemoteWorkerRuntime({ listWorkers: () => [], run: jest.fn() })
    try {
      await parkRun([task("first"), task("next", ["first"])], { enableTaskRetry: false })
      await addChild("first", { status: "needs_input", waitingReason: "recovery_required" })
      await park()

      await expect(retrySquadChild("child-first", "device:worker-b")).resolves.toEqual({
        started: false,
        reason: "pinned_host_offline",
      })
      await legEnded()
      expect(executeAgent).not.toHaveBeenCalled()
      expect(await child("child-first")).toMatchObject({
        status: "queued",
        waitingReason: "pinned_host_offline",
        retryHostRef: "device:worker-b",
        dispatchEpoch: 1,
      })
      expect((await run())?.status).toBe("needs_input")

      // Still offline: the choice holds for the next try as well.
      await expect(retrySquadChild("child-first")).resolves.toEqual({
        started: false,
        reason: "pinned_host_offline",
      })
      await legEnded(2)
      expect(executeAgent).not.toHaveBeenCalled()
    } finally {
      uninstall()
    }
  })

  it("does not claim a start while the child is still being prepared", async () => {
    let finishSetup!: () => void
    executeEnvironmentMock.mockImplementation(
      () => new Promise((resolve) => (finishSetup = () => resolve({ success: true })))
    )
    await parkRun([task("first")])
    await addChild("first", { status: "needs_input", waitingReason: "recovery_required" })
    await park()

    await expect(retrySquadChild("child-first", undefined, { startWaitMs: 50 })).resolves.toEqual({
      started: false,
      reason: "not_started_yet",
    })
    // The first retry still owns the Squad.
    await expect(retrySquadChild("child-first")).resolves.toEqual({
      started: false,
      reason: "run_busy",
    })
    await until(() => finishSetup !== undefined)
    finishSetup()
    await runIs("completed")
    await legEnded()
  })

  describe("a retry that may not start leaves the child and its question as they were", () => {
    const refusedWith = async (
      reason: string,
      hostRef?: string,
      expected: Partial<AgentTeamChildRun> = {}
    ) => {
      await expect(retrySquadChild("child-first", hostRef)).resolves.toEqual({
        started: false,
        reason,
      })
      expect(executeAgent).not.toHaveBeenCalled()
      expect(await child("child-first")).toMatchObject({
        status: "needs_input",
        attempt: 1,
        ...expected,
      })
      expect((await run())?.status).toBe("needs_input")
      expect(await recoveryQuestions("pending")).toHaveLength(1)
    }
    const parkFirst = async (constraints: Record<string, unknown> = {}) => {
      await parkRun([task("first")], {}, constraints)
      await addChild("first", { status: "needs_input", waitingReason: "recovery_required" })
      await park()
    }

    it("a Squad that is not ready", async () => {
      await parkFirst()
      readiness.mockResolvedValue({
        ready: false,
        blockers: [{ code: "missing_environment_ref" }],
        evaluatedAt: 1,
      })
      await refusedWith("squad_not_ready")
      expect(await run()).toMatchObject({ recoveryReason: "uncertain_side_effect" })
    })

    it("a run that lost its launch authority", async () => {
      await parkFirst()
      await getDb().agentTeamRuns.update(RUN, { executionConstraints: undefined })
      await refusedWith("missing_execution_constraints")
    })

    it("a device for a run that cannot leave this Host", async () => {
      process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
      await parkFirst({ colocateTeammates: true })
      await refusedWith("run_stays_on_this_host", "device:worker-b")
    })

    it("a device while remote dispatch is turned off", async () => {
      process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "false"
      await parkFirst()
      await refusedWith("remote_dispatch_disabled", "device:worker-b")
    })

    it("a child whose last executor is not proven stopped", async () => {
      await parkRun([task("first")])
      await addChild(
        "first",
        { status: "needs_input", waitingReason: "stop_unconfirmed", settledEpoch: undefined },
        { stopped: false }
      )
      await park("stop_unconfirmed")
      await refusedWith("stop_unconfirmed")
    })

    it("a child whose last attempt may have changed something", async () => {
      await parkFirst()
      await getDurableTeamCoordinator().checkpoint("child-first", {
        replay: "needs_input",
        trajectorySequence: 0,
        sideEffects: [{ id: "write", kind: "Write", state: "unknown", replay: "unknown" }],
      })
      await refusedWith("uncertain_side_effect")
    })

    it("a Squad that is still at work", async () => {
      await parkFirst()
      const [question] = await recoveryQuestions("pending")
      await getDb().executionRunInterrupts.update(question!.id, {
        decidingClaim: { token: "someone", at: Date.now() } as never,
      })
      await refusedWith("run_busy")
    })
  })

  it("has nothing to retry on a finished run, a finished child or a task that is gone", async () => {
    const nothing = { started: false, reason: "nothing_to_retry" }
    await expect(retrySquadChild("unknown")).resolves.toEqual(nothing)

    await parkRun([task("first"), task("done", [], { status: "completed" })])
    await addChild("first", { status: "needs_input" })
    await addChild("done", { status: "completed" })
    await addChild("removed", { status: "needs_input" })
    await park()
    await expect(retrySquadChild("child-done")).resolves.toEqual(nothing)
    await expect(retrySquadChild("child-removed")).resolves.toEqual(nothing)
    expect((await run())?.status).toBe("needs_input")

    await getDb().agentTeamRuns.update(RUN, { status: "cancelled" })
    await expect(retrySquadChild("child-first")).resolves.toEqual(nothing)
    expect(executeAgent).not.toHaveBeenCalled()
  })
})
