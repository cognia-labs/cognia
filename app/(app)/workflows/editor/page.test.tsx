import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Component, type ReactNode } from "react"
import type { EditorStore } from "@/lib/workflow/editor/store"
import WorkflowEditorPage from "./page"

const mockReadyCanvas = jest.fn()
jest.mock("@/lib/perf/view-readiness", () => ({
  viewReadiness: {
    begin: () => ({
      settle: (outcome: string) => {
        if (outcome === "ready")
          mockReadyCanvas(document.querySelector('[data-testid="canvas"]')?.textContent)
      },
    }),
  },
}))

const mockGet = jest.fn()
const mockPlaybook = jest.fn((): string | null => null)
const mockNotFound = jest.fn(() => {
  throw new Error("NEXT_NOT_FOUND")
})
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({
    get: (key: string) => (key === "id" ? mockGet() : key === "playbook" ? mockPlaybook() : null),
  }),
  notFound: () => mockNotFound(),
}))
const mockCompact = jest.fn(() => false)
jest.mock("@/hooks/ui/use-mobile", () => ({ useIsMobile: () => mockCompact() }))
jest.mock("@/lib/playbooks/derived-workflow", () => ({ loadFreshWorkflow: jest.fn() }))
jest.mock("sonner", () => ({ toast: { warning: jest.fn(), error: jest.fn() } }))
jest.mock("@/components/workflow/editor/canvas", () => ({
  WorkflowEditorCanvas: ({ store, onReady }: { store: EditorStore; onReady: () => void }) => (
    <>
      <div
        data-testid="canvas"
        ref={(node) => {
          if (node) onReady()
        }}
      >
        {store((s) => s.baseWorkflow.id)}
      </div>
      <button onClick={() => store.getState().setName("Edited")}>rename</button>
    </>
  ),
}))
jest.mock("@/components/workflow/editor/playbook-workflow-opener", () => ({
  PlaybookWorkflowOpener: ({ skillId }: { skillId: string }) => (
    <div data-testid="playbook-opener">{skillId}</div>
  ),
}))
jest.mock("@/components/mobile/workflow/editor/mobile-workflow-editor", () => ({
  MobileWorkflowEditor: ({ store }: { store: EditorStore }) => (
    <div data-testid="mobile-editor">{store((s) => s.baseWorkflow.name)}</div>
  ),
}))

import { toast } from "sonner"
import { loadFreshWorkflow } from "@/lib/playbooks/derived-workflow"

const getWorkflow = loadFreshWorkflow as jest.Mock

// Catches the synchronous throw that `notFound()` performs during the
// effect-triggered re-render, so the test can assert it fired without the
// whole render tearing down the test.
class Boundary extends Component<{ children: ReactNode }, { errored: boolean }> {
  state = { errored: false }
  static getDerivedStateFromError() {
    return { errored: true }
  }
  render() {
    return this.state.errored ? <div data-testid="boundary" /> : this.props.children
  }
}

const workflow = (id: string) => ({
  id,
  name: "X",
  schemaVersion: 2,
  createdAt: 1,
  updatedAt: 1,
  nodes: [],
  edges: [],
  settings: {},
})

beforeEach(() => {
  jest.clearAllMocks()
  mockCompact.mockReturnValue(false)
  mockPlaybook.mockReturnValue(null)
})

test("renders the canvas for the workflow id from ?id=", async () => {
  mockGet.mockReturnValue("wf-123")
  getWorkflow.mockResolvedValue({
    status: "ready",
    workflow: workflow("wf-123"),
    dormant: [],
  })
  render(<WorkflowEditorPage />)
  await waitFor(() => expect(screen.getByTestId("canvas")).toHaveTextContent("wf-123"))
  expect(mockReadyCanvas).toHaveBeenCalledWith("wf-123")
  expect(getWorkflow).toHaveBeenCalledWith("wf-123")
  expect(toast.warning).not.toHaveBeenCalled()
})

// U10: each layout had a store of its own, so crossing the breakpoint threw the
// unsaved edits away.
test("carries unsaved edits over when the window crosses the phone breakpoint", async () => {
  mockGet.mockReturnValue("wf-123")
  getWorkflow.mockResolvedValue({ status: "ready", workflow: workflow("wf-123"), dormant: [] })
  const { rerender } = render(<WorkflowEditorPage />)
  fireEvent.click(await screen.findByRole("button", { name: "rename" }))
  mockCompact.mockReturnValue(true)
  rerender(<WorkflowEditorPage />)
  expect(screen.getByTestId("mobile-editor")).toHaveTextContent("Edited")
})

test("opens the last compiled copy of a playbook workflow whose source is gone, with a warning", async () => {
  mockGet.mockReturnValue("wf_playbook_x")
  getWorkflow.mockResolvedValue({
    status: "source-unavailable",
    workflow: {
      ...workflow("wf_playbook_x"),
      derivedFrom: { kind: "playbook", skillId: "review" },
    },
    problem: { status: "missing" },
  })
  render(<WorkflowEditorPage />)
  await waitFor(() => expect(screen.getByTestId("canvas")).toHaveTextContent("wf_playbook_x"))
  expect(toast.warning).toHaveBeenCalledTimes(1)
  // `workflows.playbook.sourceUnavailable`, naming the playbook it follows.
  expect(toast.warning).toHaveBeenCalledWith(
    expect.stringContaining("The playbook this workflow follows (review)")
  )
})

test("calls notFound when the workflow does not exist", async () => {
  mockGet.mockReturnValue("missing")
  getWorkflow.mockResolvedValue({ status: "not-found" })
  render(
    <Boundary>
      <WorkflowEditorPage />
    </Boundary>
  )
  await waitFor(() => expect(mockNotFound).toHaveBeenCalled())
})

test("calls notFound when ?id= is absent and never queries Dexie", async () => {
  mockGet.mockReturnValue(null)
  render(
    <Boundary>
      <WorkflowEditorPage />
    </Boundary>
  )
  await waitFor(() => expect(mockNotFound).toHaveBeenCalled())
  expect(getWorkflow).not.toHaveBeenCalled()
})

test("opens a skill as a workflow from ?playbook=", () => {
  mockGet.mockReturnValue(null)
  mockPlaybook.mockReturnValue("change-review")
  render(<WorkflowEditorPage />)
  expect(screen.getByTestId("playbook-opener")).toHaveTextContent("change-review")
  expect(getWorkflow).not.toHaveBeenCalled()
  expect(mockNotFound).not.toHaveBeenCalled()
})
