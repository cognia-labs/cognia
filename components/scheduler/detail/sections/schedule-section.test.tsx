import { render, screen } from "@testing-library/react"

import { ScheduleSection } from "./schedule-section"
import type { ScheduledTask } from "@/types/scheduler"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

function item(overrides: Partial<UnifiedScheduledItem> = {}): UnifiedScheduledItem {
  return {
    unifiedId: "app:t1",
    kind: "app",
    sourceId: "t1",
    name: "Nightly",
    status: "active",
    triggerSummary: { type: "cron", cron: "0 2 * * *", timezone: "Asia/Shanghai" },
    nextRunAt: Date.UTC(2026, 8, 14, 2),
    origin: { deepLinkHref: "/scheduler" },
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
    trigger: { type: "cron", cronExpression: "0 2 * * *", jitterMs: 30_000 },
    payload: { type: "chat", prompt: "x" },
    config: {
      timeout: 120_000,
      maxRetries: 2,
      maxRuns: 10,
      pauseAfterConsecutiveFailures: 3,
      catchupWindowMs: 600_000,
    },
    notification: { channels: [], onStart: false, onComplete: false, onError: false },
    runCount: 4,
    successCount: 4,
    failureCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as ScheduledTask
}

describe("ScheduleSection", () => {
  it("shows the trigger facts every kind has", () => {
    render(<ScheduleSection item={item({ kind: "workflow" })} />)
    expect(screen.getByText("Schedule (Cron)")).toBeInTheDocument()
    expect(screen.getByText("0 2 * * *")).toBeInTheDocument()
    expect(screen.getByText("Asia/Shanghai")).toBeInTheDocument()
    expect(screen.getByText("Never")).toBeInTheDocument()
    expect(screen.queryByText("Max Retries")).not.toBeInTheDocument()
  })

  it("adds the execution config and limits for an app task", () => {
    render(<ScheduleSection item={item()} task={task()} />)
    expect(screen.getByText("Max Retries")).toBeInTheDocument()
    expect(screen.getByText("2")).toBeInTheDocument()
    expect(screen.getByText("4/10")).toBeInTheDocument()
    expect(screen.getByText("3")).toBeInTheDocument()
    // Formatted with its own unit, so a day-long window reads "1d", not "1440 min".
    expect(screen.getByText("10m")).toBeInTheDocument()
    expect(screen.getByText("30s")).toBeInTheDocument()
    expect(screen.getByText("Overlap policy")).toBeInTheDocument()
  })

  it("says what must hold before a run, and that it could not be read lately", () => {
    const config = {
      timeout: 1,
      maxRetries: 0,
      retryDelay: 0,
      runMissedOnStartup: false,
      conditions: [
        { kind: "new-commits" as const },
        { kind: "matching-issues" as const, viewId: "assigned" },
      ],
    }
    const { rerender } = render(<ScheduleSection item={item()} task={task({ config })} />)
    expect(screen.getByText("Run only when")).toBeInTheDocument()
    expect(
      screen.getByText("The workspace has new commits; An open issue is in “Assigned”")
    ).toBeInTheDocument()
    rerender(
      <ScheduleSection item={item()} task={task({ config, conditionState: { undecided: 2 } })} />
    )
    expect(screen.getByText(/Could not be read at the last 2 starts/)).toBeInTheDocument()
    rerender(<ScheduleSection item={item()} task={task()} />)
    expect(screen.queryByText("Run only when")).not.toBeInTheDocument()
  })

  it("formats a day-long catch-up window in days", () => {
    render(
      <ScheduleSection
        item={item()}
        task={task({
          config: {
            timeout: 60_000,
            maxRetries: 0,
            retryDelay: 0,
            runMissedOnStartup: false,
            catchupWindowMs: 86_400_000,
          },
        })}
      />
    )
    expect(screen.getByText("1d")).toBeInTheDocument()
  })

  it("shows one-off override, excluded dates, notify-only-on-change, stop condition, and last monitored result", () => {
    render(
      <ScheduleSection
        item={item()}
        task={task({
          trigger: {
            type: "cron",
            cronExpression: "0 9 * * *",
            excludedDates: ["2026-10-01", "2026-10-02"],
            nextRunOverride: {
              runAt: new Date("2026-09-15T14:00:00Z"),
              replacesSlot: new Date("2026-09-15T09:00:00Z"),
            },
          },
          notification: {
            channels: ["toast"],
            onStart: false,
            onComplete: true,
            onError: true,
            notifyOnlyOnChange: true,
          },
          config: {
            timeout: 60_000,
            maxRetries: 0,
            retryDelay: 0,
            runMissedOnStartup: false,
            stopCondition: { mode: "output-matches", pattern: "READY", matchCount: 2 },
          },
          monitorState: {
            lastOutputPreview: "Build pending",
            stopConditionMatches: 1,
          },
        })}
      />
    )
    expect(screen.getByText("Next-run override")).toBeInTheDocument()
    expect(screen.getByText("2026-10-01, 2026-10-02")).toBeInTheDocument()
    expect(screen.getByText("Notify only when result changes")).toBeInTheDocument()
    expect(screen.getByText(/When output matches pattern \(READY\) · 1\/2/)).toBeInTheDocument()
    expect(screen.getByText("Build pending")).toBeInTheDocument()
  })
})
