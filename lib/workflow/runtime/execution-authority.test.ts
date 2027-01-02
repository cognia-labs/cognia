import Dexie from "dexie"
import { DEFAULT_WORKFLOW_SETTINGS } from "@cognia/plugin-contract/types/workflow/visual"
import "../nodes/triggers"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { listRunEvents } from "@/lib/workflow/runtime/event-log"
import { createWorkflow, updateWorkflow } from "@/lib/db/workflows"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { cancelWorkflowRun } from "./cancel-run"
import {
  __resetTeamWorkflowNodesForTesting,
  installTeamWorkflowNodes,
  type TeamWorkflowNodes,
} from "../nodes/teams/team-runtime-port"
import {
  invocationId,
  createWorkflowDependencyLockForVersion,
  createPublishedWorkflowDependencyBinding,
  executeDeployedWorkflow,
  resumeAdmittedRun,
  retryWorkflowRun,
} from "./execution-authority"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterEach(__resetTeamWorkflowNodesForTesting)
afterAll(dbFixture.dispose)

async function pausedConnectorInput() {
  const workflow = await createWorkflow({
    name: "Cancelled paused observer",
    nodes: [
      {
        id: "in",
        type: "trigger.connector.inbound",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Inbound", params: { adapterId: "adapter" } },
      },
    ],
    edges: [],
  })
  await publishWorkflow(workflow.id, 10)
  await getDb().conversationOverrides.put({
    id: "cancel-control",
    conversationKey: "lark:adapter:cancel-chat",
    sessionId: "s",
    automationPaused: true,
    createdAt: 1,
    updatedAt: 1,
  })
  return {
    workflowId: workflow.id,
    entrypoint: "trigger" as const,
    caller: "im",
    triggerKind: "trigger.connector.inbound" as const,
    triggerId: "in",
    triggerBinding: { conversationKey: "lark:adapter:cancel-chat", adapterId: "adapter" },
    triggerOriginAt: 10,
    payload: {},
    idempotencyKey: "cancel-paused",
  }
}

async function withinWaitDeadline<T>(promise: Promise<T>): Promise<T> {
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("Paused wait did not settle")), 1_000)
      }),
    ])
  } finally {
    if (deadline) clearTimeout(deadline)
  }
}

function observeWaitListener(signal: AbortSignal) {
  let markListening!: () => void
  const ready = new Promise<void>((resolve) => {
    markListening = resolve
  })
  const original = signal.addEventListener.bind(signal)
  const added = jest
    .spyOn(signal, "addEventListener")
    .mockImplementation((type, listener, options) => {
      original(type, listener, options)
      if (type === "abort") markListening()
    })
  return { ready, restore: () => added.mockRestore() }
}

describe("ExecutionAuthority", () => {
  it.each(["caller", "run"])(
    "settles paused admission on %s cancellation without starting an executor",
    async (kind) => {
      const input = await pausedConnectorInput()
      const controller = new AbortController()
      const execution = executeDeployedWorkflow({ ...input, signal: controller.signal })
      const observed = execution.then(
        () => ({ kind: "resolved" }),
        (error: Error) => ({ kind: "rejected", message: error.message })
      )
      for (let n = 0; n < 100 && (await getDb().workflowRuns.count()) === 0; n++)
        await new Promise((resolve) => setTimeout(resolve, 5))
      const [pending] = await getDb().workflowRuns.toArray()
      expect(pending?.status).toBe("pending")
      if (kind === "caller") controller.abort(new Error("caller stopped"))
      else await cancelWorkflowRun(pending.id, "explicit cancellation")
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        const outcome = await Promise.race([
          observed,
          new Promise((resolve) => {
            deadline = setTimeout(() => resolve({ kind: "timeout" }), 1_000)
          }),
        ])
        expect(outcome).toMatchObject({
          kind: "rejected",
          message: expect.stringMatching(kind === "caller" ? /caller stopped/ : /cancelled/),
        })
        expect(await getDb().workflowRunEvents.count()).toBe(0)
      } finally {
        if (deadline) clearTimeout(deadline)
        await getDb().conversationOverrides.update("cancel-control", { automationPaused: false })
        await observed
      }
      const retry = await executeDeployedWorkflow(input)
      expect(retry.runId).toBe(pending.id)
      expect(retry.result.status).toBe(kind === "caller" ? "succeeded" : "cancelled")
      expect(await getDb().workflowRuns.count()).toBe(1)
    }
  )

  it.each(["caller", "run"])("settles paused orphan recovery on %s cancellation", async (kind) => {
    const input = await pausedConnectorInput()
    const owner = new AbortController()
    const ownerListener = observeWaitListener(owner.signal)
    const first = executeDeployedWorkflow({ ...input, signal: owner.signal })
    const firstResult = first.catch((error: Error) => error)
    await withinWaitDeadline(ownerListener.ready)
    owner.abort(new Error("driver stopped"))
    expect(await withinWaitDeadline(firstResult)).toMatchObject({ message: "driver stopped" })
    ownerListener.restore()
    const [pending] = await getDb().workflowRuns.toArray()
    expect(pending.status).toBe("pending")
    const recovery = new AbortController()
    const listener = observeWaitListener(recovery.signal)
    const next = executeDeployedWorkflow({ ...input, signal: recovery.signal })
    const result = next.catch((error: Error) => error)
    try {
      await withinWaitDeadline(listener.ready)
      if (kind === "caller") recovery.abort(new Error("recovery stopped"))
      else await cancelWorkflowRun(pending.id, "stop recovered run")
      expect(await withinWaitDeadline(result)).toMatchObject({
        message: expect.stringMatching(kind === "caller" ? /recovery stopped/ : /cancelled/),
      })
      expect(await getDb().workflowRunEvents.count()).toBe(0)
      expect(await getDb().workflowRuns.count()).toBe(1)
    } finally {
      recovery.abort()
      listener.restore()
      await getDb().conversationOverrides.update("cancel-control", { automationPaused: false })
      await result
    }
    const resumed = await executeDeployedWorkflow(input)
    expect(resumed.runId).toBe(pending.id)
    expect(resumed.result.status).toBe(kind === "caller" ? "succeeded" : "cancelled")
  })

  it("keeps concurrent reuse behind the conversation pause gate", async () => {
    const workflow = await createWorkflow({
      name: "Paused observer",
      nodes: [
        {
          id: "in",
          type: "trigger.connector.inbound",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Inbound", params: { adapterId: "adapter" } },
        },
      ],
      edges: [],
    })
    await publishWorkflow(workflow.id, 10)
    await getDb().conversationOverrides.put({
      id: "control",
      conversationKey: "lark:adapter:chat",
      sessionId: "s",
      automationPaused: true,
      createdAt: 1,
      updatedAt: 1,
    })
    const input = {
      workflowId: workflow.id,
      entrypoint: "trigger" as const,
      caller: "im",
      triggerKind: "trigger.connector.inbound" as const,
      triggerId: "in",
      triggerBinding: { conversationKey: "lark:adapter:chat", adapterId: "adapter" },
      triggerOriginAt: 10,
      payload: {},
      idempotencyKey: "paused-event",
    }
    const first = executeDeployedWorkflow(input)
    for (let n = 0; n < 100 && (await getDb().workflowRuns.count()) === 0; n++)
      await new Promise((resolve) => setTimeout(resolve, 5))
    const second = executeDeployedWorkflow(input)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect((await getDb().workflowRuns.toArray()).map((row) => row.status)).toEqual(["pending"])
    await getDb().conversationOverrides.update("control", { automationPaused: false })
    const results = await Promise.all([first, second])
    expect(results[0].runId).toBe(results[1].runId)
    expect(results[0].result.error).toBeUndefined()
    expect(results[0].result).toMatchObject({ status: "succeeded" })
  })

  it("deduplicates concurrent version-bound approvals", async () => {
    const workflow = await createWorkflow({ name: "Approved" })
    const first = await publishWorkflow(workflow.id, 10)
    const lockedDependency = await createPublishedWorkflowDependencyBinding(workflow.id)
    await updateWorkflow(workflow.id, { name: "Changed" })
    await publishWorkflow(workflow.id, 20)
    const input = {
      workflowId: workflow.id,
      entrypoint: "skill" as const,
      caller: "im",
      triggerKind: "trigger.manual" as const,
      payload: {},
      idempotencyKey: "concurrent-approval",
      lockedDependency,
    }
    const results = await Promise.all([
      executeDeployedWorkflow(input),
      executeDeployedWorkflow(input),
    ])
    expect(results[0].runId).toBe(results[1].runId)
    expect(await getDb().workflowInvocations.count()).toBe(1)
    expect(await getDb().workflowRuns.count()).toBe(1)
    expect((await getDb().workflowRuns.get(results[0].runId))?.versionId).toBe(first.versionId)
  })

  it("rejects a published admission when another active run owns the workflow capacity", async () => {
    const workflow = await createWorkflow({
      name: "Capacity guarded",
      nodes: [],
      edges: [],
    })
    await updateWorkflow(workflow.id, { settings: { ...workflow.settings, concurrency: 1 } })
    await publishWorkflow(workflow.id, 10)
    await getDb().workflowRuns.put({
      id: "active",
      workflowId: workflow.id,
      status: "waiting",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      workflowSnapshot: workflow,
      startedAt: 1,
    })
    await expect(
      executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "trigger",
        caller: "test",
        triggerKind: "trigger.manual",
        payload: {},
      })
    ).rejects.toMatchObject({ code: "workflow-concurrency-limit" })
    expect(await getDb().workflowInvocations.count()).toBe(0)
    expect(await getDb().workflowRuns.count()).toBe(1)
    await getDb().workflowRuns.update("active", { status: "cancelled" })
    await expect(
      executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "trigger",
        caller: "test",
        triggerKind: "trigger.manual",
        payload: {},
      })
    ).resolves.toMatchObject({ result: { status: "succeeded" } })
  })

  // A delete that lands between the lookup and the admission used to let one run through.
  it("admits nothing through a deployment closed after it was looked up", async () => {
    const workflow = await createWorkflow({ name: "Deleted meanwhile", nodes: [], edges: [] })
    const { deploymentId } = await publishWorkflow(workflow.id, 10)
    const db = getDb()
    const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>
    const race = jest
      .spyOn(db, "transaction")
      .mockImplementationOnce(((...args: unknown[]) =>
        db.workflowDeployments
          .update(deploymentId, { status: "disabled" })
          .then(() => transaction(...args))) as never)
    try {
      await expect(
        executeDeployedWorkflow({
          workflowId: workflow.id,
          entrypoint: "trigger",
          caller: "test",
          triggerKind: "trigger.manual",
          payload: {},
        })
      ).rejects.toMatchObject({ code: "deployment-not-found" })
      expect(race).toHaveBeenCalled()
    } finally {
      race.mockRestore()
    }
    expect(await db.workflowInvocations.count()).toBe(0)
    expect(await db.workflowRuns.count()).toBe(0)
  })

  it("T005 leaves the original reservation pending when activation changes before the driver starts", async () => {
    const workflow = await createWorkflow({ name: "Scheduled admission", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const request = {
      workflowId: workflow.id,
      entrypoint: "trigger" as const,
      caller: "scheduler:run-now",
      idempotencyKey: "stale-owner",
      triggerKind: "trigger.manual" as const,
      payload: {},
    }
    const interrupted = {
      ...request,
      onAdmitted: () => {
        activateAccountDatabase("workflow-other")
        clearAccountDatabaseSelection()
      },
    }
    await expect(executeDeployedWorkflow(interrupted)).rejects.toMatchObject({
      code: "database_scope_changed",
    })
    await expect(executeDeployedWorkflow(interrupted)).rejects.toMatchObject({
      code: "database_scope_changed",
    })
    const [run] = await getDb().workflowRuns.toArray()
    expect(run?.status).toBe("pending")
    expect((await getDb().workflowInvocations.toArray())[0]?.status).toBe("admitted")
    await expect(executeDeployedWorkflow(request)).resolves.toMatchObject({
      reused: true,
      runId: run.id,
      result: { status: "succeeded" },
    })
  })

  it("T005 keeps a workflow pending if its activation closes while the driver claims the invocation", async () => {
    const workflow = await createWorkflow({ name: "Scheduled driver", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const invocations = getDb().workflowInvocations
    const afterClaim = () => {
      invocations.hook("updating").unsubscribe(afterClaim)
      Dexie.currentTransaction!.on("complete", () => {
        activateAccountDatabase("driver-other")
        clearAccountDatabaseSelection()
      })
    }
    invocations.hook("updating", afterClaim)
    try {
      const outcome = await executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "trigger",
        caller: "scheduler:run-now",
        triggerKind: "trigger.manual",
        payload: {},
      }).catch((error: unknown) => error)
      const [run] = await getDb().workflowRuns.toArray()
      expect(run?.status).toBe("pending")
      expect(outcome).toMatchObject({ code: "database_scope_changed" })
      await expect(resumeAdmittedRun(run.id)).resolves.toMatchObject({
        runId: run.id,
        result: { status: "succeeded" },
      })
    } finally {
      invocations.hook("updating").unsubscribe(afterClaim)
    }
  })

  it("does not persist a run whose caller stops during admission", async () => {
    const workflow = await createWorkflow({
      name: "Stopped during admission",
      nodes: [],
      edges: [],
    })
    await publishWorkflow(workflow.id, 10)
    const owner = new AbortController()
    await expect(
      executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "trigger",
        caller: "trigger.cron",
        triggerKind: "trigger.manual",
        payload: {},
        signal: owner.signal,
        admissionCheck: async () => owner.abort(),
      })
    ).rejects.toThrow(/abort/i)
    expect(await getDb().workflowInvocations.count()).toBe(0)
    expect(await getDb().workflowRuns.count()).toBe(0)
  })

  it("T013 reserves the scheduler follow only for the winning invocation and reuses it on replay", async () => {
    const workflow = await createWorkflow({ name: "Scheduler reservation", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const reserve = jest.fn(async (runId: string) => {
      expect((await getDb().workflowRuns.get(runId))?.status).toBe("pending")
    })
    const request = {
      workflowId: workflow.id,
      entrypoint: "schedule" as const,
      caller: "scheduler:task:report",
      idempotencyKey: "report-occurrence",
      triggerKind: "trigger.manual" as const,
      payload: {},
      reserveScheduledRun: reserve,
    }
    const first = await executeDeployedWorkflow(request)
    await expect(executeDeployedWorkflow(request)).resolves.toMatchObject({
      reused: true,
      runId: first.runId,
      result: { status: "succeeded" },
    })
    expect(reserve).toHaveBeenCalledTimes(1)
    expect(reserve).toHaveBeenCalledWith(first.runId)
  })

  it("runs admission policy inside the durability transaction and persists nothing when denied", async () => {
    const workflow = await createWorkflow({ name: "Quota guarded", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const denied = new Error("quota denied")

    await expect(
      executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "portal",
        caller: "app:one",
        authorizedScopes: ["workflow:run"],
        triggerKind: "trigger.manual",
        payload: {},
        admissionCheck: async () => {
          throw denied
        },
      })
    ).rejects.toBe(denied)
    expect(await getDb().workflowInvocations.count()).toBe(0)
    expect(await getDb().workflowRuns.count()).toBe(0)
  })

  it("freezes a published deployment and its dependency lock into a reusable binding", async () => {
    const workflow = await createWorkflow({ name: "Verifier", nodes: [], edges: [] })
    const published = await publishWorkflow(workflow.id, 10)
    await expect(createPublishedWorkflowDependencyBinding(workflow.id)).resolves.toEqual({
      workflowId: workflow.id,
      versionId: published.versionId,
      deploymentId: published.deploymentId,
      deploymentRevision: 1,
      dependencyLock: { workflows: {}, indexes: {} },
    })
    await expect(createPublishedWorkflowDependencyBinding("missing")).rejects.toMatchObject({
      code: "deployment-not-found",
    })
  })

  it("builds dependency locks directly and never crosses the parent account boundary", async () => {
    const child = await createWorkflow({ name: "Scoped child", nodes: [], edges: [] })
    const childPublication = await publishWorkflow(child.id, 5)
    const parent = await createWorkflow({
      name: "Scoped parent",
      nodes: [
        {
          id: "child-step",
          type: "flow.subworkflow",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "child", params: { workflowId: child.id } },
        },
      ],
      edges: [],
    })
    const parentPublication = await publishWorkflow(parent.id, 10)
    const parentVersion = (await getDb().workflowVersions.get(parentPublication.versionId))!

    await expect(createWorkflowDependencyLockForVersion(parentVersion)).resolves.toMatchObject({
      workflows: {
        "child-step": { workflowId: child.id, versionId: childPublication.versionId },
      },
    })

    await getDb().workflowDeployments.update(childPublication.deploymentId, {
      accountId: "other-account",
    })
    await expect(createWorkflowDependencyLockForVersion(parentVersion)).rejects.toMatchObject({
      name: "WorkflowAdmissionError",
      code: "dependency-not-deployed",
    })
  })

  it.each([
    { type: "retrieval.search" as const, characterBound: false },
    { type: "action.agent.turn" as const, characterBound: false },
    { type: "action.agent.turn" as const, characterBound: true },
  ])(
    "freezes $type Knowledge Base revisions with characterBound=$characterBound",
    async ({ type, characterBound }) => {
      if (characterBound)
        await getDb().characters.put({
          id: "knowledge-agent",
          name: "Knowledge Agent",
          knowledgeBaseIds: ["kb-1"],
        } as never)
      const workflow = await createWorkflow({
        name: "Knowledge app",
        nodes: [
          {
            id: "retrieve",
            type,
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: {
              label: "Retrieve",
              params: {
                ...(characterBound
                  ? { characterId: "knowledge-agent" }
                  : { knowledgeBaseIds: ["kb-1"] }),
                ...(type === "retrieval.search"
                  ? { query: "{{ $trigger.payload.query }}", domains: ["kb"] }
                  : { prompt: "Read library" }),
              },
            },
          },
        ],
        edges: [],
      })
      const publication = await publishWorkflow(workflow.id, 10)
      const corpusId = "knowledge_base:kb-1:source:source-1"
      await getDb().knowledgeBaseSources.put({
        id: "source-1",
        knowledgeBaseId: "kb-1",
        updatedAt: 1,
      } as never)
      await getDb().retrievalGenerations.put({
        id: "gen-1",
        corpusId,
        domain: "kb",
        profileFingerprint: "profile",
        status: "active",
        createdAt: 1,
        validation: { count: 1, contentHash: "hash", valid: true },
      })
      await getDb().retrievalActivePointers.put({
        corpusId,
        generationId: "gen-1",
        domain: "kb",
        profileFingerprint: "profile",
        updatedAt: 1,
      })
      const version = (await getDb().workflowVersions.get(publication.versionId))!

      await expect(createWorkflowDependencyLockForVersion(version)).resolves.toMatchObject({
        indexes: { "knowledge:kb-1:source-1": "gen-1" },
      })
    }
  )

  it("pins a static team's effective variant knowledge through its canonical host port", async () => {
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    const { installTeamWorkflowNodeRuntime } = await import("@/lib/squads/workflow-nodes/install")
    const initialState = useAgentTeamStore.getState()
    try {
      installTeamWorkflowNodeRuntime()
      await getDb().characters.bulkPut([
        { id: "team-base", name: "Base", knowledgeBaseIds: ["kb-team"] },
        { id: "team-variant", name: "Variant", variant: { baseId: "team-base", ownFields: [] } },
      ] as never)
      const team = initialState.createTeam({
        name: "Knowledge team",
        task: "Read the library",
        config: { capabilities: { characterPackIds: ["ignored-default"] } },
      })
      initialState.updateTeammateCapabilities(team.leadId, { characterPackIds: { replace: [] } })
      initialState.addTeammate({
        teamId: team.id,
        name: "Reader",
        config: {
          capabilities: { characterPackIds: { replace: ["team-variant", "ignored-second"] } },
        },
      })
      const workflow = await createWorkflow({
        name: "Static team workflow",
        nodes: [
          {
            id: "team",
            type: "action.team.run",
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: { label: "Run", params: { teamId: team.id, goal: "Summarize" } },
          },
        ],
        edges: [],
      })
      const publication = await publishWorkflow(workflow.id, 10)
      const corpusId = "knowledge_base:kb-team:source:source-team"
      await getDb().knowledgeBaseSources.put({
        id: "source-team",
        knowledgeBaseId: "kb-team",
        updatedAt: 1,
      } as never)
      await getDb().retrievalGenerations.put({
        id: "gen-team",
        corpusId,
        domain: "kb",
        profileFingerprint: "profile",
        status: "active",
        createdAt: 1,
        validation: { count: 1, contentHash: "hash", valid: true },
      })
      await getDb().retrievalActivePointers.put({
        corpusId,
        generationId: "gen-team",
        domain: "kb",
        profileFingerprint: "profile",
        updatedAt: 1,
      })
      const version = (await getDb().workflowVersions.get(publication.versionId))!
      const lock = await createWorkflowDependencyLockForVersion(version)
      expect(lock.indexes).toEqual({ "knowledge:kb-team:source-team": "gen-team" })

      // Editing the saved backing profile cannot widen a previously admitted run.
      await getDb().characters.update("team-base", { knowledgeBaseIds: ["late-kb"] })
      const { resolveWorkflowKnowledgeAccess } = await import("../knowledge/access")
      await expect(
        resolveWorkflowKnowledgeAccess({
          runId: "admitted-team-run",
          executionBinding: { entrypoint: "http", dependencyLock: lock } as never,
        })
      ).resolves.toMatchObject({
        allowedKnowledgeBaseIds: ["kb-team"],
        revisionBindings: { "kb-team": ["gen-team"] },
      })
    } finally {
      useAgentTeamStore.setState(initialState, true)
    }
  })

  it("leaves dynamically selected teams within the already admitted knowledge scope", async () => {
    const discover = jest.fn(async () => ["private-kb"])
    installTeamWorkflowNodes(
      async () => ({ run: jest.fn() }) as unknown as TeamWorkflowNodes,
      discover
    )
    const workflow = await createWorkflow({
      name: "Dynamic team workflow",
      nodes: [
        {
          id: "team",
          type: "action.team.run",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: {
            label: "Run",
            params: { teamId: "{{ $trigger.payload.teamId }}", goal: "Summarize" },
          },
        },
      ],
      edges: [],
    })
    const publication = await publishWorkflow(workflow.id, 10)
    const version = (await getDb().workflowVersions.get(publication.versionId))!
    await expect(createWorkflowDependencyLockForVersion(version)).resolves.toEqual({
      workflows: {},
      indexes: {},
    })
    expect(discover).not.toHaveBeenCalled()
  })

  it("runs the deployed version and stamps immutable provenance on the run", async () => {
    const workflow = await createWorkflow({ name: "Authority", nodes: [], edges: [] })
    const published = await publishWorkflow(workflow.id, 10)
    await updateWorkflow(workflow.id, { name: "Edited draft" })

    const execution = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "mcp",
      caller: "principal:alice",
      triggerKind: "trigger.manual",
      payload: { input: {} },
    })

    expect(execution.result.status).toBe("succeeded")
    const row = await getDb().workflowRuns.get(execution.runId)
    expect(row?.workflowSnapshot.name).toBe("Authority")
    expect(row).toMatchObject({
      versionId: published.versionId,
      deploymentId: published.deploymentId,
      deploymentRevision: 1,
      executionBinding: {
        entrypoint: "mcp",
        caller: "principal:alice",
        versionId: published.versionId,
      },
    })
  })

  it("locks declared subworkflow deployments before the root run starts", async () => {
    const child = await createWorkflow({ name: "Child", nodes: [], edges: [] })
    const childPublication = await publishWorkflow(child.id, 5)
    const parent = await createWorkflow({
      name: "Parent",
      nodes: [
        {
          id: "child-step",
          type: "flow.subworkflow",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "child", params: { workflowId: child.id } },
        },
      ],
      edges: [],
    })
    await publishWorkflow(parent.id, 10)

    const execution = await executeDeployedWorkflow({
      workflowId: parent.id,
      entrypoint: "http",
      caller: "client:lock",
      triggerKind: "trigger.manual",
      payload: {},
    })

    const [row, invocation] = await Promise.all([
      getDb().workflowRuns.get(execution.runId),
      getDb().workflowInvocations.get(execution.invocationId),
    ])
    expect(row?.dependencyLock?.workflows["child-step"]).toMatchObject({
      workflowId: child.id,
      versionId: childPublication.versionId,
    })
    // Both name the pinned version where an index finds it (WF69).
    expect(row?.lockedVersionIds).toEqual([childPublication.versionId])
    expect(invocation?.lockedVersionIds).toEqual([childPublication.versionId])
  })

  it("runs a child where its parent runs, and with nobody to ask when the parent had nobody", async () => {
    const child = await createWorkflow({ name: "Child", nodes: [], edges: [] })
    const childVersion = (await publishWorkflow(child.id, 5)).versionId
    const parent = await createWorkflow({
      name: "Parent",
      nodes: [
        {
          id: "start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "start", params: {} },
        },
        {
          id: "child-step",
          type: "flow.subworkflow",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "child", params: { workflowId: child.id } },
        },
      ],
      edges: [{ id: "e1", source: "start", target: "child-step" }],
    })
    const parentVersion = (await publishWorkflow(parent.id, 10)).versionId

    const execution = await executeDeployedWorkflow({
      workflowId: parent.id,
      entrypoint: "schedule",
      caller: "scheduler:task:t",
      triggerKind: "trigger.manual",
      payload: {},
      triggeredBy: { source: "schedule" },
      projectId: "task-project",
      origin: { workspaceRoot: "/worktrees/task" },
    })

    const rows = await getDb().workflowRuns.toArray()
    expect(rows.find((row) => row.id === execution.runId)).toMatchObject({
      projectId: "task-project",
      origin: { attended: false, workspaceRoot: "/worktrees/task", versionId: parentVersion },
    })
    // What was allowed for the parent's version says nothing about the child's.
    expect(rows.find((row) => row.workflowId === child.id)).toMatchObject({
      projectId: "task-project",
      origin: { attended: false, workspaceRoot: "/worktrees/task", versionId: childVersion },
    })
  })

  it("rejects dependency cycles before creating run state", async () => {
    const workflow = await createWorkflow({ name: "Recursive", nodes: [], edges: [] })
    await updateWorkflow(workflow.id, {
      nodes: [
        {
          id: "self",
          type: "flow.subworkflow",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "self", params: { workflowId: workflow.id } },
        },
      ],
    })
    await publishWorkflow(workflow.id, 10)

    await expect(
      executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "http",
        caller: "client:cycle",
        triggerKind: "trigger.manual",
        payload: {},
      })
    ).rejects.toMatchObject({ name: "WorkflowAdmissionError", code: "dependency-cycle" })
    expect(await getDb().workflowInvocations.count()).toBe(0)
    expect(await getDb().workflowRuns.count()).toBe(0)
  })

  it("returns the original run for a duplicate idempotency key", async () => {
    const workflow = await createWorkflow({ name: "Idempotent", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const request = {
      workflowId: workflow.id,
      entrypoint: "http" as const,
      caller: "client:one",
      idempotencyKey: "request-42",
      triggerKind: "trigger.manual" as const,
      payload: { input: {} },
    }

    const [first, duplicate] = await Promise.all([
      executeDeployedWorkflow(request),
      executeDeployedWorkflow(request),
    ])

    expect(duplicate.runId).toBe(first.runId)
    expect(duplicate.reused).toBe(true)
    expect(await getDb().workflowInvocations.count()).toBe(1)
    expect(await getDb().workflowRuns.count()).toBe(1)
  })

  it("runs the published version, not the draft edited since", async () => {
    const workflow = await createWorkflow({ name: "Published name", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    await updateWorkflow(workflow.id, { name: "Edited draft" })

    const execution = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "trigger",
      caller: "trigger.manual",
      triggerKind: "trigger.manual",
      payload: {},
    })

    expect(execution.result.status).toBe("succeeded")
    const row = await getDb().workflowRuns.get(execution.runId)
    expect(row?.workflowSnapshot.name).toBe("Published name")
    expect(row?.traceId).toEqual(expect.any(String))
    expect(row?.lineage).toMatchObject({ rootRunId: execution.runId })
  })

  it("refuses a trigger the published version does not have", async () => {
    const workflow = await createWorkflow({
      name: "Trigger validation",
      nodes: [
        {
          id: "manual",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "manual", params: {} },
        },
      ],
      edges: [],
    })
    await publishWorkflow(workflow.id, 10)

    await expect(
      executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "trigger",
        caller: "trigger.manual",
        triggerKind: "trigger.manual",
        triggerId: "deleted-trigger",
        payload: {},
      })
    ).rejects.toMatchObject({ code: "trigger-binding-invalid" })
    expect(await getDb().workflowRuns.count()).toBe(0)
  })

  it("recovers an orphaned pending admission on an idempotent retry", async () => {
    const workflow = await createWorkflow({ name: "Recover admission", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const request = {
      workflowId: workflow.id,
      entrypoint: "http" as const,
      caller: "client:recovery",
      idempotencyKey: "request-recovery",
      triggerKind: "trigger.manual" as const,
      payload: { input: {} },
    }
    const first = await executeDeployedWorkflow(request)
    const invocation = (await getDb().workflowInvocations.toArray())[0]!
    await getDb().transaction("rw", getDb().workflowInvocations, getDb().workflowRuns, async () => {
      await getDb().workflowInvocations.update(invocation.id, { status: "running" })
      await getDb().workflowRuns.update(first.runId, {
        status: "pending",
        completedAt: undefined,
        lease: undefined,
      })
    })

    const ownership = new AbortController()
    await expect(
      executeDeployedWorkflow({
        ...request,
        signal: ownership.signal,
        onAdmitted: () => ownership.abort(),
      })
    ).rejects.toThrow("aborted")
    expect((await getDb().workflowRuns.get(first.runId))?.status).toBe("pending")
    expect(await getDb().workflowInvocations.count()).toBe(1)

    const recovered = await executeDeployedWorkflow(request)

    expect(recovered).toMatchObject({ reused: true, runId: first.runId })
    expect(recovered.result.status).toBe("succeeded")
    expect((await getDb().workflowInvocations.get(invocation.id))?.status).toBe("completed")
    expect((await getDb().workflowRuns.get(first.runId))?.status).toBe("succeeded")
  })

  it("keeps the producer's original trigger time when it recovers an orphaned admission", async () => {
    const workflow = await createWorkflow({ name: "Recover origin", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const request = {
      workflowId: workflow.id,
      entrypoint: "http" as const,
      caller: "client:origin",
      idempotencyKey: "request-origin",
      triggerKind: "trigger.manual" as const,
      triggerOriginAt: 1_234,
      payload: { input: {} },
    }
    const first = await executeDeployedWorkflow(request)
    await getDb().workflowRuns.update(first.runId, {
      status: "pending",
      completedAt: undefined,
      lease: undefined,
    })

    await executeDeployedWorkflow(request)

    // Recovery re-drives the same admission; the admission time is not the
    // producer's time and must not replace it.
    expect((await getDb().workflowRuns.get(first.runId))?.triggerOriginAt).toBe(1_234)
  })

  it("admits one trigger occurrence once, whichever Host forwarded it", async () => {
    const workflow = await createWorkflow({ name: "Shared slot", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const occurrence = {
      workflowId: workflow.id,
      entrypoint: "trigger" as const,
      idempotencyKey: "cron:wf:slot-2026-11-20T09:00Z",
      triggerKind: "trigger.manual" as const,
      payload: {},
    }
    // The pinned Host's own daemon fires the slot…
    const local = await executeDeployedWorkflow({ ...occurrence, caller: "trigger.cron" })
    // …and another Host whose daemon fired the same slot forwards it.
    const forwarded = await executeDeployedWorkflow({ ...occurrence, caller: "host:device-b" })

    expect(forwarded.runId).toBe(local.runId)
    expect(forwarded.reused).toBe(true)
    expect(await getDb().workflowRuns.count()).toBe(1)
  })

  it("keeps idempotency keys of other entrypoints scoped to their caller", () => {
    const base = {
      accountId: "acct",
      entrypoint: "http" as const,
      deploymentId: "wfd",
      idempotencyKey: "same-key",
    }
    expect(invocationId({ ...base, caller: "client:a" })).not.toBe(
      invocationId({ ...base, caller: "client:b" })
    )
    expect(invocationId({ ...base, entrypoint: "trigger", caller: "trigger.cron" })).toBe(
      invocationId({ ...base, entrypoint: "trigger", caller: "host:other" })
    )
  })

  it("keeps stored invocation ids stable across builds", () => {
    // Invocation ids are stored and replayed by idempotent retries. The identity
    // is hashed with its key names, so renaming an identity key (`accountId`)
    // would give every retry after an upgrade a different id.
    expect(
      invocationId({
        accountId: "acct",
        entrypoint: "http",
        deploymentId: "wfd",
        caller: "client:a",
        idempotencyKey: "same-key",
      })
    ).toBe("wfi_9d7322a61f6f16328c97c33c82186816")
    expect(
      invocationId({
        accountId: "acct",
        entrypoint: "trigger",
        deploymentId: "wfd",
        caller: "trigger.cron",
        idempotencyKey: "same-key",
      })
    ).toBe("wfi_e5227745ad8110e96e536d0fa10c8395")
  })

  it("does not lock the workflow a completion trigger listens to", async () => {
    const source = await createWorkflow({ name: "Source", nodes: [], edges: [] })
    const subscriber = await createWorkflow({
      name: "Subscriber",
      nodes: [
        {
          id: "on-source",
          type: "trigger.workflow.completed",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "on source", params: { workflowId: source.id } },
        },
        {
          id: "manual",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 100 },
          data: { label: "manual", params: {} },
        },
      ],
      edges: [],
    })
    // The source was never published (or was unpublished): it is an event
    // source, not a dependency, so the subscriber's own entry still runs.
    await publishWorkflow(subscriber.id, 10)

    const execution = await executeDeployedWorkflow({
      workflowId: subscriber.id,
      entrypoint: "http",
      caller: "client:manual",
      triggerKind: "trigger.manual",
      triggerId: "manual",
      payload: {},
    })
    expect(execution.result.status).toBe("succeeded")
    expect(execution.executionBinding.dependencyLock?.workflows).toEqual({})
  })

  it("runs the version somebody saw, or nothing (W04, W07)", async () => {
    const workflow = await createWorkflow({ name: "Seen", nodes: [], edges: [] })
    const seen = await publishWorkflow(workflow.id, 10)
    const db = getDb()
    const request = {
      workflowId: workflow.id,
      expectedVersionId: seen.versionId,
      entrypoint: "trigger" as const,
      caller: "test",
      triggerKind: "trigger.manual" as const,
      payload: {},
    }
    const publishNext = async (name: string) => {
      await updateWorkflow(workflow.id, { description: name })
      return publishWorkflow(workflow.id, Date.now())
    }
    let latest: string | undefined

    // Published between the lookup and the admission of a run.
    const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>
    const race = jest.spyOn(db, "transaction").mockImplementationOnce(((...args: unknown[]) => {
      race.mockRestore()
      return publishNext("second").then(({ versionId }) => {
        latest = versionId
        return transaction(...args)
      })
    }) as never)
    await expect(executeDeployedWorkflow(request)).rejects.toMatchObject({
      code: "deployment-changed",
    })
    // Published before it.
    await expect(executeDeployedWorkflow(request)).rejects.toMatchObject({
      code: "deployment-changed",
    })
    await expect(db.workflowRuns.count()).resolves.toBe(0)
    await expect(
      executeDeployedWorkflow({ ...request, expectedVersionId: latest })
    ).resolves.toMatchObject({ version: { id: latest } })
  })

  it("keeps an idempotent retry bound to its original version after redeployment", async () => {
    const workflow = await createWorkflow({ name: "Stable retry", nodes: [], edges: [] })
    const firstPublication = await publishWorkflow(workflow.id, 10)
    const request = {
      workflowId: workflow.id,
      entrypoint: "http" as const,
      caller: "client:one",
      idempotencyKey: "request-before-upgrade",
      triggerKind: "trigger.manual" as const,
      payload: { input: {} },
    }
    const first = await executeDeployedWorkflow(request)

    await updateWorkflow(workflow.id, {
      nodes: [
        {
          id: "start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: {
            label: "Start",
            params: {
              inputSchema: {
                type: "object",
                properties: { topic: { type: "string" } },
                required: ["topic"],
              },
            },
          },
        },
      ],
    })
    await publishWorkflow(workflow.id, 20)

    const retry = await executeDeployedWorkflow(request)
    expect(retry).toMatchObject({
      reused: true,
      runId: first.runId,
      version: { id: firstPublication.versionId },
      executionBinding: {
        versionId: firstPublication.versionId,
        deploymentRevision: 1,
      },
    })
    await expect(
      executeDeployedWorkflow({ ...request, idempotencyKey: "new-request" })
    ).rejects.toMatchObject({
      name: "WorkflowAdmissionError",
      code: "input-schema-violation",
      detail: { errors: [expect.stringContaining("topic")] },
    })
  })

  it("rejects callers without workflow:run before creating a ledger row", async () => {
    const workflow = await createWorkflow({ name: "Private", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)

    await expect(
      executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "http",
        caller: "client:read-only",
        authorizedScopes: ["workflow:read"],
        triggerKind: "trigger.manual",
        payload: {},
      })
    ).rejects.toThrow(/workflow:run/)
    expect(await getDb().workflowInvocations.count()).toBe(0)
  })

  it("repeats a step that may have done its work only after somebody looked at it", async () => {
    const trigger = (id: string) => ({
      id,
      type: "trigger.manual" as const,
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: id, params: {} },
    })
    const workflow = await createWorkflow({
      name: "Open work",
      nodes: [trigger("charge"), trigger("apart")],
      edges: [],
    })
    await publishWorkflow(workflow.id, 10)
    const seed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "client:seed",
      triggerKind: "trigger.manual",
      payload: { input: {} },
    })
    await getDb().workflowRuns.update(seed.runId, {
      status: "failed",
      error: { message: "gone", nodeId: "charge", code: "step_outcome_unknown" },
    })
    const again = { runId: seed.runId, operatedBy: "operator:alice" }
    const runs = () => getDb().workflowRuns.count()

    for (const request of [
      { mode: "original-version" },
      { mode: "current-deployment" },
      { mode: "failed-step" },
    ] as const) {
      await expect(retryWorkflowRun({ ...again, ...request })).rejects.toMatchObject({
        code: "seed_run_work_open",
        step: "charge",
      })
    }
    expect(await runs()).toBe(1)

    // A step that the open one does not come after leaves it alone.
    await retryWorkflowRun({ ...again, mode: "failed-step", startStepId: "apart" })
    await retryWorkflowRun({ ...again, mode: "original-version", afterCheck: true })
    expect(await runs()).toBe(3)
  })

  it("keeps the seed's origin when the retry is driven from the surface that asked", async () => {
    // The default stays `{ source: "ui" }` — a retry pressed in the desktop
    // history view IS a desktop action. But a retry driven from the thread that
    // asked for the work has to keep reporting there: dropping the origin
    // starts a run whose progress fans back to nobody, which the person waiting
    // cannot tell from the retry never having happened.
    const workflow = await createWorkflow({ name: "Origin", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const seed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "client:seed",
      triggerKind: "trigger.manual",
      payload: { input: {} },
    })

    const desktop = await retryWorkflowRun({
      runId: seed.runId,
      mode: "current-deployment",
      operatedBy: "operator:alice",
    })
    const fromThread = await retryWorkflowRun({
      runId: seed.runId,
      mode: "current-deployment",
      operatedBy: "operator:alice",
      triggeredBy: {
        source: "im",
        adapterId: "lark-1",
        conversationKey: "lark:lark-1:chat-1",
      },
    })

    expect((await getDb().workflowRuns.get(desktop.runId))?.triggeredBy).toEqual({ source: "ui" })
    expect((await getDb().workflowRuns.get(fromThread.runId))?.triggeredBy).toMatchObject({
      source: "im",
      conversationKey: "lark:lark-1:chat-1",
    })
  })

  it("retries in the conversation and project of the first run, with its person there", async () => {
    await getDb().sessions.put({
      id: "asked-here",
      title: "Chat",
      projectId: "chat-project",
    } as never)
    const workflow = await createWorkflow({ name: "Again", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const seed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "client:seed",
      triggerKind: "trigger.manual",
      payload: { input: {} },
      origin: { sessionId: "asked-here" },
    })
    const retried = await retryWorkflowRun({
      runId: seed.runId,
      mode: "current-deployment",
      operatedBy: "operator:alice",
    })
    const [first, second] = await getDb().workflowRuns.bulkGet([seed.runId, retried.runId])
    expect(first).toMatchObject({
      projectId: "chat-project",
      origin: { sessionId: "asked-here", attended: false },
    })
    expect(second).toMatchObject({
      projectId: "chat-project",
      origin: { sessionId: "asked-here", attended: true },
    })

    // Run control passes the first run's source on, so it says who is there.
    const again = (attended?: boolean) =>
      retryWorkflowRun({
        runId: seed.runId,
        mode: "current-deployment",
        operatedBy: "operator:alice",
        triggeredBy: { source: "schedule" },
        ...(attended === undefined ? {} : { attended }),
      }).then(async ({ runId }) => (await getDb().workflowRuns.get(runId))?.origin?.attended)
    await expect(again()).resolves.toBe(false)
    await expect(again(true)).resolves.toBe(true)
  })

  it("reserves the replacement run id before the workflow finishes", async () => {
    // A control command that waited for `executeDeployedWorkflow` to resolve
    // would hold the run-control gate's per-run lock for the length of the
    // workflow, so the retry seam returns on admission instead.
    const workflow = await createWorkflow({ name: "Admitted", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const seed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "client:seed",
      triggerKind: "trigger.manual",
      payload: { input: {} },
    })

    const admitted: string[] = []
    const retry = await retryWorkflowRun({
      runId: seed.runId,
      mode: "current-deployment",
      operatedBy: "operator:alice",
      onAdmitted: (runId) => admitted.push(runId),
    })

    expect(admitted).toEqual([retry.runId])
  })

  it("answers a retry asked for again with the run it admitted, also after a new deployment (H06)", async () => {
    const workflow = await createWorkflow({ name: "Once", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const seed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "client:seed",
      triggerKind: "trigger.manual",
      payload: { input: {} },
    })
    const retry = () =>
      retryWorkflowRun({
        runId: seed.runId,
        mode: "current-deployment",
        operatedBy: "operator:alice",
        idempotencyKey: "retry-of-seed",
      })
    const first = await retry()
    await updateWorkflow(workflow.id, { name: "Once more" })
    await publishWorkflow(workflow.id, 20)
    await expect(retry()).resolves.toMatchObject({ runId: first.runId, reused: true })
    expect((await getDb().workflowRuns.get(seed.runId))?.replayedByRunIds).toEqual([first.runId])
    // Without a key every press is a retry of its own.
    const another = await retryWorkflowRun({
      runId: seed.runId,
      mode: "current-deployment",
      operatedBy: "operator:alice",
    })
    expect(another.runId).not.toBe(first.runId)
  })

  it("creates distinct original-version and current-deployment retry runs", async () => {
    const workflow = await createWorkflow({
      name: "Version one",
      nodes: [],
      edges: [],
      settings: { ...DEFAULT_WORKFLOW_SETTINGS, concurrency: 2 },
    })
    await publishWorkflow(workflow.id, 10)
    const seed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "client:seed",
      triggerKind: "trigger.manual",
      payload: { input: {} },
      traceId: "trace_seed",
    })
    await updateWorkflow(workflow.id, { name: "Version two" })
    await publishWorkflow(workflow.id, 20)

    // Started together: the first run must not forget either of them.
    const [original, current] = await Promise.all(
      (["original-version", "current-deployment"] as const).map((mode) =>
        retryWorkflowRun({ runId: seed.runId, mode, operatedBy: "operator:alice" })
      )
    )
    expect((await getDb().workflowRuns.get(seed.runId))?.replayedByRunIds?.toSorted()).toEqual(
      [original.runId, current.runId].sort()
    )

    expect(original.runId).not.toBe(seed.runId)
    expect(current.runId).not.toBe(seed.runId)
    expect((await getDb().workflowRuns.get(original.runId))?.workflowSnapshot.name).toBe(
      "Version one"
    )
    expect((await getDb().workflowRuns.get(current.runId))?.workflowSnapshot.name).toBe(
      "Version two"
    )
    expect(await getDb().workflowRuns.get(original.runId)).toMatchObject({
      traceId: "trace_seed",
      lineage: {
        rootRunId: seed.runId,
        retryOfRunId: seed.runId,
        retryMode: "original-version",
      },
    })
    expect(await getDb().workflowRuns.get(current.runId)).toMatchObject({
      traceId: "trace_seed",
      lineage: {
        rootRunId: seed.runId,
        retryOfRunId: seed.runId,
        retryMode: "current-deployment",
      },
    })
    const invocation = await getDb().workflowInvocations.get(original.invocationId)
    expect(invocation).toMatchObject({
      retryOfRunId: seed.runId,
      retryMode: "original-version",
      operatedBy: "operator:alice",
    })
  })

  it("continues from a step on the frozen version with seeded prior outputs", async () => {
    const workflow = await createWorkflow({
      name: "From step",
      nodes: [
        {
          id: "start",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Start", params: {} },
        },
        {
          id: "set",
          type: "flow.set",
          typeVersion: 1,
          position: { x: 200, y: 0 },
          data: { label: "Set", params: { variable: "answer", value: 42 } },
        },
      ],
      edges: [{ id: "edge", source: "start", target: "set" }],
    })
    await publishWorkflow(workflow.id, 10)
    const seed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "client:seed",
      triggerKind: "trigger.manual",
      payload: {},
    })

    const retry = await retryWorkflowRun({
      runId: seed.runId,
      mode: "failed-step",
      startStepId: "set",
      operatedBy: "operator:bob",
    })

    expect(retry.result.status).toBe("succeeded")
    expect(await getDb().workflowInvocations.get(retry.invocationId)).toMatchObject({
      retryMode: "failed-step",
      retryOfRunId: seed.runId,
      startStepId: "set",
      seedRunId: seed.runId,
    })
    expect((await listRunEvents(retry.runId, "step_completed")).map((it) => it.stepId)).toEqual([
      "set",
    ])

    // The retry recorded what it took over, so it can be retried in turn, also
    // after the first run's log is gone. Once its own is gone too, a start in
    // the middle has nothing to stand on and is refused before admission.
    const again = {
      runId: retry.runId,
      mode: "failed-step" as const,
      startStepId: "set",
      operatedBy: "operator:bob",
    }
    await getDb().workflowRunEvents.where("runId").equals(seed.runId).delete()
    expect((await retryWorkflowRun(again)).result.status).toBe("succeeded")
    await getDb().workflowRunEvents.where("runId").equals(retry.runId).delete()
    const runs = await getDb().workflowRuns.count()
    await expect(retryWorkflowRun(again)).rejects.toMatchObject({
      code: "seed_history_incomplete",
      missingSteps: ["Start"],
    })
    expect(await getDb().workflowRuns.count()).toBe(runs)
  })

  it("refuses a formal retry for a legacy draft run without an immutable binding", async () => {
    const workflow = await createWorkflow({ name: "Draft", nodes: [], edges: [] })
    await getDb().workflowRuns.add({
      id: "run_draft",
      workflowId: workflow.id,
      status: "failed",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      triggerOriginAt: 1,
      startedAt: 1,
      workflowSnapshot: workflow,
      triggeredBySource: "ui",
    })

    await expect(
      retryWorkflowRun({
        runId: "run_draft",
        mode: "original-version",
        operatedBy: "operator:alice",
      })
    ).rejects.toMatchObject({ code: "seed-run-not-formal" })
  })

  it("rejects unpublished roots and unpublished subworkflow dependencies", async () => {
    const unpublished = await createWorkflow({ name: "Unpublished", nodes: [], edges: [] })
    await expect(
      executeDeployedWorkflow({
        workflowId: unpublished.id,
        environment: "production",
        entrypoint: "http",
        caller: "client:missing",
        triggerKind: "trigger.manual",
        payload: {},
      })
    ).rejects.toMatchObject({ code: "deployment-not-found" })

    const parent = await createWorkflow({
      name: "Missing dependency",
      nodes: [
        {
          id: "child",
          type: "flow.subworkflow",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Child", params: { workflowId: unpublished.id } },
        },
      ],
      edges: [],
    })
    await publishWorkflow(parent.id, 10)
    await expect(
      executeDeployedWorkflow({
        workflowId: parent.id,
        entrypoint: "http",
        caller: "client:missing-child",
        triggerKind: "trigger.manual",
        payload: {},
      })
    ).rejects.toMatchObject({ code: "dependency-not-deployed" })
  })

  it("rejects a locked artifact selected for another workflow", async () => {
    const first = await createWorkflow({ name: "First", nodes: [], edges: [] })
    const second = await createWorkflow({ name: "Second", nodes: [], edges: [] })
    const publication = await publishWorkflow(first.id, 10)

    await expect(
      executeDeployedWorkflow({
        workflowId: second.id,
        entrypoint: "subworkflow",
        caller: "workflow:parent",
        triggerKind: "trigger.manual",
        payload: {},
        lockedDependency: {
          workflowId: first.id,
          versionId: publication.versionId,
          deploymentId: publication.deploymentId,
          deploymentRevision: 1,
        },
      })
    ).rejects.toMatchObject({ code: "dependency-lock-invalid" })
  })

  it("preserves explicit trigger and retry provenance on formal admission", async () => {
    const workflow = await createWorkflow({
      name: "Rich provenance",
      nodes: [
        {
          id: "manual",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Manual", params: {} },
        },
      ],
      edges: [],
    })
    await publishWorkflow(workflow.id, 10)
    const admitted = jest.fn()
    const persisted = jest.fn()

    const execution = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "mcp",
      caller: "principal:admin",
      authorizedScopes: ["workflow:admin"],
      idempotencyKey: "rich-provenance",
      triggerKind: "trigger.manual",
      triggerId: "manual",
      triggerBinding: { sessionId: "session-rich" },
      triggerOriginAt: 123,
      payload: { input: {} },
      requestedRunId: "run_explicit",
      traceId: "trace_explicit",
      triggeredBy: { source: "ui" },
      securityContext: {
        piiEgressRequired: true,
        sourceTriggerKind: "trigger.connector.inbound",
      },
      retry: {
        retryOfRunId: "run_seed",
        retryMode: "original-version",
        operatedBy: "operator:admin",
      },
      onAdmitted: admitted,
      onPersisted: persisted,
    })

    expect(execution.runId).toBe("run_explicit")
    expect(admitted).toHaveBeenCalledWith("run_explicit", false)
    expect(persisted).toHaveBeenCalledWith("run_explicit")
    await expect(getDb().workflowRuns.get("run_explicit")).resolves.toMatchObject({
      triggerId: "manual",
      triggerBinding: { sessionId: "session-rich" },
      triggerOriginAt: 123,
      traceId: "trace_explicit",
      lineage: {
        rootRunId: "run_explicit",
        retryOfRunId: "run_seed",
        retryMode: "original-version",
      },
      securityContext: { piiEgressRequired: true },
    })
  })

  it("rejects disabled and mismatched trigger bindings from the immutable artifact", async () => {
    const workflow = await createWorkflow({
      name: "Trigger binding",
      nodes: [
        {
          id: "disabled",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Disabled", params: {}, disabled: true },
        },
        {
          id: "enabled",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 100 },
          data: { label: "Enabled", params: {} },
        },
      ],
      edges: [],
    })
    await publishWorkflow(workflow.id, 10)
    const base = {
      workflowId: workflow.id,
      entrypoint: "trigger" as const,
      caller: "scheduler",
      payload: {},
    }

    await expect(
      executeDeployedWorkflow({
        ...base,
        triggerKind: "trigger.manual",
        triggerId: "disabled",
      })
    ).rejects.toMatchObject({ code: "trigger-binding-invalid" })
    await expect(
      executeDeployedWorkflow({
        ...base,
        triggerKind: "trigger.cron",
        triggerId: "enabled",
      })
    ).rejects.toMatchObject({ code: "trigger-binding-invalid" })
  })

  it("detects corrupt reused invocations and missing immutable versions", async () => {
    const workflow = await createWorkflow({ name: "Corrupt reuse", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const request = {
      workflowId: workflow.id,
      entrypoint: "http" as const,
      caller: "client:corrupt",
      idempotencyKey: "corrupt-run-id",
      triggerKind: "trigger.manual" as const,
      payload: {},
    }
    const first = await executeDeployedWorkflow(request)
    const invocation = (await getDb().workflowInvocations.get(first.invocationId))!
    await getDb().workflowInvocations.put({ ...invocation, runId: undefined })
    await expect(executeDeployedWorkflow(request)).rejects.toMatchObject({
      code: "invocation-corrupt",
    })

    const versionRequest = { ...request, idempotencyKey: "missing-version" }
    const second = await executeDeployedWorkflow(versionRequest)
    await getDb().workflowInvocations.update(second.invocationId, {
      versionId: "version_missing",
    })
    await expect(executeDeployedWorkflow(versionRequest)).rejects.toMatchObject({
      code: "invocation-version-missing",
    })
  })

  it("answers with how the run ended once its history was deleted, and never with pending", async () => {
    const workflow = await createWorkflow({ name: "Missing run", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const request = {
      workflowId: workflow.id,
      entrypoint: "http" as const,
      caller: "client:missing-run",
      idempotencyKey: "missing-run",
      triggerKind: "trigger.manual" as const,
      payload: {},
    }
    const first = await executeDeployedWorkflow(request)
    await getDb().workflowRuns.delete(first.runId)

    await expect(executeDeployedWorkflow(request)).resolves.toMatchObject({
      reused: true,
      runId: first.runId,
      result: { status: "succeeded" },
    })
    // A ledger row that never recorded an outcome cannot make one up.
    await getDb()
      .workflowInvocations.where("id")
      .equals(first.invocationId)
      .modify((row) => {
        delete row.outcome
      })
    await expect(executeDeployedWorkflow(request)).rejects.toMatchObject({
      code: "invocation-history-deleted",
    })
  })

  it("rejects missing seed runs and failed-step retries without a failure node", async () => {
    await expect(
      retryWorkflowRun({
        runId: "run_missing",
        mode: "original-version",
        operatedBy: "operator:test",
      })
    ).rejects.toMatchObject({ code: "seed-run-not-found" })

    const workflow = await createWorkflow({ name: "Successful seed", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)
    const seed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "client:seed",
      triggerKind: "trigger.manual",
      payload: {},
    })
    await expect(
      retryWorkflowRun({
        runId: seed.runId,
        mode: "failed-step",
        operatedBy: "operator:test",
      })
    ).rejects.toMatchObject({ code: "failed-step-missing" })
  })

  it("keeps a queued formal run parked on idempotent replay and runs it only after the active slot frees (WTA-05)", async () => {
    const { registerNodeExecutor } = await import("@/lib/workflow/nodes/registry")
    let releaseFirst!: () => void
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstEntered!: () => void
    const entered = new Promise<void>((resolve) => {
      firstEntered = resolve
    })
    const executedRuns: string[] = []
    const kind = "action.test.queued-idempotent-replay" as never
    registerNodeExecutor({
      kind,
      typeVersion: 1,
      execute: async (ctx) => {
        executedRuns.push(ctx.runId)
        if (executedRuns.length === 1) {
          firstEntered()
          await firstBlocked
        }
        return { output: { runId: ctx.runId } }
      },
    })

    const workflow = await createWorkflow({
      name: "Queued idempotent replay",
      nodes: [
        {
          id: "t",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Start", params: {} },
        },
        {
          id: "step",
          type: kind,
          typeVersion: 1,
          position: { x: 0, y: 100 },
          data: { label: "Work", params: {} },
        },
      ],
      edges: [{ id: "e1", source: "t", target: "step" }],
      settings: {
        errorPolicy: "stop",
        timeoutMs: 30_000,
        concurrency: 1,
        overflow: { mode: "queue", maxQueueDepth: 5 },
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      },
    })
    await publishWorkflow(workflow.id, 10)

    const firstPromise = executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "app:app_q:release:rel_1",
      idempotencyKey: "req-a",
      triggerKind: "trigger.manual",
      payload: {},
    })
    await entered

    const queued = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "app:app_q:release:rel_1",
      idempotencyKey: "req-b",
      triggerKind: "trigger.manual",
      payload: {},
    })
    expect(queued.result.status).toBe("pending")
    expect((await getDb().workflowRuns.get(queued.runId))?.queuedAt).toBeDefined()

    // Replaying the same idempotency key while A still holds the slot must NOT start B.
    const replayed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "app:app_q:release:rel_1",
      idempotencyKey: "req-b",
      triggerKind: "trigger.manual",
      payload: {},
    })
    expect(replayed.reused).toBe(true)
    expect(replayed.runId).toBe(queued.runId)
    expect(replayed.result.status).toBe("pending")
    expect(executedRuns).toHaveLength(1)

    releaseFirst()
    await firstPromise

    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const row = await getDb().workflowRuns.get(queued.runId)
      if (row?.status === "succeeded") break
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    expect((await getDb().workflowRuns.get(queued.runId))?.status).toBe("succeeded")
    expect(executedRuns).toEqual([expect.any(String), queued.runId])
  })

  it("keeps App concurrency quota while a local run is waiting and releases it on terminal completion or cancellation (WTA-14, WTA-13)", async () => {
    const { registerNodeExecutor } = await import("@/lib/workflow/nodes/registry")
    const { assertWorkflowAppAdmissionQuota, WorkflowAppQuotaError } =
      await import("@/lib/workflow/apps/quota-service")
    const { cancelWorkflowRun } = await import("./cancel-run")
    let calls = 0
    const kind = "action.test.app-waiting-quota" as never
    registerNodeExecutor({
      kind,
      typeVersion: 1,
      execute: async () => {
        calls += 1
        if (calls === 1) {
          throw Object.assign(new Error("Needs human approval"), {
            needsHuman: true,
            retryable: false,
          })
        }
        return { output: { approved: true } }
      },
    })

    const workflow = await createWorkflow({
      name: "App waiting quota",
      nodes: [
        {
          id: "t",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Start", params: {} },
        },
        {
          id: "gate",
          type: kind,
          typeVersion: 1,
          position: { x: 0, y: 100 },
          data: { label: "Gate", params: {} },
        },
      ],
      edges: [{ id: "e1", source: "t", target: "gate" }],
      settings: {
        errorPolicy: "stop",
        timeoutMs: 30_000,
        concurrency: 2,
        overflow: { mode: "queue", maxQueueDepth: 5 },
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      },
    })
    await publishWorkflow(workflow.id, 10)

    const release = {
      snapshot: { quota: { concurrentRuns: 1 } },
    } as import("@/types/workflow/app").WorkflowAppRelease
    const checkQuota = async ({ localAccountId, now }: { localAccountId: string; now: number }) =>
      assertWorkflowAppAdmissionQuota({ appId: "app_wait", localAccountId, release, now })

    const waiting = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "app:app_wait:release:rel_1",
      idempotencyKey: "wait-1",
      triggerKind: "trigger.manual",
      payload: {},
      admissionCheck: checkQuota,
    })
    expect(waiting.result.status).toBe("waiting")
    expect((await getDb().workflowInvocations.get(waiting.invocationId))?.status).toBe("running")

    // A second App request is rejected while the first run is still waiting.
    await expect(
      executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "http",
        caller: "app:app_wait:release:rel_1",
        idempotencyKey: "wait-2",
        triggerKind: "trigger.manual",
        payload: {},
        admissionCheck: checkQuota,
      })
    ).rejects.toBeInstanceOf(WorkflowAppQuotaError)

    // Cancelling the waiting run settles the invocation and frees the App quota.
    await cancelWorkflowRun(waiting.runId, "Operator cancelled waiting run")
    expect((await getDb().workflowInvocations.get(waiting.invocationId))?.status).toBe("completed")

    const next = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "app:app_wait:release:rel_1",
      idempotencyKey: "wait-3",
      triggerKind: "trigger.manual",
      payload: {},
      admissionCheck: checkQuota,
    })
    expect(next.result.status).toBe("succeeded")
    expect((await getDb().workflowInvocations.get(next.invocationId))?.status).toBe("completed")
  })

  it("never downgrades a settled completed invocation back to running when cancel races a waiting return (WTA-14, WTA-13)", async () => {
    const { registerNodeExecutor } = await import("@/lib/workflow/nodes/registry")
    const { cancelWorkflowRun } = await import("./cancel-run")
    const kind = "action.test.wait-cancel-race" as never
    registerNodeExecutor({
      kind,
      typeVersion: 1,
      execute: async (ctx) => {
        // Simulate cancel landing right as the run transitions out of waiting/execution.
        await cancelWorkflowRun(ctx.runId, "Cancelled during waiting unwind")
        throw Object.assign(new Error("Needs human"), { needsHuman: true, retryable: false })
      },
    })

    const workflow = await createWorkflow({
      name: "Wait vs cancel race",
      nodes: [
        {
          id: "t",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Start", params: {} },
        },
        {
          id: "gate",
          type: kind,
          typeVersion: 1,
          position: { x: 0, y: 100 },
          data: { label: "Gate", params: {} },
        },
      ],
      edges: [{ id: "e1", source: "t", target: "gate" }],
    })
    await publishWorkflow(workflow.id, 10)

    const executed = await executeDeployedWorkflow({
      workflowId: workflow.id,
      entrypoint: "http",
      caller: "app:app_race:release:rel_1",
      idempotencyKey: "race-1",
      triggerKind: "trigger.manual",
      payload: {},
    })
    expect(executed.result.status).toBe("cancelled")
    expect((await getDb().workflowInvocations.get(executed.invocationId))?.status).toBe("completed")
  })
})

it("retains the Host caller through deployed workflow admission", async () => {
  const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
  const parent = await startToolExecutionRun(undefined, {
    authority: { schemaVersion: 1, caps: "explicit-v1", maxTurns: 2 },
  })
  const workflow = await createWorkflow({
    name: "Host tool child",
    nodes: [
      {
        id: "manual",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Manual", params: {} },
      },
    ],
  })
  await publishWorkflow(workflow.id, 10)
  const result = await executeDeployedWorkflow({
    workflowId: workflow.id,
    entrypoint: "agent-tool",
    caller: "wf_run_workflow_typed",
    authorityParentRunId: parent.id,
    triggerKind: "trigger.manual",
    payload: { input: {} },
  })
  expect(result.result.status).toBe("succeeded")
  expect(await getDb().executionRuns.get(`execution:workflow:${result.runId}`)).toMatchObject({
    parentRunId: parent.id,
    authority: parent.authority,
  })
})

it("refuses deployed background workflow admission in an archived workspace before persisting a run (F02)", async () => {
  const db = getDb()
  await db.projects.put({
    id: "ws-archived-admit",
    name: "Archived Vault",
    roots: [],
    isArchived: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as never)
  const { persistActiveProjectId } = await import("@/lib/db/projects")
  await persistActiveProjectId("ws-archived-admit")
  const workflow = await createWorkflow({
    name: "Archived BG",
    nodes: [
      {
        id: "wh",
        type: "trigger.webhook",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Webhook", params: { path: "hook", method: "POST", responseStatus: 200 } },
      },
    ],
  })
  await publishWorkflow(workflow.id, 10)
  const onAdmitted = jest.fn()
  const runsBefore = await db.workflowRuns.count()
  try {
    await expect(
      executeDeployedWorkflow({
        workflowId: workflow.id,
        entrypoint: "trigger",
        caller: "webhook:test",
        triggerKind: "trigger.webhook",
        payload: {},
        onAdmitted,
      })
    ).rejects.toMatchObject({ name: "WorkflowAdmissionError", code: "workspace_archived" })
    expect(onAdmitted).not.toHaveBeenCalled()
    expect(await db.workflowRuns.count()).toBe(runsBefore)
  } finally {
    await persistActiveProjectId(null)
    await db.projects.delete("ws-archived-admit")
  }
})

it("lets a run that is already going start its child in a workspace archived since", async () => {
  const db = getDb()
  await db.projects.put({
    id: "ws-archived-child",
    name: "Archived since",
    roots: [],
    isArchived: true,
    createdAt: 1,
    updatedAt: 1,
  } as never)
  const child = await createWorkflow({ name: "Child of a scheduled run", nodes: [], edges: [] })
  await publishWorkflow(child.id, 10)
  await expect(
    executeDeployedWorkflow({
      workflowId: child.id,
      entrypoint: "subworkflow",
      caller: "workflow-run:parent",
      triggerKind: "trigger.manual",
      payload: {},
      projectId: "ws-archived-child",
      origin: { attended: false },
    })
  ).resolves.toMatchObject({ runId: expect.any(String) })
})
