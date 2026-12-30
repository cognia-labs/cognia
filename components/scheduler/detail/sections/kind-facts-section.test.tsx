import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const liveQueryResults: Record<string, unknown> = {}
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (fn: () => unknown) => {
    const key = fn.toString()
    for (const [needle, value] of Object.entries(liveQueryResults)) {
      if (key.includes(needle)) return value
    }
    return undefined
  },
}))
jest.mock("@/lib/db/schema", () => ({ getDb: () => ({}) }))
const getSettings = jest.fn()
jest.mock("@/lib/db/settings", () => ({ getSettings: () => getSettings() }))
jest.mock("../../backup-schedule-dialog", () => ({
  BackupScheduleDialog: ({ onScheduled }: { onScheduled?: () => void }) => (
    <button data-testid="backup-dialog" onClick={() => onScheduled?.()} />
  ),
}))
const findSession = jest.fn()
jest.mock("@/lib/connectors/session-bindings", () => ({
  findOriginSession: (...args: unknown[]) => findSession(...args),
}))
const setActiveSession = jest.fn()
const setSelectedGuild = jest.fn()
jest.mock("@/stores/chat", () => ({ useChatStore: { getState: () => ({ setActiveSession }) } }))
jest.mock("@/stores/ui", () => ({ useUIStore: { getState: () => ({ setSelectedGuild }) } }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))

import { toast } from "sonner"
import { KindFactsSection, kindHasFacts } from "./kind-facts-section"
import type { ScheduledTask } from "@/types/scheduler"
import type { SystemTask } from "@cognia/plugin-contract/types/scheduler/system-scheduler"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

function item(kind: UnifiedScheduledItem["kind"], sourceId = "x"): UnifiedScheduledItem {
  return {
    unifiedId: `${kind}:${sourceId}`,
    kind,
    sourceId,
    name: sourceId,
    status: "active",
    triggerSummary: { type: "cron" },
    origin: { deepLinkHref: "/scheduler" },
    capabilities: { runNow: true, pause: true, edit: true, delete: true },
  }
}

beforeEach(() => {
  for (const key of Object.keys(liveQueryResults)) delete liveQueryResults[key]
  getSettings.mockReset()
  findSession.mockReset()
})

describe("KindFactsSection", () => {
  it("has facts for every kind but app", () => {
    expect(kindHasFacts(item("app"))).toBe(false)
    expect(kindHasFacts(item("workflow"))).toBe(true)
    const { container } = render(<KindFactsSection item={item("app")} />)
    expect(container).toBeEmptyDOMElement()
  })

  it("shows a published schedule with its workflow, cron, state, registration health (F02), and missed-run summary (F03)", () => {
    liveQueryResults["listWorkflowSchedules"] = {
      workflowId: "w1",
      workflowName: "Deploy",
      triggerId: "t",
      cron: "0 9 * * *",
      timezone: "UTC",
      missedRunPolicy: "latest",
      catchupWindowMs: 900_000,
      published: true,
      paused: true,
      lastMissed: {
        at: Date.UTC(2026, 5, 1, 11, 30, 0),
        policy: "latest",
        missedCount: 3,
        replayedSlots: [Date.UTC(2026, 5, 1, 11, 0, 0)],
        expiredSlots: [Date.UTC(2026, 5, 1, 9, 0, 0)],
        skippedSlots: [Date.UTC(2026, 5, 1, 10, 0, 0)],
        reason: "missed-run-coalesced",
      },
    }
    render(
      <KindFactsSection
        item={{
          ...item("workflow", "w1:t"),
          status: "unknown",
          registration: {
            configuredStatus: "paused",
            state: "failed",
            error: "daemon unavailable",
            recordedAt: 42,
          },
        }}
      />
    )
    expect(screen.getByText("Deploy")).toBeInTheDocument()
    expect(screen.getByText("0 9 * * *")).toBeInTheDocument()
    expect(screen.getByText("Paused")).toBeInTheDocument()
    expect(screen.getByText("Failed: daemon unavailable")).toBeInTheDocument()
    expect(screen.getByText("Run latest only")).toBeInTheDocument()
    expect(screen.getByText(/3 missed \(1 replayed, 2 skipped\)/)).toBeInTheDocument()
  })

  it("says who runs the schedule and that a capped missed count is a minimum (T09, T12)", () => {
    liveQueryResults["listWorkflowSchedules"] = {
      workflowId: "w1",
      triggerId: "t",
      cron: "* * * * *",
      missedRunPolicy: "skip",
      published: true,
      paused: false,
      lastMissed: {
        at: 1,
        policy: "skip",
        missedCount: 1000,
        missedCountIsLowerBound: true,
        replayedSlots: [],
        expiredSlots: [],
        skippedSlots: [1],
      },
    }
    const shown = (state: "paired-host" | "unhosted") => ({
      ...item("workflow", "w1:t"),
      registration: { configuredStatus: "active" as const, state },
    })
    const { rerender } = render(<KindFactsSection item={shown("paired-host")} />)
    expect(screen.getByText("The paired Host runs it")).toBeInTheDocument()
    expect(screen.getByText(/1000\+ missed \(0 replayed, 1000\+ skipped\)/)).toBeInTheDocument()
    rerender(<KindFactsSection item={shown("unhosted")} />)
    expect(screen.getByText(/no Host here can run it/)).toBeInTheDocument()
  })

  it("says a draft-only schedule waits for a publish", () => {
    liveQueryResults["listWorkflowSchedules"] = {
      workflowId: "w1",
      triggerId: "t",
      cron: "0 9 * * *",
      missedRunPolicy: "skip",
      published: false,
      paused: false,
    }
    render(<KindFactsSection item={item("workflow", "w1:t")} />)
    expect(screen.getByText("Draft only. Publish the workflow to start it")).toBeInTheDocument()
  })

  it("says when the workflow trigger is gone", () => {
    liveQueryResults["listWorkflowSchedules"] = null
    render(<KindFactsSection item={item("workflow", "w1:t")} />)
    expect(screen.getByText("Workflow trigger not found.")).toBeInTheDocument()
  })

  it("reads the backup schedule and re-reads after the dialog saves", async () => {
    getSettings
      .mockResolvedValueOnce({
        backupAutoSchedule: { enabled: true, intervalDays: 3, dirPath: "/b", retainCount: 5 },
      })
      .mockResolvedValueOnce({
        backupAutoSchedule: { enabled: false, intervalDays: 7, dirPath: "/c", retainCount: 2 },
      })
    const onBackupScheduled = jest.fn()
    render(<KindFactsSection item={item("backup")} onBackupScheduled={onBackupScheduled} />)
    await waitFor(() => expect(screen.getByText("/b")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("backup-dialog"))
    expect(onBackupScheduled).toHaveBeenCalled()
    await waitFor(() => expect(screen.getByText("/c")).toBeInTheDocument())
  })

  it("shows a plugin job's handler and args from its task row", () => {
    const task = {
      payload: { pluginId: "p1", handler: "sync", args: { a: 1 } },
    } as unknown as ScheduledTask
    render(<KindFactsSection item={item("plugin")} task={task} />)
    expect(screen.getByText("p1")).toBeInTheDocument()
    expect(screen.getByTestId("plugin-args-block")).toHaveTextContent('"a": 1')
    const { container } = render(<KindFactsSection item={item("plugin")} />)
    expect(container).toHaveTextContent("Plugin job not found")
  })

  it("opens a digest's source conversation, and says when it is gone", async () => {
    const task = {
      payload: {
        adapterId: "lark",
        conversationKey: "chat:1",
        sessionId: "s9",
        projectId: null,
        characterId: "c1",
        prompt: "Summarise",
      },
    } as unknown as ScheduledTask
    findSession.mockResolvedValueOnce({ id: "s9" }).mockResolvedValueOnce(null)
    render(<KindFactsSection item={item("connector", "d1")} task={task} />)
    expect(screen.getByTestId("digest-prompt-block")).toHaveTextContent("Summarise")
    fireEvent.click(screen.getByTestId("digest-open-conversation"))
    await waitFor(() => expect(setActiveSession).toHaveBeenCalledWith("s9"))
    // The chat it runs in, whatever the group has moved on to since.
    expect(findSession).toHaveBeenCalledWith("chat:1", { sessionId: "s9", projectId: null })
    expect(setSelectedGuild).toHaveBeenCalledWith({ kind: "dm" })
    fireEvent.click(screen.getByTestId("digest-open-conversation"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
  })

  it("reads the outbound queue depth and breaker for the queue rollup", () => {
    liveQueryResults["outboundQueue.count"] = 4
    liveQueryResults["connectorAudit"] = { lastOpen: 1_700_000_000_000, lastClose: undefined }
    render(<KindFactsSection item={item("connector", "outbound:queue")} />)
    expect(screen.getByText("4")).toBeInTheDocument()
    expect(screen.getByText("-")).toBeInTheDocument()
  })

  it("renders the OS record's platform facts", () => {
    const systemTask = {
      status: "enabled",
      trigger: { type: "cron", expression: "0 * * * *" },
      action: { type: "run_command", command: "/usr/bin/true" },
      run_level: "administrator",
      metadata_state: "full",
    } as unknown as SystemTask
    render(<KindFactsSection item={item("system")} systemTask={systemTask} />)
    expect(screen.getByText("cron: 0 * * * *")).toBeInTheDocument()
    expect(screen.getByText("/usr/bin/true")).toBeInTheDocument()
    expect(screen.getByText("Administrator")).toBeInTheDocument()
    const { container } = render(<KindFactsSection item={item("system")} />)
    expect(container).toHaveTextContent("not found")
  })
})

it("keeps app missed slots visible after a later success including the lower bound and period", () => {
  const startAt = Date.UTC(2030, 1, 2, 7)
  const endAt = startAt + 3600000
  const row = {
    ...item("app"),
    lastRunAt: endAt + 20000,
    missedSummary: {
      at: endAt + 30,
      policy: "latest" as const,
      missedCount: 87,
      missedCountIsLowerBound: true,
      replayedCount: 1,
      skippedCount: 6,
      expiredCount: 80,
      startAt,
      endAt,
    },
  }
  expect(kindHasFacts(row)).toBe(true)
  render(<KindFactsSection item={row} />)
  expect(screen.getByText("At least 87 due, 1 replayed, 6 skipped, 80 expired")).toBeVisible()
  expect(
    screen.getByText(new Date(startAt).toLocaleString() + " – " + new Date(endAt).toLocaleString())
  ).toBeVisible()
})
