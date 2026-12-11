/**
 * @jest-environment jsdom
 */

import type { AgentTeam, AgentTeamTask } from "@/types/agent/agent-team"
import type { AgentTeamRunRecord } from "@/types/agent/agent-team-runtime"
import type { Issue, IssueProject, IssueRun } from "@/types/issues"
import type { WorkspaceBundle } from "@/lib/task-workspace/types"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  putAgentTeamDeliveryGraph,
  putAgentTeamDeliveryNodes,
  createAgentTeamRun,
  createAgentTeamChildRun,
} from "@/lib/db/agent-team-runtime"
import {
  squadStartSurfaceOf,
  AGENT_TEAM_RUN_ADAPTER_ID,
  BUSY_TEAM_STATUSES,
  __setLoadedAgentTeamStoreForTesting,
  agentTeamWorkspaceHref,
  AGENT_BRANCHES_HREF,
  collectDurableArtifacts,
  createAgentTeamRunAdapter,
  SQUAD_DELIVERY_REFUSALS,
  createDefaultAgentTeamRunAdapterDeps,
  ensureAgentTeamStoreLoaded,
  type AgentTeamRunAdapterDeps,
} from "./agent-team-adapter"

const mockAbort = jest.fn()
// The default `startTeam` goes through the ADR-0140 funnel, not straight to
// the manager, so the run gets the id convention, the `projectId` stamp and an
// execution row it previously had none of.
const mockStartSquadRun = jest.fn(
  async () =>
    ({ started: true, runId: "run_team_1" }) as {
      started: boolean
      runId?: string
      reason?: string
      deliveryRefusal?: string
    }
)
jest.mock("@/lib/squads/squad/start-squad-run", () => ({
  startSquadRun: (...args: unknown[]) => mockStartSquadRun(...(args as [])),
  mintSquadRunId: () => "run_team_minted",
}))
// The IM surface: the thread's bound session (none by default) and the plan
// approval card builder the chat IM lane uses.
const sessionByKey = jest.fn(async (_key: string): Promise<unknown> => undefined)
jest.mock("@/lib/connectors/session-bindings", () => ({
  findSessionByConversationKey: (key: string) => sessionByKey(key),
}))
const delegateRequests: unknown[] = []
const mockMakeDelegate = jest.fn((_ctx: unknown) => async (request: unknown) => {
  delegateRequests.push(request)
  return "approve"
})
jest.mock("@/lib/connectors/hitl/plan-approval", () => ({
  makeImPlanApprovalDelegate: (ctx: unknown) => mockMakeDelegate(ctx),
}))
jest.mock("@/lib/squads/agent-team-runtime", () => ({
  abortTeam: (...args: unknown[]) => mockAbort(...args),
}))
const mockControlSquadRun = jest.fn(async (..._args: unknown[]) => ({ ok: true }))
jest.mock("@/lib/squads/durable/durable-control", () => ({
  controlSquadRun: (...args: unknown[]) => mockControlSquadRun(...args),
}))
const fakeStoreState = {
  teams: { "team-1": { id: "team-1", name: "Squad", status: "idle" } },
  tasks: { "tt-1": { id: "tt-1", teamId: "team-1", status: "pending" } },
  createTask: jest.fn((input: { title: string }) => ({ id: "tt-created", ...input })),
  deleteTask: jest.fn((_taskId: string) => {}),
}
jest.mock("@/stores/squads/agent-team-store/store", () => ({
  useAgentTeamStore: { getState: () => fakeStoreState, subscribe: () => () => {} },
}))
import type { IssueRunTarget } from "./types"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HUMAN = { kind: "human" } as const

function issue(over: Partial<Issue> = {}): Issue {
  return {
    id: "iss-1",
    identifier: "MERC-1",
    number: 1,
    projectId: "w1",
    issueProjectId: "ip-1",
    title: "Ship it",
    description: "All of it",
    status: "todo",
    statusCategory: "unstarted",
    priority: "medium",
    assignee: { kind: "team", id: "team-1", label: "Squad" },
    assigneeKind: "team",
    assigneeId: "team-1",
    createdBy: HUMAN,
    labelIds: [],
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function project(over: Partial<IssueProject> = {}): IssueProject {
  return {
    id: "ip-1",
    projectId: "w1",
    key: "MERC",
    name: "Mercury",
    description: "ctx",
    status: "in_progress",
    priority: "none",
    resources: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function target(over: Partial<IssueRunTarget> = {}): IssueRunTarget {
  return { issue: issue(), project: project(), ...over }
}

function team(over: Partial<AgentTeam> = {}): AgentTeam {
  return { id: "team-1", name: "Squad", status: "idle", taskIds: [], ...over } as AgentTeam
}

function teamTask(over: Partial<AgentTeamTask> = {}): AgentTeamTask {
  return {
    id: "tt-1",
    teamId: "team-1",
    title: "MERC-1: Ship it",
    description: "…",
    status: "pending",
    priority: "normal",
    dependencies: [],
    tags: [],
    createdAt: new Date(1),
    order: 0,
    ...over,
  }
}

function run(over: Partial<IssueRun> = {}): IssueRun {
  return {
    id: "run-1",
    issueId: "iss-1",
    projectId: "w1",
    adapterId: AGENT_TEAM_RUN_ADAPTER_ID,
    kind: "agent-team",
    targetId: "team-1",
    targetRef: { taskId: "tt-1" },
    status: "running",
    by: HUMAN,
    startedAt: 1_000,
    updatedAt: 1_000,
    artifacts: [],
    ...over,
  }
}

function squadRun(status: AgentTeamRunRecord["status"]): AgentTeamRunRecord {
  return {
    id: "run_team_1",
    teamId: "team-1",
    objective: "o",
    status,
    priority: 0,
    decisionVersion: 1,
    createdAt: 1,
    updatedAt: 1,
  }
}

function makeDeps(over: Partial<AgentTeamRunAdapterDeps> = {}) {
  const created: Parameters<AgentTeamRunAdapterDeps["createTask"]>[0][] = []
  const deleted: string[] = []
  const starts: Array<[string, string, unknown]> = []
  const trees: unknown[] = []
  const aborts: Array<[string, string, string | undefined]> = []
  const deps: AgentTeamRunAdapterDeps = {
    getTeam: (id) => (id === "team-1" ? team() : undefined),
    getTask: () => undefined,
    createTask: (input) => {
      created.push(input)
      return teamTask({ id: "tt-new", title: input.title })
    },
    deleteTask: (taskId) => {
      deleted.push(taskId)
    },
    startTeam: async (id, origin, _goal, conversation, tree) => {
      starts.push([id, origin, conversation])
      trees.push(tree)
      return { squadRunId: "run_team_1" }
    },
    abortTeam: async (id, reason, squadRunId) => {
      aborts.push([id, reason, squadRunId])
    },
    getSquadRun: async () => undefined,
    listSquadRuns: async () => [],
    listChildRuns: async () => [],
    collectArtifacts: async () => [{ label: "art", href: "/a" }],
    getBundle: async () => null,
    checkDelivery: async () => null,
    now: () => 42,
    ...over,
  }
  return { deps, created, deleted, starts, trees, aborts }
}

function bundle(over: Partial<WorkspaceBundle> = {}): WorkspaceBundle {
  return {
    bundleId: "b1",
    environmentKind: "managed",
    ownerType: "user",
    ownerRef: "execution:delegation:d1",
    state: "active",
    leases: [
      {
        bundleId: "b1",
        workspaceId: "ws-primary",
        logicalRootId: "primary",
        role: "primary",
        aliasPath: "/managed/b1/app",
      },
    ],
    lastUsedAt: 1,
    pinned: false,
    createdAt: 1,
    layoutVersion: 2,
    flatLayout: null,
    ...over,
  }
}

const CTX = { runId: "run-claim", by: HUMAN } as const

describe("helpers", () => {
  it("builds hrefs and knows the busy statuses", () => {
    expect(agentTeamWorkspaceHref("t 1")).toBe("/squads?id=t%201")
    expect(AGENT_BRANCHES_HREF).toBe("/workspace?tab=environments")
    expect([...BUSY_TEAM_STATUSES].sort()).toEqual(["executing", "paused", "planning"])
  })
})

describe("canRun", () => {
  it("accepts an idle team and refuses everything else", async () => {
    const adapter = createAgentTeamRunAdapter(makeDeps().deps)
    expect(await adapter.canRun(target())).toEqual({ ok: true })
    expect(await adapter.canRun(target({ issue: issue({ assignee: undefined }) }))).toEqual({
      ok: false,
      reason: "assignee-kind-mismatch",
    })
    expect(
      await adapter.canRun(target({ issue: issue({ assignee: { kind: "agent", id: "c" } }) }))
    ).toMatchObject({ reason: "assignee-kind-mismatch" })
    expect(
      await adapter.canRun(target({ issue: issue({ assignee: { kind: "team", id: "ghost" } }) }))
    ).toEqual({ ok: false, reason: "assignee-not-found", detail: "ghost" })
    const busy = createAgentTeamRunAdapter(
      makeDeps({ getTeam: () => team({ status: "executing" }) }).deps
    )
    expect(await busy.canRun(target())).toEqual({
      ok: false,
      reason: "team-busy",
      detail: "executing",
    })
  })
})

describe("start", () => {
  it("adds a task with issue metadata, waits for the Squad to accept, and keeps the Squad run id", async () => {
    const harness = makeDeps()
    const adapter = createAgentTeamRunAdapter(harness.deps)
    const dispatch = await adapter.start(target(), { ...CTX, origin: "im" })
    expect(harness.created[0]).toMatchObject({
      teamId: "team-1",
      title: "MERC-1: Ship it",
      description: "All of it\n\nProject context: ctx",
      priority: "normal",
      tags: ["issue", "MERC-1"],
      metadata: { issueId: "iss-1", issueIdentifier: "MERC-1" },
    })
    expect(dispatch).toEqual({
      targetId: "team-1",
      targetRef: { taskId: "tt-new", squadRunId: "run_team_1" },
      status: "running",
    })
    expect(harness.starts).toEqual([["team-1", "im", undefined]])
  })

  it("omits the Squad run id when the Squad named none", async () => {
    const harness = makeDeps({ startTeam: async () => ({}) })
    expect(
      await createAgentTeamRunAdapter(harness.deps).start(target(), {
        ...CTX,
        origin: "interactive",
      })
    ).toEqual({ targetId: "team-1", targetRef: { taskId: "tt-new" }, status: "running" })
  })

  it("appends a wakeup brief to the task", async () => {
    const harness = makeDeps()
    const wakeup = { taskId: "wk", chain: ["wk"], statusBefore: "todo" as const, periodic: false }
    await createAgentTeamRunAdapter(harness.deps).start(target(), {
      ...CTX,
      origin: "wakeup",
      brief: "[WAKEUP wk] MERC-1",
      wakeup,
    })
    expect(harness.created[0]!.description).toBe(
      "All of it\n\nProject context: ctx\n\n[WAKEUP wk] MERC-1"
    )
  })

  it("throws a Squad refusal through, removes the task it added, and refuses unrunnable targets", async () => {
    const harness = makeDeps({
      startTeam: async () => {
        throw new Error("squad run refused: not_ready")
      },
    })
    const adapter = createAgentTeamRunAdapter(harness.deps)
    await expect(adapter.start(target(), { ...CTX, origin: "interactive" })).rejects.toThrow(
      "squad run refused: not_ready"
    )
    expect(harness.deleted).toEqual(["tt-new"])
    await expect(
      adapter.start(target({ issue: issue({ assignee: undefined }) }), { ...CTX, origin: "im" })
    ).rejects.toThrow(/refused/)
  })
})

describe("run tree (ADR-0264 §5)", () => {
  const TREE = { parentRunId: "execution:delegation:d1", workspace: { bundleId: "b1" } }

  it("declares that it runs under a parent and in a workspace", () => {
    expect(createAgentTeamRunAdapter(makeDeps().deps).runTree).toEqual({
      parent: true,
      workspace: true,
    })
  })

  it("accepts a parent alone without reading any workspace", async () => {
    const getBundle = jest.fn(async () => null)
    const adapter = createAgentTeamRunAdapter(makeDeps({ getBundle }).deps)
    expect(await adapter.checkRunTree!(target(), { parentRunId: "p" })).toEqual({ ok: true })
    expect(getBundle).not.toHaveBeenCalled()
  })

  it("checks the team against the delivery worktree and accepts one that can deliver", async () => {
    const checkDelivery = jest.fn(async () => null)
    const adapter = createAgentTeamRunAdapter(
      makeDeps({ getBundle: async () => bundle(), checkDelivery }).deps
    )
    expect(await adapter.checkRunTree!(target(), TREE)).toEqual({ ok: true })
    expect(checkDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ id: "team-1" }),
      "/managed/b1/app"
    )
  })

  it.each([
    ["a missing workspace", async () => null, "workspace-unavailable"],
    ["an ended workspace", async () => bundle({ state: "archived" }), "workspace-unavailable"],
    [
      "a workspace with several roots",
      async () =>
        bundle({
          leases: [
            ...bundle().leases,
            {
              bundleId: "b1",
              workspaceId: "ws-sdk",
              logicalRootId: "sdk",
              role: "additional",
              aliasPath: "/managed/b1/sdk",
            },
          ],
        }),
      "multi-repository",
    ],
  ])("refuses %s", async (_label, getBundle, reason) => {
    const checkDelivery = jest.fn(async () => null)
    const adapter = createAgentTeamRunAdapter(makeDeps({ getBundle, checkDelivery }).deps)
    expect(await adapter.checkRunTree!(target(), TREE)).toMatchObject({ ok: false, reason })
    expect(checkDelivery).not.toHaveBeenCalled()
  })

  it.each([
    ["multiple_writable_repositories", "multi-repository"],
    ["no_writable_repository", "team-cannot-write"],
    ["workspace_detached", "workspace-detached"],
    ["workspace_not_clean", "workspace-not-clean"],
  ] as const)("refuses a team that cannot deliver (%s)", async (refusal, reason) => {
    expect(SQUAD_DELIVERY_REFUSALS[refusal]).toBe(reason)
    const adapter = createAgentTeamRunAdapter(
      makeDeps({ getBundle: async () => bundle(), checkDelivery: async () => refusal }).deps
    )
    expect(await adapter.checkRunTree!(target(), TREE)).toEqual({ ok: false, reason })
  })

  it("hands the Squad its parent and the delivery worktree", async () => {
    const harness = makeDeps({ getBundle: async () => bundle() })
    await createAgentTeamRunAdapter(harness.deps).start(target(), {
      ...CTX,
      origin: "interactive",
      ...TREE,
    })
    expect(harness.trees).toEqual([
      {
        authorityParentRunId: "execution:delegation:d1",
        delivery: { workingDir: "/managed/b1/app" },
      },
    ])
  })

  it("passes an empty tree for a run outside one", async () => {
    const harness = makeDeps()
    await createAgentTeamRunAdapter(harness.deps).start(target(), { ...CTX, origin: "im" })
    expect(harness.trees).toEqual([{}])
  })

  it("refuses at start a workspace that ended after the check, before adding a task", async () => {
    const harness = makeDeps({ getBundle: async () => bundle({ state: "archived" }) })
    await expect(
      createAgentTeamRunAdapter(harness.deps).start(target(), {
        ...CTX,
        origin: "interactive",
        ...TREE,
      })
    ).rejects.toThrow(/refused: workspace-unavailable/)
    expect(harness.created).toEqual([])
    expect(harness.starts).toEqual([])
  })

  it("reports the Squad's execution run for a run in a tree", async () => {
    const tree = { parentRunId: "root", targetRef: { taskId: "tt-1", squadRunId: "run_team_1" } }
    const running = createAgentTeamRunAdapter(
      makeDeps({
        getTask: () => teamTask({ status: "in_progress" }),
        getSquadRun: async () => squadRun("running"),
      }).deps
    )
    expect(await running.poll(run(tree))).toEqual({
      status: "running",
      executionRunId: "execution:team:run_team_1",
    })
    expect(
      await running.poll(run({ ...tree, executionRunId: "execution:team:run_team_1" }))
    ).toBeNull()

    const settled = createAgentTeamRunAdapter(
      makeDeps({ getTask: () => teamTask({ status: "completed", result: "done" }) }).deps
    )
    expect(await settled.poll(run(tree))).toMatchObject({
      status: "succeeded",
      executionRunId: "execution:team:run_team_1",
    })
    // Outside a tree nothing changes.
    expect(
      await settled.poll(run({ targetRef: { taskId: "tt-1", squadRunId: "run_team_1" } }))
    ).not.toHaveProperty("executionRunId")
  })
})

describe("poll", () => {
  it("settles from the task status and collects artifacts", async () => {
    const done = createAgentTeamRunAdapter(
      makeDeps({ getTask: () => teamTask({ status: "completed", result: "shipped" }) }).deps
    )
    expect(await done.poll(run())).toEqual({
      status: "succeeded",
      summary: "shipped",
      artifacts: [{ label: "art", href: "/a" }],
    })
    const failed = createAgentTeamRunAdapter(
      makeDeps({ getTask: () => teamTask({ status: "failed", error: "nope" }) }).deps
    )
    expect(await failed.poll(run())).toEqual({
      status: "failed",
      error: "nope",
      artifacts: [{ label: "art", href: "/a" }],
    })
    const failedNoError = createAgentTeamRunAdapter(
      makeDeps({ getTask: () => teamTask({ status: "failed" }) }).deps
    )
    expect(await failedNoError.poll(run())).toMatchObject({ error: "team task failed" })
    const cancelled = createAgentTeamRunAdapter(
      makeDeps({ getTask: () => teamTask({ status: "cancelled" }) }).deps
    )
    expect(await cancelled.poll(run())).toEqual({ status: "cancelled" })
  })

  it("without a Squad run id: stays active while the team is busy or idle, fails when it stopped or vanished", async () => {
    for (const status of ["planning", "executing", "paused", "idle"] as const) {
      const adapter = createAgentTeamRunAdapter(
        makeDeps({
          getTask: () => teamTask({ status: "pending" }),
          getTeam: () => team({ status }),
        }).deps
      )
      expect(await adapter.poll(run())).toBeNull()
    }
    const ended = createAgentTeamRunAdapter(
      makeDeps({
        getTask: () => teamTask({ status: "in_progress" }),
        getTeam: () => team({ status: "failed" }),
      }).deps
    )
    expect(await ended.poll(run())).toMatchObject({
      status: "failed",
      error: "team run ended (failed) before the task ran",
    })
    const noTeam = createAgentTeamRunAdapter(
      makeDeps({ getTask: () => teamTask(), getTeam: () => undefined }).deps
    )
    expect(await noTeam.poll(run())).toEqual({ status: "failed", error: "team no longer exists" })
    const noTask = createAgentTeamRunAdapter(makeDeps().deps)
    expect(await noTask.poll(run())).toEqual({
      status: "failed",
      error: "team task no longer exists",
    })
    expect(await noTask.poll(run({ targetRef: undefined }))).toEqual({
      status: "failed",
      error: "team task no longer exists",
    })
  })

  it("settles a task left in review as succeeded once the team stopped", async () => {
    const adapter = createAgentTeamRunAdapter(
      makeDeps({
        getTask: () => teamTask({ status: "review", result: "ready for a look" }),
        getTeam: () => team({ status: "completed" }),
      }).deps
    )
    expect(await adapter.poll(run())).toEqual({
      status: "succeeded",
      summary: "ready for a look",
      artifacts: [{ label: "art", href: "/a" }],
    })
    const stillGoing = createAgentTeamRunAdapter(
      makeDeps({
        getTask: () => teamTask({ status: "review" }),
        getTeam: () => team({ status: "executing" }),
      }).deps
    )
    expect(await stillGoing.poll(run())).toBeNull()
  })

  describe("with a Squad run id", () => {
    const withSquad = run({ targetRef: { taskId: "tt-1", squadRunId: "run_team_1" } })

    it("keeps the run active while the Squad run is going or waiting for a person", async () => {
      for (const status of [
        "queued",
        "running",
        "pausing",
        "paused",
        "sleeping",
        "recovering",
        "needs_input",
      ] as const) {
        const adapter = createAgentTeamRunAdapter(
          makeDeps({
            getTask: () => teamTask({ status: "pending" }),
            // The team itself may read idle: the record is the truth now.
            getTeam: () => team({ status: "idle" }),
            getSquadRun: async () => squadRun(status),
          }).deps
        )
        expect(await adapter.poll(withSquad)).toBeNull()
      }
    })

    it("settles from the ended Squad run: review succeeds, a stop cancels, the rest fail", async () => {
      const poll = (task: Partial<AgentTeamTask>, status: AgentTeamRunRecord["status"]) =>
        createAgentTeamRunAdapter(
          makeDeps({
            getTask: () => teamTask(task),
            getSquadRun: async () => squadRun(status),
          }).deps
        ).poll(withSquad)
      expect(await poll({ status: "review" }, "completed")).toMatchObject({
        status: "succeeded",
      })
      expect(await poll({ status: "pending" }, "cancelled")).toEqual({
        status: "cancelled",
        reason: "squad run cancelled",
      })
      expect(await poll({ status: "in_progress" }, "terminated")).toEqual({
        status: "cancelled",
        reason: "squad run terminated",
      })
      expect(await poll({ status: "pending" }, "completed")).toMatchObject({
        status: "failed",
        error: "team run ended (completed) before the task ran",
      })
      expect(await poll({ status: "in_progress" }, "failed")).toMatchObject({
        status: "failed",
        error: "team run ended (failed) before the task ran",
      })
    })

    it("fails a run whose Squad record vanished", async () => {
      const adapter = createAgentTeamRunAdapter(
        makeDeps({ getTask: () => teamTask({ status: "pending" }) }).deps
      )
      expect(await adapter.poll(withSquad)).toEqual({
        status: "failed",
        error: "squad run no longer exists",
      })
    })
  })
})

describe("cancel", () => {
  it("stops the Squad run that serves the issue run, and waits for it", async () => {
    const harness = makeDeps()
    const adapter = createAgentTeamRunAdapter(harness.deps)
    await adapter.cancel!(run({ targetRef: { taskId: "tt-1", squadRunId: "run_team_1" } }))
    await adapter.cancel!(run())
    expect(harness.aborts).toEqual([
      ["team-1", "issue run run-1 cancelled", "run_team_1"],
      ["team-1", "issue run run-1 cancelled", undefined],
    ])
  })

  it("passes an engine-side cancel failure to the bridge", async () => {
    const adapter = createAgentTeamRunAdapter(
      makeDeps({
        abortTeam: async () => {
          throw new Error("stop refused")
        },
      }).deps
    )
    await expect(adapter.cancel!(run())).rejects.toThrow("stop refused")
  })
})

describe("collectDurableArtifacts", () => {
  it("always links the team workspace, then PRs / branches / sessions of the matching run", async () => {
    expect(await collectDurableArtifacts(run())).toEqual([
      { label: "Team workspace", href: "/squads?id=team-1" },
    ])

    await createAgentTeamRun({
      id: "trun-old",
      teamId: "team-1",
      objective: "o",
      status: "completed",
      priority: 0,
      decisionVersion: 1,
      createdAt: 10,
      updatedAt: 10,
    })
    await createAgentTeamRun({
      id: "trun-1",
      teamId: "team-1",
      objective: "o",
      status: "completed",
      priority: 0,
      decisionVersion: 1,
      createdAt: 2_000,
      updatedAt: 2_000,
    })
    await putAgentTeamDeliveryGraph({
      id: "g1",
      runId: "trun-1",
      status: "completed",
      createdAt: 1,
      updatedAt: 1,
    })
    await putAgentTeamDeliveryNodes([
      {
        id: "n1",
        graphId: "g1",
        runId: "trun-1",
        repositoryId: "r",
        title: "Layer 1",
        order: 0,
        dependsOn: [],
        branch: "b1",
        baseBranch: "main",
        status: "merged",
        pullRequestNumber: 7,
        pullRequestUrl: "https://gh/pr/7",
        createdAt: 1,
        updatedAt: 1,
      } as never,
      {
        id: "n2",
        graphId: "g1",
        runId: "trun-1",
        repositoryId: "r",
        title: "Layer 2",
        order: 1,
        dependsOn: [],
        branch: "b2",
        baseBranch: "main",
        status: "open",
        pullRequestUrl: "https://gh/pr/x",
        createdAt: 1,
        updatedAt: 1,
      } as never,
      {
        id: "n3",
        graphId: "g1",
        runId: "trun-1",
        repositoryId: "r",
        title: "No PR",
        order: 2,
        dependsOn: [],
        branch: "b3",
        baseBranch: "main",
        status: "pending",
        createdAt: 1,
        updatedAt: 1,
      } as never,
    ])
    await createAgentTeamChildRun({
      id: "c1",
      runId: "trun-1",
      teamId: "team-1",
      teammateId: "mate",
      taskId: "tt-1",
      repositoryId: "r",
      status: "completed",
      attempt: 1,
      branch: "feat/x",
      sessionId: "sess-1",
      resourceUsage: {} as never,
      createdAt: 1,
      updatedAt: 1,
    })
    await createAgentTeamChildRun({
      id: "c2",
      runId: "trun-1",
      teamId: "team-1",
      teammateId: "other",
      taskId: "tt-other",
      repositoryId: "r",
      status: "completed",
      attempt: 1,
      branch: "feat/other",
      resourceUsage: {} as never,
      createdAt: 1,
      updatedAt: 1,
    })

    expect(await collectDurableArtifacts(run())).toEqual([
      { label: "Team workspace", href: "/squads?id=team-1" },
      { label: "PR #7", href: "https://gh/pr/7" },
      { label: "Layer 2", href: "https://gh/pr/x" },
      // Not `/squads?...&tab=worktrees`: `SQUAD_TABS` has no `worktrees`, so
      // that link dropped its tab and landed on the fleet list. Agent branches
      // live in `/workspace`'s Environments tab, which is real URL state.
      { label: "Branch feat/x", href: AGENT_BRANCHES_HREF },
      { label: "Session (mate)", href: "/?session=sess-1" },
    ])
    // The issue run's own Squad run, by id, wins over the newest-record guess.
    const byId = await collectDurableArtifacts(
      run({ targetRef: { taskId: "tt-1", squadRunId: "trun-old" } })
    )
    expect(byId).toEqual([{ label: "Team workspace", href: "/squads?id=team-1" }])
    // Without a task ref every child run counts.
    const all = await collectDurableArtifacts(run({ targetRef: undefined }))
    expect(all.filter((a) => a.label.startsWith("Branch")).map((a) => a.label)).toEqual([
      "Branch feat/x",
      "Branch feat/other",
    ])
  })
})

describe("default deps", () => {
  afterEach(() => __setLoadedAgentTeamStoreForTesting(null))

  it("read nothing until the store is loaded, then read the store", async () => {
    __setLoadedAgentTeamStoreForTesting(null)
    const deps = createDefaultAgentTeamRunAdapterDeps()
    expect(deps.getTeam("team-1")).toBeUndefined()
    expect(deps.getTask("tt-1")).toBeUndefined()
    expect(() => deps.createTask({ teamId: "team-1", title: "x", description: "" })).toThrow(
      /not loaded/
    )

    const store = await ensureAgentTeamStoreLoaded()
    expect(await ensureAgentTeamStoreLoaded()).toBe(store)
    expect(deps.getTeam("team-1")).toMatchObject({ id: "team-1" })
    expect(deps.getTask("tt-1")).toMatchObject({ id: "tt-1" })
    expect(deps.createTask({ teamId: "team-1", title: "x", description: "" })).toMatchObject({
      id: "tt-created",
    })
    expect(await deps.startTeam("team-1", "im", "KEY-1: Fix the thing")).toEqual({
      squadRunId: "run_team_1",
    })
    expect(mockStartSquadRun).toHaveBeenCalledWith({
      squadId: "team-1",
      goal: "KEY-1: Fix the thing",
      origin: "im",
      triggeredFrom: { source: "im" },
    })
    mockStartSquadRun.mockResolvedValueOnce({ started: false, reason: "not_ready" })
    await expect(deps.startTeam("team-1", "im", "x")).rejects.toThrow(
      "squad run refused: not_ready"
    )
    deps.deleteTask("tt-1")
    expect(fakeStoreState.deleteTask).toHaveBeenCalledWith("tt-1")

    await deps.abortTeam("team-1", "why", "run_team_1")
    expect(mockAbort).toHaveBeenCalledWith("team-1", expect.any(Error), "run_team_1")
    expect(mockControlSquadRun).toHaveBeenCalledWith({ runId: "run_team_1" }, "stop")
    mockControlSquadRun.mockClear()
    await deps.abortTeam("team-1", "why")
    expect(mockControlSquadRun).not.toHaveBeenCalled()

    await createAgentTeamRun(squadRun("running"))
    expect(await deps.getSquadRun("run_team_1")).toMatchObject({ status: "running" })
    expect(deps.now()).toBeGreaterThan(0)
  })

  function lastSquadStart(): Record<string, unknown> {
    const calls = mockStartSquadRun.mock.calls as unknown as Array<[Record<string, unknown>]>
    return calls[calls.length - 1][0]
  }

  it("gives an IM-dispatched run the thread to ask on, uncarded when nothing is bound", async () => {
    await ensureAgentTeamStoreLoaded()
    const deps = createDefaultAgentTeamRunAdapterDeps()
    sessionByKey.mockResolvedValueOnce(undefined)
    delegateRequests.length = 0
    await deps.startTeam("team-1", "im", "KEY-1: Fix the thing", {
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:oc_1",
      initiatorUserId: "u1",
    })
    const call = lastSquadStart()
    expect(call).toMatchObject({
      squadId: "team-1",
      goal: "KEY-1: Fix the thing",
      origin: "im",
      runId: "run_team_minted",
      triggeredFrom: {
        source: "im",
        adapterId: "lark-1",
        conversationKey: "lark:lark-1:oc_1",
        initiator: { remoteUserId: "u1" },
      },
    })
    expect(call.session).toBeUndefined()
    expect(call.bindConnectorRun).toBeUndefined()
    const delegate = call.planApprovalDelegate as (request: unknown) => Promise<unknown>
    await expect(delegate({ planText: "plan", revision: 1 })).resolves.toBe("approve")
    expect(mockMakeDelegate).toHaveBeenLastCalledWith({
      runId: "run_team_minted",
      teamId: "team-1",
      objective: "KEY-1: Fix the thing",
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:oc_1",
      conversationRef: { platform: "lark", adapterId: "lark-1" },
      initiatorUserId: "u1",
    })
    expect(delegateRequests).toEqual([{ planText: "plan", revision: 1 }])
  })

  it("cards the run on the thread's bound session and addresses the card with its target", async () => {
    await ensureAgentTeamStoreLoaded()
    const deps = createDefaultAgentTeamRunAdapterDeps()
    const platformBinding = {
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:oc_1",
      platform: "lark",
      conversationRef: { platform: "lark", adapterId: "lark-1", chatId: "oc_1" },
      deliveryTarget: { platform: "lark", adapterId: "lark-1", chatId: "oc_1" },
    }
    const session = { id: "s-bound", platformBinding }
    sessionByKey.mockResolvedValueOnce(session)
    await deps.startTeam("team-1", "im", "KEY-1: Fix the thing", {
      adapterId: "lark-1",
      conversationKey: "lark:lark-1:oc_1",
    })
    const call = lastSquadStart()
    expect(call).toMatchObject({
      session,
      bindConnectorRun: true,
      triggeredFrom: {
        source: "im",
        sessionId: "s-bound",
        deliveryTarget: platformBinding.deliveryTarget,
      },
    })
    expect(call.triggeredFrom).not.toHaveProperty("initiator")
    const delegate = call.planApprovalDelegate as (request: unknown) => Promise<unknown>
    await delegate({ planText: "plan", revision: 2 })
    expect(mockMakeDelegate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conversationRef: platformBinding.conversationRef,
        deliveryTarget: platformBinding.deliveryTarget,
      })
    )
    expect(mockMakeDelegate.mock.calls.at(-1)![0]).not.toHaveProperty("initiatorUserId")
  })

  it("starts the Squad under its parent and in the delivery worktree", async () => {
    await ensureAgentTeamStoreLoaded()
    const deps = createDefaultAgentTeamRunAdapterDeps()
    await deps.startTeam("team-1", "interactive", "KEY-1: Fix the thing", undefined, {
      authorityParentRunId: "execution:delegation:d1",
      delivery: { workingDir: "/managed/b1/app" },
    })
    expect(lastSquadStart()).toMatchObject({
      squadId: "team-1",
      authorityParentRunId: "execution:delegation:d1",
      delivery: { workingDir: "/managed/b1/app" },
    })
  })

  it("names why a Squad could not serve the delivery", async () => {
    await ensureAgentTeamStoreLoaded()
    const deps = createDefaultAgentTeamRunAdapterDeps()
    mockStartSquadRun.mockResolvedValueOnce({
      started: false,
      reason: "delivery_unsupported",
      deliveryRefusal: "multiple_writable_repositories",
    })
    await expect(
      deps.startTeam("team-1", "interactive", "KEY-1", undefined, {
        delivery: { workingDir: "/w" },
      })
    ).rejects.toThrow("squad run refused: delivery_unsupported (multiple_writable_repositories)")
  })

  it("mints nothing and asks nowhere for a desktop gesture", async () => {
    await ensureAgentTeamStoreLoaded()
    const deps = createDefaultAgentTeamRunAdapterDeps()
    sessionByKey.mockClear()
    await deps.startTeam("team-1", "interactive", "KEY-1: Fix the thing")
    expect(lastSquadStart()).toEqual({
      squadId: "team-1",
      goal: "KEY-1: Fix the thing",
      origin: "interactive",
      triggeredFrom: { source: "ui" },
    })
    expect(sessionByKey).not.toHaveBeenCalled()
  })
})

describe("squadStartSurfaceOf", () => {
  it("runs a wakeup as the scheduler's, a tracker start as a person's, and an IM press as IM", () => {
    expect(squadStartSurfaceOf("wakeup")).toEqual({ kind: "scheduler" })
    expect(squadStartSurfaceOf("interactive")).toEqual({ kind: "issue" })
    expect(squadStartSurfaceOf("plugin")).toEqual({ kind: "plugin" })
    expect(squadStartSurfaceOf("im")).toEqual({ kind: "im", triggeredFrom: { source: "im" } })
    const planApprovalDelegate = async () => ({ outcome: "approve" as const })
    const session = { id: "chat-1" } as never
    expect(
      squadStartSurfaceOf("im", {
        triggeredFrom: { source: "im", adapterId: "lark", conversationKey: "k" },
        planApprovalDelegate,
        session,
      })
    ).toEqual({
      kind: "im",
      triggeredFrom: { source: "im", adapterId: "lark", conversationKey: "k" },
      planApprovalDelegate,
      session,
    })
  })
})

describe("Squad live sessions and steer target (P2-02)", () => {
  it("exposes live teammate sessionIds newest first and excludes terminal children and triggering IM thread (P2-02, R1-M1)", async () => {
    const { deps } = makeDeps({
      getSquadRun: async () => ({
        ...squadRun("running"),
        executionConstraints: {
          triggeredFrom: { source: "im", sessionId: "s-im" },
        } as AgentTeamRunRecord["executionConstraints"],
      }),
      listChildRuns: async () =>
        [
          {
            id: "c1",
            runId: "run_team_1",
            teamId: "team-1",
            teammateId: "tm-1",
            taskId: "tt-1",
            repositoryId: "repo-1",
            status: "completed",
            attempt: 1,
            sessionId: "s-done",
            createdAt: 10,
            updatedAt: 100,
          },
          {
            id: "c2",
            runId: "run_team_1",
            teamId: "team-1",
            teammateId: "tm-2",
            taskId: "tt-1",
            repositoryId: "repo-1",
            status: "running",
            attempt: 1,
            sessionId: "s-live-old",
            createdAt: 20,
            updatedAt: 200,
          },
          {
            id: "c3",
            runId: "run_team_1",
            teamId: "team-1",
            teammateId: "tm-3",
            taskId: "tt-2",
            repositoryId: "repo-1",
            status: "queued",
            attempt: 1,
            sessionId: "s-live-new",
            createdAt: 30,
            updatedAt: 300,
          },
        ] as never[],
    })
    const adapter = createAgentTeamRunAdapter(deps)
    expect(
      await adapter.sessionIds!(run({ targetRef: { taskId: "tt-1", squadRunId: "run_team_1" } }))
    ).toEqual(["s-live-new", "s-live-old"])
  })

  it("returns steerTarget only while live children can receive guidance, and null when none or terminal (P2-02, R1-M2)", async () => {
    let status: AgentTeamRunRecord["status"] = "running"
    let children: unknown[] = []
    const { deps } = makeDeps({
      getSquadRun: async () => squadRun(status),
      listChildRuns: async () => children as never[],
    })
    const adapter = createAgentTeamRunAdapter(deps)
    const active = run({ targetRef: { taskId: "tt-1", squadRunId: "run_team_1" } })

    // No live children yet (planning/startup): not steerable.
    expect(await adapter.steerTarget!(active)).toBeNull()

    // Live child running: steerable via canonical Squad execution run.
    children = [
      {
        id: "c1",
        runId: "run_team_1",
        teamId: "team-1",
        teammateId: "tm-1",
        taskId: "tt-1",
        repositoryId: "repo-1",
        status: "running",
        attempt: 1,
        sessionId: "s-live",
        createdAt: 10,
        updatedAt: 100,
      },
    ]
    expect(await adapter.steerTarget!(active)).toEqual({ runId: "execution:team:run_team_1" })

    status = "completed"
    expect(await adapter.steerTarget!(active)).toBeNull()
    expect(await adapter.sessionIds!(active)).toEqual([])
  })

  it("legacy Squad lookup without squadRunId only binds to a run executing this issue's taskId (R1-L3)", async () => {
    const { deps } = makeDeps({
      listSquadRuns: async () => [
        { ...squadRun("running"), id: "run_unrelated", createdAt: 2_000 },
        { ...squadRun("running"), id: "run_ours", createdAt: 1_500 },
      ],
      listChildRuns: async (runId) =>
        runId === "run_ours"
          ? ([
              {
                id: "c-ours",
                runId: "run_ours",
                teamId: "team-1",
                teammateId: "tm-1",
                taskId: "tt-ours",
                repositoryId: "repo-1",
                status: "running",
                attempt: 1,
                sessionId: "s-ours",
                createdAt: 1_501,
                updatedAt: 1_502,
              },
            ] as never[])
          : ([
              {
                id: "c-other",
                runId: "run_unrelated",
                teamId: "team-1",
                teammateId: "tm-1",
                taskId: "tt-other",
                repositoryId: "repo-1",
                status: "running",
                attempt: 1,
                sessionId: "s-other",
                createdAt: 2_001,
                updatedAt: 2_002,
              },
            ] as never[]),
    })
    const adapter = createAgentTeamRunAdapter(deps)
    const legacy = run({ targetRef: { taskId: "tt-ours" } })
    expect(await adapter.sessionIds!(legacy)).toEqual(["s-ours"])
    expect(await adapter.steerTarget!(legacy)).toEqual({ runId: "execution:team:run_ours" })
  })
})
