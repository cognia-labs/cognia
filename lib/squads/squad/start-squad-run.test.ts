/**
 * Tests for the one launch seam. Every collaborator is injected so the test
 * never imports the heavy Agent-Team graph. What is pinned here is the ORDER
 * and the fail-closed posture: readiness, the one-live-run rule, transactional
 * record creation, then (and only then) the lifecycle.
 */

jest.mock("@/lib/execution/run-ledger", () => ({
  declareRunBudget: async () => {
    throw new Error("ledger unavailable")
  },
}))

import {
  mintSquadRunId,
  startSquadRun,
  type SquadRunRecordsSeed,
  type StartSquadRunDeps,
} from "./start-squad-run"
import type { ChatSession } from "@cognia/agent-config-types"
import type { WorkflowTriggeredFrom } from "@cognia/plugin-contract/types/workflow/visual"
import type { SquadReadiness } from "@/lib/squads/squad-readiness"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"

interface Harness {
  saved: AgentTeam[]
  runCalls: Array<Parameters<NonNullable<StartSquadRunDeps["runLifecycle"]>>[0]>
  updates: Array<{ squadId: string; updates: { task?: string } }>
  seeds: SquadRunRecordsSeed[]
  bindings: Array<{ executionRunId: string; projectId?: string; session: ChatSession }>
  deps: StartSquadRunDeps
}

const READY: SquadReadiness = { ready: true, blockers: [], evaluatedAt: 1 }

function harness(
  opts: {
    squadExists?: boolean
    readiness?: SquadReadiness
    liveRunId?: string
    recordsCreated?: boolean
    projectId?: string
  } = {}
) {
  const saved: Harness["saved"] = []
  const runCalls: Harness["runCalls"] = []
  const updates: Harness["updates"] = []
  const seeds: SquadRunRecordsSeed[] = []
  const bindings: Harness["bindings"] = []
  const squadExists = opts.squadExists ?? true
  const store = {
    getTeam: (id: string) =>
      squadExists
        ? {
            id,
            name: "S",
            task: "stored objective",
            ...(opts.projectId ? { projectId: opts.projectId } : {}),
            config: {
              resourcePolicy: { priority: 3, maxConcurrentChildren: 1 },
              environmentRef: { environmentId: "env-1", versionId: "env-1:v2" },
            },
          }
        : undefined,
    getTeammate: (id: string) => (id === "gone" ? undefined : { id, role: "teammate" }),
    getTeammates: () => [{ role: "teammate" }],
    getTeamTasks: () => [],
    updateTeam: (squadId: string, u: { task?: string }) => updates.push({ squadId, updates: u }),
    upsertTeam: (team: AgentTeam) => {
      saved.push(team)
    },
  }
  const deps: StartSquadRunDeps = {
    awaitRuntimeReady: async () => true,
    loadStore: async () => store,
    evaluateReadiness: async () => opts.readiness ?? READY,
    findLiveRun: async () => (opts.liveRunId ? { id: opts.liveRunId } : undefined),
    createRunRecords: async (seed) => {
      seeds.push(seed)
      return {
        executionRunId: `execution:team:${seed.runId}`,
        created: opts.recordsCreated ?? true,
      }
    },
    bindConnectorRun: async (input) => {
      bindings.push(input)
    },
    runLifecycle: async (input) => {
      runCalls.push(input)
      return { runId: input.runId, status: "completed" }
    },
    resolveSessionCwd: async () => "/work",
    resolveRemoteWorkspace: async () => null,
    now: () => 1_000,
  }
  return { saved, runCalls, updates, seeds, bindings, deps, store }
}

const chatTrigger: WorkflowTriggeredFrom = { source: "chat", sessionId: "s1" }

function session(): ChatSession {
  return { id: "s1", title: "T", createdAt: 1, updatedAt: 1 } as ChatSession
}

const start = (h: Harness, extra: Record<string, unknown> = {}) =>
  startSquadRun(
    { squadId: "squad-1", goal: "g", origin: "chat", triggeredFrom: chatTrigger, ...extra },
    h.deps
  )

describe("startSquadRun: fast failures", () => {
  it("carries a chat coordinator separately from a replacement request", async () => {
    const h = harness()
    expect(await start(h, { authorityParentRunId: "coordinator" })).toMatchObject({ started: true })
    expect(h.seeds[0]).toMatchObject({ authorityParentRunId: "coordinator" })
    expect(h.seeds[0]?.parentRunId).toBeUndefined()
    expect(h.seeds[0]?.launchedByRunId).toBeUndefined()
  })
  it("does not create or dispatch a replacement when stopping its parent is unconfirmed", async () => {
    const h = harness({ liveRunId: "parent" })
    const park = jest.fn(async () => undefined)
    h.deps.stopReplacedRun = async () => {
      throw new Error("stop_unconfirmed")
    }
    h.deps.parkFailedLaunch = park
    const result = await start(h, { parentRunId: "execution:team:parent" })
    expect(result.started).toBe(false)
    expect(h.seeds).toEqual([])
    expect(h.runCalls).toEqual([])
    expect(park).toHaveBeenCalledWith("parent", "stop_unconfirmed")
  })

  it("threads a host-only authorization through atomic run admission", async () => {
    const { LOCAL_PERSON_RUN } = await import("@/lib/execution/acting-authority")
    const h = harness()
    await start(h, { localAuthorization: LOCAL_PERSON_RUN })
    expect(h.seeds[0].localAuthorization).toBe(LOCAL_PERSON_RUN)
  })

  it("refuses with runtime_not_ready when the bootstrap has not finished, touching nothing", async () => {
    const h = harness()
    const result = await startSquadRun(
      { squadId: "squad-1", goal: "go", origin: "chat", triggeredFrom: { source: "ui" } },
      { ...h.deps, awaitRuntimeReady: async () => false }
    )
    expect(result).toEqual({ started: false, reason: "runtime_not_ready" })
    expect(h.seeds).toEqual([])
    expect(h.runCalls).toEqual([])
    expect(h.updates).toEqual([])
  })

  it("treats a readiness wait that throws as not ready", async () => {
    const h = harness()
    const result = await startSquadRun(
      { squadId: "squad-1", goal: "go", origin: "chat", triggeredFrom: { source: "ui" } },
      {
        ...h.deps,
        awaitRuntimeReady: async () => {
          throw new Error("boom")
        },
      }
    )
    expect(result.reason).toBe("runtime_not_ready")
    expect(h.seeds).toEqual([])
  })

  it("refuses a blank Squad id before touching a loader", async () => {
    const h = harness()
    const loadStore = jest.fn(h.deps.loadStore!)
    const res = await startSquadRun(
      { squadId: "   ", goal: "g", origin: "chat", triggeredFrom: chatTrigger },
      { ...h.deps, loadStore }
    )
    expect(res).toEqual({ started: false, reason: "no_squad_id" })
    expect(loadStore).not.toHaveBeenCalled()
  })

  it("reports a Squad the store does not have", async () => {
    const h = harness({ squadExists: false })
    expect(await start(h)).toEqual({ started: false, reason: "squad_not_found" })
    expect(h.runCalls).toHaveLength(0)
  })

  it("reports a loader failure instead of throwing at the caller", async () => {
    const res = await startSquadRun(
      { squadId: "squad-1", goal: "g", origin: "chat", triggeredFrom: chatTrigger },
      {
        loadStore: async () => {
          throw new Error("boom")
        },
      }
    )
    expect(res).toEqual({ started: false, reason: "dispatch_error" })
  })

  it("fails closed when the bound Character is gone", async () => {
    const h = harness()
    const res = await startSquadRun(
      {
        squadId: "squad-1",
        goal: "g",
        origin: "chat",
        triggeredFrom: chatTrigger,
        characterId: "x",
      },
      { ...h.deps, loadCharacter: async () => undefined }
    )
    expect(res).toMatchObject({ started: false, reason: "dispatch_error" })
    expect(h.runCalls).toHaveLength(0)
    expect(h.seeds).toHaveLength(0)
  })
})

describe("startSquadRun: readiness gate", () => {
  /** A blocked Squad stays visible and editable. It does not run. */
  it("refuses a Squad that is not ready, naming the blockers", async () => {
    const h = harness({
      readiness: {
        ready: false,
        blockers: [
          { code: "missing_environment_ref", action: "configure_environment" },
          { code: "no_teammates", action: "add_teammate" },
        ],
        evaluatedAt: 1,
      },
    })
    const res = await start(h)
    expect(res).toEqual({
      started: false,
      reason: "not_ready",
      blockers: [
        { code: "missing_environment_ref", action: "configure_environment" },
        { code: "no_teammates", action: "add_teammate" },
      ],
      squadName: "S",
    })
    expect(h.seeds).toHaveLength(0)
    expect(h.runCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })

  it("treats a readiness evaluator that throws as a dispatch error", async () => {
    const h = harness()
    h.deps.evaluateReadiness = async () => {
      throw new Error("db locked")
    }
    expect(await start(h)).toMatchObject({ started: false, reason: "dispatch_error" })
  })

  it("hands the roster to the evaluator, so an empty Squad is caught here", async () => {
    const h = harness()
    const evaluate = jest.fn(async () => READY)
    h.deps.evaluateReadiness = evaluate
    await start(h)
    expect(evaluate).toHaveBeenCalledWith(expect.objectContaining({ id: "squad-1" }), [
      { role: "teammate" },
    ])
  })
})

describe("startSquadRun: one live run per Squad", () => {
  it("never redispatches a settled idempotency key", async () => {
    const h = harness({ recordsCreated: false })
    expect(await start(h, { runId: "settled" })).toMatchObject({ duplicate: true })
    expect(h.runCalls).toHaveLength(0)
    expect(h.updates).toHaveLength(0)
  })
  it("returns the open run instead of forking a second one", async () => {
    const h = harness({ liveRunId: "run_team_open" })
    const res = await start(h)
    expect(res).toEqual({
      started: false,
      reason: "already_running",
      runId: "run_team_open",
      executionRunId: "execution:team:run_team_open",
      squadName: "S",
    })
    expect(h.seeds).toHaveLength(0)
    expect(h.runCalls).toHaveLength(0)
  })

  /** The same run id replayed is the same run, never a duplicate. */
  it("answers a replayed run id as a duplicate without dispatching again", async () => {
    const h = harness({ liveRunId: "run_team_same", recordsCreated: false })
    const res = await start(h, { runId: "run_team_same" })
    expect(res).toEqual({
      started: true,
      runId: "run_team_same",
      executionRunId: "execution:team:run_team_same",
      duplicate: true,
      squadName: "S",
    })
    expect(h.runCalls).toHaveLength(0)
  })
})

it("freezes who may approve the plan, so a retry asks the same people (H05)", async () => {
  const h = harness()
  await start(h, { requirePlanApprovalFloor: true, operatorOnlyPlanApproval: true })
  expect(h.seeds[0].executionConstraints).toMatchObject({
    requirePlanApprovalFloor: true,
    operatorOnlyPlanApproval: true,
  })
  const plain = harness()
  await start(plain)
  expect(plain.seeds[0].executionConstraints).not.toHaveProperty("operatorOnlyPlanApproval")
})

describe("startSquadRun: fail-closed record creation", () => {
  it("writes the records before firing the lifecycle, never after", async () => {
    const order: string[] = []
    const h = harness()
    const createRunRecords = h.deps.createRunRecords!
    h.deps.createRunRecords = async (seed) => {
      order.push("records")
      return createRunRecords(seed)
    }
    h.deps.runLifecycle = async (input) => {
      order.push("run")
      return { runId: input.runId, status: "completed" }
    }
    await start(h)
    expect(order).toEqual(["records", "run"])
  })

  it("starts nothing when the records cannot be written", async () => {
    const h = harness()
    h.deps.createRunRecords = async () => {
      throw new Error("quota")
    }
    const res = await start(h)
    expect(res).toEqual({ started: false, reason: "journal_failed", squadName: "S" })
    expect(h.runCalls).toHaveLength(0)
  })

  it("seeds the records with the Squad's workspace, priority, environment and conversation", async () => {
    const h = harness({ projectId: "ws-9" })
    await start(h, { session: session(), goal: "  ship the thing  " })
    expect(h.seeds).toEqual([
      expect.objectContaining({
        teamId: "squad-1",
        objective: "ship the thing",
        projectId: "ws-9",
        sessionId: "s1",
        origin: "chat",
        priority: 3,
        environmentVersionId: "env-1:v2",
        startedAt: 1_000,
      }),
    ])
  })

  it("falls back to the stored objective, then the name, for a blank goal", async () => {
    const h = harness()
    await start(h, { goal: "   " })
    expect(h.seeds[0]?.objective).toBe("stored objective")
    expect(h.updates).toHaveLength(0)
  })

  it("links a replacement to the run it replaces", async () => {
    const h = harness()
    await start(h, { parentRunId: "execution:team:old" })
    expect(h.seeds[0]?.parentRunId).toBe("execution:team:old")
  })

  it("links a launched run to the run that launched it, and refuses while the Squad is busy", async () => {
    const h = harness()
    await start(h, { launchedByRunId: "execution:team:launcher" })
    expect(h.seeds[0]).toMatchObject({ launchedByRunId: "execution:team:launcher" })
    expect(h.seeds[0]?.parentRunId).toBeUndefined()

    // A launch is not a replacement: a live run still holds the Squad.
    const busy = harness({ liveRunId: "live" })
    expect(await start(busy, { launchedByRunId: "execution:team:launcher" })).toMatchObject({
      started: false,
      reason: "already_running",
      runId: "live",
    })
    expect(busy.seeds).toEqual([])
  })

  it("keeps a replacement's parent the replaced run when a launcher is also named", async () => {
    const h = harness()
    await start(h, {
      parentRunId: "execution:team:old",
      launchedByRunId: "execution:team:launcher",
    })
    expect(h.seeds[0]?.parentRunId).toBe("execution:team:old")
    expect(h.seeds[0]?.launchedByRunId).toBeUndefined()
  })

  it("returns the canonical replacement identity when a parent restart is replayed", async () => {
    const h = harness({ liveRunId: "canonical-replacement" })
    h.deps.createRunRecords = async () => ({
      runId: "canonical-replacement",
      executionRunId: "execution:team:canonical-replacement",
      created: false,
    })
    expect(await start(h, { parentRunId: "execution:team:parent" })).toMatchObject({
      runId: "canonical-replacement",
      executionRunId: "execution:team:canonical-replacement",
      duplicate: true,
    })
    expect(h.runCalls).toHaveLength(0)
  })

  it("keeps replacement record metadata aligned with the frozen environment", async () => {
    const h = harness()
    await start(h, {
      executionConstraints: {
        version: 1,
        origin: "interactive",
        triggeredFrom: { source: "ui" },
        requirePlanApprovalFloor: false,
        teamConfig: {
          environmentRef: { environmentId: "original-env", versionId: "original:v1" },
          resourcePolicy: { priority: 9, maxConcurrentChildren: 1 },
        },
      },
    })
    expect(h.seeds[0]).toMatchObject({ environmentVersionId: "original:v1", priority: 9 })
  })

  it("records the run without a session, so an uncarded run is still listable", async () => {
    const h = harness()
    const res = await start(h)
    expect(res.started).toBe(true)
    expect(h.seeds[0]).not.toHaveProperty("sessionId")
    expect(h.bindings).toHaveLength(0)
  })
})

describe("startSquadRun: connector binding", () => {
  it("binds the run to the conversation only when asked, after the records", async () => {
    const h = harness({ projectId: "ws-1" })
    await start(h, { session: session(), bindConnectorRun: true })
    expect(h.bindings).toEqual([
      {
        executionRunId: h.seeds[0] && `execution:team:${h.seeds[0].runId}`,
        projectId: "ws-1",
        session: session(),
      },
    ])
  })

  it("does not bind a chat turn, which renders the run inline", async () => {
    const h = harness()
    await start(h, { session: session() })
    expect(h.bindings).toHaveLength(0)
  })

  it("never lets a binding failure reject the dispatch", async () => {
    const h = harness()
    h.deps.bindConnectorRun = async () => {
      throw new Error("no adapter")
    }
    const res = await start(h, { session: session(), bindConnectorRun: true })
    expect(res.started).toBe(true)
    expect(h.runCalls).toHaveLength(1)
  })
})

describe("startSquadRun: launching", () => {
  it("seeds the objective and hands the lifecycle its origin, trigger and run id", async () => {
    const h = harness()
    const res = await start(h, { goal: "  ship the thing  " })
    expect(res.started).toBe(true)
    expect(res.runId).toMatch(/^run_team_[0-9a-f]{12}$/)
    expect(res.executionRunId).toBe(`execution:team:${res.runId}`)
    expect(h.updates).toEqual([{ squadId: "squad-1", updates: { task: "ship the thing" } }])
    expect(h.runCalls).toEqual([
      expect.objectContaining({
        teamId: "squad-1",
        runId: res.runId,
        origin: "chat",
        triggeredFrom: chatTrigger,
      }),
    ])
  })

  // ADR-0248: whose run it is goes to this launch only. The frozen authority a
  // recovery restarts from never carries it, so a recovery is derived.
  it("hands a person's origin to this launch, never to the frozen authority", async () => {
    const h = harness()
    await start(h, { executionOrigin: "person" })
    expect(h.runCalls[0]).toHaveProperty("executionOrigin", "person")
    expect(JSON.stringify(h.seeds[0])).not.toContain("executionOrigin")
    const h2 = harness()
    await start(h2)
    expect(h2.runCalls[0]).not.toHaveProperty("executionOrigin")
  })

  it("reports the Squad's name so a caller need not import the store", async () => {
    const h = harness()
    expect((await start(h)).squadName).toBe("S")
  })

  it("honours a pre-minted run id so a caller can close over it", async () => {
    const h = harness()
    const res = await start(h, { runId: "run_team_preminted" })
    expect(res.runId).toBe("run_team_preminted")
    expect(h.runCalls[0]!.runId).toBe("run_team_preminted")
    expect(h.seeds[0]!.runId).toBe("run_team_preminted")
  })

  it("passes the approval channel, floor, ceiling and ultracode through only when supplied", async () => {
    const h = harness()
    const delegate = jest.fn()
    await start(h, {
      planApprovalDelegate: delegate,
      requirePlanApprovalFloor: true,
      ultracode: true,
      permissionCeiling: { permissionMode: "default" },
    })
    expect(h.runCalls[0]).toMatchObject({
      planApprovalDelegate: delegate,
      requirePlanApprovalFloor: true,
      ultracode: true,
      permissionCeiling: { permissionMode: "default" },
    })
    const h2 = harness()
    await start(h2)
    expect(h2.runCalls[0]).not.toHaveProperty("planApprovalDelegate")
    expect(h2.runCalls[0]?.requirePlanApprovalFloor).toBe(false)
    expect(h2.runCalls[0]).not.toHaveProperty("ultracode")
  })

  it("freezes effective team restrictions and environment without copying credentials", async () => {
    const h = harness()
    const store = await h.deps.loadStore!()
    const baseTeam = h.store.getTeam("squad-1")!
    const team = {
      ...baseTeam,
      config: {
        ...baseTeam.config,
        // No longer a field of the team config, but older stored rows still
        // carry it: a stray credential must never be frozen into the run.
        defaultApiKey: "private-key",
        defaultPermissionMode: "plan",
        disallowedTools: ["Write"],
        requirePlanApproval: true,
        workingDir: "/original",
      },
    }
    h.deps.loadStore = async () => ({ ...store, getTeam: () => team })
    await start(h, { permissionCeiling: { permissionMode: "acceptEdits" } })
    const saved = h.seeds[0].executionConstraints!
    expect(saved).toMatchObject({
      permissionCeiling: { permissionMode: "plan", disallowedTools: ["Write"] },
      requirePlanApprovalFloor: true,
      teamConfig: { workingDir: "/original", environmentRef: { versionId: "env-1:v2" } },
    })
    expect(JSON.stringify(saved)).not.toContain("private-key")
    team.config.disallowedTools!.push("Bash")
    expect(saved.permissionCeiling?.disallowedTools).toEqual(["Write"])
  })

  it("hands the conversation's working directory to the lifecycle", async () => {
    const h = harness()
    await start(h, { session: session() })
    expect(h.runCalls[0]!.sessionWorkingDir).toBe("/work")
  })

  it("omits the working directory when the resolver fails", async () => {
    const h = harness()
    h.deps.resolveSessionCwd = async () => {
      throw new Error("no cwd")
    }
    await start(h, { session: session() })
    expect(h.runCalls[0]).not.toHaveProperty("sessionWorkingDir")
  })

  it("resolves the bound Character into an entry persona", async () => {
    const h = harness()
    h.deps.loadCharacter = async (id) => ({ id, name: "Ada", systemPrompt: "be Ada" })
    await start(h, { characterId: "char-1" })
    expect(h.runCalls[0]!.entryPersona).toEqual({
      id: "char-1",
      name: "Ada",
      systemPrompt: "be Ada",
    })
  })

  it("does not reject when the lifecycle itself throws", async () => {
    const h = harness()
    h.deps.runLifecycle = async () => {
      throw new Error("engine down")
    }
    const res = await start(h)
    expect(res.started).toBe(true)
  })
})

describe("startSquadRun: a delivery's run (ADR-0264 §5)", () => {
  const DELIVERY = { workingDir: "/managed/b1/app" }

  function withConfig(h: ReturnType<typeof harness>, config: Record<string, unknown>) {
    const base = h.store.getTeam("squad-1")!
    h.deps.loadStore = async () => ({
      ...h.store,
      getTeam: () => ({ ...base, config: { ...base.config, ...config } }),
    })
  }

  it("freezes the delivery worktree, merge-all into its branch, ultracode off and the Host pin", async () => {
    const h = harness()
    withConfig(h, {
      workingDir: "/repos/app",
      githubDeliveryPolicy: {
        enabled: true,
        stackedPullRequests: true,
        minLayers: 1,
        maxLayers: 2,
        mergeMode: "approved-bottom-up",
      },
    })
    const result = await start(h, {
      delivery: DELIVERY,
      ultracode: true,
      authorityParentRunId: "execution:delegation:d1",
    })
    expect(result.started).toBe(true)
    const frozen = h.seeds[0].executionConstraints!
    expect(frozen).toMatchObject({
      ultracode: false,
      colocateTeammates: true,
      teamConfig: {
        workingDir: "/managed/b1/app",
        environmentRef: { versionId: "env-1:v2" },
        workspaceIsolation: {
          enabled: true,
          reconcile: "merge-all",
          baseRef: "HEAD",
          integration: { target: "base" },
        },
      },
    })
    expect(frozen.teamConfig).not.toHaveProperty("githubDeliveryPolicy")
    expect(h.seeds[0]).toMatchObject({ authorityParentRunId: "execution:delegation:d1" })
    expect(h.runCalls[0]).toMatchObject({ ultracode: false, colocateTeammates: true })
  })

  it("freezes a stacked layer's rework onto that layer's branch (R08)", async () => {
    const h = harness()
    withConfig(h, {
      workingDir: "/repos/app",
      githubDeliveryPolicy: {
        enabled: true,
        stackedPullRequests: true,
        minLayers: 1,
        maxLayers: 2,
        mergeMode: "approved-bottom-up",
      },
    })
    const stackLayer = { repositoryId: "primary", branch: "agent/run-1/stack/001-a" }
    const result = await start(h, { stackLayer, taskScope: ["t9"], ultracode: true })
    expect(result.started).toBe(true)
    const frozen = h.seeds[0].executionConstraints!
    expect(frozen).toMatchObject({
      ultracode: false,
      taskScope: ["t9"],
      teamConfig: {
        workspaceIsolation: {
          enabled: true,
          reconcile: "merge-all",
          baseRef: stackLayer.branch,
          integration: { target: "branch", branch: stackLayer.branch },
        },
      },
    })
    // It lands on an open pull request's branch, so it opens no stack of its own.
    expect(frozen.teamConfig).not.toHaveProperty("githubDeliveryPolicy")
  })

  it("refuses a Squad that writes to several repositories, writing nothing", async () => {
    const h = harness()
    withConfig(h, {
      repositories: [
        { id: "app", role: "primary", path: "/repos/app", writable: true },
        { id: "sdk", role: "dependency", path: "/repos/sdk", writable: true },
      ],
    })
    expect(await start(h, { delivery: DELIVERY })).toEqual({
      started: false,
      reason: "delivery_unsupported",
      deliveryRefusal: "multiple_writable_repositories",
      squadName: "S",
    })
    expect(h.seeds).toEqual([])
    expect(h.runCalls).toEqual([])
  })

  it("leaves already-frozen constraints alone", async () => {
    const h = harness()
    const executionConstraints = {
      version: 1 as const,
      origin: "chat",
      triggeredFrom: chatTrigger,
      requirePlanApprovalFloor: false,
      teamConfig: { workingDir: "/frozen" },
    }
    await start(h, { delivery: DELIVERY, executionConstraints })
    expect(h.seeds[0].executionConstraints).toEqual(executionConstraints)
    expect(h.runCalls[0]).not.toHaveProperty("colocateTeammates")
  })

  it("freezes the tasks a run is for and takes the task graph over ultracode", async () => {
    const h = harness()
    await start(h, { taskScope: ["t9"], ultracode: true })
    expect(h.seeds[0].executionConstraints).toMatchObject({ taskScope: ["t9"], ultracode: false })
    expect(h.seeds[0].executionConstraints).not.toHaveProperty("colocateTeammates")
    expect(h.runCalls[0]).toMatchObject({ taskScope: ["t9"], ultracode: false })
  })

  it("adds nothing to a run outside a delivery", async () => {
    const h = harness()
    await start(h)
    expect(h.seeds[0].executionConstraints).not.toHaveProperty("colocateTeammates")
    expect(h.runCalls[0]).not.toHaveProperty("colocateTeammates")
  })
})

/** A plugin's ad-hoc team: a refused start leaves the stored Squad as it was. */
describe("startSquadRun: a Squad the caller brings", () => {
  const policy = {
    enabled: true,
    stackedPullRequests: true,
    minLayers: 2,
    maxLayers: 10,
    mergeMode: "approved-bottom-up" as const,
  }
  const definition = {
    id: "squad-1",
    name: "Ad hoc",
    task: "brought objective",
    teammateIds: ["m1", "gone"],
    config: { githubDeliveryPolicy: policy, repositories: [{ id: "r", path: "/brought" }] },
  } as unknown as AgentTeam

  it("judges and freezes what was brought, then saves it before the lifecycle", async () => {
    const h = harness()
    const evaluate = jest.fn(async () => READY)
    h.deps.evaluateReadiness = evaluate
    const savedAtStart: number[] = []
    const run = h.deps.runLifecycle!
    h.deps.runLifecycle = async (input) => {
      savedAtStart.push(h.saved.length)
      return run(input)
    }
    const res = await start(h, { goal: "", definition })
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(res).toMatchObject({ started: true, squadName: "Ad hoc" })
    expect(evaluate).toHaveBeenCalledWith(expect.objectContaining({ name: "Ad hoc" }), [
      { id: "m1", role: "teammate" },
    ])
    expect(h.seeds[0]).toMatchObject({
      objective: "brought objective",
      executionConstraints: { teamConfig: { repositories: [{ id: "r", path: "/brought" }] } },
    })
    expect(h.saved).toEqual([definition])
    expect(savedAtStart).toEqual([1])
  })

  it("saves the goal with it instead of writing the stored Squad", async () => {
    const h = harness()
    await start(h, { goal: "ship it", definition })
    expect(h.saved).toEqual([{ ...definition, task: "ship it" }])
    expect(h.updates).toEqual([])
  })

  it("runs a Squad no store has yet", async () => {
    const h = harness({ squadExists: false })
    expect(await start(h, { goal: "", definition })).toMatchObject({ started: true })
    expect(h.saved).toHaveLength(1)
  })

  it.each([
    ["it is not ready", { readiness: { ready: false, blockers: [], evaluatedAt: 1 } }, {}],
    ["a run of the Squad is live", { liveRunId: "live" }, {}],
    [
      "another start won the admission",
      {},
      {
        createRunRecords: async () => {
          throw Object.assign(new Error("conflict"), { name: "SquadRunConflictError", runId: "x" })
        },
      },
    ],
    [
      "the records cannot be written",
      {},
      {
        createRunRecords: async () => {
          throw new Error("quota")
        },
      },
    ],
  ])("saves nothing when %s", async (_label, opts, deps) => {
    const h = harness(opts)
    Object.assign(h.deps, deps)
    expect(await start(h, { goal: "ship it", definition })).toMatchObject({ started: false })
    expect(h.saved).toEqual([])
    expect(h.updates).toEqual([])
    expect(h.runCalls).toEqual([])
  })

  it("saves nothing when the run's budget cannot be declared", async () => {
    const h = harness()
    const park = jest.fn(async () => undefined)
    h.deps.parkFailedLaunch = park
    expect(await start(h, { definition, maxBudgetUsd: 1 })).toMatchObject({ started: false })
    expect(park).toHaveBeenCalledWith(expect.any(String), "budget_declaration_failed")
    expect(h.saved).toEqual([])
    expect(h.updates).toEqual([])
  })

  it("parks the run when the store refuses it", async () => {
    const h = harness()
    const park = jest.fn(async () => undefined)
    h.deps.parkFailedLaunch = park
    h.store.upsertTeam = () => {
      throw new Error("store full")
    }
    expect(await start(h, { definition })).toMatchObject({
      started: false,
      reason: "dispatch_error",
    })
    expect(park).toHaveBeenCalledWith(expect.any(String), "launch_failed")
    expect(h.runCalls).toEqual([])
  })

  it("never runs under a delivery consent it wrote itself (ADR-0239)", async () => {
    const h = harness()
    const consent = { by: "local-user" as const, at: 1, repositoryPaths: ["/brought"] }
    const forged = {
      ...definition,
      config: { ...definition.config, githubDeliveryPolicy: { ...policy, consent } },
    }
    await start(h, { definition: forged })
    expect(h.seeds[0]?.executionConstraints?.teamConfig?.githubDeliveryPolicy).toEqual(policy)
    expect(h.saved[0]?.config.githubDeliveryPolicy).toEqual(policy)
  })
})

describe("mintSquadRunId", () => {
  it("produces the id shape the execution bridge and run list expect", () => {
    expect(mintSquadRunId()).toMatch(/^run_team_[0-9a-f]{12}$/)
  })
})

describe("startSquadRun: a conversation in an SSH workspace (ADR-0082, 2026-12-17)", () => {
  const BINDING = { kind: "ssh" as const, profileId: "ssh-1", remoteRoot: "/srv/app" }

  it("never falls back to a local checkout for a lost graph lease or an untrusted selection", async () => {
    const h = harness()
    const cwd = jest.fn(async () => "/local")
    h.deps.resolveSessionCwd = cwd
    h.deps.resolveRemoteWorkspace = async () => null
    for (const extra of [
      { session: { ...session(), workflowSelectionRequired: true } },
      { session: session(), workflowWorkspaceId: "external" },
    ])
      expect(await start(h, extra)).toMatchObject({
        started: false,
        reason: "workspace_unreadable",
      })
    expect(cwd).not.toHaveBeenCalled()
    expect(h.runCalls).toHaveLength(0)
  })

  it("judges readiness for the folder, freezes it with the run, and runs there", async () => {
    const h = harness()
    const read = jest.fn(async () => BINDING)
    const evaluate = jest.fn(async () => READY)
    const cwd = jest.fn(async () => "/work")
    h.deps.resolveRemoteWorkspace = read
    h.deps.evaluateReadiness = evaluate
    h.deps.resolveSessionCwd = cwd
    // A child launch or a retry carries only the id: the row is read for it.
    expect(await start(h, { session: { id: "s1" } as ChatSession })).toMatchObject({
      started: true,
    })
    expect(read).toHaveBeenCalledWith("s1")
    expect(evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ id: "squad-1" }),
      expect.any(Array),
      BINDING
    )
    expect(h.seeds[0].executionConstraints).toMatchObject({ remoteWorkspace: BINDING })
    // The conversation has no local directory to fall back on.
    expect(h.seeds[0].executionConstraints).not.toHaveProperty("sessionWorkingDir")
    expect(cwd).not.toHaveBeenCalled()
    expect(h.runCalls[0]).toMatchObject({ remoteWorkspace: BINDING })
  })

  it("refuses with the folder's blockers, writing nothing", async () => {
    const blockers = [
      { code: "remote_workspace_untrusted" as const, action: "trust_remote_folder" as const },
    ]
    const h = harness({ readiness: { ready: false, blockers, evaluatedAt: 1 } })
    h.deps.resolveRemoteWorkspace = async () => BINDING
    expect(await start(h, { session: session() })).toMatchObject({
      started: false,
      reason: "not_ready",
      blockers,
    })
    expect(h.seeds).toEqual([])
    expect(h.runCalls).toEqual([])
  })

  it("refuses when the conversation cannot be read to tell, before judging anything", async () => {
    const h = harness()
    const evaluate = jest.fn(async () => READY)
    h.deps.evaluateReadiness = evaluate
    h.deps.resolveRemoteWorkspace = async () => {
      throw new Error("database closed")
    }
    expect(await start(h, { session: session() })).toMatchObject({
      started: false,
      reason: "workspace_unreadable",
    })
    expect(evaluate).not.toHaveBeenCalled()
    expect(h.seeds).toEqual([])
    expect(h.runCalls).toEqual([])
  })

  it("restarts a run in the folder it froze, without reading the conversation again", async () => {
    const h = harness()
    const read = jest.fn(async () => null)
    const evaluate = jest.fn(async () => READY)
    h.deps.resolveRemoteWorkspace = read
    h.deps.evaluateReadiness = evaluate
    const executionConstraints = {
      version: 1 as const,
      origin: "chat",
      triggeredFrom: chatTrigger,
      requirePlanApprovalFloor: false,
      teamConfig: {},
      sessionId: "s1",
      remoteWorkspace: BINDING,
    }
    await start(h, { session: session(), executionConstraints })
    expect(read).not.toHaveBeenCalled()
    expect(evaluate).toHaveBeenCalledWith(expect.anything(), expect.any(Array), BINDING)
    expect(h.seeds[0].executionConstraints).toEqual(executionConstraints)
    expect(h.runCalls[0]).toMatchObject({ remoteWorkspace: BINDING })
  })

  it("refuses a restart whose frozen folder is not a binding", async () => {
    const h = harness()
    const executionConstraints = {
      version: 1 as const,
      origin: "chat",
      triggeredFrom: chatTrigger,
      requirePlanApprovalFloor: false,
      teamConfig: {},
      remoteWorkspace: { kind: "ssh", profileId: "ssh-1", remoteRoot: "relative/app" },
    }
    expect(await start(h, { executionConstraints })).toMatchObject({
      started: false,
      reason: "dispatch_error",
    })
    expect(h.seeds).toEqual([])
    expect(h.runCalls).toEqual([])
  })

  it("starts a local conversation's run as before, with no folder", async () => {
    const h = harness()
    expect(await start(h, { session: session() })).toMatchObject({ started: true })
    expect(h.seeds[0].executionConstraints).not.toHaveProperty("remoteWorkspace")
    expect(h.seeds[0].executionConstraints).toMatchObject({ sessionWorkingDir: "/work" })
    expect(h.runCalls[0]).not.toHaveProperty("remoteWorkspace")
  })
})
