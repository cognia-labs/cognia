/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { getDb } from "@/lib/db/schema"
import { createEditorStore } from "@/lib/workflow/editor/store"
import type { VisualWorkflow, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

// Mock the heavy run sub-components (tested in their own suites). The timeline
// stub exposes a button that selects a step so we can drive the detail flow.
jest.mock("@/components/workflow/runs/run-status-pill", () => ({
  RunStatusPill: ({ status }: { status: string }) => (
    <span data-testid="status-pill">{status}</span>
  ),
}))
jest.mock("@/components/workflow/runs/run-timeline", () => ({
  RunTimeline: ({ onSelectStep }: { onSelectStep: (id: string) => void }) => (
    <button type="button" data-testid="timeline-select" onClick={() => onSelectStep("n_step")}>
      timeline
    </button>
  ),
}))
jest.mock("sonner", () => ({ toast: { info: jest.fn(), error: jest.fn() } }))
jest.mock("@/components/workflow/runs/run-step-detail", () => ({
  RunStepDetail: ({ stepId }: { stepId: string | null }) => (
    <div data-testid="step-detail">{stepId ?? "none"}</div>
  ),
}))

import { toast } from "sonner"
import { RunsTab } from "./runs-tab"

const messages = {
  workflowEditor: {
    runs: {
      empty: "No runs yet.",
      backToList: "Back to runs",
      revealOnCanvas: "Reveal on canvas",
      notFound: "Run not found.",
      stepRunNotFound: "No recorded run of this workflow reached that step.",
      loadMore: "Load more ({count} remaining)",
      eventsShownOf: "Showing {shown} of {total} events",
      loadMoreEvents: "Load more events",
    },
  },
}

function workflow(): VisualWorkflow {
  return {
    id: "wf",
    schemaVersion: 2,
    name: "WF",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "n_step",
        type: "ai.prompt",
        typeVersion: 2,
        position: { x: 0, y: 0 },
        data: { label: "Step", params: {} },
      },
    ],
    edges: [],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  }
}

function runRow(): WorkflowRunRow {
  return {
    id: "run_1",
    workflowId: "wf",
    status: "succeeded",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 1000,
    completedAt: 2000,
    workflowSnapshot: workflow(),
  }
}

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  await getDb().workflowRuns.clear()
  await getDb().workflowRunEvents.clear()
})

function mount(reactFlowInstance?: unknown) {
  const store = createEditorStore(workflow())
  render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <RunsTab useStore={store} workflowId="wf" reactFlowInstance={reactFlowInstance as never} />
    </NextIntlClientProvider>
  )
  return store
}

describe("RunsTab", () => {
  it("shows the empty state when there are no runs", async () => {
    mount()
    expect(await screen.findByText(/No runs yet/, {}, { timeout: 4000 })).toBeInTheDocument()
  })

  it("navigates from the run list into the detail view and back", async () => {
    await getDb().workflowRuns.put(runRow())
    mount()
    const row = await screen.findByTestId("runs-tab-row-run_1")
    fireEvent.click(row)
    expect(await screen.findByTestId("runs-tab-detail")).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText("Back to runs"))
    await waitFor(() => expect(screen.getByTestId("runs-tab")).toBeInTheDocument())
  })

  it("lists the newest fifty runs and loads the rest on demand", async () => {
    await getDb().workflowRuns.bulkPut(
      Array.from({ length: 60 }, (_, i) => ({ ...runRow(), id: `run_${i}`, startedAt: i }))
    )
    mount()
    expect(await screen.findByTestId("runs-tab-row-run_59")).toBeInTheDocument()
    expect(screen.getAllByTestId(/^runs-tab-row-/)).toHaveLength(50)
    fireEvent.click(screen.getByRole("button", { name: "Load more (10 remaining)" }))
    expect(await screen.findByTestId("runs-tab-row-run_0")).toBeInTheDocument()
    expect(screen.queryByTestId("runs-tab-load-more")).not.toBeInTheDocument()
  })

  it("reads a bounded part of a long run's log and loads the rest on demand", async () => {
    await getDb().workflowRuns.put(runRow())
    await getDb().workflowRunEvents.bulkPut(
      Array.from({ length: 2_001 }, (_, i) => ({
        id: `e${i}`,
        runId: "run_1",
        stepId: "n_step",
        type: "step_stream",
        sequence: i + 1,
        ts: i,
      })) as never
    )
    mount()
    fireEvent.click(await screen.findByTestId("runs-tab-row-run_1"))
    expect(await screen.findByText("Showing 2000 of 2001 events")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Load more events" }))
    await waitFor(() => expect(screen.queryByTestId("runs-tab-truncated")).not.toBeInTheDocument())
    expect(screen.getByTestId("step-detail")).toBeInTheDocument()
  })

  it("says a run is gone when it is deleted while its detail is open", async () => {
    await getDb().workflowRuns.put(runRow())
    mount()
    fireEvent.click(await screen.findByTestId("runs-tab-row-run_1"))
    await screen.findByTestId("timeline-select")
    await getDb().workflowRuns.delete("run_1")
    expect(await screen.findByText("Run not found.")).toBeInTheDocument()
  })

  it("reveals the selected step on the canvas", async () => {
    await getDb().workflowRuns.put(runRow())
    const setViewport = jest.fn()
    const setCenter = jest.fn()
    const store = mount({ setViewport, setCenter })
    fireEvent.click(await screen.findByTestId("runs-tab-row-run_1"))
    // Select a step via the timeline stub, then reveal it.
    fireEvent.click(await screen.findByTestId("timeline-select"))
    const reveal = await screen.findByTestId("runs-tab-reveal")
    act(() => {
      fireEvent.click(reveal)
    })
    expect(store.getState().selectedNodeIds).toEqual(["n_step"])
    // Pane-aware centering — setCenter, not window-width setViewport math.
    expect(setViewport).not.toHaveBeenCalled()
    expect(setCenter).toHaveBeenCalledTimes(1)
    expect(setCenter.mock.calls[0][2].zoom).toBeCloseTo(1.2)
  })

  // A13: a node's Last Run used to reach this panel without the step — the
  // generic list opened, and the run that produced the footer was lost.
  describe("a request from a node's last run", () => {
    it("opens the named run on the named step and clears only that request", async () => {
      await getDb().workflowRuns.put(runRow())
      await getDb().workflowRuns.put({ ...runRow(), id: "run_2", startedAt: 3000 })
      const store = mount()
      act(() => store.getState().requestRunsPanel({ stepId: "n_step", runId: "run_1" }))
      expect(await screen.findByTestId("runs-tab-detail")).toBeInTheDocument()
      expect(await screen.findByTestId("step-detail")).toHaveTextContent("n_step")
      await waitFor(() => expect(store.getState().requestedRunsPanel).toBeNull())
    })

    it("falls back to the workflow's latest run that reached the step", async () => {
      await getDb().workflowRuns.bulkPut([
        runRow(),
        { ...runRow(), id: "run_2", startedAt: 3000 },
        { ...runRow(), id: "run_other", workflowId: "other", startedAt: 9000 },
      ])
      await getDb().workflowRunEvents.bulkPut([
        { id: "e1", runId: "run_1", stepId: "n_step", type: "step_completed", ts: 1500 },
        { id: "e2", runId: "run_2", stepId: "n_step", type: "step_completed", ts: 3500 },
        { id: "e3", runId: "run_other", stepId: "n_step", type: "step_completed", ts: 9500 },
      ] as never)
      const { resolveRequestedRun } = await import("./runs-tab")
      await expect(resolveRequestedRun("wf", { stepId: "n_step", runId: null })).resolves.toBe(
        "run_2"
      )
      // A named run from another workflow is not trusted.
      await expect(
        resolveRequestedRun("wf", { stepId: "n_step", runId: "run_other" })
      ).resolves.toBe("run_2")
    })

    it("says so and stays on the list when no run reached the step", async () => {
      await getDb().workflowRuns.put(runRow())
      const store = mount()
      act(() => store.getState().requestRunsPanel({ stepId: "n_missing" }))
      await waitFor(() =>
        expect(toast.info).toHaveBeenCalledWith(
          "No recorded run of this workflow reached that step."
        )
      )
      expect(store.getState().requestedRunsPanel).toBeNull()
      expect(screen.queryByTestId("runs-tab-detail")).not.toBeInTheDocument()
    })

    it("never clears a newer request than the one it handled", () => {
      const store = createEditorStore(workflow())
      store.getState().requestRunsPanel({ stepId: "a" })
      const first = store.getState().requestedRunsPanel!.seq
      store.getState().requestRunsPanel({ stepId: "b" })
      store.getState().clearRequestedRunsPanel(first)
      expect(store.getState().requestedRunsPanel).toMatchObject({ stepId: "b", runId: null })
    })
  })
})
