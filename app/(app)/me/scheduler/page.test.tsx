/**
 * `/me/scheduler` (ADR-0179 §6): the phone shell over the shared scheduler
 * components. The data hooks and the heavy children are stubbed; what is
 * pinned here is the wiring: the same store-backed filter and address-backed
 * selection as the desktop, the detail push with the full run set, the
 * confirmed delete for every kind, and the composer draft hand-off.
 */

import { act, fireEvent, render, screen, within, waitFor } from "@testing-library/react"
import {
  askForHostApproval,
  canAskForHostApproval,
} from "@/lib/plugin/lifecycle/host-approval-prompt"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

const routerReplace = jest.fn()
const routerPush = jest.fn()
let searchParams = new URLSearchParams()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: routerReplace, push: routerPush, back: jest.fn() }),
  usePathname: () => "/me/scheduler",
  useSearchParams: () => searchParams,
}))

let compactValue = true
jest.mock("@/hooks/ui/use-compact-layout", () => ({ useCompactLayout: () => compactValue }))

const skipMock = jest.fn(async () => null)
const rescheduleMock = jest.fn(async () => null)
const createTaskMock = jest.fn(async () => ({ id: "new", name: "New" }))
const updateTaskMock = jest.fn(async () => undefined)
const pauseTaskMock = jest.fn(async () => undefined)
const resumeTaskMock = jest.fn(async () => undefined)
const deleteTaskMock = jest.fn(async () => true)
const runTaskNowMock = jest.fn(async () => undefined)
const selectTaskMock = jest.fn()
const refreshMock = jest.fn(async () => undefined)
const cancelExecutionMock = jest.fn(async () => ({ cancelled: true }))
const loadMoreExecutionsMock = jest.fn()
const cloneTaskMock = jest.fn(async () => ({
  name: "Nightly (copy)",
  type: "chat",
  status: "paused",
}))
const backfillTaskMock = jest.fn(async () => ({
  total: 3,
  completed: 3,
  failed: 0,
  skipped: 0,
  pending: 0,
  running: 0,
  cancelled: 0,
  executions: [],
}))
const refreshSystemMock = jest.fn(async () => undefined)

const firstVersion = {
  createdAt: new Date("2026-12-21T00:00:00Z"),
  updatedAt: new Date("2026-12-22T00:00:00Z"),
  definitionRevision: "first",
  nextRunAt: new Date("2034-01-03T02:00:00Z"),
  name: "Nightly",
}
let currentVersion = firstVersion
const executionsRef: { current: unknown[] } = { current: [] }
jest.mock("@/hooks/scheduler", () => ({
  useScheduler: () => ({
    tasks: [
      {
        id: "t1",
        ...currentVersion,
        type: "chat",
        status: "active",
        trigger: { type: "cron", cronExpression: "0 2 * * *" },
      },
    ],
    executions: executionsRef.current,
    selectedTask: undefined,
    isInitialized: true,
    isLoading: false,
    createTask: createTaskMock,
    updateTask: updateTaskMock,
    skipNextOccurrence: skipMock,
    rescheduleNextOccurrence: rescheduleMock,
    deleteTask: deleteTaskMock,
    pauseTask: pauseTaskMock,
    resumeTask: resumeTaskMock,
    runTaskNow: runTaskNowMock,
    selectTask: selectTaskMock,
    refresh: refreshMock,
    cancelExecution: cancelExecutionMock,
    cloneTask: cloneTaskMock,
    backfillTask: backfillTaskMock,
    hasMoreExecutions: true,
    loadMoreExecutions: loadMoreExecutionsMock,
  }),
  useSystemScheduler: () => ({ tasks: [], pendingConfirmations: [], refresh: refreshSystemMock }),
}))

const refreshItemsMock = jest.fn()
const refreshHistoryMock = jest.fn()
let unifiedItemsRef: UnifiedScheduledItem[] = []
jest.mock("@/hooks/scheduler/use-unified-items", () => ({
  useUnifiedScheduledItems: () => ({
    items: unifiedItemsRef,
    errors: {},
    updatedAt: { app: 1, plugin: 1, connector: 1, system: 1 },
    refresh: refreshItemsMock,
  }),
}))
let recentRunsRef: UnifiedExecutionRun[] = []
jest.mock("@/hooks/scheduler/use-unified-recent-runs", () => ({
  useUnifiedRecentRuns: () => ({
    runs: recentRunsRef,
    isLoading: false,
    errors: {},
    refresh: refreshHistoryMock,
  }),
  toUnifiedFromTaskExecution: (exec: { id: string }) => ({
    unifiedId: `app:${exec.id}`,
    kind: "app",
    itemUnifiedId: "app:t1",
    itemName: "Nightly",
    status: "succeeded",
    startedAt: 1,
    origin: { tableName: "t", nativeId: exec.id },
  }),
}))

const sourceDelete = jest.fn(async () => undefined)
const sourcePause = jest.fn(async () => undefined)
jest.mock("@/lib/scheduler/sources/bootstrap", () => ({ bootstrapSchedulerSources: jest.fn() }))
jest.mock("@/lib/scheduler/sources/registry", () => ({
  getSchedulerSourceRegistry: () => ({
    getSource: () => ({
      delete: sourceDelete,
      pause: sourcePause,
      resume: jest.fn(),
      runNow: jest.fn(),
    }),
  }),
}))
const draftRef: { current: { input: Record<string, unknown>; summary?: string } | null } = {
  current: null,
}
jest.mock("@/lib/scheduler/task-draft-handoff", () => ({
  consumeScheduledTaskDraft: () => {
    const handed = draftRef.current
    draftRef.current = null
    return handed
  },
}))

jest.mock("@/components/mobile/run-approvals/run-approvals-card", () => ({
  RunApprovalsCard: ({ linkedId }: { linkedId?: string }) => (
    <div data-testid="run-approvals-card-stub">{linkedId}</div>
  ),
}))
jest.mock("@/components/scheduler/scheduler-host-popover", () => ({
  SchedulerHostPopover: () => <div data-testid="host-popover" />,
  SchedulerHostStatusBadge: () => null,
  SchedulerHostSummaryLine: () => <span data-testid="host-summary" />,
  useSchedulerHostSummary: () => ({
    target: "local",
    label: "this device",
    pairedAvailable: false,
    suspended: false,
    onlyWhileOpen: false,
    pairedLabel: "",
    setTarget: jest.fn(),
  }),
}))
jest.mock("@/components/scheduler/detail/item-detail", () => ({
  ItemDetail: ({
    item,
    runs,
    hasMoreRuns,
    runsLoading,
    runsError,
    onRetryRuns,
    actions,
  }: {
    item: { name: string }
    runs: unknown[]
    hasMoreRuns?: boolean
    runsLoading?: boolean
    runsError?: string
    onRetryRuns?: () => void
    actions: {
      onDelete: (i: unknown) => void
      onPause: (i: unknown) => void
      onEdit?: () => void
      onSkipNextOccurrence?: () => void
      onRescheduleNextOccurrence?: () => void
      onDuplicate?: () => void
      onBackfill?: () => void
      onOpenDependencyGraph?: () => void
      onPromote?: () => void
    }
  }) => (
    <div
      data-testid="item-detail"
      data-runs={runs.length}
      data-more={String(hasMoreRuns)}
      aria-busy={runsLoading}
      data-extras={[
        actions.onDuplicate ? "duplicate" : "",
        actions.onBackfill ? "backfill" : "",
        actions.onOpenDependencyGraph ? "dependencies" : "",
        actions.onPromote ? "promote" : "",
      ]
        .filter(Boolean)
        .join(",")}
    >
      {item.name}
      {runsError ? <button onClick={onRetryRuns}>Retry runs</button> : null}
      <button data-testid="detail-delete" onClick={() => actions.onDelete(item)} />
      <button data-testid="detail-pause" onClick={() => actions.onPause(item)} />
      <button data-testid="detail-edit" onClick={() => actions.onEdit?.()}>
        Edit task
      </button>
      {actions.onSkipNextOccurrence && (
        <button onClick={actions.onSkipNextOccurrence}>Skip next</button>
      )}
      {actions.onRescheduleNextOccurrence && (
        <button onClick={actions.onRescheduleNextOccurrence}>Reschedule next</button>
      )}
      <button data-testid="detail-duplicate" onClick={() => actions.onDuplicate?.()} />
      <button data-testid="detail-backfill" onClick={() => actions.onBackfill?.()} />
    </div>
  ),
}))
jest.mock("@/components/scheduler/run-detail-sheet", () => ({
  RunDetailSheet: ({
    open,
    run,
    runs,
  }: {
    open: boolean
    run: UnifiedExecutionRun | null
    runs: UnifiedExecutionRun[]
  }) =>
    open && run ? (
      <div data-testid="run-sheet" data-navigation={runs.map((row) => row.unifiedId).join(",")}>
        {run.unifiedId}
      </div>
    ) : null,
}))
jest.mock("@/components/scheduler", () => ({
  BackfillDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="backfill-dialog" /> : null,
  SchedulerSkeleton: () => <div data-testid="skeleton" />,
  TaskForm: ({
    onSubmit,
    initialValues,
  }: {
    onSubmit: (i: unknown) => void
    initialValues?: { name?: string }
  }) => (
    <button
      aria-label="Save task"
      data-testid="task-form"
      data-name={initialValues?.name ?? ""}
      data-initial={JSON.stringify(initialValues ?? null)}
      onClick={() => onSubmit({ name: "x" })}
    />
  ),
}))
jest.mock("@/components/scheduler/task-dependency-dialog", () => ({
  TaskDependencyDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="dependency-dialog" /> : null,
}))
jest.mock("@/components/ui/sheet")
jest.mock("@/components/scheduler/delete-item-dialog", () => ({
  DeleteItemDialog: ({
    item,
    onConfirm,
  }: {
    item: { name: string } | null
    onConfirm: () => void
  }) =>
    item ? (
      <button data-testid="confirm-delete" onClick={onConfirm}>
        {item.name}
      </button>
    ) : null,
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }))

import MobileSchedulerPage from "./page"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"

function item(
  kind: UnifiedScheduledItem["kind"],
  sourceId: string,
  name: string
): UnifiedScheduledItem {
  return {
    ...(kind === "app"
      ? {
          actionTarget: {
            expectedCreatedAt: currentVersion.createdAt.toISOString(),
            expectedUpdatedAt: currentVersion.updatedAt.toISOString(),
            expectedDefinitionRevision: currentVersion.definitionRevision,
          },
          nextRunAt: currentVersion.nextRunAt.getTime(),
        }
      : {}),
    unifiedId: `${kind}:${sourceId}`,
    kind,
    sourceId,
    name,
    status: "active",
    triggerSummary: { type: "cron", cron: "* * * * *" },
    origin: { deepLinkHref: "/scheduler" },
    capabilities: { runNow: true, pause: true, edit: true, delete: true },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  compactValue = true
  currentVersion = firstVersion
  searchParams = new URLSearchParams()
  unifiedItemsRef = [item("app", "t1", "Nightly"), item("workflow", "w1", "Deploy")]
  recentRunsRef = []
  executionsRef.current = []
  draftRef.current = null
  useSchedulerStore.getState().resetListFilter()
})

describe("MobileSchedulerPage", () => {
  it("shows a paired scheduler approval and only retries on explicit confirmation", async () => {
    render(<MobileSchedulerPage />)
    expect(canAskForHostApproval()).toBe(true)
    let answer!: ReturnType<typeof askForHostApproval>
    act(() => {
      answer = askForHostApproval({ code: "M123" })
    })
    const dialog = screen.getByRole("dialog", { name: "The Host is waiting for approval" })
    expect(dialog).toHaveTextContent("M123")
    fireEvent.click(within(dialog).getByRole("button", { name: "I approved it, continue" }))
    await expect(answer).resolves.toBe("retry")
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("bounces a wide layout to the desktop route", () => {
    compactValue = false
    render(<MobileSchedulerPage />)
    expect(canAskForHostApproval()).toBe(false)
    expect(routerReplace).toHaveBeenCalledWith("/scheduler")
  })

  it("keeps the open task and run when it bounces to the desktop route", () => {
    compactValue = false
    searchParams = new URLSearchParams("item=app%3At1&run=app%3Ar1")
    render(<MobileSchedulerPage />)
    expect(routerReplace).toHaveBeenCalledWith("/scheduler?item=app%3At1&run=app%3Ar1")
  })

  it("hands the approvals card the approval a tapped notification named", () => {
    searchParams = new URLSearchParams("approval=tool%3Ar1")
    render(<MobileSchedulerPage />)
    expect(screen.getByTestId("run-approvals-card-stub")).toHaveTextContent("tool:r1")
  })

  it("puts the attention block above the tabs and one row per item on the tasks tab", () => {
    render(<MobileSchedulerPage />)
    // jsdom is a web host, so the chat task reads as unsupported: the block has a row.
    expect(screen.getByTestId("attention-block")).toBeInTheDocument()
    // A run parked on an approval comes first of all (ADR-0224 A7).
    expect(
      screen
        .getByTestId("run-approvals-card-stub")
        .compareDocumentPosition(screen.getByTestId("attention-block")) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(screen.getByTestId("scheduler-list-row-app:t1")).toBeInTheDocument()
    expect(screen.getByTestId("scheduler-list-row-workflow:w1")).toBeInTheDocument()
    expect(screen.getByRole("main")).not.toHaveAttribute("inert")
    expect(screen.getByTestId("mobile-scheduler-fab")).toBeInTheDocument()
    // The desktop's compact filter bar, not two rows of chips.
    expect(screen.getByTestId("scheduler-filter-bar")).toBeInTheDocument()
    expect(screen.queryByTestId("kind-filter-chips")).toBeNull()
    // No bulk toolbar here, so no checkbox that would check nothing.
    expect(screen.queryByTestId("scheduler-list-row-check")).toBeNull()
  })

  it("shows the numbers, outcomes, agenda and recent runs on the activity tab", () => {
    recentRunsRef = [
      {
        unifiedId: "workflow:r1",
        kind: "workflow",
        itemUnifiedId: "workflow:w1",
        itemName: "Deploy",
        status: "succeeded",
        startedAt: Date.now() - 60_000,
        origin: { tableName: "t", nativeId: "r1" },
      },
    ]
    render(<MobileSchedulerPage />)
    fireEvent.mouseDown(screen.getByTestId("mobile-scheduler-tab-activity"))
    // Pinned: the tab is a flex column and the strip must not be the child
    // that yields (it collapsed to one clipped row on a phone).
    expect(screen.getByTestId("mobile-scheduler-stats")).toHaveClass("shrink-0")
    expect(screen.getByTestId("mobile-scheduler-stat-active")).toHaveTextContent("2/2")
    expect(screen.getByTestId("mobile-scheduler-outcomes")).toBeInTheDocument()
    expect(screen.getByTestId("agenda")).toBeInTheDocument()
    fireEvent.click(
      screen.getByTestId("run-row-workflow:r1").querySelector("button") as HTMLButtonElement
    )
    expect(routerReplace).toHaveBeenLastCalledWith("/me/scheduler?run=workflow%3Ar1")
  })

  it("refreshes both schedules from the header", async () => {
    render(<MobileSchedulerPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("mobile-scheduler-refresh"))
    })
    expect(refreshMock).toHaveBeenCalled()
    expect(refreshSystemMock).toHaveBeenCalled()
    expect(refreshItemsMock).toHaveBeenCalled()
    expect(refreshHistoryMock).toHaveBeenCalled()
  })

  it("offers an app task's duplicate, backfill and dependency graph, but not promotion", async () => {
    unifiedItemsRef = [item("app", "t1", "Nightly")]
    searchParams = new URLSearchParams("item=app:t1")
    render(<MobileSchedulerPage />)
    expect(screen.getByTestId("item-detail").dataset.extras).toBe("duplicate,backfill,dependencies")
    fireEvent.click(screen.getByTestId("detail-backfill"))
    expect(screen.getByTestId("backfill-dialog")).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByTestId("detail-duplicate"))
    })
    expect(cloneTaskMock).toHaveBeenCalledWith("t1")
    expect(screen.getByTestId("task-form").dataset.name).toBe("Nightly (copy)")
    expect(JSON.parse(screen.getByTestId("task-form").dataset.initial ?? "null")).toMatchObject({
      status: "paused",
    })
    expect(createTaskMock).not.toHaveBeenCalled()
    expect(routerReplace).not.toHaveBeenCalledWith("/me/scheduler?item=app%3Acopy")
  })

  it("saves an edit as the person's own (it is a new instruction for the task)", async () => {
    unifiedItemsRef = [item("app", "t1", "Nightly")]
    searchParams = new URLSearchParams("item=app:t1")
    render(<MobileSchedulerPage />)
    fireEvent.click(screen.getByTestId("detail-edit"))
    const body = screen.getByTestId("mobile-scheduler-edit-body")
    await act(async () => {
      fireEvent.click(within(body).getByTestId("task-form"))
    })
    expect(updateTaskMock).toHaveBeenCalledWith("t1", expect.objectContaining({ name: "x" }), {
      source: "user",
      expectedCreatedAt: firstVersion.createdAt.toISOString(),
      expectedUpdatedAt: firstVersion.updatedAt.toISOString(),
      expectedDefinitionRevision: "first",
    })
  })

  it.each(["definition", "slot"])(
    "rejects a phone editor when list and detail disagree on the %s",
    (change) => {
      searchParams = new URLSearchParams("item=app:t1")
      currentVersion =
        change === "definition"
          ? { ...firstVersion, name: "Replacement", definitionRevision: "second" }
          : { ...firstVersion, nextRunAt: new Date(firstVersion.nextRunAt.getTime() + 60_000) }
      render(<MobileSchedulerPage />)
      fireEvent.click(screen.getByRole("button", { name: "Edit task" }))
      expect(screen.queryByRole("button", { name: "Save task" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Skip next" })).toBeNull()
      expect(screen.queryByRole("button", { name: "Reschedule next" })).toBeNull()
      expect(updateTaskMock).not.toHaveBeenCalled()
    }
  )

  it("T079 holds the reviewed slot in the phone reschedule dialog", async () => {
    searchParams = new URLSearchParams("item=app:t1")
    const view = render(<MobileSchedulerPage />)
    fireEvent.click(screen.getByRole("button", { name: "Reschedule next" }))
    const time = screen.getByLabelText("Time")
    fireEvent.change(time, { target: { value: "14:15" } })
    currentVersion = {
      ...firstVersion,
      definitionRevision: "second",
      nextRunAt: new Date("2034-02-03T06:15:00Z"),
    }
    unifiedItemsRef = [item("app", "t1", "Replacement")]
    view.rerender(<MobileSchedulerPage />)
    expect(time).toHaveValue("14:15")
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reschedule" }))
    })
    const expected = new Date(firstVersion.nextRunAt)
    expected.setHours(14, 15, 0, 0)
    expect(rescheduleMock).toHaveBeenCalledWith("t1", expected, {
      expectedCreatedAt: firstVersion.createdAt.toISOString(),
      expectedUpdatedAt: firstVersion.updatedAt.toISOString(),
      expectedDefinitionRevision: "first",
      expectedNextRunAt: firstVersion.nextRunAt.toISOString(),
    })
  })

  it("T055 keeps a phone editor bound to the task reviewed before a same-ID replacement", async () => {
    unifiedItemsRef = [item("app", "t1", "Nightly")]
    searchParams = new URLSearchParams("item=app:t1")
    const view = render(<MobileSchedulerPage />)
    fireEvent.click(screen.getByRole("button", { name: "Edit task" }))
    currentVersion = { ...firstVersion, name: "Replacement", definitionRevision: "second" }
    unifiedItemsRef = [item("app", "t1", "Replacement")]
    view.rerender(<MobileSchedulerPage />)
    const form = screen.getByRole("button", { name: "Save task" })
    expect(form).toHaveAttribute("data-name", "Nightly")
    await act(async () => {
      fireEvent.click(form)
    })
    expect(updateTaskMock).toHaveBeenCalledWith(
      "t1",
      { name: "x" },
      {
        source: "user",
        expectedCreatedAt: firstVersion.createdAt.toISOString(),
        expectedUpdatedAt: firstVersion.updatedAt.toISOString(),
        expectedDefinitionRevision: "first",
      }
    )
    expect(form).toBeInTheDocument()
  })

  it("uses the selection's own pending state and retry handler even while the scheduler is idle", () => {
    const initial = useSchedulerStore.getState()
    const load = jest.fn(async () => {})
    useSchedulerStore.setState({
      selectedTaskId: "t1",
      historyStatus: "loading",
      loadTaskExecutions: load,
    })
    searchParams = new URLSearchParams("item=app:t1")
    const { unmount } = render(<MobileSchedulerPage />)
    try {
      expect(screen.getByTestId("item-detail")).toHaveAttribute("aria-busy", "true")
      act(() => useSchedulerStore.setState({ historyStatus: "error" }))
      fireEvent.click(screen.getByRole("button", { name: "Retry runs" }))
      expect(load).toHaveBeenCalledWith("t1")
    } finally {
      unmount()
      useSchedulerStore.setState(initial)
    }
  })

  it("writes a tap into the address and opens the detail from it with the full run set", () => {
    const first = render(<MobileSchedulerPage />)
    fireEvent.click(
      screen
        .getByTestId("scheduler-list-row-app:t1")
        .querySelector("button[aria-current], button:not([role='checkbox'])")!
    )
    expect(routerReplace).toHaveBeenCalledWith("/me/scheduler?item=app%3At1")
    first.unmount()

    executionsRef.current = [{ id: "e1" }, { id: "e2" }]
    searchParams = new URLSearchParams("item=app:t1")
    render(<MobileSchedulerPage />)
    const detail = screen.getByTestId("item-detail")
    expect(detail).toHaveTextContent("Nightly")
    expect(detail.dataset.runs).toBe("2")
    expect(detail.dataset.more).toBe("true")
    expect(selectTaskMock).toHaveBeenCalledWith("t1")
    expect(screen.queryByTestId("mobile-scheduler-fab")).not.toBeInTheDocument()
    // A back bar that says where it goes, not a second copy of the name.
    expect(screen.getByRole("main")).toHaveAttribute("inert")
    expect(screen.getByTestId("mobile-scheduler-back")).toHaveTextContent("Tasks")
    expect(screen.getByTestId("mobile-scheduler-detail-overlay")).toHaveClass(
      "safe-area-pt",
      "safe-area-pb"
    )
    fireEvent.click(screen.getByTestId("mobile-scheduler-back"))
    expect(routerReplace).toHaveBeenLastCalledWith("/me/scheduler")
  })

  it("keeps the newly selected task open when a previous deletion succeeds", async () => {
    const deletion = Promise.withResolvers<boolean>()
    deleteTaskMock.mockReturnValueOnce(deletion.promise)
    searchParams = new URLSearchParams("item=app:t1")
    const page = render(<MobileSchedulerPage />)
    fireEvent.click(screen.getByTestId("detail-delete"))
    fireEvent.click(screen.getByRole("button", { name: "Nightly" }))
    expect(deleteTaskMock).toHaveBeenCalledTimes(1)
    expect(deleteTaskMock).toHaveBeenCalledWith("t1", undefined, unifiedItemsRef[0].actionTarget)
    searchParams = new URLSearchParams("item=workflow:w1")
    page.rerender(<MobileSchedulerPage />)
    expect(screen.getByTestId("item-detail")).toHaveTextContent("Deploy")
    routerReplace.mockClear()
    await act(async () => {
      deletion.resolve(true)
    })
    expect(routerReplace).not.toHaveBeenCalled()
  })

  it("confirms a delete and routes it by kind", async () => {
    searchParams = new URLSearchParams("item=workflow:w1")
    render(<MobileSchedulerPage />)
    fireEvent.click(screen.getByTestId("detail-delete"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("confirm-delete"))
    })
    expect(sourceDelete).toHaveBeenCalledWith("w1")
    expect(deleteTaskMock).not.toHaveBeenCalled()
    expect(routerReplace).toHaveBeenLastCalledWith("/me/scheduler")
  })

  it("pauses an app row through the store and another kind through its source", async () => {
    searchParams = new URLSearchParams("item=app:t1")
    render(<MobileSchedulerPage />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("detail-pause"))
    })
    expect(pauseTaskMock).toHaveBeenCalledWith("t1", unifiedItemsRef[0].actionTarget)
    expect(sourcePause).not.toHaveBeenCalled()
  })

  it("opens the run sheet from the address", () => {
    recentRunsRef = [
      {
        unifiedId: "workflow:r1",
        kind: "workflow",
        itemUnifiedId: "workflow:w1",
        itemName: "Deploy",
        status: "succeeded",
        startedAt: 1,
        origin: { tableName: "t", nativeId: "r1" },
      },
    ]
    searchParams = new URLSearchParams("run=workflow:r1")
    render(<MobileSchedulerPage />)
    expect(screen.getByTestId("run-sheet")).toHaveTextContent("workflow:r1")
  })

  it("keeps a run for another item closed when the linked task does not exist", () => {
    recentRunsRef = [
      {
        unifiedId: "workflow:r1",
        kind: "workflow",
        itemUnifiedId: "workflow:w1",
        itemName: "Deploy",
        status: "succeeded",
        startedAt: 1,
        origin: { tableName: "t", nativeId: "r1" },
      },
    ]
    searchParams = new URLSearchParams("item=workflow:gone&run=workflow:r1")
    render(<MobileSchedulerPage />)
    expect(screen.queryByTestId("run-sheet")).not.toBeInTheDocument()
  })

  it("does not offer another item's runs while the selected task history is loading", () => {
    recentRunsRef = [
      {
        unifiedId: "app:r1",
        kind: "app",
        itemUnifiedId: "app:t1",
        itemName: "Nightly",
        status: "succeeded",
        startedAt: 2,
        origin: { tableName: "t", nativeId: "r1" },
      },
      {
        unifiedId: "workflow:r2",
        kind: "workflow",
        itemUnifiedId: "workflow:w1",
        itemName: "Deploy",
        status: "succeeded",
        startedAt: 1,
        origin: { tableName: "t", nativeId: "r2" },
      },
    ]
    searchParams = new URLSearchParams("item=app:t1&run=app:r1")
    render(<MobileSchedulerPage />)
    expect(screen.getByTestId("run-sheet")).toHaveTextContent("app:r1")
    expect(screen.getByTestId("run-sheet")).not.toHaveAttribute(
      "data-navigation",
      expect.stringContaining("workflow:r2")
    )
  })

  it("leaves a composer draft intact when a wide screen redirects to the desktop", async () => {
    compactValue = false
    draftRef.current = { input: { name: "Desktop draft" } }
    render(<MobileSchedulerPage />)
    await waitFor(() => expect(routerReplace).toHaveBeenCalledWith("/scheduler"))
    expect(draftRef.current?.input.name).toBe("Desktop draft")
  })

  it("consumes a composer draft into the create sheet and lands on the created task", async () => {
    draftRef.current = { input: { name: "Remind me" }, summary: "Every morning" }
    render(<MobileSchedulerPage />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByTestId("task-form").dataset.name).toBe("Remind me")
    await act(async () => {
      fireEvent.click(screen.getByTestId("task-form"))
    })
    expect(createTaskMock).toHaveBeenCalled()
    expect(routerReplace).toHaveBeenLastCalledWith("/me/scheduler?item=app%3Anew")
  })

  it("does not open the previous host's task after a late creation receipt", async () => {
    const created = Promise.withResolvers<{ id: string; name: string }>()
    createTaskMock.mockReturnValueOnce(created.promise)
    draftRef.current = { input: { name: "Old host" } }
    render(<MobileSchedulerPage />)
    fireEvent.click(await screen.findByTestId("task-form"))
    expect(createTaskMock).toHaveBeenCalled()
    act(() => useSchedulerStore.setState((state) => ({ hostRevision: state.hostRevision + 1 })))
    await act(async () => {
      created.resolve({ id: "old", name: "Old host" })
    })
    expect(routerReplace).not.toHaveBeenCalledWith("/me/scheduler?item=app%3Aold")
  })

  it("keeps the saved task defaults under a handed draft, blank or not", async () => {
    const policy = useSchedulerStore.getState().permissionPolicy
    useSchedulerStore.setState({
      permissionPolicy: {
        ...policy,
        taskDefaults: { execution: { maxRetries: 4 }, notification: { onError: true } },
      },
    })
    try {
      // Get started's "New task" hands a blank draft: only a request to open the sheet.
      draftRef.current = { input: {} }
      render(<MobileSchedulerPage />)
      await act(async () => {
        await Promise.resolve()
      })
      const initial = JSON.parse(screen.getByTestId("task-form").dataset.initial ?? "null")
      expect(initial).toMatchObject({
        config: { maxRetries: 4 },
        notification: { onError: true },
      })
      // No summary to show: the sheet keeps its own description.
      expect(screen.getByText("Set up a new scheduled task")).toBeInTheDocument()
    } finally {
      act(() => useSchedulerStore.setState({ permissionPolicy: policy }))
    }
  })

  it("insets the create form from the screen edge", async () => {
    render(<MobileSchedulerPage />)
    fireEvent.click(screen.getByTestId("mobile-scheduler-fab"))
    const body = await screen.findByTestId("mobile-scheduler-create-body")
    expect(body).toHaveClass("px-4")
    expect(body).toContainElement(screen.getByTestId("task-form"))
  })

  it("filters through the shared store", () => {
    act(() => {
      useSchedulerStore.getState().setListFilter({ search: "deploy" })
    })
    render(<MobileSchedulerPage />)
    expect(screen.queryByTestId("scheduler-list-row-app:t1")).not.toBeInTheDocument()
    expect(screen.getByTestId("scheduler-list-row-workflow:w1")).toBeInTheDocument()
  })
})
