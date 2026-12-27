/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

import { addPluginCatalogEntry, removePluginCatalogEntry } from "@/lib/workflow/nodes/catalog"
import { workflowDefinitionDigest } from "@/lib/workflow/remote/definition"
import { stageRunReproHandoff } from "@/lib/workflow/runs/run-repro"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { useWorkflowEditorStore } from "./use-workflow-editor-store"

const workflow = (id: string): VisualWorkflow => ({
  id,
  schemaVersion: 2,
  name: id,
  createdAt: 1,
  updatedAt: 1,
  nodes: [],
  edges: [],
  settings: {
    errorPolicy: "stop",
    timeoutMs: 1000,
    concurrency: 1,
    retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
  },
})

describe("useWorkflowEditorStore", () => {
  it("keeps the edits while the same workflow is open and starts over for another", () => {
    const { result, rerender } = renderHook(
      ({ id }) => useWorkflowEditorStore({ workflow: workflow(id) }),
      { initialProps: { id: "wf_a" } }
    )
    const first = result.current
    act(() => first.getState().setName("Edited"))
    rerender({ id: "wf_a" })
    expect(result.current).toBe(first)
    expect(result.current.getState().baseWorkflow.name).toBe("Edited")

    rerender({ id: "wf_b" })
    expect(result.current).not.toBe(first)
    expect(result.current.getState().baseWorkflow.name).toBe("wf_b")
  })

  it("opens with the edits an earlier visit left, unless the workflow was saved since (WF59)", () => {
    const edits = (base: VisualWorkflow) => ({
      workflowId: "wf_a",
      workflow: { ...workflow("wf_a"), name: "Left unsaved" },
      baseDigest: workflowDefinitionDigest(base),
      updatedAt: 1,
    })
    const open = (base: VisualWorkflow) =>
      renderHook(() =>
        useWorkflowEditorStore({ workflow: workflow("wf_a"), unsavedEdits: edits(base) })
      ).result.current.getState()
    expect(open(workflow("wf_a"))).toMatchObject({
      dirty: true,
      baseWorkflow: { name: "Left unsaved" },
    })
    expect(open({ ...workflow("wf_a"), name: "Before the last save" })).toMatchObject({
      dirty: false,
      baseWorkflow: { name: "wf_a" },
    })
  })

  it("opens with the requested template and the staged reproduction", () => {
    stageRunReproHandoff({
      workflowId: "wf_a",
      sourceRunId: "run_1",
      sourceRunStatus: "failed",
      sourceRunStartedAt: 1,
      stagedAt: Date.now(),
      pinData: { n: 1 },
      pinnedNodeIds: ["n"],
      redactedCount: 0,
      redactionConfirmed: true,
    })
    const { result } = renderHook(() =>
      useWorkflowEditorStore({
        workflow: workflow("wf_a"),
        initialTemplateId: "tpl",
        initialReproRunId: "run_1",
      })
    )
    expect(result.current.getState()).toMatchObject({
      requestedTemplateId: "tpl",
      reproSession: { sourceRunId: "run_1", pinData: { n: 1 } },
    })
  })

  it("judges plugin nodes again when the plugin that provides them changes", () => {
    jest.useFakeTimers()
    const kind = "acme.action.fetchPage"
    const seed = workflow("wf_a")
    seed.nodes = [
      {
        id: "n",
        type: kind as never,
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Fetch", params: {} },
      },
    ]
    const { result, unmount } = renderHook(() => useWorkflowEditorStore({ workflow: seed }))
    expect(result.current.getState().validationByStepId).toEqual({})

    act(() => {
      addPluginCatalogEntry({
        kind: kind as never,
        typeVersion: 1,
        category: "plugin",
        label: "Fetch",
        description: "",
        iconName: "Box",
        keywords: [],
        pluginId: "acme",
        paramsSchema: { type: "object", required: ["url"] },
      })
      jest.runAllTimers()
    })
    expect(result.current.getState().validationByStepId.n.fields).toEqual({
      url: { key: "required" },
    })
    expect(result.current.getState().diagnostics.byNodeId.n).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "nodeParam", field: "url" })])
    )

    unmount()
    act(() => {
      removePluginCatalogEntry(kind, 1)
      jest.runAllTimers()
    })
    expect(result.current.getState().validationByStepId.n).toBeDefined()
    jest.useRealTimers()
  })
})
