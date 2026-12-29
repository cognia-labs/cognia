const mockChannelFor = jest.fn()
const mockRecordInConversation = jest.fn()
jest.mock("@/lib/chat/conversation-channel", () => ({
  conversationChannelFor: (binding: unknown) => mockChannelFor(binding),
  recordConversationCallbackBinding: (binding: unknown) => mockRecordInConversation(binding),
}))

import {
  createWorkflowAuthorAPI,
  createRemoteWorkflowEditor,
  withRemoteWorkflowEditor,
  canStageRemoteWorkflowProposal,
} from "./workflow-author-api"
import { withPluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import { openInvocationRoot } from "@/lib/plugin/core/invocation-root"
import { remoteWorkflowSession } from "@/lib/task-workspace/remote-workflow"
jest.mock("@/lib/task-workspace/remote-workflow", () => ({ remoteWorkflowSession: jest.fn() }))

import { getEditorStore, listEditorStores } from "@/lib/workflow/editor/store-registry"
import { useProposalStore } from "@/lib/workflow/editor/proposal-store"
import { runAutoLayoutForStore } from "@/lib/workflow/editor/auto-layout"
import { explainLastRun, explainValidation } from "@/lib/workflow/runtime/error-explainer"
import { listCopilotTemplates, materializeCopilotTemplate } from "@/lib/workflow/copilot-templates"
import {
  NODE_CATALOG,
  getPluginCatalogSnapshot,
  nodeCatalogEntry,
} from "@/lib/workflow/nodes/catalog"
import { refreshAllWorkflowTemplateWarnings } from "@/lib/plugin/registries/workflow-template-registry"
import { runWorkflow } from "@/lib/workflow/runtime/orchestrator"
import { executeRunWorkflowTyped } from "@/lib/workflow/publish/run-workflow-typed-tool"
import {
  WORKFLOW_RUNNER_TOOL_DEFINITION,
  WORKFLOW_RUNNER_TOOL_NAME,
} from "@/lib/workflow/publish/runner-tool"
import {
  findWorkflowById,
  findWorkflowByName,
  listWorkflowSummaries,
} from "@/lib/workflow/library/lookup"
import {
  approvalActorScope,
  resolveWorkflowTriggerOrigin,
} from "@/lib/workflow/runtime/trigger-origin"
import { buildApprovalSurface } from "@/lib/ai/agent/execution/hitl/workflow-approval-surface"
import { createWorkflowWaitEvent, emitWorkflowWaitEvent } from "@/lib/db/workflow-waitpoints"

jest.mock("@/lib/workflow/editor/store-registry", () => ({
  getEditorStore: jest.fn(),
  listEditorStores: jest.fn(),
}))
jest.mock("@/lib/workflow/editor/proposal-store", () => ({
  useProposalStore: { getState: jest.fn() },
}))
jest.mock("@/lib/workflow/editor/auto-layout", () => ({
  runAutoLayoutForStore: jest.fn(),
}))
jest.mock("@/lib/workflow/runtime/error-explainer", () => ({
  explainLastRun: jest.fn(),
  explainValidation: jest.fn(),
}))
jest.mock("@/lib/workflow/copilot-templates", () => ({
  listCopilotTemplates: jest.fn(),
  materializeCopilotTemplate: jest.fn(),
}))
jest.mock("@/lib/workflow/nodes/catalog", () => ({
  NODE_CATALOG: [{ kind: "start" }],
  getPluginCatalogSnapshot: jest.fn(),
  nodeCatalogEntry: jest.fn(),
}))
jest.mock("@/lib/plugin/registries/workflow-template-registry", () => ({
  refreshAllWorkflowTemplateWarnings: jest.fn(),
}))
jest.mock("@/lib/workflow/runtime/orchestrator", () => ({ runWorkflow: jest.fn() }))
jest.mock("@/lib/workflow/publish/run-workflow-typed-tool", () => ({
  executeRunWorkflowTyped: jest.fn(),
}))
jest.mock("@/lib/workflow/library/lookup", () => ({
  findWorkflowById: jest.fn(),
  findWorkflowByName: jest.fn(),
  listWorkflowSummaries: jest.fn(),
}))
jest.mock("@/lib/workflow/runtime/trigger-origin", () => ({
  approvalActorScope: jest.fn(),
  resolveWorkflowTriggerOrigin: jest.fn(),
}))
jest.mock("@/lib/ai/agent/execution/hitl/workflow-approval-surface", () => ({
  buildApprovalSurface: jest.fn(),
}))
jest.mock("@/lib/db/workflow-waitpoints", () => ({
  ...jest.requireActual("@/lib/db/workflow-waitpoints"),
  createWorkflowWaitEvent: jest.fn(),
  emitWorkflowWaitEvent: jest.fn(),
}))

const mockPinPublication = jest.fn()
jest.mock("@/lib/workflow/runtime/execution-authority", () => ({
  createPublishedWorkflowDependencyBinding: (...args: unknown[]) => mockPinPublication(...args),
}))

const mockWorkflowRun = jest.fn<Promise<unknown>, [string]>()
jest.mock("@/lib/db/workflows", () => ({
  ...jest.requireActual("@/lib/db/workflows"),
  getWorkflowRun: (id: string) => mockWorkflowRun(id),
}))

const card = { surfaceId: "wfsurf:1", workflowName: "Daily", surface: { rootId: "root" } }
const channel = {
  approveWorkflowRun: jest.fn(async () => card),
  approveWorkflowFanout: jest.fn(async () => card),
}

const mockGetEditorStore = jest.mocked(getEditorStore)
const mockListEditorStores = jest.mocked(listEditorStores)

function createState() {
  const workflow = {
    id: "wf-1",
    schemaVersion: 2,
    name: "Workflow",
    nodes: [],
    edges: [],
    settings: {},
    tags: [],
    createdAt: 1,
    updatedAt: 2,
  }
  return {
    workflowId: "wf-1",
    baseWorkflow: workflow,
    nodes: [{ id: "node-1", data: { kind: "start", label: "Start" }, position: { x: 0, y: 0 } }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    selectedNodeIds: ["node-1"],
    selectedEdgeIds: [],
    runStatusByStepId: { "node-1": "succeeded" },
    validationByStepId: {},
    lastRunByStepId: {},
    toWorkflow: jest.fn(() => workflow),
    addNode: jest.fn(() => "node-2"),
    removeNodes: jest.fn(),
    removeEdges: jest.fn(),
    connect: jest.fn(() => "edge-1"),
    updateEdge: jest.fn(() => true),
    updateNodeData: jest.fn(),
    revalidateNode: jest.fn(() => ({ valid: true, errors: [] })),
    applyProposalOps: jest.fn(() => ({ applied: 2 })),
    setNodes: jest.fn(),
    groupSelected: jest.fn(() => "group-1"),
    setSelectedNodes: jest.fn(),
    setViewport: jest.fn(),
    pulseNode: jest.fn(),
  }
}

function installEditor(state = createState()) {
  const store = { getState: jest.fn(() => state) }
  mockGetEditorStore.mockImplementation((id) => (id === "wf-1" ? (store as never) : null))
  mockListEditorStores.mockReturnValue([{ workflowId: "wf-1", store: store as never }])
  return { state, store }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockChannelFor.mockResolvedValue(channel)
  mockRecordInConversation.mockResolvedValue(true)
  mockGetEditorStore.mockReturnValue(null)
  mockListEditorStores.mockReturnValue([])
  jest.mocked(resolveWorkflowTriggerOrigin).mockResolvedValue({
    source: "im",
    sessionId: "root",
    adapterId: "ad",
    conversationKey: "lark:ad:chat",
    initiator: { platformIdentityId: "requester", remoteUserId: "requester" },
  })
})

describe("workflow approval cards", () => {
  const origin = {
    source: "im" as const,
    sessionId: "root",
    adapterId: "ad",
    conversationKey: "lark:ad:chat",
  }
  const input = { workflowId: "wf", workflowName: "Daily", triggeredFrom: origin }
  // What the Host recorded for the session, initiator included.
  const resolved = {
    ...origin,
    initiator: { platformIdentityId: "requester", remoteUserId: "requester" },
  }

  it("asks the origin's channel to hold the run, and reports what it posted", async () => {
    expect(
      await createWorkflowAuthorAPI().prepareWorkflowApproval({
        workflowId: "wf",
        runParams: { a: 1 },
        triggeredFrom: origin,
      })
    ).toEqual({ sent: true, ...card })
    expect(mockChannelFor).toHaveBeenCalledWith({
      conversationKey: "lark:ad:chat",
      adapterId: "ad",
    })
    expect(channel.approveWorkflowRun).toHaveBeenCalledWith({
      personalContext: { unverifiedReason: "workflow plugin invocation unavailable" },
      workflowId: "wf",
      runParams: { a: 1 },
      triggeredFrom: resolved,
    })
    channel.approveWorkflowRun.mockRejectedValueOnce(new Error("hold failed"))
    await expect(createWorkflowAuthorAPI().prepareWorkflowApproval(input)).rejects.toThrow(
      "hold failed"
    )
  })

  it("asks the origin's channel to post the fan-out card for the Host's initiator", async () => {
    const scope = { mode: "initiator" as const, allowedUserIds: ["requester"] }
    jest.mocked(approvalActorScope).mockReturnValue(scope)
    const forged = {
      ...input,
      triggeredFrom: {
        ...origin,
        initiator: { platformIdentityId: "forged", remoteUserId: "forged" },
      },
    }
    expect(await createWorkflowAuthorAPI().prepareFanoutApproval(forged)).toEqual({
      sent: true,
      ...card,
    })
    expect(approvalActorScope).toHaveBeenCalledWith(resolved)
    expect(channel.approveWorkflowFanout).toHaveBeenCalledWith({
      personalContext: { unverifiedReason: "workflow plugin invocation unavailable" },
      workflowId: "wf",
      workflowName: "Daily",
      triggeredFrom: resolved,
      actorScope: scope,
    })
    await createWorkflowAuthorAPI().prepareWorkflowApproval(forged)
    expect(channel.approveWorkflowRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ triggeredFrom: resolved })
    )
  })

  it.each(["prepareWorkflowApproval", "prepareFanoutApproval"] as const)(
    "%s refuses a copied origin after the session is rebound",
    async (method) => {
      jest.mocked(resolveWorkflowTriggerOrigin).mockResolvedValueOnce({
        source: "im",
        sessionId: "root",
        adapterId: "other",
        conversationKey: "lark:other:chat",
      })
      await expect(createWorkflowAuthorAPI()[method](input)).rejects.toThrow("no longer matches")
      expect(mockChannelFor).not.toHaveBeenCalled()
    }
  )

  it.each([{ source: "ui" as const }, { source: "im" as const, adapterId: "ad" }])(
    "refuses an origin without an IM conversation: %j",
    async (triggeredFrom) => {
      await expect(
        createWorkflowAuthorAPI().prepareFanoutApproval({ ...input, triggeredFrom })
      ).rejects.toThrow("requires an IM origin")
      expect(mockChannelFor).not.toHaveBeenCalled()
    }
  )

  it.each(["prepareWorkflowApproval", "prepareFanoutApproval"] as const)(
    "%s refuses a conversation no channel serves",
    async (method) => {
      mockChannelFor.mockResolvedValueOnce(null)
      await expect(createWorkflowAuthorAPI()[method](input)).rejects.toThrow("delivery target")
      expect(channel.approveWorkflowRun).not.toHaveBeenCalled()
      expect(channel.approveWorkflowFanout).not.toHaveBeenCalled()
    }
  )
})

describe("createWorkflowAuthorAPI", () => {
  it("serves only a live scoped view and never falls back to an identically named editor", async () => {
    const id = "cognia-workflow-ai"
    const api = createWorkflowAuthorAPI(id)
    installEditor()
    const openProposal = jest.fn()
    jest.mocked(useProposalStore.getState).mockReturnValue({ openProposal } as never)
    const read = jest.fn(async () =>
      JSON.stringify({ ...createState().baseWorkflow, name: "Remote", settings: undefined })
    )
    const lease = {
      workflowId: "wf-1",
      proposalKey: "private",
      propose: true,
      read,
      assertLive: jest.fn(),
      check: jest.fn(),
    } as unknown as NonNullable<ReturnType<typeof remoteWorkflowSession>>
    const lookup = jest
      .mocked(remoteWorkflowSession)
      .mockImplementation((sid) => (sid === "chat" ? lease : undefined))
    const invoke = (fn: () => void) =>
      withPluginExecutionContext(id, { sessionId: "chat", executionRunId: "turn" }, fn)
    try {
      read.mockResolvedValueOnce(
        JSON.stringify({ ...createState().baseWorkflow, id: "another", settings: undefined })
      )
      await expect(
        withRemoteWorkflowEditor(
          lease,
          "turn",
          "wf-1",
          true,
          new AbortController().signal,
          () => {}
        )
      ).rejects.toThrow("Invalid remote workflow graph")
      await withRemoteWorkflowEditor(
        lease,
        "turn",
        "wf-1",
        true,
        new AbortController().signal,
        () =>
          invoke(() => {
            expect(api.resolveEditor("wf-1")).toMatchObject({
              ok: true,
              editor: { workflow: { name: "Remote" } },
            })
            expect(api.resolveEditor("other")).toMatchObject({ ok: false })
            expect(canStageRemoteWorkflowProposal(id)).toBe(true)
            const input = {
              workflowId: "wf-1",
              proposalId: "p",
              summary: "Review",
              ops: [],
              baseRevision: "r",
            }
            api.stageProposal(input)
            expect(openProposal).toHaveBeenCalledWith("private", input)
            expect(() => api.stageProposal({ ...input, workflowId: "other" })).toThrow()
            expect(() => api.mutateEditor("wf-1", {} as never)).toThrow()
          })
      )
      expect(() => invoke(() => api.resolveEditor("wf-1"))).toThrow(
        "Missing remote workflow invocation"
      )
      expect(mockGetEditorStore).not.toHaveBeenCalled()
    } finally {
      lookup.mockReset()
    }
  })
  it("exposes versioned builtin schemas without rewriting plugin contracts", () => {
    const branch = { kind: "flow.branch", category: "flow", label: "Branch" }
    jest.mocked(nodeCatalogEntry).mockReturnValue(branch as never)
    const api = createWorkflowAuthorAPI()
    expect(api.getNodeCatalogEntry("flow.branch")).toMatchObject({
      typeVersion: 2,
      paramsSchema: { required: ["conditions"] },
    })
  })

  it("resolves only an unambiguous editor and returns a detached snapshot", () => {
    const api = createWorkflowAuthorAPI()
    expect(api.resolveEditor("missing")).toEqual({
      ok: false,
      reason: "not-open",
      requestedId: "missing",
    })
    expect(api.resolveEditor()).toEqual({ ok: false, reason: "not-open" })

    const { state, store } = installEditor()
    const resolved = api.resolveEditor("wf-1")
    expect(resolved).toMatchObject({ ok: true, editor: { workflowId: "wf-1" } })
    if (resolved.ok) {
      resolved.editor.nodes[0].position.x = 99
      expect(state.nodes[0].position.x).toBe(0)
    }
    expect(api.resolveEditor()).toMatchObject({ ok: true, editor: { workflowId: "wf-1" } })

    mockListEditorStores.mockReturnValue([
      { workflowId: "wf-1", store: store as never },
      { workflowId: "wf-2", store: store as never },
    ])
    expect(api.resolveEditor()).toEqual({
      ok: false,
      reason: "ambiguous",
      openIds: ["wf-1", "wf-2"],
    })
  })

  it("executes every supported editor command without exposing the live store", () => {
    const { state } = installEditor()
    const api = createWorkflowAuthorAPI()

    expect(
      api.mutateEditor("wf-1", {
        kind: "add-node",
        nodeKind: "trigger.manual",
        position: { x: 1, y: 2 },
      })
    ).toEqual({
      kind: "add-node",
      nodeId: "node-2",
    })
    expect(api.mutateEditor("wf-1", { kind: "remove-nodes", ids: ["node-1"] })).toEqual({
      kind: "remove-nodes",
    })
    expect(api.mutateEditor("wf-1", { kind: "remove-edges", ids: ["edge-1"] })).toEqual({
      kind: "remove-edges",
    })
    expect(
      api.mutateEditor("wf-1", { kind: "connect", source: "node-1", target: "node-2" })
    ).toEqual({
      kind: "connect",
      edgeId: "edge-1",
    })
    expect(
      api.mutateEditor("wf-1", { kind: "update-edge", id: "edge-1", patch: { label: "next" } })
    ).toEqual({
      kind: "update-edge",
      updated: true,
    })
    expect(
      api.mutateEditor("wf-1", { kind: "update-node", id: "node-1", patch: { label: "Begin" } })
    ).toEqual({ kind: "update-node" })
    expect(api.mutateEditor("wf-1", { kind: "revalidate-node", id: "node-1" })).toEqual({
      kind: "revalidate-node",
      validation: { valid: true, errors: [] },
    })
    expect(api.mutateEditor("wf-1", { kind: "apply-proposal", ops: [] })).toEqual({
      kind: "apply-proposal",
      applied: 2,
    })
    expect(api.mutateEditor("wf-1", { kind: "set-nodes", nodes: [] })).toEqual({
      kind: "set-nodes",
    })
    expect(api.mutateEditor("wf-1", { kind: "group-nodes", ids: ["node-1"] })).toEqual({
      kind: "group-nodes",
      groupId: "group-1",
    })
    expect(api.mutateEditor("wf-1", { kind: "select-nodes", ids: ["node-1"] })).toEqual({
      kind: "select-nodes",
    })
    expect(
      api.mutateEditor("wf-1", { kind: "set-viewport", viewport: { x: 1, y: 2, zoom: 2 } })
    ).toEqual({
      kind: "set-viewport",
    })
    expect(api.mutateEditor("wf-1", { kind: "pulse-node", id: "node-1", durationMs: 100 })).toEqual(
      { kind: "pulse-node" }
    )
    expect(state.addNode).toHaveBeenCalled()
    expect(state.pulseNode).toHaveBeenCalledWith("node-1", 100)
    expect(() => api.mutateEditor("missing", { kind: "remove-nodes", ids: [] })).toThrow(
      'Workflow editor for "missing" is not open.'
    )
  })

  it("governs editor helpers and delegates non-editor workflow capabilities", async () => {
    const { store } = installEditor()
    const proposal = { proposalId: "proposal-1" }
    const openProposal = jest.fn(() => proposal)
    jest.mocked(useProposalStore.getState).mockReturnValue({ openProposal } as never)
    jest.mocked(runAutoLayoutForStore).mockResolvedValueOnce("applied")
    jest.mocked(explainValidation).mockReturnValue([{ nodeId: "node-1" }] as never)
    jest.mocked(explainLastRun).mockReturnValue({ status: "succeeded" } as never)
    jest.mocked(listCopilotTemplates).mockReturnValue([{ id: "template-1" }] as never)
    jest.mocked(materializeCopilotTemplate).mockReturnValue({ workflow: { id: "wf-new" } } as never)
    jest.mocked(getPluginCatalogSnapshot).mockReturnValue([{ kind: "plugin-node" }] as never)
    jest.mocked(nodeCatalogEntry).mockReturnValue({ kind: "start" } as never)

    const api = createWorkflowAuthorAPI()
    expect(
      api.stageProposal({
        proposalId: "proposal-1",
        workflowId: "wf-1",
        summary: "Change",
        ops: [],
        baseRevision: "revision-1",
      })
    ).toBe(proposal)
    expect(await api.autoLayoutEditor("wf-1", "LR")).toBe(1)
    expect(runAutoLayoutForStore).toHaveBeenCalledWith(store, { direction: "LR" })
    // The user switched workflows or asked for another layout meanwhile.
    jest.mocked(runAutoLayoutForStore).mockResolvedValueOnce("stale")
    expect(await api.autoLayoutEditor("wf-1")).toBe(0)
    expect(api.explainEditorValidation("wf-1")).toEqual([{ nodeId: "node-1" }])
    expect(api.explainEditorLastRun("wf-1")).toEqual({ status: "succeeded" })
    expect(api.listCopilotTemplates()).toEqual([{ id: "template-1" }])
    expect(api.materializeCopilotTemplate("template-1", {} as never)).toEqual({
      workflow: { id: "wf-new" },
    })
    expect(api.listNodeCatalog()).toEqual([...NODE_CATALOG, { kind: "plugin-node" }])
    expect(api.getNodeCatalogEntry("start")).toEqual({ kind: "start" })
    api.refreshTemplateWarnings()
    expect(refreshAllWorkflowTemplateWarnings).toHaveBeenCalledTimes(1)
  })

  it("delegates execution, discovery, connector, and wait-event operations", async () => {
    const runResult = { status: "completed" }
    const typedResult = { ok: true }
    const summaries = [{ id: "wf-1" }]
    const nameResult = { kind: "found", workflow: summaries[0] }
    const trigger = { type: "manual" }
    const actor = { kind: "user" }
    const surface = { type: "a2ui" }
    const waitEvent = { id: "event-1" }
    jest.mocked(runWorkflow).mockResolvedValue(runResult as never)
    jest.mocked(executeRunWorkflowTyped).mockResolvedValue(typedResult as never)
    jest.mocked(listWorkflowSummaries).mockResolvedValue(summaries as never)
    jest.mocked(findWorkflowByName).mockResolvedValue(nameResult as never)
    jest.mocked(findWorkflowById).mockResolvedValue(summaries[0] as never)
    jest.mocked(resolveWorkflowTriggerOrigin).mockResolvedValue(trigger as never)
    jest.mocked(approvalActorScope).mockReturnValue(actor as never)
    jest.mocked(buildApprovalSurface).mockReturnValue(surface as never)
    jest.mocked(createWorkflowWaitEvent).mockReturnValue(waitEvent as never)
    jest.mocked(emitWorkflowWaitEvent).mockResolvedValue(waitEvent as never)

    const api = createWorkflowAuthorAPI()
    expect(await api.runWorkflow({ workflowId: "wf-1" } as never)).toBe(runResult)
    expect(await api.executeRunWorkflowTyped({ name: "Workflow" })).toBe(typedResult)
    expect(executeRunWorkflowTyped).toHaveBeenLastCalledWith({ name: "Workflow" }, {}, undefined)
    expect(api.getRunnerToolDefinition()).toEqual({
      name: WORKFLOW_RUNNER_TOOL_NAME,
      definition: WORKFLOW_RUNNER_TOOL_DEFINITION,
    })
    expect(await api.listWorkflowSummaries(5)).toBe(summaries)
    expect(await api.findWorkflowByName("Workflow")).toBe(nameResult)
    expect(await api.findWorkflowById("wf-1")).toBe(summaries[0])
    expect(await api.resolveTriggerOrigin("session-1")).toBe(trigger)
    expect(api.approvalActorScope(trigger as never)).toBe(actor)

    const binding = {
      adapterId: "adapter",
      actionId: "action",
      kind: "approval",
      surfaceId: "surface",
      componentId: "component",
      payload: {},
      actorScope: actor,
    }
    await api.recordCallbackBinding(binding as never)
    expect(mockRecordInConversation).toHaveBeenCalledWith(binding)
    expect(api.buildApprovalSurface({ bindingId: "binding", workflowName: "Workflow" })).toBe(
      surface
    )
    expect(await api.emitWaitEvent({ key: "ready", source: "plugin" })).toBe(waitEvent)
    expect(emitWorkflowWaitEvent).toHaveBeenCalledWith(waitEvent)
  })

  it("keeps the id a plugin gives a wake, inside that plugin's own namespace", async () => {
    jest.mocked(createWorkflowWaitEvent).mockClear()
    const send = (pluginId: string, id?: string) =>
      createWorkflowAuthorAPI(pluginId).emitWaitEvent({
        key: "ready",
        source: "p",
        ...(id && { id }),
      })
    await send("alpha", "order-1")
    await send("alpha", "order-1")
    await send("beta", "order-1")
    await send("alpha")
    const ids = jest.mocked(createWorkflowWaitEvent).mock.calls.map(([input]) => input.id)
    expect(ids[0]).toBe(ids[1])
    expect(ids[2]).not.toBe(ids[0])
    expect(ids[3]).toBeUndefined()
  })
})

it("pins host-resolved publications for plugin-created workflow approval bindings", async () => {
  const lock = {
    workflowId: "wf",
    versionId: "trusted-v1",
    deploymentId: "d1",
    deploymentRevision: 1,
  }
  mockPinPublication.mockResolvedValue(lock)
  const input = {
    adapterId: "ad",
    actionId: "wfapp:approve",
    surfaceId: "s",
    kind: "wf_approve" as const,
    actorScope: { mode: "operators" as const },
    payload: { workflowId: "wf", lockedDependency: { versionId: "untrusted" } },
  }
  await createWorkflowAuthorAPI().recordCallbackBinding(input)
  expect(mockPinPublication).toHaveBeenCalledWith("wf")
  expect(mockRecordInConversation).toHaveBeenLastCalledWith({
    ...input,
    payload: { ...input.payload, lockedDependency: lock },
  })
})

it("refuses plugin registration of dispatcher-only skill confirmations", async () => {
  await expect(
    createWorkflowAuthorAPI().recordCallbackBinding({
      adapterId: "ad",
      actionId: "skill_invoke:test.skill:0123456789abcdef0123456789abcdef",
      kind: "skill_invoke",
      surfaceId: "spoofed",
      conversationKey: "lark:ad:chat",
      payload: { skillId: "test.skill", sessionId: "root" },
      actorScope: { mode: "anyone" },
      skillConfirmationNonce: "0123456789abcdef0123456789abcdef",
    } as never)
  ).rejects.toThrow("Only the built-in skill dispatcher")
  expect(mockRecordInConversation).not.toHaveBeenCalled()
})

it("refuses a callback binding no conversation channel serves", async () => {
  mockRecordInConversation.mockResolvedValueOnce(false)
  await expect(
    createWorkflowAuthorAPI().recordCallbackBinding({
      adapterId: "gone",
      actionId: "action",
      kind: "callback_query",
      surfaceId: "s",
      payload: {},
      actorScope: { mode: "operators" },
    })
  ).rejects.toThrow("No conversation channel serves this callback binding")
})

it("keeps Host plugin execution provenance on workflow approval cards", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  const api = createWorkflowAuthorAPI("workflow-producer")
  await withPluginExecutionContext(
    "workflow-producer",
    { executionRunId: "host-private-run" },
    () =>
      api.prepareWorkflowApproval({
        workflowId: "wf",
        triggeredFrom: {
          source: "im",
          sessionId: "root",
          adapterId: "ad",
          conversationKey: "lark:ad:chat",
        },
      } as never)
  )
  expect(channel.approveWorkflowRun).toHaveBeenLastCalledWith(
    expect.objectContaining({
      personalContext: {
        sessionId: undefined,
        executionRunId: "host-private-run",
        receiptAttemptId: undefined,
      },
    })
  )
})

it("keeps the Host invocation on fanout cards before asynchronous origin lookup", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  const api = createWorkflowAuthorAPI("fanout-producer")
  await withPluginExecutionContext("fanout-producer", { executionRunId: "fanout-host-run" }, () =>
    api.prepareFanoutApproval({
      workflowId: "wf",
      workflowName: "Private title",
      triggeredFrom: {
        source: "im",
        sessionId: "root",
        adapterId: "ad",
        conversationKey: "lark:ad:chat",
      },
    } as never)
  )
  expect(channel.approveWorkflowFanout).toHaveBeenLastCalledWith(
    expect.objectContaining({
      personalContext: expect.objectContaining({ executionRunId: "fanout-host-run" }),
    })
  )
})

it("S2 workflow author callback refuses a marked producer before starting a new run", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  const api = createWorkflowAuthorAPI("s2-workflow")
  jest.mocked(runWorkflow).mockClear()
  await expect(
    withPluginExecutionContext("s2-workflow", { personalEgressBlocked: true }, () =>
      api.runWorkflow({} as never)
    )
  ).rejects.toMatchObject({ code: "personal-egress-denied" })
  expect(runWorkflow).not.toHaveBeenCalled()
  jest.mocked(runWorkflow).mockResolvedValue({ status: "succeeded" } as never)
  await expect(
    withPluginExecutionContext("s2-workflow", {}, () => api.runWorkflow({} as never))
  ).resolves.toMatchObject({ status: "succeeded" })
})

it("passes the Host invocation run to the typed workflow runner", async () => {
  const { withPluginExecutionContext } = await import("@/lib/plugin/core/invocation-identity")
  const { createDbTestFixture } = await import("@/lib/db/test-fixture")
  const fixture = createDbTestFixture()
  await fixture.initialize()
  const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
  await startToolExecutionRun(undefined, { runId: "calling-run" })
  try {
    await withPluginExecutionContext("workflow-parent", { executionRunId: "calling-run" }, () =>
      createWorkflowAuthorAPI("workflow-parent").executeRunWorkflowTyped({
        name: "Workflow",
        executionRunId: "forged",
      })
    )
    expect(executeRunWorkflowTyped).toHaveBeenLastCalledWith(
      { name: "Workflow", executionRunId: "forged" },
      { executionRunId: "calling-run" },
      undefined
    )
  } finally {
    await fixture.dispose()
  }
})

it("rejects a different workflow and invalid bytes before creating a remote review editor", async () => {
  const graph = { id: "other", name: "Example", nodes: [], edges: [], createdAt: 1, updatedAt: 1 }
  await expect(createRemoteWorkflowEditor("target", JSON.stringify(graph))).rejects.toThrow(
    "Invalid remote workflow graph"
  )
  await expect(createRemoteWorkflowEditor("target", "{")).rejects.toThrow(
    "Invalid remote workflow graph"
  )
})

describe("a run that a plugin starts", () => {
  const api = createWorkflowAuthorAPI("runner")
  const start = (
    input: Record<string, unknown>,
    context: { executionRunId?: string; invocationId?: string } = {}
  ) =>
    withPluginExecutionContext("runner", context, () =>
      api.runWorkflow({ workflow: { id: "wf" }, trigger: {}, ...input } as never)
    )
  const started = () =>
    jest.mocked(runWorkflow).mock.lastCall![0] as unknown as Record<string, unknown>
  /** Run `body` while a call into the plugin with this id is open. */
  async function duringCall(
    call: { root?: string; sessionId?: string; executionRunId?: string },
    body: (invocationId: string) => Promise<unknown>
  ) {
    const close = openInvocationRoot("call-1", async () => call.root, call)
    try {
      await body("call-1")
    } finally {
      close()
    }
  }

  beforeEach(() => {
    jest
      .mocked(runWorkflow)
      .mockReset()
      .mockResolvedValue({ status: "succeeded" } as never)
    mockWorkflowRun.mockReset().mockResolvedValue(undefined)
  })

  it("belongs to the conversation whose call started it", async () => {
    await duringCall({ root: "/worktrees/task", sessionId: "s1" }, async (invocationId) => {
      await start({}, { invocationId })
      expect(started().origin).toEqual({ sessionId: "s1" })
      // The plugin may name the call itself when it has lost the context.
      await start({ invocationId })
      expect(started()).not.toHaveProperty("invocationId")
      expect(started().origin).toEqual({ sessionId: "s1" })
    })
  })

  it("works in the directory of a call that has no conversation", async () => {
    await duringCall({ root: "/worktrees/task" }, async (invocationId) => {
      await start({}, { invocationId })
      expect(started().origin).toEqual({ workspaceRoot: "/worktrees/task" })
    })
  })

  it("belongs to the conversation the plugin names", async () => {
    await start({ sessionId: "named" })
    expect(started().origin).toEqual({ sessionId: "named" })
    expect(started()).not.toHaveProperty("sessionId")
  })

  it("takes no identity from the plugin", async () => {
    await start({
      runId: "fresh",
      executionBinding: { versionId: "someone-elses-version" },
      origin: { attended: true, versionId: "v1", workspaceRoot: "/etc" },
      projectId: "other",
    })
    expect(started()).toEqual({
      workflow: { id: "wf" },
      trigger: {},
      runId: "fresh",
      origin: {},
    })
  })

  it("cannot continue a run that exists with a graph of its own", async () => {
    mockWorkflowRun.mockResolvedValue({ id: "taken" })
    await expect(start({ runId: "taken" })).rejects.toThrow(/taken already exists/)
    expect(runWorkflow).not.toHaveBeenCalled()
  })

  describe("from a step of a workflow run", () => {
    const place = { sessionId: "s1", workspaceRoot: "/projects/b" }
    const RUN = "execution:workflow:caller"
    let fixture: ReturnType<typeof import("@/lib/db/test-fixture").createDbTestFixture>
    beforeEach(async () => {
      const { createDbTestFixture } = await import("@/lib/db/test-fixture")
      const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
      fixture = createDbTestFixture()
      await fixture.initialize()
      await startToolExecutionRun(undefined, { runId: RUN })
      await startToolExecutionRun(undefined, { runId: "execution:workflow:watched" })
      mockWorkflowRun.mockImplementation(async (id) =>
        id === "caller"
          ? { id, projectId: "B", origin: { ...place, versionId: "v1", attended: false } }
          : id === "watched"
            ? { id, origin: { attended: true } }
            : undefined
      )
    })
    afterEach(() => fixture.dispose())

    it("works where that run does, in its project, with its people", async () => {
      // The conversation of the run works in another project than the run.
      await duringCall(
        { root: "/projects/b", sessionId: "s1", executionRunId: RUN },
        async (id) => {
          await start({}, { executionRunId: RUN, invocationId: id })
          expect(started()).toMatchObject({ projectId: "B", origin: { ...place, attended: false } })
          expect(started().origin).not.toHaveProperty("versionId")
        }
      )
    })

    it("finds that run by the call, when the plugin has calls open in several", async () => {
      await duringCall({ root: "/projects/b", executionRunId: RUN }, async (invocationId) => {
        await start({ invocationId }, {})
        expect(started()).toMatchObject({ projectId: "B", origin: { attended: false } })
      })
    })

    it("does not claim that somebody is there when it cannot tell which run it is", async () => {
      await withPluginExecutionContext("runner", { executionRunId: RUN }, () =>
        start({}, { executionRunId: "execution:workflow:watched" })
      )
      expect(started().origin).toEqual({ attended: false })
      expect(started()).not.toHaveProperty("projectId")
    })

    it("works for the conversation the plugin names, still with nobody to ask", async () => {
      await start({ sessionId: "other" }, { executionRunId: RUN })
      expect(started().origin).toEqual({ sessionId: "other", attended: false })
      expect(started()).not.toHaveProperty("projectId")
    })

    it("tells a typed run the same", async () => {
      jest.mocked(executeRunWorkflowTyped).mockResolvedValue({ ok: true } as never)
      await withPluginExecutionContext("runner", { executionRunId: RUN }, () =>
        api.executeRunWorkflowTyped({ name: "Child" })
      )
      expect(jest.mocked(executeRunWorkflowTyped).mock.lastCall![2]).toEqual({
        projectId: "B",
        origin: { ...place, attended: false },
      })
    })
  })
})
