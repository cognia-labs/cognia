import { fireEvent, render, screen, within } from "@testing-library/react"

jest.mock("./sections/kind-facts-section", () => ({
  kindHasFacts: (item: { kind: string }) => item.kind !== "app",
  KindFactsSection: ({ item }: { item: { kind: string } }) => (
    <div data-testid="kind-facts">{item.kind}</div>
  ),
}))
jest.mock("../task-process-panel", () => ({
  TaskProcessPanel: ({
    taskId,
    createdAt,
    processRevision,
  }: {
    taskId: string
    createdAt: Date
    processRevision?: string
  }) => (
    <div
      data-testid="process-panel"
      data-created-at={createdAt.toISOString()}
      data-revision={processRevision}
    >
      {taskId}
    </div>
  ),
}))
jest.mock("../task-workspace-move", () => ({
  TaskWorkspaceMove: () => <div data-testid="workspace-move" />,
}))
jest.mock("../task-dependency-graph", () => ({
  TaskDependencyGraph: ({ onSelectTask }: { onSelectTask: (id: string) => void }) => (
    <button data-testid="dependency-graph" onClick={() => onSelectTask("up")} />
  ),
}))

import { ItemDetail, type ItemDetailProps } from "./item-detail"
import { buildOutcomeCells } from "@/lib/scheduler/outcome-strip"
import type { ScheduledTask } from "@/types/scheduler"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

function item(overrides: Partial<UnifiedScheduledItem> = {}): UnifiedScheduledItem {
  return {
    unifiedId: "app:t1",
    kind: "app",
    sourceId: "t1",
    name: "Nightly",
    status: "active",
    triggerSummary: { type: "cron", cron: "0 2 * * *" },
    origin: { tableName: "scheduledTasks", deepLinkHref: "/scheduler?taskId=t1" },
    capabilities: { runNow: true, pause: true, edit: true, delete: true },
    ...overrides,
  }
}

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t1",
    name: "Nightly",
    type: "chat",
    status: "active",
    trigger: { type: "cron", cronExpression: "0 2 * * *" },
    payload: { type: "chat", prompt: "x" },
    config: { timeout: 60_000, maxRetries: 0 },
    notification: { channels: ["toast"], onStart: false, onComplete: true, onError: true },
    tags: ["ops"],
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as ScheduledTask
}

function props(over: Partial<ItemDetailProps> = {}): ItemDetailProps {
  return {
    item: item(),
    task: task(),
    signals: [],
    runs: [],
    outcomeCells: buildOutcomeCells([], { now: Date.now() }),
    allTasks: [task()],
    actions: { onRunNow: jest.fn(), onPause: jest.fn(), onResume: jest.fn(), onDelete: jest.fn() },
    onOpenRun: jest.fn(),
    onSelectItem: jest.fn(),
    ...over,
  }
}

describe("ItemDetail", () => {
  it("allows the runs section to retry the selected task's unavailable history", () => {
    const onRetryRuns = jest.fn()
    render(<ItemDetail {...props({ runsError: "history", onRetryRuns })} />)
    const runs = within(screen.getByTestId("console-section-runs"))
    expect(runs.getByRole("alert")).toBeInTheDocument()
    fireEvent.click(runs.getByRole("button", { name: "Try again" }))
    expect(onRetryRuns).toHaveBeenCalledTimes(1)
  })

  it("asks for a selection when there is none", () => {
    render(<ItemDetail {...props({ item: null })} />)
    expect(screen.getByTestId("item-detail-empty")).toBeInTheDocument()
  })

  it("composes an app task: hero, schedule, outcomes, runs, notifications, tags, workspace, origin", () => {
    render(<ItemDetail {...props()} />)
    expect(screen.getByTestId("item-hero")).toBeInTheDocument()
    for (const id of [
      "schedule",
      "outcomes",
      "payload",
      "runs",
      "notifications",
      "tags",
      "workspace",
      "origin",
    ]) {
      expect(screen.getByTestId(`console-section-${id}`)).toBeInTheDocument()
    }
    expect(screen.queryByTestId("console-section-facts")).not.toBeInTheDocument()
    expect(screen.queryByTestId("console-section-processes")).not.toBeInTheDocument()
    expect(screen.queryByTestId("console-section-dependencies")).not.toBeInTheDocument()
  })

  it("adds processes for a spawning type and the dependency graph when chained", () => {
    const upstream = task({ id: "up", name: "Upstream" })
    const chained = task({
      type: "background-command",
      processRevision: "reviewed-owner",
      trigger: { type: "cron", cronExpression: "* * * * *", dependsOn: ["up"] },
    })
    const p = props({ task: chained, allTasks: [chained, upstream] })
    render(<ItemDetail {...p} />)
    expect(screen.getByTestId("process-panel")).toHaveTextContent("t1")
    expect(screen.getByTestId("process-panel")).toHaveAttribute("data-revision", "reviewed-owner")
    expect(screen.getByTestId("process-panel")).toHaveAttribute(
      "data-created-at",
      chained.createdAt.toISOString()
    )
    screen.getByTestId("dependency-graph").click()
    expect(p.onSelectItem).toHaveBeenCalledWith("app:up")
  })

  it("composes another kind with its facts and no app-only sections, and can drop the hero", () => {
    render(
      <ItemDetail
        {...props({
          item: item({ kind: "system", unifiedId: "system:s1", sourceId: "s1" }),
          task: undefined,
          hideHero: true,
        })}
      />
    )
    expect(screen.queryByTestId("item-hero")).not.toBeInTheDocument()
    expect(screen.getByTestId("kind-facts")).toHaveTextContent("system")
    expect(screen.queryByTestId("console-section-notifications")).not.toBeInTheDocument()
    expect(screen.getByTestId("runs-section-no-history")).toBeInTheDocument()
    expect(screen.queryByTestId("item-outcomes")).not.toBeInTheDocument()
    // No app-table row, so nothing to say about what it runs.
    expect(screen.queryByTestId("console-section-payload")).not.toBeInTheDocument()
    expect(screen.queryByTestId("item-stats")).not.toBeInTheDocument()
  })

  // A two-column card grid left half a row empty whenever a half-width card
  // had no partner; chapters each take the full width, in reading order.
  it("lays the sections out as one column of chapters, in reading order", () => {
    render(<ItemDetail {...props()} />)
    const chapters = screen.getByTestId("item-detail-chapters")
    const order = Array.from(
      chapters.querySelectorAll<HTMLElement>('[data-testid^="console-section-"]')
    ).map((el) => el.dataset.testid?.replace("console-section-", ""))
    expect(order).toEqual([
      "outcomes",
      "schedule",
      "payload",
      "runs",
      "notifications",
      "tags",
      "workspace",
      "origin",
    ])
    for (const id of order) {
      expect(screen.getByTestId(`console-section-${id}`)).toHaveAttribute("data-variant", "sheet")
    }
    // The three short settings share one row where the pane is wide.
    const settings = screen.getByTestId("item-detail-settings")
    for (const id of ["notifications", "tags", "workspace"]) {
      expect(settings).toContainElement(screen.getByTestId(`console-section-${id}`))
    }
  })

  it("does not repeat a plugin job's payload as a facts chapter", () => {
    const plugin = item({ kind: "plugin", unifiedId: "plugin:t1" })
    const { unmount } = render(<ItemDetail {...props({ item: plugin })} />)
    expect(screen.getByTestId("console-section-payload")).toBeInTheDocument()
    expect(screen.queryByTestId("console-section-facts")).not.toBeInTheDocument()
    unmount()
    // Without its task row, the facts chapter is what says the job is gone.
    render(<ItemDetail {...props({ item: plugin, task: undefined })} />)
    expect(screen.getByTestId("kind-facts")).toHaveTextContent("plugin")
  })

  it("leads the outcomes with the task's own numbers", () => {
    const now = Date.now()
    const runs = [
      {
        unifiedId: "app:e2",
        kind: "app" as const,
        itemUnifiedId: "app:t1",
        itemName: "Nightly",
        status: "failed" as const,
        startedAt: now - 60_000,
        durationMs: 3_000,
        origin: { tableName: "taskExecutions", nativeId: "e2" },
      },
      {
        unifiedId: "app:e1",
        kind: "app" as const,
        itemUnifiedId: "app:t1",
        itemName: "Nightly",
        status: "succeeded" as const,
        startedAt: now - 3_600_000,
        durationMs: 1_000,
        origin: { tableName: "taskExecutions", nativeId: "e1" },
      },
    ]
    render(<ItemDetail {...props({ runs, task: task({ successCount: 9, failureCount: 1 }) })} />)
    // Lifetime counters from the row, not the two runs on screen.
    expect(screen.getByTestId("item-stat-successRate")).toHaveTextContent("90%")
    expect(screen.getByTestId("item-stat-runs")).toHaveTextContent("10")
    expect(screen.getByTestId("item-stat-runs")).toHaveTextContent("Runs, all time")
    // Duration and the last outcome only the runs record.
    expect(screen.getByTestId("item-stat-averageDuration")).toHaveTextContent("2.0s")
    expect(screen.getByTestId("item-stat-lastRun")).toHaveTextContent("Failed")
  })
})

describe("ItemDetail · hands the page's action state to the masthead", () => {
  it("shows the in-flight action and the way back", () => {
    const onBack = jest.fn()
    render(<ItemDetail {...props({ pendingAction: "starting", onBack })} />)
    expect(screen.getByTestId("item-action-run")).toHaveAttribute("aria-busy", "true")
    screen.getByTestId("item-hero-back").click()
    expect(onBack).toHaveBeenCalled()
  })

  it("has no back control when the shell brings its own", () => {
    render(<ItemDetail {...props()} />)
    expect(screen.queryByTestId("item-hero-back")).not.toBeInTheDocument()
  })
})
