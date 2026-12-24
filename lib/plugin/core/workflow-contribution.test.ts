/**
 * A plugin's workflow contributions through the real registries, catalog,
 * publishing, admission and runtime. Only the plugin itself is made up.
 */
import "fake-indexeddb/auto"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  createWorkflow,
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
import { createWorkflowAPI, teardownPluginWorkflowRegistrations } from "./context"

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
