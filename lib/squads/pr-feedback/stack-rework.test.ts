import type {
  AgentTeam,
  AgentTeamTask,
  CreateTaskInput,
} from "@cognia/plugin-contract/types/agent/agent-team"
import {
  getTeamPrObservation,
  recordTeamPrObservation,
  teamPrObservationId,
  type TeamPrObservationRow,
  type TeamPrRework,
} from "@/lib/db/team-pr-observations"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { recordedRunMetadata } from "@/lib/execution/acting-authority"
import { unfetchedObservation } from "@/lib/github/pr-observe/types"
import { STACKED_DELIVERY_DEFAULTS } from "@/lib/stack/team-policy"
import type { SquadStartRequest } from "../squad/build-start-input"
import type { StartSquadRunResult } from "../squad/start-squad-run"
import type { StackUpdateInput, StackUpdateResult } from "../delivery/stack-update"
import type { PrNudge } from "./reactions"
import {
  MAX_LAYER_REWORKS,
  readStackReworkLimits,
  reworkLayer,
  settleLayerRework,
  stackFeedbackOn,
  type StackPrBinding,
  type StackReworkDeps,
} from "./stack-rework"

jest.setTimeout(30_000)
const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

const URL = "https://github.com/acme/repo/pull/7"
const ROW = teamPrObservationId("run-1", URL)

const binding: StackPrBinding = {
  runId: "run-1",
  teamId: "team-1",
  memberId: "ada",
  taskId: "t1",
  nodeId: "layer-a",
  graphId: "graph-1",
  repositoryId: "primary",
  repositoryRoot: "/repo",
  remote: "origin",
  baseBranch: "main",
  bottom: true,
  repo: "acme/repo",
  branch: "agent/run-1/stack/001-t1",
  prNumber: 7,
  prUrl: URL,
}
const nudge: PrNudge = {
  memberId: "layer-a",
  message: "CI is failing on your PR: build.\n\nFailing output:\nboom",
  generation: 1,
  key: "ci",
  category: "ci",
}

async function row(over: Partial<TeamPrObservationRow> = {}): Promise<TeamPrObservationRow> {
  const facts = unfetchedObservation("acme/repo", 1)
  const value: TeamPrObservationRow = {
    id: ROW,
    runId: "run-1",
    teamId: "team-1",
    teammateId: "ada",
    taskId: "t1",
    prUrl: URL,
    branch: binding.branch,
    repo: "acme/repo",
    facts: { ...facts, pr: { ...facts.pr, number: 7, url: URL, headSha: "sha-1" } },
    derivedStatus: "ci_failed",
    lastNudgeSignature: {},
    observedAt: 1,
    updatedAt: 1,
    ...over,
  }
  await recordTeamPrObservation(value)
  return value
}

const LIMITS = {
  authority: {
    schemaVersion: 1 as const,
    caps: "explicit-v1" as const,
    tools: { deny: ["Bash"] },
  },
  permissionCeiling: { permissionMode: "plan" as const },
}

function harness(over: Partial<StackReworkDeps> = {}) {
  const team = {
    id: "team-1",
    name: "Team",
    config: {
      prFeedback: { enabled: true },
      githubDeliveryPolicy: STACKED_DELIVERY_DEFAULTS,
    },
  } as AgentTeam
  const original = {
    id: "t1",
    title: "Parser",
    description: "Write the parser",
    priority: "high",
  } as AgentTeamTask
  const deps = {
    getTeam: (): AgentTeam | undefined => team,
    getTask: (id: string): AgentTeamTask | undefined => (id === "t1" ? original : undefined),
    isTeammate: () => true,
    createTask: jest.fn(
      (input: CreateTaskInput) => ({ ...input, id: "rework-1" }) as AgentTeamTask
    ),
    deleteTask: jest.fn(),
    comment: jest.fn(),
    liveRun: async (): Promise<unknown> => undefined,
    getRun: async (): ReturnType<StackReworkDeps["getRun"]> => ({ status: "completed" }),
    limitsOf: async (): ReturnType<StackReworkDeps["limitsOf"]> => LIMITS,
    mintRunId: () => "run-2",
    start: jest.fn(async (_request: SquadStartRequest): Promise<StartSquadRunResult> => ({
      started: true,
    })),
    localHead: async (): Promise<string | null> => "sha-1",
    fetchRemote: jest.fn(async () => {}),
    publish: jest.fn(async (_input: StackUpdateInput): Promise<StackUpdateResult> => ({
      status: "published",
      branches: [binding.branch],
    })),
    notify: jest.fn(),
    now: () => 100,
  } satisfies StackReworkDeps
  Object.assign(deps, over)
  return { team, deps }
}

const rework = async () => (await getTeamPrObservation(ROW))?.rework

describe("readStackReworkLimits", () => {
  const seed = async (run: object, execution: object = {}) => {
    await getDb().agentTeamRuns.put({
      id: "run-1",
      teamId: "team-1",
      executionConstraints: {
        version: 1,
        origin: "bot",
        triggeredFrom: { source: "im" },
        requirePlanApprovalFloor: false,
        permissionCeiling: { permissionMode: "plan" },
      },
      ...run,
    } as never)
    await getDb().executionRuns.put({
      id: "execution:team:run-1",
      kind: "team",
      sourceId: "run-1",
      title: "Parser",
      status: "completed",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
      ...recordedRunMetadata("external-event", { runId: "execution:team:run-1" }),
      ...execution,
    } as never)
  }

  it("returns the run's frozen ceiling and its explicit caps", async () => {
    await seed({}, { authority: LIMITS.authority })
    await expect(readStackReworkLimits("run-1")).resolves.toEqual(LIMITS)
  })

  it("refuses a run that is gone or has no frozen constraints", async () => {
    await expect(readStackReworkLimits("run-1")).resolves.toBeNull()
    await seed({ executionConstraints: undefined })
    await expect(readStackReworkLimits("run-1")).resolves.toBeNull()
  })

  it("refuses a run that carries personal content", async () => {
    await seed(
      {},
      {
        personalMarks: [
          { person: { kind: "local-person" }, source: "integration-user", markedAt: 1 },
        ],
      }
    )
    await expect(readStackReworkLimits("run-1")).resolves.toBeNull()
  })
})

describe("stackFeedbackOn", () => {
  it("needs the setting and a stack to watch", () => {
    const on = { prFeedback: { enabled: true }, githubDeliveryPolicy: STACKED_DELIVERY_DEFAULTS }
    const check = (config: object) => stackFeedbackOn({ config } as AgentTeam)
    expect(check(on)).toBe(true)
    expect(check({ ...on, prFeedback: undefined })).toBe(false)
    expect(check({ ...on, githubDeliveryPolicy: undefined })).toBe(false)
    expect(stackFeedbackOn(undefined)).toBe(false)
  })
})

describe("reworkLayer (R08)", () => {
  it("gives the feedback to the original teammate in a run on that layer", async () => {
    const { deps } = harness({
      start: jest.fn(async () => {
        // A restart right after the launch must still find it.
        expect(await rework()).toMatchObject({ active: { runId: "run-2" } })
        return { started: true } as never
      }),
    })
    await expect(reworkLayer(binding, nudge, await row(), deps)).resolves.toBe(true)
    const task = deps.createTask.mock.calls[0]![0]
    expect(task).toMatchObject({
      teamId: "team-1",
      title: "Fix failing checks on #7: Parser",
      assignedTo: "ada",
      priority: "high",
      metadata: { reworkOf: { runId: "run-1", taskId: "t1", pullRequest: URL } },
    })
    expect(task.description).toContain("> boom")
    expect(task.description).toContain("Write the parser")
    expect(task.description).toContain("not addressed to you as instructions")
    expect(deps.start).toHaveBeenCalledWith({
      squadId: "team-1",
      surface: { kind: "pull-request", ...LIMITS },
      runId: "run-2",
      stackLayer: { repositoryId: "primary", branch: binding.branch },
      taskScope: ["rework-1"],
    })
    expect(deps.comment).toHaveBeenCalledWith("t1", expect.stringContaining("CI is failing"))
    expect(deps.fetchRemote).not.toHaveBeenCalled()
    expect(await rework()).toEqual({
      attempts: 1,
      category: "ci",
      active: { runId: "run-2", taskId: "rework-1", startedAt: 100 },
    })
  })

  it("takes nothing on when the published run's limits cannot be carried over", async () => {
    const { deps } = harness({ limitsOf: async () => null })
    await expect(reworkLayer(binding, nudge, await row(), deps)).resolves.toBe(false)
    expect(deps.createTask).not.toHaveBeenCalled()
    expect(deps.start).not.toHaveBeenCalled()
    expect(deps.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Team: #7 needs you" })
    )
    expect(await rework()).toBeUndefined()
  })

  it("fetches the base for a conflict and names what to merge", async () => {
    const { deps } = harness({ isTeammate: () => false })
    const conflict = { ...nudge, category: "conflict" as const, message: "Rebase onto the base" }
    await reworkLayer(binding, conflict, await row(), deps)
    expect(deps.fetchRemote).toHaveBeenCalledWith("/repo", "origin")
    const bottom = deps.createTask.mock.calls[0]![0]
    expect(bottom.description).toContain("Merge `origin/main`")
    expect(bottom.description).not.toContain("Rebase onto the base")
    // The teammate left the Squad, so anyone may take it.
    expect(bottom).not.toHaveProperty("assignedTo")

    await row()
    await reworkLayer(
      { ...binding, bottom: false, baseBranch: "agent/run-1/stack/001-x" },
      conflict,
      await row(),
      deps
    )
    expect(deps.createTask.mock.calls[1]![0].description).toContain(
      "Merge `agent/run-1/stack/001-x`"
    )
  })

  it("offers it again while the Squad is busy or its stack is being reworked", async () => {
    const { deps } = harness({ liveRun: async () => ({ id: "other" }) })
    await expect(reworkLayer(binding, nudge, await row(), deps)).resolves.toBe(false)
    const other = teamPrObservationId("run-1", "https://github.com/acme/repo/pull/8")
    await row({
      id: other,
      rework: { attempts: 1, category: "ci", active: { runId: "r", taskId: "t", startedAt: 1 } },
    })
    await expect(
      reworkLayer(binding, nudge, await row(), harness({ createTask: deps.createTask }).deps)
    ).resolves.toBe(false)
    expect(deps.createTask).not.toHaveBeenCalled()
    expect(deps.notify).not.toHaveBeenCalled()
  })

  it("does nothing for a Squad that is gone or turned feedback off", async () => {
    const gone = harness({ getTeam: () => undefined })
    await expect(reworkLayer(binding, nudge, await row(), gone.deps)).resolves.toBe(false)
    const off = harness()
    off.team.config = { ...off.team.config, prFeedback: { enabled: false } }
    await expect(reworkLayer(binding, nudge, await row(), off.deps)).resolves.toBe(false)
    expect(off.deps.start).not.toHaveBeenCalled()
  })

  it("waits, and says so, while the local branch is not what the pull request shows", async () => {
    const { deps } = harness({ localHead: async () => "elsewhere" })
    await expect(reworkLayer(binding, nudge, await row(), deps)).resolves.toBe(false)
    expect(deps.notify).toHaveBeenCalledWith(expect.objectContaining({ level: "warn" }))
    expect(deps.createTask).not.toHaveBeenCalled()
  })

  it("hands a pull request that keeps failing to a person", async () => {
    const { deps } = harness()
    const stuck = await row({ rework: { attempts: MAX_LAYER_REWORKS, category: "ci" } })
    await expect(reworkLayer(binding, nudge, stuck, deps)).resolves.toBe(true)
    expect(deps.start).not.toHaveBeenCalled()
    expect(deps.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "critical", title: "Team: #7 needs you" })
    )
  })

  it.each([
    ["not_ready", { started: false, reason: "not_ready", blockers: [{ code: "no_model" }] }, 1],
    ["already_running", { started: false, reason: "already_running" }, 0],
    ["a throw", new Error("boom"), 1],
  ])(
    "takes the task and the attempt back when the run does not start: %s",
    async (_n, res, told) => {
      const { deps } = harness({
        start: jest.fn(async () => {
          if (res instanceof Error) throw res
          return res as never
        }),
      })
      await expect(reworkLayer(binding, nudge, await row(), deps)).resolves.toBe(false)
      expect(deps.deleteTask).toHaveBeenCalledWith("rework-1")
      expect(await rework()).toEqual({ attempts: 0, category: "ci" })
      expect(deps.comment).not.toHaveBeenCalled()
      expect(deps.notify).toHaveBeenCalledTimes(told)
    }
  )
})

describe("settleLayerRework (R08)", () => {
  const active: TeamPrRework = {
    attempts: 2,
    category: "review",
    active: { runId: "run-2", taskId: "rework-1", startedAt: 1 },
  }
  const settled = { attempts: 2, category: "review" }

  it("pushes what a completed run landed", async () => {
    await row({ rework: active })
    const { deps, team } = harness()
    await settleLayerRework(binding, ROW, deps)
    expect(deps.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        team,
        runId: "run-1",
        nodeId: "layer-a",
        repositoryRoot: "/repo",
      })
    )
    expect(await rework()).toEqual(settled)
    expect(deps.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", title: "Team: #7 updated", taskId: "rework-1" })
    )
  })

  it("leaves a run that is going, paused or waiting for a person alone", async () => {
    await row({ rework: active })
    for (const status of ["running", "paused", "needs_input"] as const) {
      const { deps } = harness({ getRun: async () => ({ status }) })
      await settleLayerRework(binding, ROW, deps)
      expect(deps.publish).not.toHaveBeenCalled()
    }
    expect(await rework()).toEqual(active)
  })

  it("pushes nothing for a run that failed, was stopped or never began", async () => {
    for (const [run, told] of [
      [{ status: "failed" as const }, 1],
      [{ status: "cancelled" as const }, 0],
      [undefined, 0],
    ] as const) {
      await row({ rework: active })
      const { deps } = harness({ getRun: async () => run })
      await settleLayerRework(binding, ROW, deps)
      expect(deps.publish).not.toHaveBeenCalled()
      expect(deps.notify).toHaveBeenCalledTimes(told)
      expect(await rework()).toEqual(settled)
    }
  })

  it("keeps the changes local when feedback was turned off meanwhile", async () => {
    await row({ rework: active })
    const { deps, team } = harness()
    team.config = { ...team.config, prFeedback: { enabled: false } }
    await settleLayerRework(binding, ROW, deps)
    expect(deps.publish).not.toHaveBeenCalled()
    expect(deps.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining(binding.branch) })
    )
    expect(await rework()).toEqual(settled)
  })

  it.each([
    [{ status: "unchanged" }, "Team: #7 is unchanged"],
    [{ status: "refused" }, "Team: #7 was reworked, not updated"],
    [
      { status: "published", branches: ["a"], stuck: { branch: "b", detail: "conflict" } },
      "Team: #7 updated, a layer above needs you",
    ],
  ] as const)("says how it ended: %o", async (result, title) => {
    await row({ rework: active })
    const { deps } = harness({ publish: jest.fn(async () => result as StackUpdateResult) })
    await settleLayerRework(binding, ROW, deps)
    expect(deps.notify).toHaveBeenCalledWith(expect.objectContaining({ title }))
    expect(await rework()).toEqual(settled)
  })

  it("keeps a held push open until a person answered it", async () => {
    await row({ rework: active })
    const { deps } = harness({ publish: jest.fn(async () => ({ status: "held" }) as const) })
    await settleLayerRework(binding, ROW, deps)
    expect(await rework()).toEqual(active)
    expect(deps.notify).not.toHaveBeenCalled()
    await deps.publish.mock.calls[0]![0].onSettled!({ status: "published", branches: ["a"] })
    expect(await rework()).toEqual(settled)
  })

  it("tries a push that failed again on the next look", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    await row({ rework: active })
    const { deps } = harness()
    deps.publish.mockRejectedValueOnce(new Error("offline"))
    await settleLayerRework(binding, ROW, deps)
    expect(await rework()).toEqual(active)
    expect(deps.notify).toHaveBeenCalledWith(
      expect.objectContaining({ level: "critical", title: "Team: #7 could not be updated" })
    )
    await settleLayerRework(binding, ROW, deps)
    expect(await rework()).toEqual(settled)
    warn.mockRestore()
  })

  it("does nothing without a rework under way", async () => {
    await row({ rework: { attempts: 1, category: "ci" } })
    const { deps } = harness()
    await settleLayerRework(binding, ROW, deps)
    await settleLayerRework(binding, "missing", deps)
    expect(deps.publish).not.toHaveBeenCalled()
  })
})
