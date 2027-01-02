import { getNativeSelect, selectOption } from "@/lib/testing/select-option"
/**
 * @jest-environment jsdom
 *
 * Run-history management coverage: filters, summary stats, bulk + single
 * deletion (with the cascade primitives), clear-history, export, re-run, and
 * "load more" windowing. Uses fake-indexeddb so the live query + real db
 * deletes round-trip; the execution authority + export side-effects are mocked.
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import enMessages from "@/i18n/messages/en.json"
import { getDb } from "@/lib/db/schema"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type RunStatus,
  type VisualWorkflow,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import type {
  WorkflowEnvironment,
  WorkflowExecutionBinding,
} from "@cognia/plugin-contract/types/workflow/deployment"
import { RunList } from "./run-list"

const retryWorkflowRunMock = jest.fn(async (..._args: unknown[]) => ({
  runId: "r-new",
  result: { status: "succeeded" as const },
}))
jest.mock("@/lib/workflow/runtime/execution-authority", () => ({
  __esModule: true,
  retryWorkflowRun: (...args: unknown[]) => retryWorkflowRunMock(...args),
}))

const downloadRunsJsonMock = jest.fn()
const downloadRunsCsvMock = jest.fn()
jest.mock("@/lib/workflow/runs/run-export", () => ({
  __esModule: true,
  downloadRunsJson: (...a: unknown[]) => downloadRunsJsonMock(...a),
  downloadRunsCsv: (...a: unknown[]) => downloadRunsCsvMock(...a),
}))

const snapshot: VisualWorkflow = {
  id: "wf1",
  schemaVersion: 2,
  name: "My Flow",
  createdAt: 0,
  updatedAt: 0,
  nodes: [],
  edges: [],
  settings: DEFAULT_WORKFLOW_SETTINGS,
}

const boundTo = (environment?: WorkflowEnvironment): WorkflowExecutionBinding => ({
  versionId: "version_1",
  deploymentId: "deployment_1",
  deploymentRevision: 1,
  entrypoint: "desktop",
  caller: "ui",
  ...(environment ? { environment } : {}),
})

async function seedRun(
  id: string,
  patch: Partial<{
    status: RunStatus
    triggerKind: string
    startedAt: number
    completedAt: number
    executionBinding: WorkflowExecutionBinding
    error: WorkflowRunRow["error"]
  }> = {}
) {
  await getDb().workflowRuns.put({
    id,
    workflowId: "wf1",
    status: patch.status ?? "succeeded",
    triggerKind: (patch.triggerKind ?? "trigger.manual") as never,
    triggerPayload: {},
    startedAt: patch.startedAt ?? 1000,
    completedAt: patch.completedAt,
    ...(patch.executionBinding ? { executionBinding: patch.executionBinding } : {}),
    ...(patch.error ? { error: patch.error } : {}),
    workflowSnapshot: snapshot,
  })
  await getDb().workflowRunEvents.put({
    id: `e-${id}`,
    runId: id,
    ts: 1,
    type: "step_started",
    stepId: "s1",
  })
}

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  retryWorkflowRunMock.mockClear()
  downloadRunsJsonMock.mockClear()
  downloadRunsCsvMock.mockClear()
})

function wrap() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <RunList workflowId="wf1" />
    </NextIntlClientProvider>
  )
}

const user = () => userEvent.setup({ pointerEventsCheck: 0 })

describe("RunList", () => {
  it("renders rows for runs that lack a workflowSnapshot (older schema rows)", async () => {
    // Rows imported from older schema versions carry no snapshot; the header
    // falls back to the workflow id instead of crashing on snapshot.name.
    await getDb().workflowRuns.put({
      id: "r-legacy",
      workflowId: "wf1",
      status: "succeeded",
      triggerKind: "trigger.manual" as never,
      triggerPayload: {},
      startedAt: 1000,
      completedAt: 1200,
    } as never)
    wrap()
    // The crash mode was an unguarded snapshot.name read during render —
    // reaching the row testid proves the page survived it.
    expect(await screen.findByTestId("runs-actions-r-legacy")).toBeInTheDocument()
  })

  it("renders rows and summary stats", async () => {
    await seedRun("r1", { status: "succeeded", startedAt: 1000, completedAt: 1200 })
    await seedRun("r2", { status: "failed", startedAt: 2000 })
    wrap()
    expect(await screen.findByTestId("runs-actions-r1")).toBeInTheDocument()
    expect(screen.getByTestId("runs-actions-r2")).toBeInTheDocument()
    // Total = 2, success rate = 50%. ("Failed" stat label collides with the
    // failed run's status pill, so assert on the unique labels instead.)
    await waitFor(() =>
      expect(screen.getByText("Success rate").parentElement).toHaveTextContent("50%")
    )
    expect(screen.getByText("Total runs").parentElement).toHaveTextContent("2")
  })

  it("sizes the stat strip against its own column, not the window", async () => {
    // The list is embedded in hosts far narrower than the runs page; a
    // viewport `sm:` breakpoint showed four columns inside a fraction of the
    // space they need, because it was reading the window instead.
    await seedRun("r1", { status: "succeeded" })
    const { container } = wrap()
    await screen.findByTestId("runs-actions-r1")
    const root = container.firstElementChild as HTMLElement
    expect(root.className).toContain("@container/run-list")
    const strip = container.querySelector(".grid.grid-cols-2") as HTMLElement
    expect(strip.className).toContain("@sm/run-list:grid-cols-4")
    expect(strip.className).not.toContain("sm:grid-cols-4")
  })

  it("marks the summary as a hairline grid whose children are the stat cells", async () => {
    // Over a wallpaper the grid becomes one translucent plate and the cells go
    // clear (globals.css `[data-hairline-grid] > *`), so the marker must sit on
    // the grid whose direct children are the four stat cells.
    await seedRun("r1", { status: "succeeded", startedAt: 1000, completedAt: 1200 })
    const { container } = wrap()
    await screen.findByTestId("runs-actions-r1")
    const grid = container.querySelector("[data-hairline-grid]")
    expect(grid).not.toBeNull()
    expect(grid?.children).toHaveLength(4)
    expect(screen.getByText("Total runs").parentElement?.parentElement).toBe(grid)
    expect(screen.getByText("Success rate").parentElement?.parentElement).toBe(grid)
  })

  it("filters by status", async () => {
    await seedRun("r1", { status: "succeeded" })
    await seedRun("r2", { status: "failed" })
    wrap()
    await screen.findByTestId("runs-actions-r1")
    await selectOption(screen.getByTestId("runs-filter-status"), "failed")
    await waitFor(() => expect(screen.queryByTestId("runs-actions-r1")).not.toBeInTheDocument())
    expect(screen.getByTestId("runs-actions-r2")).toBeInTheDocument()
  })

  it("filters by trigger kind", async () => {
    await seedRun("r1", { triggerKind: "trigger.manual" })
    await seedRun("r2", { triggerKind: "trigger.cron" })
    wrap()
    await screen.findByTestId("runs-actions-r1")
    await waitFor(() =>
      expect(getNativeSelect(screen.getByTestId("runs-filter-trigger")).options).toHaveLength(3)
    )
    await selectOption(screen.getByTestId("runs-filter-trigger"), "trigger.cron")
    await waitFor(() => expect(screen.queryByTestId("runs-actions-r1")).not.toBeInTheDocument())
    expect(screen.getByTestId("runs-actions-r2")).toBeInTheDocument()
  })

  it("filters by time window", async () => {
    const now = Date.now()
    await seedRun("recent", { startedAt: now - 1000 })
    await seedRun("old", { startedAt: now - 10 * 24 * 60 * 60 * 1000 })
    wrap()
    await screen.findByTestId("runs-actions-recent")
    await selectOption(screen.getByTestId("runs-filter-window"), "24h")
    await waitFor(() => expect(screen.queryByTestId("runs-actions-old")).not.toBeInTheDocument())
    expect(screen.getByTestId("runs-actions-recent")).toBeInTheDocument()
  })

  it("filters by search text (debounced)", async () => {
    await seedRun("alpha", { triggerKind: "trigger.manual" })
    await seedRun("beta", { triggerKind: "trigger.cron" })
    wrap()
    await screen.findByTestId("runs-actions-alpha")
    await user().type(screen.getByTestId("runs-search"), "cron")
    await waitFor(() => expect(screen.queryByTestId("runs-actions-alpha")).not.toBeInTheDocument())
    expect(screen.getByTestId("runs-actions-beta")).toBeInTheDocument()
  })

  it("deletes a single run via the row menu + confirm dialog", async () => {
    await seedRun("r1")
    await seedRun("r2")
    wrap()
    await screen.findByTestId("runs-actions-r1")
    const u = user()
    await u.click(screen.getByTestId("runs-actions-r1"))
    await u.click(await screen.findByText("Delete"))
    await u.click(await screen.findByTestId("runs-confirm-delete"))
    await waitFor(() => expect(screen.queryByTestId("runs-actions-r1")).not.toBeInTheDocument())
    expect(await getDb().workflowRuns.get("r1")).toBeUndefined()
    // Cascade removed its events.
    expect(await getDb().workflowRunEvents.where("runId").equals("r1").count()).toBe(0)
    expect(screen.getByTestId("runs-actions-r2")).toBeInTheDocument()
  })

  it("bulk-deletes selected runs", async () => {
    await seedRun("r1")
    await seedRun("r2")
    await seedRun("r3")
    wrap()
    await screen.findByTestId("runs-select-all")
    const u = user()
    await u.click(screen.getByTestId("runs-select-all"))
    expect(screen.getByTestId("runs-selected-count")).toHaveTextContent("3")
    await u.click(screen.getByTestId("runs-bulk-delete"))
    await u.click(await screen.findByTestId("runs-confirm-delete"))
    await waitFor(() => expect(screen.queryByTestId("runs-actions-r1")).not.toBeInTheDocument())
    expect(await getDb().workflowRuns.count()).toBe(0)
  })

  it("clears all history", async () => {
    await seedRun("r1")
    await seedRun("r2")
    wrap()
    await screen.findByTestId("runs-clear-history")
    const u = user()
    await u.click(screen.getByTestId("runs-clear-history"))
    await u.click(await screen.findByTestId("runs-confirm-delete"))
    await waitFor(() => expect(screen.getByText("No runs yet")).toBeInTheDocument())
    expect(await getDb().workflowRuns.count()).toBe(0)
  })

  // One "Re-run" always took the newest production version, for a staging run too.
  it.each([
    ["original-version", "Run original version"],
    ["current-deployment", "Run current version in staging"],
  ])("runs a staging run again as %s, and says so", async (mode, label) => {
    await seedRun("r1", { executionBinding: boundTo("staging") })
    await seedRun("r2", { executionBinding: boundTo() })
    wrap()
    expect(await screen.findByTestId("runs-environment-r1")).toHaveTextContent("staging")
    expect(screen.queryByTestId("runs-environment-r2")).not.toBeInTheDocument()
    const u = user()
    await u.click(screen.getByTestId("runs-actions-r1"))
    await u.click(await screen.findByRole("menuitem", { name: label }))
    await waitFor(() => expect(retryWorkflowRunMock).toHaveBeenCalledTimes(1))
    expect(retryWorkflowRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "r1", mode, operatedBy: "workflow-run-history" })
    )
  })

  it("does not offer to repeat a test run of a draft", async () => {
    await seedRun("r1")
    wrap()
    const u = user()
    await u.click(await screen.findByTestId("runs-actions-r1"))
    for (const mode of ["original-version", "current-deployment"]) {
      expect(await screen.findByTestId(`runs-rerun-${mode}-r1`)).toHaveAttribute("data-disabled")
    }
  })

  it("marks a run that left a step open", async () => {
    await seedRun("r1", {
      status: "failed",
      error: { message: "gone", nodeId: "s1", code: "step_outcome_unknown" },
    })
    await seedRun("r2", { status: "failed", error: { message: "boom", nodeId: "s1" } })
    wrap()
    expect(await screen.findByTestId("runs-open-work-r1")).toBeInTheDocument()
    expect(screen.queryByTestId("runs-open-work-r2")).not.toBeInTheDocument()
  })

  it("exports the filtered runs as JSON", async () => {
    await seedRun("r1")
    wrap()
    await waitFor(() => expect(screen.getByTestId("runs-export")).toBeEnabled())
    const u = user()
    await u.click(screen.getByTestId("runs-export"))
    await u.click(await screen.findByText("Summary (JSON)"))
    await waitFor(() => expect(downloadRunsJsonMock).toHaveBeenCalledTimes(1))
    expect(downloadRunsJsonMock).toHaveBeenCalledWith(
      [expect.objectContaining({ id: "r1" })],
      snapshot.name,
      "summary"
    )

    await u.click(screen.getByTestId("runs-export"))
    await u.click(await screen.findByText("Full content (JSON)…"))
    await u.click(await screen.findByTestId("runs-export-confirm-full"))
    await waitFor(() =>
      expect(downloadRunsJsonMock.mock.calls.map((call) => call[2])).toEqual(["summary", "full"])
    )
  })

  it("windows with load more past the page size", async () => {
    for (let i = 0; i < 55; i += 1) {
      await seedRun(`r${i}`, {
        startedAt: 1000 + i,
        ...(i === 0 ? { completedAt: 2000 } : {}),
      })
    }
    wrap()
    const loadMore = await screen.findByTestId("runs-load-more")
    // 55 total, 50 shown → 5 remaining.
    expect(loadMore).toHaveTextContent("5")
    // The stats cover the five rows that are not loaded (WF62).
    await waitFor(() =>
      expect(screen.getByText("Avg duration").parentElement).toHaveTextContent("1.00 s")
    )
    await user().click(loadMore)
    await waitFor(() => expect(screen.queryByTestId("runs-load-more")).not.toBeInTheDocument())
  })

  it("offers a trigger kind that only an older page has (WF62)", async () => {
    for (let i = 0; i < 51; i += 1) {
      await seedRun(`r${i}`, {
        startedAt: 1000 + i,
        ...(i === 0 ? { triggerKind: "trigger.cron" } : {}),
      })
    }
    wrap()
    await screen.findByTestId("runs-load-more")
    expect(screen.queryByTestId("runs-actions-r0")).not.toBeInTheDocument()
    await screen.findByRole("option", { name: "trigger.cron", hidden: true })
    await selectOption(screen.getByTestId("runs-filter-trigger"), "trigger.cron")
    expect(await screen.findByTestId("runs-actions-r0")).toBeInTheDocument()
    expect(screen.queryByTestId("runs-actions-r50")).not.toBeInTheDocument()
  })

  it("shows a filtered-empty state when no runs match", async () => {
    await seedRun("r1", { status: "succeeded" })
    wrap()
    await screen.findByTestId("runs-actions-r1")
    await selectOption(screen.getByTestId("runs-filter-status"), "failed")
    expect(await screen.findByText("No runs match")).toBeInTheDocument()
  })

  it("names the search query in the filtered-empty state and clears it with the filters", async () => {
    await seedRun("r1", { triggerKind: "trigger.manual" })
    wrap()
    await screen.findByTestId("runs-actions-r1")
    await user().type(screen.getByTestId("runs-search"), "zzz")
    expect(await screen.findByText("No runs match “zzz”")).toBeInTheDocument()

    await user().click(screen.getByTestId("runs-filtered-empty-clear"))
    expect(await screen.findByTestId("runs-actions-r1")).toBeInTheDocument()
    expect(screen.getByTestId<HTMLInputElement>("runs-search").value).toBe("")
  })

  it("drops a search keystroke still inside the debounce window when filters are cleared", async () => {
    await seedRun("alpha", { status: "succeeded", triggerKind: "trigger.manual" })
    await seedRun("beta", { status: "failed", triggerKind: "trigger.cron" })
    wrap()
    await screen.findByTestId("runs-actions-alpha")
    await selectOption(screen.getByTestId("runs-filter-status"), "failed")
    await waitFor(() => expect(screen.queryByTestId("runs-actions-alpha")).not.toBeInTheDocument())

    // Type and clear inside the same 200ms window.
    fireEvent.change(screen.getByTestId("runs-search"), { target: { value: "cron" } })
    fireEvent.click(screen.getByTestId("runs-clear-filters"))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350))
    })

    // Had the pending write landed after the clear, "cron" would hide alpha
    // again behind an empty search box.
    expect(screen.getByTestId("runs-actions-alpha")).toBeInTheDocument()
    expect(screen.getByTestId("runs-actions-beta")).toBeInTheDocument()
    expect(screen.getByTestId<HTMLInputElement>("runs-search").value).toBe("")
  })

  it("selects an individual run via its row checkbox", async () => {
    await seedRun("r1")
    await seedRun("r2")
    wrap()
    await screen.findByTestId("runs-select-r1")
    await user().click(screen.getByTestId("runs-select-r1"))
    expect(screen.getByTestId("runs-selected-count")).toHaveTextContent("1")
  })

  it("clears filters via the toolbar button", async () => {
    await seedRun("r1", { status: "succeeded" })
    await seedRun("r2", { status: "failed" })
    wrap()
    await screen.findByTestId("runs-actions-r1")
    const u = user()
    await selectOption(screen.getByTestId("runs-filter-status"), "failed")
    await waitFor(() => expect(screen.queryByTestId("runs-actions-r1")).not.toBeInTheDocument())
    await u.click(screen.getByTestId("runs-clear-filters"))
    expect(await screen.findByTestId("runs-actions-r1")).toBeInTheDocument()
  })

  it("exports the filtered runs as CSV", async () => {
    await seedRun("r1")
    wrap()
    await waitFor(() => expect(screen.getByTestId("runs-export")).toBeEnabled())
    const u = user()
    await u.click(screen.getByTestId("runs-export"))
    await u.click(await screen.findByText("Summary (CSV)"))
    await waitFor(() => expect(downloadRunsCsvMock).toHaveBeenCalledTimes(1))
  })

  it("keeps active runs intact when clearing history (R02-01)", async () => {
    await seedRun("r_live", { status: "running", startedAt: 2000 })
    await seedRun("r_done", { status: "succeeded", startedAt: 1000, completedAt: 1100 })
    wrap()
    await screen.findByTestId("runs-clear-history")
    const u = user()
    await u.click(screen.getByTestId("runs-clear-history"))
    await u.click(await screen.findByTestId("runs-confirm-delete"))
    await waitFor(() => expect(screen.queryByTestId("runs-actions-r_done")).not.toBeInTheDocument())
    expect(await getDb().workflowRuns.get("r_live")).toBeDefined()
    expect(await getDb().workflowRunEvents.where("runId").equals("r_live").count()).toBe(1)
    expect(screen.getByTestId("runs-select-r_live")).toBeDisabled()
  })

  it("closes the clear-history dialog and never deletes workflow B when workflowId switches (ADV-08)", async () => {
    await getDb().workflowRuns.bulkPut([
      {
        id: "a1",
        workflowId: "wfA",
        status: "succeeded",
        triggerKind: "trigger.manual" as never,
        triggerPayload: {},
        startedAt: 1000,
        completedAt: 1100,
        workflowSnapshot: { ...snapshot, id: "wfA", name: "Flow A" },
      },
      {
        id: "b1",
        workflowId: "wfB",
        status: "succeeded",
        triggerKind: "trigger.manual" as never,
        triggerPayload: {},
        startedAt: 1000,
        completedAt: 1100,
        workflowSnapshot: { ...snapshot, id: "wfB", name: "Flow B" },
      },
    ])
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <RunList workflowId="wfA" />
      </NextIntlClientProvider>
    )
    await screen.findByTestId("runs-clear-history")
    await user().click(screen.getByTestId("runs-clear-history"))
    expect(await screen.findByTestId("runs-confirm-delete")).toBeInTheDocument()

    // Switch workflow while dialog is open -> dialog must close and B stays intact.
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <RunList workflowId="wfB" />
      </NextIntlClientProvider>
    )
    await waitFor(() => expect(screen.queryByTestId("runs-confirm-delete")).not.toBeInTheDocument())
    expect(await getDb().workflowRuns.get("a1")).toBeDefined()
    expect(await getDb().workflowRuns.get("b1")).toBeDefined()
  })
})
