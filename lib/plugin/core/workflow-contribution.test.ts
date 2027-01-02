/**
 * A plugin's workflow contributions through the real registries, catalog,
 * publishing, admission and runtime. Only the plugin itself is made up.
 */
import "fake-indexeddb/auto"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  createWorkflow,
  getWorkflow,
  getWorkflowRun,
  listWorkflowRuns,
  replaceWorkflow,
} from "@/lib/db/workflows"
import { getPluginPointDiagnostics } from "@/lib/plugin/contracts/diagnostics-store"
import { getPluginCatalogSnapshot, nodeCatalogEntry } from "@/lib/workflow/nodes/catalog"
import { getExecutor } from "@/lib/workflow/nodes/registry"
import { collectWorkflowPublishProblems } from "@/lib/workflow/publish/publish-validation"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { listPluginTriggers } from "@/lib/workflow/triggers/registry"
import type {
  PluginNodeDef,
  PluginTriggerDef,
  PluginTriggerEmitResult,
} from "@cognia/plugin-contract/types/plugin/plugin-workflow"
import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { DEFAULT_WORKFLOW_SETTINGS } from "@cognia/plugin-contract/types/workflow/visual"
import { getDb } from "@/lib/db/schema"
import {
  listPendingApprovals,
  registerPendingApproval,
  respondToApproval,
} from "@/lib/workflow/runtime/approval-registry"
import {
  executeDeployedWorkflow,
  retryWorkflowRun,
} from "@/lib/workflow/runtime/execution-authority"
import { runWorkflow } from "@/lib/workflow/runtime/orchestrator"
import { targetApprovalId } from "@/lib/workflow/runtime/target-authorization"
import {
  listRefusedTargets,
  recordTarget,
  setTargetGranted,
  targetGrantId,
} from "@/lib/workflow/runtime/target-grants"
import { getPermissionGuard } from "../security/permission-guard"
import { createWorkflowAPI, teardownPluginWorkflowRegistrations } from "./context"
import { invocationSessionId, resolveInvocationRoot } from "./invocation-root"

jest.setTimeout(20_000)

const PLUGIN = "acme.desk"
const TICKET = "trigger.acme.desk.newTicket"
const LABEL = "acme.desk.action.applyLabel"

const dbFixture = createDbTestFixture()
beforeAll(() => dbFixture.initialize())
beforeEach(() => dbFixture.restore())
afterEach(() => teardownPluginWorkflowRegistrations(PLUGIN))
afterAll(() => dbFixture.dispose())

const ticketTrigger = (overrides: Partial<PluginTriggerDef> = {}): PluginTriggerDef => ({
  kind: "trigger.newTicket",
  typeVersion: 1,
  label: "New ticket",
  description: "",
  iconName: "Ticket",
  paramsSchema: { type: "object", properties: {} },
  start: async () => ({ stop: () => undefined }),
  ...overrides,
})

const labelNode = (overrides: Partial<PluginNodeDef> = {}): PluginNodeDef => ({
  kind: "action.applyLabel",
  typeVersion: 1,
  category: "plugin",
  label: "Apply label",
  description: "",
  iconName: "Tag",
  paramsSchema: {
    type: "object",
    required: ["ticket"],
    properties: { ticket: { type: "number" } },
  },
  execute: async (ctx) => ({ output: { labelled: ctx.params.ticket } }),
  ...overrides,
})

const node = (
  id: string,
  type: string,
  params: Record<string, unknown> = {},
  typeVersion = 1
): WorkflowNode => ({
  id,
  type: type as WorkflowNode["type"],
  typeVersion,
  position: { x: 0, y: 0 },
  data: { label: id, params },
})

async function createTicketWorkflow() {
  return createWorkflow({
    name: "Triage",
    nodes: [node("start", TICKET), node("label", LABEL, { ticket: "{{ $trigger.payload.id }}" })],
    edges: [{ id: "e", source: "start", target: "label" }],
  })
}

async function finishedRun(result: PluginTriggerEmitResult) {
  if (!result.accepted || !("runId" in result)) throw new Error(`no run: ${JSON.stringify(result)}`)
  for (;;) {
    const run = await getWorkflowRun(result.runId)
    if (run && ["succeeded", "failed", "cancelled"].includes(run.status)) return run
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

it("uses the folder of the step's project when nothing says where the run works", async () => {
  const { getDb } = await import("@/lib/db/schema")
  const { getPermissionGuard } = await import("../security/permission-guard")
  const guard = getPermissionGuard()
  for (const id of ["A", "B", "empty"]) {
    await getDb().projects.put({
      id,
      name: id,
      createdAt: 1,
      updatedAt: 1,
      roots: id === "empty" ? [] : [{ id, path: "/" + id, isPrimary: true }],
    } as never)
  }
  createWorkflowAPI(PLUGIN).registerNode(
    labelNode({
      execute: async (ctx) => ({ output: { root: (await ctx.acquireRunWorkspace!()).root } }),
    })
  )
  const run = (projectId?: string) =>
    getExecutor(LABEL as never, 1)!.execute({
      projectId,
      params: { projectId: "B" },
      signal: new AbortController().signal,
      runId: "run-" + projectId,
    } as never)
  guard.grant(PLUGIN, "filesystem:read")
  try {
    await expect(Promise.all([run("A"), run("B")])).resolves.toEqual([
      { output: { root: "/A" } },
      { output: { root: "/B" } },
    ])
    await expect(run()).rejects.toThrow(/no project/)
    await expect(run("empty")).rejects.toThrow(/no folder/)
    await expect(run("gone")).rejects.toThrow(/not on this Host/)
  } finally {
    guard.revoke(PLUGIN, "filesystem:read")
  }
  await expect(run("A")).rejects.toThrow(/filesystem:read/)
})

it("runs a published workflow from a plugin's event to the plugin's own node", async () => {
  const workflow = createWorkflowAPI(PLUGIN)
  workflow.registerTrigger(ticketTrigger())
  workflow.registerNode(labelNode())
  const saved = await createTicketWorkflow()
  const emit = (payload: unknown, eventId?: string) =>
    workflow.emitTriggerEvent(saved.id, "trigger.newTicket", payload, undefined, { eventId })

  await expect(emit({ id: 7 })).resolves.toEqual({ accepted: false, reason: "not-deployed" })
  expect(await listWorkflowRuns({ workflowId: saved.id })).toEqual([])

  await publishWorkflow(saved.id, saved.updatedAt)
  const first = await emit({ id: 7 }, "ticket-7")
  const run = await finishedRun(first)
  expect(run.status).toBe("succeeded")
  expect(run.output).toEqual({ labelled: 7 })

  // The source delivers the event again; another event is another run.
  await expect(emit({ id: 7 }, "ticket-7")).resolves.toEqual({
    accepted: true,
    runId: run.id,
    duplicate: true,
  })
  await finishedRun(await emit({ id: 8 }, "ticket-8"))
  expect(await listWorkflowRuns({ workflowId: saved.id })).toHaveLength(2)
})

it("delivers to the published version, whatever the draft looks like", async () => {
  const workflow = createWorkflowAPI(PLUGIN)
  workflow.registerTrigger(ticketTrigger())
  workflow.registerNode(labelNode())
  const saved = await createTicketWorkflow()
  await publishWorkflow(saved.id, saved.updatedAt)
  await replaceWorkflow({ ...saved, nodes: [node("other", "trigger.manual")], edges: [] })

  const result = await workflow.emitTriggerEvent(saved.id, "trigger.newTicket", { id: 7 })
  await expect(finishedRun(result)).resolves.toMatchObject({ status: "succeeded" })
})

it("serves two versions of a node at once and withdraws them one by one", async () => {
  const workflow = createWorkflowAPI(PLUGIN)
  const dropV1 = workflow.registerNode(labelNode())
  const dropV2 = workflow.registerNode(
    labelNode({
      typeVersion: 2,
      paramsSchema: {
        type: "object",
        required: ["ticketId"],
        properties: { ticketId: { type: "string", enum: ["a", "b"] } },
      },
    })
  )
  const problems = (typeVersion: number, params: Record<string, unknown>) =>
    collectWorkflowPublishProblems({
      id: "wf",
      schemaVersion: 2,
      name: "wf",
      createdAt: 1,
      updatedAt: 1,
      nodes: [node("start", "trigger.manual"), node("label", LABEL, params, typeVersion)],
      edges: [{ id: "e", source: "start", target: "label" }],
      settings: {
        errorPolicy: "stop",
        timeoutMs: 1000,
        concurrency: 1,
        retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
      },
    }).map((problem) => problem.field)

  expect(problems(1, { ticket: 1 })).toEqual([])
  expect(problems(2, { ticketId: "a" })).toEqual([])
  expect(problems(1, {})).toEqual(["ticket"])
  expect(problems(2, { ticketId: "c" })).toEqual(["ticketId"])

  dropV2()
  expect(getExecutor(LABEL as never, 1)).toBeDefined()
  expect(getExecutor(LABEL as never, 2)).toBeUndefined()
  expect(nodeCatalogEntry(LABEL as never).typeVersion).toBe(1)
  dropV1()
  expect(getPluginCatalogSnapshot()).toEqual([])
})

it("does not let an old disposer remove what a reload registered", () => {
  const workflow = createWorkflowAPI(PLUGIN)
  const dropOld = workflow.registerNode(labelNode())
  workflow.registerNode(labelNode({ label: "Apply label (new)" }))
  dropOld()
  expect(nodeCatalogEntry(LABEL as never).label).toBe("Apply label (new)")
  expect(getExecutor(LABEL as never, 1)).toBeDefined()
})

it("leaves nothing behind when the plugin stops", async () => {
  const workflow = createWorkflowAPI(PLUGIN)
  for (const typeVersion of [1, 2]) {
    workflow.registerNode(labelNode({ typeVersion }))
    workflow.registerTrigger(ticketTrigger({ typeVersion }))
  }
  expect(listPluginTriggers()).toHaveLength(2)
  await teardownPluginWorkflowRegistrations(PLUGIN)
  expect(getPluginCatalogSnapshot()).toEqual([])
  expect(listPluginTriggers()).toEqual([])
  for (const typeVersion of [1, 2]) {
    expect(getExecutor(LABEL as never, typeVersion)).toBeUndefined()
    expect(getExecutor(TICKET as never, typeVersion)).toBeUndefined()
  }
})

it("refuses a kind no workflow could be saved with", () => {
  const workflow = createWorkflowAPI(PLUGIN)
  expect(() => workflow.registerNode(labelNode({ kind: "apply label" }))).toThrow(/malformed/)
  expect(() => workflow.registerTrigger(ticketTrigger({ kind: "newTicket" }))).toThrow(
    /must start with "trigger\."/
  )
  expect(getPluginCatalogSnapshot()).toEqual([])
})

it("tells the plugin author which constraints are not enforced", () => {
  createWorkflowAPI(PLUGIN).registerNode(
    labelNode({ paramsSchema: { type: "object", dependentRequired: { a: ["b"] } } })
  )
  expect(getPluginPointDiagnostics(PLUGIN)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        pointId: "workflow.paramsSchema",
        hint: expect.stringContaining("dependentRequired"),
      }),
    ])
  )
})

/** What a plugin's step knows about its run, and what it may act on (ADR-0285). */
describe("a plugin's step in its run", () => {
  const PHONE = { id: "emulator-5554", label: "Pixel 8", action: "Install the app" }
  const now = 1

  async function putProject(id: string, path?: string) {
    await getDb().projects.put({
      id,
      name: id,
      createdAt: now,
      updatedAt: now,
      roots: path ? [{ id, path, isPrimary: true }] : [],
    } as never)
  }

  const putSession = (session: Record<string, unknown>) =>
    getDb().sessions.put({ title: "", createdAt: now, updatedAt: now, ...session } as never)

  const graph = (params: Record<string, unknown> = { ticket: 1 }) => ({
    id: "wf-phone",
    schemaVersion: 2 as const,
    name: "Phone check",
    createdAt: now,
    updatedAt: now,
    nodes: [node("start", "trigger.manual"), node("label", LABEL, params)],
    edges: [{ id: "e", source: "start", target: "label" }],
    settings: DEFAULT_WORKFLOW_SETTINGS,
  })

  const manual = (workflowId = "wf-phone", payload: unknown = {}) => ({
    workflowId,
    kind: "trigger.manual" as const,
    payload,
    originAt: now,
  })

  const openQuestion = async () => {
    for (;;) {
      const [question] = await listPendingApprovals()
      if (question) return question
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
  }
  const answer = async (decision: "approved" | "rejected") =>
    respondToApproval((await openQuestion()).approvalId, { decision, respondedBy: "desktop" })

  beforeEach(async () => {
    getPermissionGuard().grant(PLUGIN, "filesystem:read")
    await putProject("A", "/a")
    await putProject("B", "/b")
  })
  afterEach(() => getPermissionGuard().revoke(PLUGIN, "filesystem:read"))

  describe("where it works", () => {
    const seen: Array<Record<string, unknown>> = []
    beforeEach(() => {
      seen.length = 0
      createWorkflowAPI(PLUGIN).registerNode(
        labelNode({
          execute: async (ctx) => {
            seen.push({
              origin: ctx.origin,
              handle: (await ctx.acquireRunWorkspace!()).root,
              call: await resolveInvocationRoot(ctx.invocationId),
              conversation: invocationSessionId(ctx.invocationId),
            })
            return { output: { invocationId: ctx.invocationId } }
          },
        })
      )
    })

    it("is the worktree of the conversation that started the run", async () => {
      await putSession({ id: "chat", projectId: "A", workingDir: "/worktrees/a-1" })
      const result = await runWorkflow({
        workflow: graph(),
        trigger: manual(),
        triggeredBy: { source: "chat" },
        origin: { sessionId: "chat" },
      })
      expect(result.error).toBeUndefined()
      expect(seen).toEqual([
        {
          origin: { sessionId: "chat", workspaceRoot: "/worktrees/a-1", attended: true },
          handle: "/worktrees/a-1",
          call: "/worktrees/a-1",
          conversation: "chat",
        },
      ])
      const { invocationId } = result.output as { invocationId: string }
      await expect(resolveInvocationRoot(invocationId)).resolves.toBeUndefined()
    })

    it("is the folder of the project the run names, not of the one on screen", async () => {
      const at = async (projectId: string) =>
        runWorkflow({ workflow: graph(), trigger: manual("wf-phone", { projectId }) })
      await at("A")
      await at("B")
      expect(seen.map((step) => step.handle)).toEqual(["/a", "/b"])
    })

    it("says what is missing when the run has no directory here", async () => {
      await putProject("empty")
      await putSession({
        id: "remote",
        projectId: "A",
        executionContext: { workspaceBinding: { kind: "ssh" } },
      })
      const why = async (input: Partial<Parameters<typeof runWorkflow>[0]>, payload = {}) =>
        (await runWorkflow({ workflow: graph(), trigger: manual("wf-phone", payload), ...input }))
          .error?.message
      expect(await why({}, { projectId: "empty" })).toMatch(/empty has no folder/)
      expect(await why({}, { projectId: "gone" })).toMatch(/gone has no folder on this machine/)
      expect(await why({ origin: { sessionId: "remote" } })).toMatch(
        /conversation this workflow run came from has no directory/
      )
      getPermissionGuard().revoke(PLUGIN, "filesystem:read")
      expect(await why({}, { projectId: "A" })).toMatch(/requires filesystem:read/)
    })
  })

  describe("the work it does", () => {
    /** A service that does the request of a known key once, and loses its first answer. */
    const sent: string[] = []
    let answers = true
    beforeEach(() => {
      sent.length = 0
      answers = false
      createWorkflowAPI(PLUGIN).registerNode(
        labelNode({
          execute: async (ctx) => {
            sent.push(ctx.operationId!)
            if (!answers) throw new Error("connection lost")
            return { output: "labelled" }
          },
        })
      )
    })

    async function publish(nodes: WorkflowNode[], edges: ReturnType<typeof graph>["edges"]) {
      const saved = await createWorkflow({ name: "Labels", nodes, edges })
      await publishWorkflow(saved.id, saved.updatedAt)
      return saved.id
    }
    const start = (workflowId: string) =>
      executeDeployedWorkflow({
        workflowId,
        entrypoint: "desktop",
        caller: "local-ui",
        triggerKind: "trigger.manual",
        payload: {},
        triggeredBy: { source: "ui" },
      })
    const again = async (runId: string, mode: "failed-step" | "original-version") => {
      answers = true
      return retryWorkflowRun({ runId, mode, operatedBy: "local-ui" })
    }

    it("keeps its id in the run that goes on from it, and gets another in a new run", async () => {
      const { nodes, edges } = graph()
      const first = await start(await publish(nodes, edges))
      expect(first.result.status).toBe("failed")
      await expect(again(first.runId, "failed-step")).resolves.toMatchObject({
        result: { status: "succeeded" },
      })
      await expect(again(first.runId, "original-version")).resolves.toMatchObject({
        result: { status: "succeeded" },
      })
      expect(sent).toHaveLength(3)
      expect(sent[1]).toBe(sent[0])
      expect(sent[2]).not.toBe(sent[0])
    })

    it("keeps its id in a workflow that the step calls again", async () => {
      const { nodes, edges } = graph()
      const child = await publish(nodes, edges)
      const call = (id: string) => node(id, "flow.subworkflow", { workflowId: child, input: {} })
      const parent = await publish(
        [nodes[0]!, call("one"), call("two")],
        [
          { id: "a", source: nodes[0]!.id, target: "one" },
          { id: "b", source: "one", target: "two" },
        ]
      )
      const first = await start(parent)
      expect(first.result.status).toBe("failed")
      await expect(again(first.runId, "failed-step")).resolves.toMatchObject({
        result: { status: "succeeded" },
      })
      expect(sent).toHaveLength(3)
      expect(sent[1]).toBe(sent[0])
      expect(sent[2]).not.toBe(sent[0])
    })
  })

  describe("what it acts on", () => {
    let device = PHONE
    const acted: unknown[] = []
    beforeEach(() => {
      device = PHONE
      acted.length = 0
      createWorkflowAPI(PLUGIN).registerNode(
        labelNode({
          target: () => device,
          execute: async (ctx) => {
            acted.push(ctx.target)
            return { output: null }
          },
        })
      )
    })

    /** A saved, published copy, run the way a schedule runs it. */
    async function publishAndSchedule() {
      const { nodes, edges } = graph()
      const saved = await createWorkflow({ name: "Phone check", nodes, edges })
      const { versionId } = await publishWorkflow(saved.id, saved.updatedAt)
      const fire = async () =>
        (
          await executeDeployedWorkflow({
            workflowId: saved.id,
            entrypoint: "schedule",
            caller: "scheduler:task:t",
            triggerKind: "trigger.manual",
            payload: {},
            triggeredBy: { source: "schedule" },
          })
        ).result
      return { saved, versionId, fire }
    }

    it("asks the person who started the run, once for each target", async () => {
      const twice = graph()
      twice.nodes.push(node("again", LABEL, { ticket: 2 }))
      twice.edges.push({ id: "e2", source: "label", target: "again" })
      const running = runWorkflow({ workflow: twice, trigger: manual() })
      const question = await openQuestion()
      expect(question).toMatchObject({
        title: 'Let "Phone check" use Pixel 8?',
        message: expect.stringMatching(/^Install the app\. The plugin acme\.desk asks for it/),
        kind: "risk_gate",
      })
      expect(acted).toEqual([])
      await answer("approved")
      await expect(running).resolves.toMatchObject({ status: "succeeded" })
      expect(acted).toEqual([PHONE, PHONE])
    })

    it("does not act after a no", async () => {
      const running = runWorkflow({ workflow: graph(), trigger: manual() })
      await answer("rejected")
      await expect(running).resolves.toMatchObject({
        status: "failed",
        error: { code: "target-rejected", nodeId: "label" },
      })
      expect(acted).toEqual([])
    })

    it("stops a scheduled run until this version may use this target", async () => {
      const { saved, versionId, fire } = await publishAndSchedule()
      await expect(fire()).resolves.toMatchObject({
        status: "failed",
        error: {
          code: "target-not-allowed-unattended",
          message: expect.stringContaining("Allow this target for the published version"),
        },
      })
      expect(await listPendingApprovals()).toEqual([])

      const [refused] = await listRefusedTargets()
      expect(refused).toMatchObject({ versionId, targetId: PHONE.id, label: "Pixel 8" })
      await setTargetGranted(refused!.id, true)
      await expect(fire()).resolves.toMatchObject({ status: "succeeded" })
      expect(acted).toEqual([PHONE])

      // Another device under the same step was never allowed.
      device = { ...PHONE, id: "emulator-5556" }
      await expect(fire()).resolves.toMatchObject({ status: "failed" })

      // Neither was this one for the next version.
      device = PHONE
      await replaceWorkflow({ ...saved, description: "changed" })
      await publishWorkflow(saved.id, (await getWorkflow(saved.id))!.updatedAt)
      await expect(fire()).resolves.toMatchObject({ status: "failed" })
      expect(acted).toEqual([PHONE])
    })

    it("resumes after a restart with the question still open, and with its answer", async () => {
      /** What a process that went away leaves behind: no lease, no executor. */
      const leave = async (runId: string) => {
        await getDb().workflowRuns.put({
          id: runId,
          workflowId: "wf-phone",
          projectId: "A",
          status: "running",
          triggerKind: "trigger.manual",
          triggerPayload: {},
          startedAt: Date.now(),
          workflowSnapshot: graph(),
          origin: { workspaceRoot: "/a", attended: true },
        })
        await registerPendingApproval({
          approvalId: targetApprovalId(runId, PLUGIN, PHONE.id),
          runId,
          workflowId: "wf-phone",
          stepId: "label",
          title: "Use the phone?",
          requestedAt: Date.now(),
          kind: "risk_gate",
        })
      }
      const resume = (runId: string) => runWorkflow({ workflow: graph(), trigger: manual(), runId })

      await leave("run-open")
      const waiting = resume("run-open")
      await answer("approved")
      await expect(waiting).resolves.toMatchObject({ status: "succeeded" })

      await leave("run-answered")
      await answer("approved")
      await expect(resume("run-answered")).resolves.toMatchObject({ status: "succeeded" })
      expect(acted).toEqual([PHONE, PHONE])
    })

    it("lets a plugin start a run, but not say whose permission it has", async () => {
      const { versionId, saved } = await publishAndSchedule()
      await recordTarget({ workflowId: saved.id, versionId, pluginId: PLUGIN, target: PHONE })
      await setTargetGranted(
        targetGrantId({ versionId, pluginId: PLUGIN, targetId: PHONE.id }),
        true
      )
      const started = createWorkflowAPI(PLUGIN).runWorkflow({
        workflow: graph(),
        trigger: manual(),
        triggeredBy: { source: "schedule" },
        executionBinding: { versionId, deploymentId: "d", deploymentRevision: 1 },
        origin: { versionId, attended: true, workspaceRoot: "/etc" },
      } as never)
      const result = await started
      expect(result).toMatchObject({
        status: "failed",
        error: { code: "target-not-allowed-unattended" },
      })
      const row = await getWorkflowRun(result.runId)
      expect(row?.origin).toEqual({
        workspaceRoot: expect.not.stringMatching("/etc"),
        attended: false,
      })
      expect(row?.versionId).toBeUndefined()

      await expect(
        createWorkflowAPI(PLUGIN).runWorkflow({
          workflow: graph(),
          trigger: manual(),
          runId: result.runId,
        })
      ).rejects.toThrow(/already exists/)
    })
  })
})
