/**
 * @jest-environment jsdom
 */

/**
 * `autoLayout` had no co-located test, which is how `elk.direction` stayed
 * hard-pinned to `RIGHT` while `wf_auto_layout` advertised an LR/TB/RL/BT
 * `direction` parameter to the model and silently discarded it.
 *
 * elkjs is mocked so the assertions are about the layout options we hand it,
 * not about elk's own placement maths.
 */

const layoutMock = jest.fn(async (graph: { children?: Array<{ id: string }> }) => ({
  children: (graph.children ?? []).map((child, index) => ({
    ...child,
    x: index * 10,
    y: index * 20,
  })),
}))

jest.mock("elkjs/lib/elk.bundled.js", () => ({
  __esModule: true,
  default: class {
    layout = layoutMock
  },
}))

import {
  autoLayout,
  ELK_DIRECTIONS,
  applyAutoLayoutPositions,
  runAutoLayoutForStore,
} from "./auto-layout"
import { createEditorStore } from "./store"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { RFWorkflowEdge, RFWorkflowNode } from "./react-flow-converter"

const node = (id: string): RFWorkflowNode =>
  ({
    id,
    type: "ai.prompt",
    position: { x: 0, y: 0 },
    data: {},
  }) as unknown as RFWorkflowNode

const nodes = [node("a"), node("b")]
const edges: RFWorkflowEdge[] = []

function lastLayoutOptions(): Record<string, string> {
  const call = layoutMock.mock.calls.at(-1)?.[0] as { layoutOptions: Record<string, string> }
  return call.layoutOptions
}

beforeEach(() => layoutMock.mockClear())

describe("autoLayout direction", () => {
  it("defaults to RIGHT when no direction is given", async () => {
    await autoLayout(nodes, edges)
    expect(lastLayoutOptions()["elk.direction"]).toBe("RIGHT")
  })

  it.each(Object.entries(ELK_DIRECTIONS))("maps %s onto elk %s", async (input, expected) => {
    await autoLayout(nodes, edges, { direction: input as keyof typeof ELK_DIRECTIONS })
    expect(lastLayoutOptions()["elk.direction"]).toBe(expected)
  })

  it("keeps the rest of the default layout options intact", async () => {
    await autoLayout(nodes, edges, { direction: "TB" })
    const options = lastLayoutOptions()
    expect(options["elk.algorithm"]).toBe("layered")
    expect(options["elk.spacing.nodeNode"]).toBe("60")
  })

  it("returns positions keyed by node id", async () => {
    const result = await autoLayout(nodes, edges)
    expect(result).toEqual({ a: { x: 0, y: 0 }, b: { x: 10, y: 20 } })
    const moved = applyAutoLayoutPositions(nodes, result)
    expect(moved.find((n) => n.id === "b")?.position).toEqual({ x: 10, y: 20 })
  })

  it("no-ops on an empty graph without calling elk", async () => {
    expect(await autoLayout([], edges)).toEqual({})
    expect(layoutMock).not.toHaveBeenCalled()
  })
})

describe("runAutoLayoutForStore race safety (R02-02)", () => {
  function sampleWorkflow(id = "wf_layout"): VisualWorkflow {
    return {
      id,
      schemaVersion: 2,
      name: "Layout Test",
      createdAt: 1,
      updatedAt: 1,
      nodes: [
        {
          id: "n1",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Start", params: {} },
        },
        {
          id: "n2",
          type: "ai.prompt",
          typeVersion: 2,
          position: { x: 10, y: 10 },
          data: { label: "Prompt", params: { userPrompt: "v1" } },
        },
      ],
      edges: [{ id: "e1", source: "n1", target: "n2" }],
      settings: DEFAULT_WORKFLOW_SETTINGS,
    }
  }

  it("preserves nodes added, edited, deleted, or manually moved during async layout", async () => {
    const store = createEditorStore(sampleWorkflow())
    let resolveLayout!: (positions: Record<string, { x: number; y: number }>) => void
    const pendingLayout = new Promise<Record<string, { x: number; y: number }>>((resolve) => {
      resolveLayout = resolve
    })

    const promise = runAutoLayoutForStore(store, {}, () => pendingLayout)

    // While layout is computing: add a new node, edit n2's params, and move n1 manually.
    const addedId = store.getState().addNode("ai.prompt", { x: 500, y: 500 })
    store.getState().updateNodeData("n2", { params: { userPrompt: "edited-during-layout" } })
    store
      .getState()
      .setNodes(
        store
          .getState()
          .nodes.map((n) => (n.id === "n1" ? { ...n, position: { x: 77, y: 88 } } : n))
      )

    resolveLayout({ n1: { x: 100, y: 200 }, n2: { x: 300, y: 400 } })
    await expect(promise).resolves.toBe("applied")

    const finalNodes = store.getState().nodes
    expect(finalNodes.map((n) => n.id)).toEqual(["n1", "n2", addedId])
    // n1 was manually moved -> keeps manual position.
    expect(finalNodes.find((n) => n.id === "n1")?.position).toEqual({ x: 77, y: 88 })
    // n2 was unmoved -> receives computed layout while keeping its edited params!
    expect(finalNodes.find((n) => n.id === "n2")?.position).toEqual({ x: 300, y: 400 })
    expect(finalNodes.find((n) => n.id === "n2")?.data.params).toEqual({
      userPrompt: "edited-during-layout",
    })
    // Node added mid-layout -> still present at its position!
    expect(finalNodes.find((n) => n.id === addedId)?.position).toEqual({ x: 500, y: 500 })
  })

  it("discards stale layout results when the store loads a different workflow", async () => {
    const store = createEditorStore(sampleWorkflow("wf_a"))
    let resolveLayout!: (positions: Record<string, { x: number; y: number }>) => void
    const pendingLayout = new Promise<Record<string, { x: number; y: number }>>((resolve) => {
      resolveLayout = resolve
    })

    const promise = runAutoLayoutForStore(store, {}, () => pendingLayout)
    store.getState().loadWorkflow(sampleWorkflow("wf_b"))
    resolveLayout({ n1: { x: 999, y: 999 }, n2: { x: 888, y: 888 } })

    await expect(promise).resolves.toBe("stale")
    expect(store.getState().nodes.find((n) => n.id === "n1")?.position).toEqual({ x: 0, y: 0 })
  })
})
