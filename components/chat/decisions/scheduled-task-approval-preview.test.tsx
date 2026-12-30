/** @jest-environment jsdom */

import { act, render, screen } from "@testing-library/react"
import { calculateNextRunTime } from "@/lib/scheduler/lifecycle-plan"
import { applyTaskEdit } from "@/lib/scheduler/task-edit"
import { makeScheduledTask } from "@/lib/storybook/fixtures/scheduler"

const liveTask = jest.fn()
jest.mock("@/hooks/scheduler/use-live-scheduled-task", () => ({
  useLiveScheduledTask: (id: string | null | undefined) => liveTask(id),
}))
// The code block is a Shiki renderer; its contents are not what is under test.
// The app's highlight themes reach it as an input (ADR-0250 §14).
jest.mock("@/lib/shiki/chat-code-themes", () => ({
  CHAT_CODE_BLOCK_THEMES: ["app-light", "app-dark"],
}))
const mockCodeBlock = jest.fn(({ code, themes }: { code: string; themes: readonly string[] }) => (
  <pre data-testid="code-block" data-themes={themes.join(" ")}>
    {code}
  </pre>
))
jest.mock("@/components/ai-elements/code-block", () => ({
  CodeBlock: (props: Parameters<typeof mockCodeBlock>[0]) => mockCodeBlock(props),
}))

import {
  isScheduleApprovalTool,
  ScheduledTaskApprovalPreview,
} from "./scheduled-task-approval-preview"

function existing(overrides: Record<string, unknown> = {}) {
  return {
    id: "t1",
    name: "Morning digest",
    type: "chat",
    status: "active",
    trigger: { type: "cron", cronExpression: "0 9 * * *" },
    ...overrides,
  }
}

beforeEach(() => {
  liveTask.mockReset()
  liveTask.mockReturnValue(undefined)
})

describe("isScheduleApprovalTool", () => {
  it("is true for the schedule writes and false for reads and other tools", () => {
    expect(isScheduleApprovalTool("scheduler_create_task")).toBe(true)
    expect(isScheduleApprovalTool("scheduler_delete_task")).toBe(true)
    expect(isScheduleApprovalTool("scheduler_list_tasks")).toBe(false)
    expect(isScheduleApprovalTool("scheduler_inspect_task")).toBe(false)
    expect(isScheduleApprovalTool("Bash")).toBe(false)
  })
})

describe("ScheduledTaskApprovalPreview", () => {
  it("T130 updates a newly elapsed deadline without re-rendering the raw argument highlighter", () => {
    jest.useFakeTimers()
    try {
      liveTask.mockReturnValue(existing({ endAt: new Date(Date.now() + 500) }))
      render(
        <ScheduledTaskApprovalPreview toolName="scheduler_run_task_now" input={{ taskId: "t1" }} />
      )
      expect(screen.queryByText(/The deadline was/)).not.toBeInTheDocument()
      mockCodeBlock.mockClear()
      act(() => jest.advanceTimersByTime(1000))
      expect(screen.getByText(/The deadline was/)).toBeInTheDocument()
      expect(mockCodeBlock).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it("T130 shows the actual target and limits for an expired manual run", () => {
    liveTask.mockReturnValue(
      existing({
        trigger: { type: "once", runAt: new Date(1) },
        runCount: 1,
        config: { maxRuns: 1 },
        endAt: new Date(2),
      })
    )
    render(
      <ScheduledTaskApprovalPreview toolName="scheduler_run_task_now" input={{ taskId: "t1" }} />
    )
    const review = screen.getByText(/automatic run limit has been reached/)
    expect(review).toHaveTextContent("Task t1.")
    expect(review).toHaveTextContent("The deadline was")
    expect(review).toHaveTextContent("This one-time schedule has ended.")
    expect(review).toHaveTextContent("counts toward the total, even if it fails")
    expect(review).toHaveTextContent("does not restart the automatic schedule")
    expect(screen.queryByText(/normal schedule is unchanged/)).not.toBeInTheDocument()
  })

  it("T130 explains that the last manual run can exhaust an active schedule", () => {
    liveTask.mockReturnValue(existing({ runCount: 1, config: { maxRuns: 2 } }))
    render(
      <ScheduledTaskApprovalPreview toolName="scheduler_run_task_now" input={{ taskId: "t1" }} />
    )
    expect(screen.getByText(/last allowed run/)).toHaveTextContent("even if it fails")
    expect(screen.queryByText(/automatic run limit has been reached/)).not.toBeInTheDocument()
  })

  it("T066 matches a saved schedule replacement that drops today's exclusion", () => {
    const now = new Date("2030-04-20T08:00:00Z")
    jest.useFakeTimers({ now })
    try {
      const trigger = { type: "cron" as const, cronExpression: "0 9 * * *", timezone: "UTC" }
      const task = makeScheduledTask({
        trigger: { ...trigger, excludedDates: ["2030-04-20"] },
        nextRunAt: new Date("2030-04-21T09:00:00Z"),
      })
      liveTask.mockReturnValue(task)
      render(
        <ScheduledTaskApprovalPreview
          toolName="scheduler_update_task"
          input={{ taskId: task.id, trigger }}
        />
      )
      const edits = applyTaskEdit(task, { trigger }, true)
      const saved = calculateNextRunTime({ ...task, ...edits }, { fromDate: now })
      expect(saved?.toISOString()).toBe("2030-04-20T09:00:00.000Z")
      expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Apr 20")
    } finally {
      jest.useRealTimers()
    }
  })

  it("T066 carries the task's remaining budget into the proposed replacement", () => {
    liveTask.mockReturnValue(existing({ runCount: 2, config: { maxRuns: 3 } }))
    render(
      <ScheduledTaskApprovalPreview
        toolName="scheduler_update_task"
        input={{ taskId: "t1", trigger: { type: "interval", intervalMs: 60_000 } }}
      />
    )
    expect(screen.getAllByRole("listitem")).toHaveLength(1)
  })

  it.each(["deadline", "budget"])("T066 limits the proposed runs using the %s", (limit) => {
    render(
      <ScheduledTaskApprovalPreview
        toolName="scheduler_create_task"
        input={{
          name: "One report",
          type: "chat",
          trigger: { type: "interval", intervalMs: 60_000 },
          ...(limit === "deadline"
            ? { endAt: new Date(Date.now() + 85_000).toISOString() }
            : { config: { maxRuns: 1 } }),
        }}
      />
    )
    expect(screen.getAllByRole("listitem")).toHaveLength(1)
  })

  it("says what a create will add: name, what runs, when, and the next runs", () => {
    render(
      <ScheduledTaskApprovalPreview
        toolName="scheduler_create_task"
        input={{
          name: "Summarise my PRs",
          type: "chat",
          trigger: { type: "cron", cronExpression: "0 9 * * 1-5", timezone: "UTC" },
          payload: { prompt: "Summarise the PRs waiting on me" },
          paused: false,
        }}
      />
    )
    expect(screen.getByText("Add to your schedule")).toBeInTheDocument()
    expect(screen.getByTestId("schedule-approval-name")).toHaveTextContent("Summarise my PRs")
    expect(screen.getByText("Conversation")).toBeInTheDocument()
    expect(screen.getByText("Summarise the PRs waiting on me")).toBeInTheDocument()
    expect(screen.getByText(/0 9 \* \* 1-5 · UTC/)).toBeInTheDocument()
    expect(screen.getByTestId("trigger-preview")).toHaveAttribute("data-state", "dates")
    // The task does not exist yet, so nothing is looked up.
    expect(liveTask).toHaveBeenCalledWith(null)
  })

  it("names the task a delete removes instead of showing its id", () => {
    liveTask.mockReturnValue(existing())
    render(
      <ScheduledTaskApprovalPreview toolName="scheduler_delete_task" input={{ taskId: "t1" }} />
    )
    expect(liveTask).toHaveBeenCalledWith("t1")
    expect(screen.getByTestId("schedule-approval-task")).toHaveTextContent("Morning digest")
    expect(screen.getByTestId("schedule-approval-preview")).toHaveAttribute("data-verb", "delete")
    expect(screen.getByText(/cannot be undone/)).toBeInTheDocument()
  })

  it("says so when the id points at no task on this device", () => {
    liveTask.mockReturnValue(null)
    render(
      <ScheduledTaskApprovalPreview toolName="scheduler_run_task_now" input={{ taskId: "ghost" }} />
    )
    expect(screen.getByTestId("schedule-approval-missing")).toHaveTextContent("ghost")
  })

  it("shows the status a set_status will move the task to", () => {
    liveTask.mockReturnValue(existing())
    render(
      <ScheduledTaskApprovalPreview
        toolName="scheduler_set_task_status"
        input={{ taskId: "t1", status: "paused" }}
      />
    )
    expect(screen.getByText("New status")).toBeInTheDocument()
    expect(screen.getAllByText("Paused").length).toBeGreaterThan(0)
  })

  it("keeps the raw arguments one click away", () => {
    liveTask.mockReturnValue(existing())
    render(
      <ScheduledTaskApprovalPreview toolName="scheduler_run_task_now" input={{ taskId: "t1" }} />
    )
    expect(screen.getByTestId("schedule-approval-raw")).not.toHaveAttribute("open")
    expect(screen.getByTestId("code-block")).toHaveTextContent('"taskId": "t1"')
    expect(screen.getByTestId("code-block")).toHaveAttribute("data-themes", "app-light app-dark")
  })
})
