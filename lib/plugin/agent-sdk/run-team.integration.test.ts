/**
 * @jest-environment jsdom
 *
 * `runTeam` from the plugin API to the Squad's rows: the real launcher, the
 * real launch seam, the real store and database. Only the lifecycle (which
 * would call models) and the host's readiness are stood in for.
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

let mockReady = true
jest.mock("@/lib/squads/squad-readiness", () => ({
  evaluateSquadReadiness: async () =>
    mockReady
      ? { ready: true, blockers: [], evaluatedAt: 1 }
      : { ready: false, blockers: [{ code: "missing_primary_repository" }], evaluatedAt: 1 },
}))
jest.mock("@/lib/squads/bootstrap", () => ({ awaitSquadRuntimeReady: async () => true }))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ activeProjectId: null, projects: [] }) },
}))

const mockLifecycle = jest.fn()
jest.mock("@/lib/squads/squad/squad-lifecycle-runner", () => ({
  ...jest.requireActual("@/lib/squads/squad/squad-lifecycle-runner"),
  runSquadLifecycle: (input: unknown) => mockLifecycle(input),
}))

import { createExecutionRun, getExecutionRun } from "@/lib/db/execution-runs"
import { getDb } from "@/lib/db/schema"
import { settleAgentTeamExecutionRun } from "@/lib/execution/agent-team-bridge"
import { installExecutionRunControlHandlers } from "@/lib/execution/control-handlers"
import { stopRunTree } from "@/lib/execution/run-control"
import { createTeamAPI } from "@/lib/plugin/api/team-api"
import { getPermissionGuard, resetPermissionGuard } from "@/lib/plugin/security"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { ActingIdentityV1 } from "@cognia/plugin-contract/types/execution/run"
import { runTeam } from "./dispatch"

const CALLER = "execution:agent-turn:caller"
const PLUGIN = "delivery"

/** Settle a run the way its lifecycle does: its own report, then its rows. */
async function settle(runId: string, text: string): Promise<void> {
  const db = getDb()
  await db.workflowRuns.put({ id: runId, output: { text } } as never)
  await db.agentTeamRuns.update(runId, { status: "completed" })
  await settleAgentTeamExecutionRun((await db.agentTeamRuns.get(runId))!, "completed")
}

function seedTeam(): AgentTeam {
  const store = useAgentTeamStore.getState()
  const team = store.createTeam({ name: "Kept", task: "the person's own task" })
  store.addTeammate({ teamId: team.id, name: "Worker", description: "", role: "teammate" })
  return useAgentTeamStore.getState().teams[team.id]!
}

const adHoc = (id: string, over: Partial<AgentTeam> = {}): AgentTeam => ({
  ...seedTeam(),
  id,
  name: "Ad hoc",
  task: "the plugin's task",
  ...over,
})

const storeSnapshot = () => JSON.stringify(useAgentTeamStore.getState().teams)

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  mockReady = true
  useAgentTeamStore.getState().reset()
  mockLifecycle.mockReset()
  mockLifecycle.mockImplementation(({ runId }: { runId: string }) => settle(runId, `did ${runId}`))
})

describe("an ad-hoc team (O25)", () => {
  it("leaves the team it names untouched when the start is refused", async () => {
    const team = seedTeam()
    const config = adHoc(team.id, { teammateIds: [] })
    const before = storeSnapshot()
    mockReady = false
    await expect(runTeam(config)).rejects.toThrow("not_ready:missing_primary_repository")
    expect(storeSnapshot()).toBe(before)
  })

  it("leaves no new team behind when the start is refused", async () => {
    const config = adHoc("brand-new")
    const before = storeSnapshot()
    mockReady = false
    await expect(runTeam(config)).rejects.toThrow("Squad run refused")
    expect(storeSnapshot()).toBe(before)
  })

  it("does not touch the team while a run of it is live", async () => {
    const team = seedTeam()
    let finish!: () => Promise<void>
    const live = new Promise<void>((started) => {
      mockLifecycle.mockImplementationOnce(({ runId }: { runId: string }) => {
        finish = () => settle(runId, "first")
        started()
      })
    })
    const first = runTeam(team.id)
    await live
    const config = adHoc(team.id)
    const before = storeSnapshot()
    await expect(runTeam(config)).rejects.toThrow("already_running")
    expect(storeSnapshot()).toBe(before)
    await finish()
    await expect(first).resolves.toMatchObject({ status: "completed" })
  })

  it("is saved before its lifecycle starts, without a consent it wrote itself", async () => {
    const config = adHoc("brand-new")
    const policy = {
      enabled: true,
      stackedPullRequests: true,
      minLayers: 2,
      maxLayers: 10,
      mergeMode: "approved-bottom-up" as const,
    }
    const forged = {
      ...config,
      config: {
        ...config.config,
        githubDeliveryPolicy: {
          ...policy,
          consent: { by: "local-user" as const, at: 1, repositoryPaths: ["/repo"] },
        },
      },
    }
    let atStart: AgentTeam | undefined
    mockLifecycle.mockImplementationOnce(({ runId }: { runId: string }) => {
      atStart = useAgentTeamStore.getState().teams["brand-new"]
      return settle(runId, "done")
    })
    const result = await runTeam(forged)
    expect(atStart).toMatchObject({ name: "Ad hoc", task: "the plugin's task" })
    expect(atStart?.config.githubDeliveryPolicy).toEqual(policy)
    const record = await getDb().agentTeamRuns.get(result.runId)
    expect(record?.objective).toBe("the plugin's task")
    expect(record?.executionConstraints?.teamConfig?.githubDeliveryPolicy).toEqual(policy)
  })
})

describe("which run it was (O26)", () => {
  beforeEach(() => {
    resetPermissionGuard()
    getPermissionGuard().registerPlugin(PLUGIN, ["team:read"])
  })

  it("withholds what a run with a person's private content reported", async () => {
    const team = seedTeam()
    const { runId } = await runTeam(team.id)
    await getDb().executionRuns.update(`execution:team:${runId}`, {
      personalMarks: [{ person: { kind: "local-person" }, source: "mail", markedAt: 1 }],
    })
    await expect(createTeamAPI(PLUGIN).getRunStatus(team.id, runId)).resolves.toEqual({
      teamId: team.id,
      runId,
      status: "completed",
      report: null,
      text: "[Withheld: personal content]",
    })
  })

  it("gives two runs of one team their own ids and results", async () => {
    const team = seedTeam()
    const first = await runTeam(team.id)
    const second = await runTeam(team.id)
    expect(first.runId).not.toBe(second.runId)

    const api = createTeamAPI(PLUGIN)
    for (const { runId } of [first, second]) {
      await expect(api.getRunStatus(team.id, runId)).resolves.toEqual({
        teamId: team.id,
        runId,
        status: "completed",
        report: null,
        text: `did ${runId}`,
      })
    }
  })
})

describe("the run that called (O27)", () => {
  const person: ActingIdentityV1 = {
    schemaVersion: 1,
    lane: "local",
    actingPrincipal: { kind: "local-person" },
    rootRunId: CALLER,
  } as unknown as ActingIdentityV1

  beforeEach(async () => {
    await createExecutionRun({
      id: CALLER,
      kind: "agent-turn",
      sourceId: "caller",
      sessionId: "chat-1",
      title: "Chat",
      status: "running",
      currentRevision: 0,
      actingIdentity: person,
      authority: { schemaVersion: 1, caps: "explicit-v1", permissionMode: "plan" },
      startedAt: 1,
      updatedAt: 1,
    })
  })

  it("is the Squad run's parent and lends it its identity and caps", async () => {
    const team = seedTeam()
    const { runId } = await runTeam(team.id, {}, { parentRunId: CALLER })
    const row = await getExecutionRun(`execution:team:${runId}`)
    expect(row?.parentRunId).toBe(CALLER)
    expect(row?.actingIdentity).toMatchObject({
      rootRunId: CALLER,
      actingPrincipal: { kind: "local-person" },
    })
    expect(row?.authority).toMatchObject({ permissionMode: "plan" })
  })

  it("stops the Squad run when it is stopped", async () => {
    const team = seedTeam()
    const live = new Promise<string>((started) => {
      mockLifecycle.mockImplementationOnce(({ runId }: { runId: string }) => started(runId))
    })
    const handlers = installExecutionRunControlHandlers()
    try {
      const pending = runTeam(team.id, {}, { parentRunId: CALLER })
      const runId = await live
      const stopped = await stopRunTree(CALLER)
      expect(stopped.descendantsStopped).toBe(1)
      await expect(pending).resolves.toEqual({ teamId: team.id, runId, status: "cancelled" })
    } finally {
      handlers.dispose()
    }
  })

  it("stops the Squad run when the caller's signal aborts", async () => {
    const team = seedTeam()
    const live = new Promise<void>((started) => {
      mockLifecycle.mockImplementationOnce(() => started())
    })
    const call = new AbortController()
    const pending = runTeam(team.id, { abortSignal: call.signal }, { parentRunId: CALLER })
    await live
    call.abort()
    await expect(pending).resolves.toMatchObject({ status: "cancelled" })
  })

  it("is absent when nothing called", async () => {
    const { runId } = await runTeam(seedTeam().id)
    expect((await getExecutionRun(`execution:team:${runId}`))?.parentRunId).toBeUndefined()
  })
})
