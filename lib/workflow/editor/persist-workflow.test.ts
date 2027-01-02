/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"

const commitWorkflowDefinition = jest.fn(async (workflow: VisualWorkflow) => ({
  workflow: { ...workflow, updatedAt: 99 },
  publicationInvalidated: false,
}))
const mockProjection = jest.fn<
  Promise<{ ok: true } | { ok: false; error: string }>,
  [VisualWorkflow]
>(async () => ({ ok: true }))
const mockGetWorkflow = jest.fn<Promise<VisualWorkflow | undefined>, [string]>()
jest.mock("@/lib/db/workflows", () => ({
  getWorkflow: (id: string) => mockGetWorkflow(id),
  projectPersistedWorkflowTriggers: (workflow: VisualWorkflow) => mockProjection(workflow),
  commitWorkflowDefinition: (...a: unknown[]) => commitWorkflowDefinition(a[0] as VisualWorkflow),
}))
let writeAuthority: "local" | "host" = "local"
jest.mock("@/lib/workflow/remote/write-authority", () => ({
  workflowWriteAuthority: () => writeAuthority,
}))
const saveWorkflowThroughHost = jest.fn(
  async (workflow: VisualWorkflow, _options?: { expectedUpdatedAt?: number }) => ({
    workflow: { ...workflow, updatedAt: 99 },
    publicationInvalidated: false,
  })
)
jest.mock("@/lib/workflow/remote/host-writes", () => ({
  saveWorkflowThroughHost: (...a: Parameters<typeof saveWorkflowThroughHost>) =>
    saveWorkflowThroughHost(...a),
}))

import { persistEditorWorkflow, reloadStoredWorkflow } from "./persist-workflow"
import { createEditorStore } from "./store"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

function buildWorkflow(nodeType: string): VisualWorkflow {
  return {
    id: "wf_persist",
    schemaVersion: 2,
    name: "Persist",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "n1",
        type: nodeType as VisualWorkflow["nodes"][number]["type"],
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "N1", params: {} },
      },
    ],
    edges: [],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 3, backoff: "exponential", baseMs: 1000 },
    },
  }
}

beforeEach(() => {
  commitWorkflowDefinition.mockClear()
  mockProjection.mockClear()
  saveWorkflowThroughHost.mockClear()
  writeAuthority = "local"
})

describe("persistEditorWorkflow", () => {
  it("persists through the canonical database path, marks saved, and reports zero issues", async () => {
    const store = createEditorStore(buildWorkflow("trigger.manual"))
    store.getState().setName("Edited") // mark dirty
    expect(store.getState().dirty).toBe(true)

    const result = await persistEditorWorkflow(store)

    expect(commitWorkflowDefinition).toHaveBeenCalledTimes(1)
    expect(store.getState().dirty).toBe(false)
    expect(store.getState().baseWorkflow.updatedAt).toBe(99)
    expect(result).toEqual({
      workflow: expect.objectContaining({ name: "Edited", updatedAt: 99 }),
      issueCount: 0,
      publicationInvalidated: false,
      editedDuringSave: false,
      hostWrite: false,
      triggerRegistration: { ok: true },
    })
    expect(mockProjection).toHaveBeenCalledTimes(1)
    expect(mockProjection).toHaveBeenCalledWith(result.workflow)
    // The desktop owns its workflows: nothing goes to a Host.
    expect(saveWorkflowThroughHost).not.toHaveBeenCalled()
  })

  it("saves through the paired Host that owns the workflow", async () => {
    writeAuthority = "host"
    const loaded = buildWorkflow("trigger.manual")
    const store = createEditorStore(loaded)
    store.getState().setName("Edited on the phone")

    const result = await persistEditorWorkflow(store)

    expect(result.hostWrite).toBe(true)
    expect(result.workflow.updatedAt).toBe(99)
    expect(saveWorkflowThroughHost.mock.calls).toEqual([
      [
        expect.objectContaining({ id: "wf_persist", name: "Edited on the phone" }),
        { base: loaded },
      ],
    ])
    expect(commitWorkflowDefinition).not.toHaveBeenCalled()
    expect(mockProjection).not.toHaveBeenCalled()
    expect(store.getState().dirty).toBe(false)

    // The next save starts from what this one wrote.
    store.getState().setName("Edited again")
    await persistEditorWorkflow(store)
    expect(saveWorkflowThroughHost.mock.calls[1][1]).toEqual({ base: result.workflow })
    // An overwrite the person asked for compares with nothing.
    await persistEditorWorkflow(store, { force: true })
    expect(saveWorkflowThroughHost.mock.calls[2][1]).toEqual({})
  })

  it("leaves the editor dirty when the Host write cannot be queued", async () => {
    writeAuthority = "host"
    saveWorkflowThroughHost.mockRejectedValueOnce(new Error("queue unavailable"))
    const store = createEditorStore(buildWorkflow("trigger.manual"))
    store.getState().setName("Edited on the phone")

    await expect(persistEditorWorkflow(store)).rejects.toThrow("queue unavailable")
    // Saved on the phone only is not saved: the user must be able to retry.
    expect(store.getState().dirty).toBe(true)
  })

  it("keeps the editor dirty when the graph changes while the write is in flight", async () => {
    const store = createEditorStore(buildWorkflow("trigger.manual"))
    store.getState().setName("Snapshot captured")
    commitWorkflowDefinition.mockImplementationOnce(async (workflow: VisualWorkflow) => {
      // The user keeps editing after the snapshot was taken.
      store.getState().setName("Edit during save")
      return { workflow: { ...workflow, updatedAt: 99 }, publicationInvalidated: false }
    })

    const result = await persistEditorWorkflow(store)

    // The row holds the snapshot; the editor holds the later edit.
    expect(commitWorkflowDefinition.mock.calls[0][0].name).toBe("Snapshot captured")
    expect(store.getState().toWorkflow().name).toBe("Edit during save")
    expect(result.editedDuringSave).toBe(true)
    expect(store.getState().dirty).toBe(true)
    // Persisted metadata still syncs, so a later save is not refused as stale.
    expect(store.getState().baseWorkflow.updatedAt).toBe(99)

    // Saving again carries the later edit and clears the marker.
    const second = await persistEditorWorkflow(store)
    expect(commitWorkflowDefinition.mock.calls[1][0].name).toBe("Edit during save")
    expect(second.editedDuringSave).toBe(false)
    expect(store.getState().dirty).toBe(false)
  })

  it("reports params errors from the persisted snapshot", async () => {
    const workflow = buildWorkflow("flow.branch")
    workflow.nodes[0].typeVersion = 2
    workflow.nodes[0].data.params = { condition: "true" }
    const result = await persistEditorWorkflow(createEditorStore(workflow))
    expect(result.issueCount).toBe(1)
  })

  it("reports the validation issue count for an invalid node", async () => {
    // ai.prompt with empty params is missing its required prompt → 1 issue.
    const store = createEditorStore(buildWorkflow("ai.prompt"))
    const result = await persistEditorWorkflow(store)
    expect(result.issueCount).toBeGreaterThan(0)
    expect(commitWorkflowDefinition).toHaveBeenCalledTimes(1)
  })

  it("counts issues from the node data being saved, not a stale validation cache", async () => {
    const store = createEditorStore(buildWorkflow("ai.prompt"))
    // Cache the "userPrompt required" error, then fix the param without the
    // revalidation having run yet (still inside the inspector's debounce).
    store.getState().revalidateNode("n1")
    store.getState().updateNodeData("n1", { params: { userPrompt: "hello" } })
    store.getState().scheduleRevalidateNode("n1")
    expect(store.getState().validationByStepId.n1?.hasErrors).toBe(true)

    const result = await persistEditorWorkflow(store)

    expect(result.issueCount).toBe(0)
    expect(store.getState().validationByStepId).toEqual({})
    expect(store.getState().diagnostics.byNodeId.n1 ?? []).not.toContainEqual(
      expect.objectContaining({ code: "nodeParam" })
    )
  })

  it("counts an issue even when the validation cache was explicitly cleared", async () => {
    const store = createEditorStore(buildWorkflow("ai.prompt"))
    store.getState().clearValidation()
    expect(store.getState().validationByStepId).toEqual({})

    const result = await persistEditorWorkflow(store)

    expect(result.issueCount).toBe(1)
    expect(store.getState().validationByStepId.n1?.fields.userPrompt).toEqual({ key: "required" })
  })

  it("reports the issues of the snapshot it wrote even if params change during the write", async () => {
    const store = createEditorStore(buildWorkflow("ai.prompt"))
    commitWorkflowDefinition.mockImplementationOnce(async (workflow: VisualWorkflow) => {
      // The user fills the field while the write is in flight.
      store.getState().updateNodeData("n1", { params: { userPrompt: "typed later" } })
      return { workflow: { ...workflow, updatedAt: 99 }, publicationInvalidated: false }
    })

    const result = await persistEditorWorkflow(store)

    // The toast describes what was written (still missing the prompt)…
    expect(result.issueCount).toBe(1)
    // …while the live cache reflects what is on screen now.
    expect(store.getState().validationByStepId).toEqual({})
  })

  it("syncs an invalidated publication without resetting graph or selection state", async () => {
    const workflow = {
      ...buildWorkflow("trigger.manual"),
      published: { at: 1, toolName: "wf_persist" },
      interface: { inputSchema: { type: "object" } },
    }
    const store = createEditorStore(workflow)
    store.getState().setSelectedNodes(["n1"])
    store.getState().setName("Edited")
    const historyLength = store.temporal.getState().pastStates.length
    commitWorkflowDefinition.mockResolvedValueOnce({
      workflow: {
        ...store.getState().toWorkflow(),
        updatedAt: 100,
        published: undefined,
        interface: undefined,
      },
      publicationInvalidated: true,
    })

    const result = await persistEditorWorkflow(store)

    expect(result.publicationInvalidated).toBe(true)
    expect(store.getState().baseWorkflow.published).toBeUndefined()
    expect(store.getState().baseWorkflow.interface).toBeUndefined()
    expect(store.getState().selectedNodeIds).toEqual(["n1"])
    expect(store.getState().nodes).toHaveLength(1)
    expect(store.temporal.getState().pastStates).toHaveLength(historyLength)
  })
})

it("marks the persisted editor saved and forwards registration failure separately", async () => {
  const store = createEditorStore(buildWorkflow("trigger.manual"))
  store.getState().setName("Edited")
  mockProjection.mockResolvedValueOnce({ ok: false, error: "offline" })
  const result = await persistEditorWorkflow(store)
  expect(store.getState().dirty).toBe(false)
  expect(result.triggerRegistration).toEqual({ ok: false, error: "offline" })
})

it("reports the exact saved content as clean after undo and redo during the save", async () => {
  const store = createEditorStore(buildWorkflow("trigger.manual"))
  store.getState().setName("Committed")
  const saving = persistEditorWorkflow(store)
  store.temporal.getState().undo()
  store.temporal.getState().redo()
  const revision = store.getState().editRevision
  const saved = await saving
  expect(saved.editedDuringSave).toBe(false)
  expect(store.getState()).toMatchObject({ dirty: false, editRevision: revision })
})

describe("reloadStoredWorkflow (W34)", () => {
  it("shows the row as it is now, and Undo brings back edits made while it was read", async () => {
    const store = createEditorStore(buildWorkflow("trigger.manual"))
    store.getState().setName("Edited")
    mockGetWorkflow.mockImplementationOnce(async () => {
      store.getState().setName("Edited while it was read")
      return { ...buildWorkflow("trigger.manual"), name: "Newest", updatedAt: 7 }
    })
    await expect(reloadStoredWorkflow(store)).resolves.toBe(true)
    expect(mockGetWorkflow).toHaveBeenCalledWith("wf_persist")
    expect(store.getState()).toMatchObject({
      dirty: false,
      savedAt: 7,
      baseWorkflow: { name: "Newest" },
      savedWorkflow: { name: "Newest" },
    })
    store.temporal.getState().undo()
    expect(store.getState()).toMatchObject({
      dirty: true,
      baseWorkflow: { name: "Edited while it was read" },
    })
  })

  it("leaves the editor alone when the workflow is gone", async () => {
    const store = createEditorStore(buildWorkflow("trigger.manual"))
    store.getState().setName("Edited")
    mockGetWorkflow.mockResolvedValueOnce(undefined)
    await expect(reloadStoredWorkflow(store)).resolves.toBe(false)
    expect(store.getState()).toMatchObject({ dirty: true, baseWorkflow: { name: "Edited" } })
  })
})
