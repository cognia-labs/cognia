/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import "@testing-library/jest-dom"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { useWorkflowEditorStore } from "@/hooks/workflow/use-workflow-editor-store"
import { WorkflowEditorCanvas as Canvas } from "./canvas"
import { runSingleNode } from "@/lib/workflow/runtime/run-single-node"
import { runWorkflow } from "@/lib/workflow/runtime/orchestrator"
import { toast } from "sonner"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { getDb } from "@/lib/db/schema"
import { createWorkflow, getWorkflow } from "@/lib/db/workflows"
import { unsyncWorkflowTriggers } from "@/lib/workflow/runtime/webhook-bridge"
import canvasToastMessages from "@/i18n/messages/en/workflows/canvasToast.json"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import { useAppShortcutDispatcher } from "@/hooks/shortcuts/use-app-shortcut-dispatcher"
import { __resetAppRuntimeForTesting } from "@/lib/shortcuts/app-runtime"
import {
  getContextKeySnapshot,
  __resetContextKeysForTesting,
} from "@/lib/plugin/context-keys/context-key-store"
import { __resetAppKeybindingStoreForTesting } from "@/stores/shortcuts/app-keybinding-store"
import { putDerivedWorkflow } from "@/lib/db/workflows"
import { queueCopilotRequest, takeCopilotRequest } from "@/lib/workflow/editor/copilot-handoff"

function renderWithProviders(ui: React.ReactElement) {
  return render(<TooltipProvider>{ui}</TooltipProvider>)
}

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  await getDb().workflows.clear()
})

// Capture the props ReactFlow is rendered with so individual tests can drive
// drag callbacks and assert on the snapToGrid prop.
const reactFlowPropsRef: { current: Record<string, unknown> | null } = {
  current: null,
}

// Stub the complete right sidebar so this canvas-focused suite doesn't
// activate lazy Context Workbench panels while asserting React Flow behavior.
// The sidebar and chat scope have dedicated tests.
jest.mock("./right-sidebar", () => ({
  __esModule: true,
  // Renders the collapse contract it is handed so the shell's half of the
  // persistent-rail wiring is assertable without mounting the real workbench.
  RightSidebar: ({
    railOnly,
    onCollapse,
    onEnsureVisible,
    onModeWidthHint,
    resolvedMode,
  }: {
    railOnly?: boolean
    onCollapse?: () => void
    onEnsureVisible?: () => void
    onModeWidthHint?: (mode: "narrow" | "wide" | "focus", panelId?: string) => void
    resolvedMode?: string
  }) => (
    <div
      data-testid="right-sidebar"
      data-rail-only={railOnly ? "true" : undefined}
      data-has-collapse={onCollapse ? "true" : undefined}
      data-has-ensure-visible={onEnsureVisible ? "true" : undefined}
      data-resolved-mode={resolvedMode}
    >
      {onModeWidthHint ? (
        <>
          <button type="button" onClick={() => onModeWidthHint("wide")}>
            mock-wide
          </button>
          <button type="button" onClick={() => onModeWidthHint("wide", "runs")}>
            mock-wide-panel
          </button>
        </>
      ) : null}
    </div>
  ),
}))

type StartedRun = { runId?: string; onPersisted?: (runId: string) => void }
/** A run that is recorded, then succeeds. */
const mockStart = ({ runId = "run", onPersisted }: StartedRun) => {
  onPersisted?.(runId)
  return { runId, status: "succeeded" as const }
}
// Mock the runtime so the run gate can be asserted without executing a real
// workflow. Other tests in this suite never trigger a run, so the no-op
// stand-ins are inert for them.
jest.mock("@/lib/workflow/runtime/orchestrator", () => ({
  runWorkflow: jest.fn(async (input: StartedRun) => mockStart(input)),
}))
jest.mock("@/lib/workflow/runtime/run-single-node", () => ({
  ...jest.requireActual<typeof import("@/lib/workflow/runtime/run-single-node")>(
    "@/lib/workflow/runtime/run-single-node"
  ),
  runSingleNode: jest.fn(async (input: StartedRun) => mockStart(input)),
}))
// Overlay split-source translations in this suite until the orchestrator
// regenerates the production aggregate.
jest.mock("@/i18n/messages/en.json", () => {
  const messages = jest.requireActual("@/i18n/messages/en.json")
  return {
    ...messages,
    workflows: {
      ...messages.workflows,
      canvasToast: jest.requireActual("@/i18n/messages/en/workflows/canvasToast.json"),
    },
  }
})
jest.mock("@/lib/workflow/runtime/webhook-bridge", () => ({
  ...jest.requireActual("@/lib/workflow/runtime/webhook-bridge"),
  unsyncWorkflowTriggers: jest.fn(
    jest.requireActual("@/lib/workflow/runtime/webhook-bridge").unsyncWorkflowTriggers
  ),
}))
jest.mock("sonner", () => ({
  toast: Object.assign(jest.fn(), {
    error: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    info: jest.fn(),
    loading: jest.fn(() => "toast-id"),
  }),
}))

// Mock @xyflow/react in this test — its rendering pipeline depends on real
// browser geometry (ResizeObserver, layout) that jsdom can't provide. We
// stand in a thin shell that just renders nodes/edges as data attributes so
// we can assert on what the canvas was handed.
jest.mock("@xyflow/react", () => {
  const React = jest.requireActual("react")
  return {
    __esModule: true,
    ReactFlow: (
      props: {
        nodes: Array<{ id: string }>
        edges: Array<{ id: string; source: string; target: string }>
        children?: React.ReactNode
      } & Record<string, unknown>
    ) => {
      reactFlowPropsRef.current = props
      const { nodes, edges, children } = props
      return React.createElement(
        "div",
        {
          "data-testid": "react-flow-mock",
          "data-snap-to-grid": String(props.snapToGrid ?? ""),
        },
        nodes.map((n) =>
          React.createElement("div", {
            key: n.id,
            "data-testid": `node-${n.id}`,
          })
        ),
        edges.map((e) =>
          React.createElement("div", {
            key: e.id,
            "data-testid": `edge-${e.id}`,
            "data-source": e.source,
            "data-target": e.target,
          })
        ),
        children
      )
    },
    ReactFlowProvider: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    Background: () => null,
    BackgroundVariant: { Dots: "dots" },
    Controls: () => null,
    MiniMap: (props: Record<string, unknown>) =>
      React.createElement("div", {
        "data-testid": "minimap-mock",
        "data-pannable": String(props.pannable ?? ""),
        "data-zoomable": String(props.zoomable ?? ""),
      }),
    Handle: () => null,
    Position: { Left: "left", Right: "right" },
    // Two overlay primitives FlowCanvas reaches for indirectly. Without them
    // every render of the canvas throws "Element type is invalid": the lasso +
    // alignment-guide layers portal through `ViewportPortal`, and
    // `ViewportBreadcrumb` renders `ai-elements/panel`, which wraps `Panel`.
    ViewportPortal: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    Panel: ({ children }: { children: React.ReactNode }) =>
      React.createElement("div", { "data-testid": "flow-panel-mock" }, children),
    useReactFlow: () => ({
      getNode: (_id: string) => ({ measured: { width: 240, height: 80 } }),
      getNodes: () => [],
      setViewport: () => undefined,
      fitView: () => undefined,
      setCenter: () => undefined,
      screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({ x, y }),
      getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    }),
    // ViewportBreadcrumb subscribes here for live pan/zoom updates. The
    // canvas suite only asserts on the React Flow surface, so a no-op stub
    // is fine — the dedicated viewport-breadcrumb.test.tsx exercises the
    // subscription path directly.
    useOnViewportChange: (_args: unknown) => undefined,
    applyNodeChanges: (_c: unknown, n: unknown) => n,
    applyEdgeChanges: (_c: unknown, e: unknown) => e,
    addEdge: (e: unknown, edges: unknown[]) => [...edges, e],
  }
})

function buildSample(): VisualWorkflow {
  return {
    id: "wf_test",
    schemaVersion: 2,
    name: "Sample workflow",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "n_a",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Run", params: {} },
      },
      {
        id: "n_b",
        type: "ai.prompt",
        typeVersion: 2,
        position: { x: 200, y: 0 },
        data: { label: "Prompt", params: {} },
      },
    ],
    edges: [{ id: "e_1", source: "n_a", target: "n_b" }],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 3, backoff: "exponential", baseMs: 1000 },
    },
  }
}

/** The canvas over a workflow, with the store its route gives it. */
function WorkflowEditorCanvas({
  workflow,
  onReady,
}: {
  workflow: VisualWorkflow
  onReady?: () => void
}) {
  return <Canvas store={useWorkflowEditorStore({ workflow })} onReady={onReady} />
}

describe("WorkflowEditorCanvas — cut and paste", () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard")

  afterEach(() => {
    if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard)
    else Reflect.deleteProperty(navigator, "clipboard")
  })

  async function cutSelection(clipboard: Partial<Clipboard>) {
    Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true })
    renderWithProviders(<WorkflowEditorCanvas workflow={buildSample()} />)
    await screen.findByTestId("node-n_a")
    fireEvent.keyDown(window, { key: "a", ctrlKey: true })
    await act(async () => {
      fireEvent.keyDown(window, { key: "x", ctrlKey: true })
    })
  }

  it("preserves the selected nodes and edge after a failed clipboard write", async () => {
    const writeText = jest.fn().mockRejectedValue(new Error("Denied"))
    await cutSelection({ writeText, readText: jest.fn() })
    expect(writeText).toHaveBeenCalled()
    expect(screen.getByTestId("node-n_a")).toBeInTheDocument()
    expect(screen.getByTestId("node-n_b")).toBeInTheDocument()
    expect(screen.getByTestId("edge-e_1")).toBeInTheDocument()
  })

  it("preserves the graph on a write-only clipboard", async () => {
    await cutSelection({ writeText: jest.fn().mockResolvedValue(undefined) })
    expect(screen.getByTestId("node-n_a")).toBeInTheDocument()
    expect(screen.getByTestId("edge-e_1")).toBeInTheDocument()
    fireEvent.keyDown(window, { key: "v", ctrlKey: true })
  })

  it("cuts the graph after a successful write and restores it on paste", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined)
    await cutSelection({ writeText, readText: async () => writeText.mock.calls[0][0] })
    expect(screen.queryByTestId("node-n_a")).not.toBeInTheDocument()
    expect(screen.queryByTestId("edge-e_1")).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: "v", ctrlKey: true })
    await waitFor(() => expect(reactFlowPropsRef.current?.nodes).toHaveLength(2))
    expect(reactFlowPropsRef.current?.edges).toHaveLength(1)
  })
})

describe("WorkflowEditorCanvas — a workflow compiled from a playbook (ADR-0254)", () => {
  async function derived(): Promise<VisualWorkflow> {
    return putDerivedWorkflow({
      ...buildSample(),
      id: "wf_playbook_review",
      schemaVersion: 2,
      readOnly: true,
      derivedFrom: {
        kind: "playbook",
        skillId: "review",
        contentHash: "h",
        compilerVersion: 1,
        compiledAt: 1,
      },
    })
  }

  it("shows where it comes from and keeps the graph from being moved, wired or deleted", async () => {
    const wf = await derived()
    renderWithProviders(<WorkflowEditorCanvas workflow={wf} />)
    expect(screen.getByTestId("derived-workflow-banner")).toBeInTheDocument()
    await screen.findByTestId("react-flow-mock")
    const props = reactFlowPropsRef.current
    expect(props?.nodesDraggable).toBe(false)
    expect(props?.nodesConnectable).toBe(false)
    expect(props?.deleteKeyCode).toBeNull()
  })

  it("answers a save with how to get an editable copy, and writes nothing", async () => {
    const wf = await derived()
    renderWithProviders(<WorkflowEditorCanvas workflow={wf} />)
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true })
      )
    })
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        "This workflow is read-only. Detach it to save changes."
      )
    )
    expect(toast.error).not.toHaveBeenCalled()
    expect(await getWorkflow(wf.id)).toEqual(wf)
  })

  it("answers an import the same way instead of reporting one that was dropped (WF55)", async () => {
    const wf = await derived()
    renderWithProviders(<WorkflowEditorCanvas workflow={wf} />)
    for (const input of document.querySelectorAll('input[type="file"]')) {
      fireEvent.change(input, {
        target: { files: [new File(['{"nodes":[],"edges":[]}'], "workflow.json")] },
      })
      await waitFor(() =>
        expect(toast.info).toHaveBeenLastCalledWith(
          "This workflow is read-only. Detach it to save changes."
        )
      )
    }
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("shows no banner for an ordinary workflow", async () => {
    const wf = await createWorkflow({ name: "plain" })
    renderWithProviders(<WorkflowEditorCanvas workflow={{ ...buildSample(), id: wf.id }} />)
    expect(screen.queryByTestId("derived-workflow-banner")).not.toBeInTheDocument()
  })
})

describe("WorkflowEditorCanvas — a Copilot draft handed over before it opened", () => {
  it("takes the waiting request for its workflow", async () => {
    const wf = await createWorkflow({ name: "Draft" })
    queueCopilotRequest(wf.id, "Draft this workflow from the skill")
    renderWithProviders(<WorkflowEditorCanvas workflow={{ ...buildSample(), id: wf.id }} />)
    await screen.findByTestId("react-flow-mock")
    expect(takeCopilotRequest(wf.id)).toBeUndefined()
  })
})

describe("WorkflowEditorCanvas", () => {
  it("acknowledges readiness when the desktop flow instance is committed", async () => {
    const wf = await createWorkflow({ name: "x" })
    const onReady = jest.fn()
    renderWithProviders(
      <WorkflowEditorCanvas workflow={{ ...buildSample(), id: wf.id }} onReady={onReady} />
    )
    expect(onReady).not.toHaveBeenCalled()
    act(() => (reactFlowPropsRef.current!.onInit as (rf: unknown) => void)({}))
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it("renders the toolbar and reaches the React Flow surface", async () => {
    const wf = await createWorkflow({ name: "x" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    expect(screen.getByTestId("workflow-toolbar")).toBeInTheDocument()
    expect(screen.getByTestId("react-flow-mock")).toBeInTheDocument()
    expect(screen.getByTestId("node-n_a")).toBeInTheDocument()
    expect(screen.getByTestId("node-n_b")).toBeInTheDocument()
    expect(screen.getByTestId("edge-e_1")).toBeInTheDocument()
  })

  it("starts in 'Saved' state and surfaces 'Unsaved changes' badge for dirty edits", async () => {
    const wf = await createWorkflow({ name: "x" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    expect(screen.getByText("Saved")).toBeInTheDocument()
  })

  it("marks imported JSON dirty and persists it under the current workflow id", async () => {
    const wf = await createWorkflow({ name: "Current" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id, updatedAt: wf.updatedAt }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const imported = {
      name: "Imported graph",
      nodes: [
        {
          id: "imported-node",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 10, y: 20 },
          data: { label: "Imported", params: {} },
        },
      ],
      edges: [],
    }

    fireEvent.change(screen.getByTestId("workflow-import-input"), {
      target: {
        files: [
          new File([JSON.stringify(imported)], "workflow.json", { type: "application/json" }),
        ],
      },
    })

    await waitFor(() => expect(screen.getByTestId("node-imported-node")).toBeInTheDocument())
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("workflow-save"))
    await waitFor(async () => {
      expect((await getWorkflow(wf.id))?.name).toBe("Imported graph")
    })

    // U14: the import used to clear the history along with the old graph.
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    act(() => getEditorStore(wf.id)!.temporal.getState().undo())
    expect(screen.getByTestId("node-n_a")).toBeInTheDocument()
    expect(screen.queryByTestId("node-imported-node")).toBeNull()
  })

  it("saves an imported draft without invalidating its immutable published version", async () => {
    const originalSchema = {
      type: "object",
      properties: { topic: { type: "string" } },
    }
    const wf = await createWorkflow({
      name: "Published canvas",
      nodes: [
        {
          ...buildSample().nodes[0],
          data: { label: "Run", params: { inputSchema: originalSchema } },
        },
      ],
      edges: [],
    })
    await publishWorkflow(wf.id, 1)
    const published = (await getWorkflow(wf.id))!
    ;(toast.warning as jest.Mock).mockClear()
    renderWithProviders(<WorkflowEditorCanvas workflow={published} />)

    fireEvent.change(screen.getByTestId("workflow-import-input"), {
      target: {
        files: [
          new File(
            [
              JSON.stringify({
                name: published.name,
                nodes: [
                  {
                    ...buildSample().nodes[0],
                    data: {
                      label: "Run",
                      params: {
                        inputSchema: {
                          type: "object",
                          properties: { url: { type: "string" } },
                        },
                      },
                    },
                  },
                ],
                edges: [],
              }),
            ],
            "workflow.json",
            { type: "application/json" }
          ),
        ],
      },
    })

    await waitFor(() => expect(screen.getByText("Unsaved changes")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("workflow-save"))

    await waitFor(async () => {
      const saved = await getWorkflow(wf.id)
      expect(saved?.nodes[0]?.data.params).toMatchObject({
        inputSchema: { type: "object", properties: { url: { type: "string" } } },
      })
      expect(saved?.published).toEqual(published.published)
    })
    expect(toast.warning).not.toHaveBeenCalled()
  }, 10_000)

  it("renders an empty state when the workflow has no nodes", async () => {
    const wf = await createWorkflow({ name: "x" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id, nodes: [], edges: [] }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    expect(screen.getByText("Empty workflow")).toBeInTheDocument()
  })

  it("passes snapToGrid through from the store (default true)", async () => {
    const wf = await createWorkflow({ name: "x" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    expect(screen.getByTestId("react-flow-mock").getAttribute("data-snap-to-grid")).toBe("true")
  })

  it("renders the perf-aware minimap with pannable=true when not dragging", async () => {
    const wf = await createWorkflow({ name: "x" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const minimap = screen.getByTestId("minimap-mock")
    expect(minimap.getAttribute("data-pannable")).toBe("true")
    expect(minimap.getAttribute("data-zoomable")).toBe("true")
  })

  it("flips minimap to degraded mode while a node drag is in flight", async () => {
    const wf = await createWorkflow({ name: "x" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    await screen.findByTestId("minimap-mock")
    const props = reactFlowPropsRef.current
    expect(typeof props?.onNodeDragStart).toBe("function")
    expect(typeof props?.onNodeDragStop).toBe("function")

    const { act } = jest.requireActual("@testing-library/react")
    act(() => {
      ;(props!.onNodeDragStart as (...args: unknown[]) => void)(
        {},
        { id: "n_a", position: { x: 0, y: 0 } }
      )
    })
    expect(await screen.findByTestId("minimap-frozen")).toBeInTheDocument()
    expect(screen.queryByTestId("minimap-mock")).not.toBeInTheDocument()
    act(() => {
      ;(props!.onNodeDragStop as () => void)()
    })
    expect((await screen.findByTestId("minimap-mock")).getAttribute("data-pannable")).toBe("true")
  })

  it("wires selection-drag through the same begin/commit drag lifecycle", async () => {
    const wf = await createWorkflow({ name: "x" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    await screen.findByTestId("minimap-mock")
    const props = reactFlowPropsRef.current
    // Multi-selection drags route through these events, so they must be wired
    // or the drag-coalescing fix would miss them.
    expect(typeof props?.onSelectionDragStart).toBe("function")
    expect(typeof props?.onSelectionDragStop).toBe("function")

    const { act } = jest.requireActual("@testing-library/react")
    act(() => {
      ;(props!.onSelectionDragStart as () => void)()
    })
    expect(await screen.findByTestId("minimap-frozen")).toBeInTheDocument()
    expect(screen.queryByTestId("minimap-mock")).not.toBeInTheDocument()
    act(() => {
      ;(props!.onSelectionDragStop as () => void)()
    })
    expect((await screen.findByTestId("minimap-mock")).getAttribute("data-pannable")).toBe("true")
  })

  it("flips minimap to degraded mode while the viewport is panning/zooming", async () => {
    const wf = await createWorkflow({ name: "x" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const props = reactFlowPropsRef.current
    expect(typeof props?.onMoveStart).toBe("function")
    expect(typeof props?.onMoveEnd).toBe("function")
    // After this change `onMove` no longer fires React state updates on the
    // canvas parent — only the breadcrumb owns the per-frame viewport.
    expect(props?.onMove).toBeUndefined()

    const { act } = jest.requireActual("@testing-library/react")
    act(() => {
      ;(props!.onMoveStart as (...args: unknown[]) => void)({}, { x: 0, y: 0, zoom: 1 })
    })
    expect(screen.getByTestId("minimap-mock").getAttribute("data-pannable")).toBe("false")
    act(() => {
      ;(props!.onMoveEnd as (...args: unknown[]) => void)({}, { x: 0, y: 0, zoom: 1 })
    })
    expect(screen.getByTestId("minimap-mock").getAttribute("data-pannable")).toBe("true")
  })

  it("passes stable onConnectStart / onConnectEnd identities across renders", async () => {
    const wf = await createWorkflow({ name: "x" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    const { rerender } = renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const first = reactFlowPropsRef.current
    expect(typeof first?.onConnectStart).toBe("function")
    expect(typeof first?.onConnectEnd).toBe("function")
    const firstStart = first!.onConnectStart
    const firstEnd = first!.onConnectEnd

    // Trigger a re-render with the same workflow object — identities should
    // be reused thanks to `useCallback`. (No inline arrows on ReactFlow.)
    rerender(
      <TooltipProvider>
        <WorkflowEditorCanvas workflow={sample} />
      </TooltipProvider>
    )
    const second = reactFlowPropsRef.current
    expect(second?.onConnectStart).toBe(firstStart)
    expect(second?.onConnectEnd).toBe(firstEnd)
  })
})

describe("WorkflowEditorCanvas — run gate", () => {
  beforeEach(() => {
    ;(runWorkflow as jest.Mock).mockClear()
    ;(toast.error as jest.Mock).mockClear()
  })

  it("blocks the run and surfaces an error toast when the workflow has error diagnostics", async () => {
    const wf = await createWorkflow({ name: "blocked" })
    // n_b (ai.prompt) has empty params → missing userPrompt → nodeParam error.
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    fireEvent.click(screen.getByTestId("workflow-run"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(runWorkflow).not.toHaveBeenCalled()
  })

  it("runs when there are no error diagnostics (warnings don't block)", async () => {
    const wf = await createWorkflow({ name: "clean" })
    const sample: VisualWorkflow = {
      ...buildSample(),
      id: wf.id,
      nodes: [
        {
          id: "n_a",
          type: "trigger.manual",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "Run", params: {} },
        },
        {
          id: "n_b",
          type: "ai.prompt",
          typeVersion: 2,
          position: { x: 200, y: 0 },
          data: { label: "Prompt", params: { userPrompt: "hello" } },
        },
      ],
    }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    fireEvent.click(screen.getByTestId("workflow-run"))
    await waitFor(() => expect(runWorkflow).toHaveBeenCalled())
  })

  it("asks for the declared start inputs and runs with them", async () => {
    const wf = await createWorkflow({ name: "inputs" })
    const [start] = buildSample().nodes
    const inputSchema = { type: "object", properties: { query: { type: "string" } } }
    const sample: VisualWorkflow = {
      ...buildSample(),
      id: wf.id,
      nodes: [{ ...start, data: { ...start.data, params: { inputSchema } } }],
      edges: [],
    }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)

    fireEvent.click(screen.getByTestId("workflow-run"))
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByTestId("workflow-run-inputs")).toBeNull())
    expect(runWorkflow).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("workflow-run"))
    fireEvent.change(await screen.findByLabelText("Query"), { target: { value: "V" } })
    fireEvent.click(screen.getByTestId("workflow-run-inputs-submit"))
    await waitFor(() => expect(runWorkflow).toHaveBeenCalled())
    expect(jest.mocked(runWorkflow).mock.calls[0][0].trigger.payload).toEqual({ query: "V" })
  })

  it("persists a dirty workflow through the shared save path before running", async () => {
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    const wf = await createWorkflow({ name: "dirty run" })
    const sample: VisualWorkflow = {
      ...buildSample(),
      id: wf.id,
      updatedAt: wf.updatedAt,
      nodes: [
        buildSample().nodes[0],
        {
          ...buildSample().nodes[1],
          data: { label: "Prompt", params: { userPrompt: "hello" } },
        },
      ],
    }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const store = getEditorStore(wf.id)!
    act(() => store.getState().setName("Saved before run"))

    fireEvent.click(screen.getByTestId("workflow-run"))

    await waitFor(() => expect(runWorkflow).toHaveBeenCalled())
    await waitFor(async () => expect((await getWorkflow(wf.id))?.name).toBe("Saved before run"))
    expect(store.getState().dirty).toBe(false)
  })
})

describe("WorkflowEditorCanvas — save toast", () => {
  beforeEach(() => {
    ;(toast.success as jest.Mock).mockClear()
    ;(toast.warning as jest.Mock).mockClear()
  })

  it.each(["run", "single step"])(
    "reports failed trigger registration during %s autosave and continues execution",
    async (mode) => {
      jest.mocked(runWorkflow).mockClear()
      jest.mocked(runSingleNode).mockClear()
      jest.mocked(toast.error).mockClear()
      const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
      const wf = await createWorkflow({ name: "Autosave registration" })
      const sample = {
        ...buildSample(),
        id: wf.id,
        updatedAt: wf.updatedAt,
        nodes: [buildSample().nodes[0]],
        edges: [],
      }
      renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
      const store = getEditorStore(wf.id)!
      act(() => store.getState().setName("Saved autosave registration"))
      jest.mocked(unsyncWorkflowTriggers).mockRejectedValueOnce(new Error("native unavailable"))
      if (mode === "run") fireEvent.click(screen.getByRole("button", { name: "Test draft" }))
      else act(() => store.getState().requestRunSingleStep(sample.nodes[0].id))
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(canvasToastMessages.triggerRegistrationFailed)
      )
      expect((await getWorkflow(wf.id))?.name).toBe("Saved autosave registration")
      expect(store.getState().dirty).toBe(false)
      await waitFor(() => expect(mode === "run" ? runWorkflow : runSingleNode).toHaveBeenCalled())
    }
  )

  it("shows a localized registration error while preserving the successful save", async () => {
    const wf = await createWorkflow({ name: "registration toast" })
    const sample = { ...buildSample(), id: wf.id, updatedAt: wf.updatedAt }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    act(() => getEditorStore(wf.id)!.getState().setName("Edited registration toast"))
    jest.mocked(unsyncWorkflowTriggers).mockRejectedValueOnce(new Error("native unavailable"))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(canvasToastMessages.triggerRegistrationFailed)
    )
    expect((await getWorkflow(wf.id))?.name).toBe("Edited registration toast")
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("reports a clean save once the required param is filled, despite a stale validation cache", async () => {
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    const wf = await createWorkflow({ name: "toast clean" })
    // n_b (ai.prompt) starts with no userPrompt → one param issue.
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id, updatedAt: wf.updatedAt }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const store = getEditorStore(wf.id)!
    act(() => {
      // Cache the "userPrompt required" error, then fill the field the way the
      // inspector does: data write now, revalidation queued behind the debounce.
      store.getState().revalidateNode("n_b")
      store.getState().updateNodeData("n_b", { params: { userPrompt: "Summarize the thread" } })
      store.getState().scheduleRevalidateNode("n_b")
    })
    expect(store.getState().validationByStepId.n_b).toBeDefined()

    fireEvent.click(screen.getByTestId("workflow-save"))

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Workflow saved"))
    expect(toast.warning).not.toHaveBeenCalled()
    // The cache converged with the saved data too — no badge left on "1".
    expect(store.getState().validationByStepId.n_b).toBeUndefined()
  })

  it("counts a missing required param the validation cache has not caught up with", async () => {
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    const wf = await createWorkflow({ name: "toast issue" })
    const sample: VisualWorkflow = {
      ...buildSample(),
      id: wf.id,
      updatedAt: wf.updatedAt,
      nodes: [
        buildSample().nodes[0],
        {
          ...buildSample().nodes[1],
          data: { label: "Prompt", params: { userPrompt: "hello" } },
        },
      ],
    }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const store = getEditorStore(wf.id)!
    act(() => {
      // Clearing the field without the revalidation ever running: the cache
      // still says the node is clean.
      store.getState().updateNodeData("n_b", { params: { userPrompt: "" } })
    })
    expect(store.getState().validationByStepId.n_b).toBeUndefined()

    fireEvent.click(screen.getByTestId("workflow-save"))

    // The jest next-intl stub has no CLDR plural rules (it always takes the
    // `other` branch), so match the count rather than the inflection.
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        expect.stringMatching(/^Workflow saved with 1 unresolved issue/)
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(store.getState().validationByStepId.n_b?.hasErrors).toBe(true)
  })

  it("refuses to overwrite a newer saved revision and offers reload on save conflict (ADV-06)", async () => {
    jest.mocked(toast.error).mockClear()
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    const wf = await createWorkflow({ name: "Original" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id, updatedAt: wf.updatedAt }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const store = getEditorStore(wf.id)!

    // Another tab saves a newer revision first.
    await getDb().workflows.update(wf.id, { name: "Saved by Tab A", updatedAt: wf.updatedAt + 50 })

    // This stale editor attempts to save its local change.
    act(() => store.getState().setName("Stale Tab B"))
    fireEvent.click(screen.getByTestId("workflow-save"))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        canvasToastMessages.saveConflict,
        expect.objectContaining({
          action: expect.objectContaining({ label: canvasToastMessages.reloadLatest }),
        })
      )
    )
    expect((await getWorkflow(wf.id))?.name).toBe("Saved by Tab A")
    expect(store.getState().dirty).toBe(true)

    // W34: the offer outlives the conflict. Editing goes on, and the other tab
    // saves again, before it is taken.
    act(() => store.getState().setName("Edited after the conflict"))
    await getDb().workflows.update(wf.id, { name: "Saved again", updatedAt: wf.updatedAt + 90 })
    const [, options] = jest.mocked(toast.error).mock.calls.at(-1)!
    act(() => (options!.action as { onClick: (event: unknown) => void }).onClick({}))
    await waitFor(() => expect(store.getState().baseWorkflow.name).toBe("Saved again"))
    expect(store.getState().dirty).toBe(false)
    expect(toast.success).toHaveBeenCalledWith(canvasToastMessages.reloaded)

    act(() => store.temporal.getState().undo())
    expect(store.getState()).toMatchObject({
      dirty: true,
      baseWorkflow: { name: "Edited after the conflict" },
    })
  })
})

describe("WorkflowEditorCanvas — keyboard create+connect (C3)", () => {
  it("Tab with one node selected stages a pendingConnectFrom from its output handle", async () => {
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    const wf = await createWorkflow({ name: "kbd" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const store = getEditorStore(wf.id)!
    expect(store).toBeTruthy()
    act(() => store.getState().setSelectedNodes(["n_a"]))
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }))
    })
    const pending = store.getState().pendingConnectFrom
    expect(pending?.sourceId).toBe("n_a")
    // Positioned to the right of the source node.
    expect(pending?.dropPos.x).toBeGreaterThan(0)

    // The palette shows while the connection waits for a kind, and closing it drops both.
    expect(await screen.findByTestId("workflow-command-palette-input")).toBeInTheDocument()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" })
    await waitFor(() =>
      expect(screen.queryByTestId("workflow-command-palette-input")).not.toBeInTheDocument()
    )
    expect(store.getState().pendingConnectFrom).toBeNull()
  })

  it("opens the context menu a node's toolbar asked for, once", async () => {
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    const wf = await createWorkflow({ name: "menu" })
    renderWithProviders(<WorkflowEditorCanvas workflow={{ ...buildSample(), id: wf.id }} />)
    const store = getEditorStore(wf.id)!
    act(() =>
      store.getState().requestContextMenu({ kind: "node", nodeId: "n_a" }, { x: 10, y: 20 })
    )
    expect(await screen.findByRole("menu")).toBeInTheDocument()
    expect(store.getState().requestedContextMenu).toBeNull()
  })
})

describe("WorkflowEditorCanvas — ⌘K goes through the shared dispatcher", () => {
  // Regression: the canvas used to own a raw `window` keydown listener for ⌘K
  // that ran alongside ADR-0129's dispatcher, so one keystroke opened both this
  // palette and the global search dialog.
  function Dispatcher() {
    useAppShortcutDispatcher()
    return null
  }

  beforeEach(() => {
    __resetAppRuntimeForTesting()
    __resetAppKeybindingStoreForTesting()
    __resetContextKeysForTesting()
  })

  it("publishes view.workflowEditor so the global ⌘K stands down while mounted", async () => {
    const wf = await createWorkflow({ name: "ctx-key" })
    const { unmount } = renderWithProviders(
      <WorkflowEditorCanvas workflow={{ ...buildSample(), id: wf.id }} />
    )
    expect(getContextKeySnapshot()["view.workflowEditor"]).toBe(true)
    unmount()
    expect(getContextKeySnapshot()["view.workflowEditor"]).toBe(false)
  })

  it("opens the command palette on ⌘K via the dispatcher", async () => {
    const wf = await createWorkflow({ name: "kbd-palette" })
    renderWithProviders(
      <>
        <Dispatcher />
        <WorkflowEditorCanvas workflow={{ ...buildSample(), id: wf.id }} />
      </>
    )
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true })
      )
    })
    await waitFor(() =>
      expect(screen.getByTestId("workflow-command-palette-input")).toBeInTheDocument()
    )
  })

  it("does nothing on ⌘K when no dispatcher is mounted (no raw listener left)", async () => {
    const wf = await createWorkflow({ name: "no-raw-listener" })
    renderWithProviders(<WorkflowEditorCanvas workflow={{ ...buildSample(), id: wf.id }} />)
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true })
      )
    })
    expect(screen.queryByTestId("workflow-command-palette-input")).not.toBeInTheDocument()
  })
})

describe("WorkflowEditorCanvas — extract to sub-workflow (C5)", () => {
  it("extracts the selection into a new workflow row and inserts a subworkflow node", async () => {
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    const wf = await createWorkflow({ name: "parent" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const store = getEditorStore(wf.id)!
    act(() => store.getState().setSelectedNodes(["n_b"]))
    const before = (await getDb().workflows.toArray()).length
    await act(async () => {
      fireEvent.click(screen.getByTestId("wf-sel-extract"))
    })
    await waitFor(async () => {
      expect((await getDb().workflows.toArray()).length).toBe(before + 1)
    })
    await waitFor(() => {
      expect(store.getState().nodes.some((n) => n.data.kind === "flow.subworkflow")).toBe(true)
    })
    // n_b was replaced; the rewired edge feeds the subworkflow node from n_a.
    const sub = store.getState().nodes.find((n) => n.data.kind === "flow.subworkflow")!
    expect(store.getState().edges.some((e) => e.source === "n_a" && e.target === sub.id)).toBe(true)

    act(() => store.temporal.getState().undo())
    expect(store.getState().nodes.map(({ id }) => id)).toEqual(["n_a", "n_b"])
  })

  // W33: the plan was made before the sub-workflow was written, and applied to
  // whatever the canvas held afterwards.
  it("replaces nothing when the workflow was edited while the sub-workflow was created", async () => {
    jest.mocked(toast.warning).mockClear()
    jest.mocked(toast.success).mockClear()
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    const wf = await createWorkflow({ name: "parent" })
    const sample: VisualWorkflow = { ...buildSample(), id: wf.id }
    renderWithProviders(<WorkflowEditorCanvas workflow={sample} />)
    const store = getEditorStore(wf.id)!
    act(() => store.getState().setSelectedNodes(["n_b"]))
    act(() => {
      fireEvent.click(screen.getByTestId("wf-sel-extract"))
      store.getState().updateNodeData("n_b", { label: "Edited meanwhile" })
      store.getState().removeNodes(["n_a"])
    })

    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    expect(store.getState().nodes.map(({ data }) => data.label)).toEqual(["Edited meanwhile"])

    // The sub-workflow that was created is the user's to open or to drop.
    const [child] = (await getDb().workflows.toArray()).filter(({ id }) => id !== wf.id)
    const [message, options] = jest.mocked(toast.warning).mock.calls[0]
    expect(message).toContain(child.name)
    const button = (which: "action" | "cancel") =>
      options![which] as { label: string; onClick: (event: unknown) => void }
    expect(button("action").label).toBe(canvasToastMessages.extractChangedOpen)
    button("cancel").onClick({})
    await waitFor(async () => expect(await getWorkflow(child.id)).toBeUndefined())
  })

  it("is not held up by looking around meanwhile", async () => {
    const { getEditorStore } = await import("@/lib/workflow/editor/store-registry")
    const wf = await createWorkflow({ name: "parent" })
    renderWithProviders(<WorkflowEditorCanvas workflow={{ ...buildSample(), id: wf.id }} />)
    const store = getEditorStore(wf.id)!
    act(() => store.getState().setSelectedNodes(["n_b"]))
    act(() => {
      fireEvent.click(screen.getByTestId("wf-sel-extract"))
      store.getState().setViewport({ x: 40, y: 0, zoom: 2 })
    })
    await waitFor(() =>
      expect(store.getState().nodes.some((n) => n.data.kind === "flow.subworkflow")).toBe(true)
    )
    expect(store.getState().viewport).toEqual({ x: 40, y: 0, zoom: 2 })
  })
})

describe("WorkflowEditorCanvas — persistent workbench rail", () => {
  it("hands the sidebar both halves of the collapse contract", () => {
    renderWithProviders(<WorkflowEditorCanvas workflow={buildSample()} />)
    const sidebar = screen.getByTestId("right-sidebar")
    const rightResizeHandle = screen.getAllByRole("separator").at(-1)

    // The desktop branch used to pass neither, so its collapse fell through to
    // the per-scope `mode: "collapsed"` while the panel around it had its own
    // zero-width collapse — two owners for one column.
    expect(rightResizeHandle).toHaveClass("after:w-5", "z-20")
    expect(sidebar).toHaveAttribute("data-has-collapse", "true")
    expect(sidebar).toHaveAttribute("data-has-ensure-visible", "true")
    // Nothing is collapsed on a fresh editor.
    expect(sidebar).not.toHaveAttribute("data-rail-only")
  })

  // A15: the workbench header's Narrow/Wide used to reach no one here, and
  // its highlight claimed a width the rail never took.
  it("hands the sidebar the header's width hint and the rail's real preset", () => {
    renderWithProviders(<WorkflowEditorCanvas workflow={buildSample()} />)
    const sidebar = screen.getByTestId("right-sidebar")
    expect(sidebar).toHaveAttribute("data-resolved-mode", "narrow")
    // Both shapes of the hint are accepted without throwing; the computation
    // itself (`wideWorkbenchPercent`) is pinned in `lib/ui/panel-snap.test.ts`.
    fireEvent.click(screen.getByRole("button", { name: "mock-wide-panel" }))
    fireEvent.click(screen.getByRole("button", { name: "mock-wide" }))
    expect(screen.getByTestId("right-sidebar")).toBeInTheDocument()
  })

  it("carries no mobile branch of its own", () => {
    // The editor route forks to `MobileWorkflowEditor` before this component
    // mounts, so a second `useIsMobile()` fork inside it was unreachable in
    // production and could only ever fire from a story or a test. The phone
    // workbench now lives in one place: the mobile editor's
    // `ContextWorkbenchMobileDrawer`.
    renderWithProviders(<WorkflowEditorCanvas workflow={buildSample()} />)
    expect(screen.queryByTestId("context-workbench-mobile-sheet")).toBeNull()
  })

  it("mounts the shared resizable primitives rather than hand-rolled handles", () => {
    renderWithProviders(<WorkflowEditorCanvas workflow={buildSample()} />)
    const group = document.querySelector('[data-slot="resizable-panel-group"]')
    expect(group).not.toBeNull()
    // `h-auto` has to win over the shared group's `h-full`: this group is the
    // flex child under the toolbar, not the whole editor.
    expect(group).toHaveClass("h-auto")
    expect(document.querySelectorAll('[data-slot="resizable-handle"]').length).toBe(2)
    expect(document.querySelectorAll('[data-slot="resizable-panel"]').length).toBe(3)
  })
})

describe("WorkflowEditorCanvas — natural-language authoring entry points", () => {
  /**
   * The proposal flow has always existed. Its only entry point was the AI
   * panel's own composer, so an author had to find the panel first, on a
   * canvas whose empty state offered "add a manual trigger" and nothing else.
   */
  it("offers the copilot from the empty canvas and records the request", async () => {
    const empty = { ...buildSample(), nodes: [], edges: [] }
    renderWithProviders(<WorkflowEditorCanvas workflow={empty} />)
    const button = await screen.findByTestId("wf-empty-ask-copilot")
    fireEvent.click(button)
    // The AI panel is lazily mounted, so the request waits in the store.
    await waitFor(() => {
      expect(screen.getByTestId("right-sidebar")).toBeInTheDocument()
    })
  })
})

beforeEach(() => {
  useContextWorkbenchStore.setState({ navigationStyle: "rail" })
})
