import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { ScheduledTask } from "@/types/scheduler"
import { RescheduleNextDialog } from "./reschedule-next-dialog"

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "task-1",
    name: "Daily brief",
    type: "chat",
    status: "active",
    trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "UTC" },
    config: {
      timeout: 60_000,
      maxRetries: 0,
      retryDelay: 1_000,
      runMissedOnStartup: false,
    },
    notification: { onStart: false, onComplete: true, onError: true, channels: ["toast"] },
    nextRunAt: new Date("2030-06-05T09:00:00.000Z"),
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as ScheduledTask
}

describe("RescheduleNextDialog", () => {
  it("submits a chosen future timestamp and closes the dialog on success", async () => {
    const user = userEvent.setup()
    const onOpenChange = jest.fn()
    const task = makeTask()
    const onReschedule = jest.fn(async (runAt: Date) => ({ ...task, nextRunAt: runAt }))

    render(
      <RescheduleNextDialog
        open
        onOpenChange={onOpenChange}
        task={task}
        onReschedule={onReschedule}
      />
    )

    fireEvent.change(screen.getByTestId("reschedule-next-date"), {
      target: { value: "2030-06-06" },
    })
    fireEvent.change(screen.getByTestId("reschedule-next-time"), {
      target: { value: "14:30" },
    })

    await user.click(screen.getByTestId("reschedule-next-confirm"))

    await waitFor(() => expect(onReschedule).toHaveBeenCalledTimes(1))
    const chosen = onReschedule.mock.calls[0][0]
    expect(chosen).toBeInstanceOf(Date)
    expect(chosen.getFullYear()).toBe(2030)
    expect(chosen.getMonth()).toBe(5)
    expect(chosen.getDate()).toBe(6)
    expect(chosen.getHours()).toBe(14)
    expect(chosen.getMinutes()).toBe(30)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("blocks past dates and refuses submission", () => {
    const onReschedule = jest.fn(async () => null)

    render(
      <RescheduleNextDialog
        open
        onOpenChange={jest.fn()}
        task={makeTask()}
        onReschedule={onReschedule}
      />
    )

    fireEvent.change(screen.getByTestId("reschedule-next-date"), {
      target: { value: "2020-01-01" },
    })
    fireEvent.change(screen.getByTestId("reschedule-next-time"), {
      target: { value: "09:00" },
    })

    expect(screen.getByTestId("reschedule-validation-error")).toBeInTheDocument()
    expect(screen.getByTestId("reschedule-next-confirm")).toBeDisabled()
    expect(onReschedule).not.toHaveBeenCalled()
  })

  it("keeps the dialog open and shows an error when onReschedule returns null", async () => {
    const user = userEvent.setup()
    const onOpenChange = jest.fn()
    const onReschedule = jest.fn(async () => null)

    render(
      <RescheduleNextDialog
        open
        onOpenChange={onOpenChange}
        task={makeTask()}
        onReschedule={onReschedule}
      />
    )

    fireEvent.change(screen.getByTestId("reschedule-next-date"), {
      target: { value: "2030-06-07" },
    })
    fireEvent.change(screen.getByTestId("reschedule-next-time"), {
      target: { value: "11:00" },
    })
    await user.click(screen.getByTestId("reschedule-next-confirm"))

    expect(await screen.findByTestId("reschedule-submit-error")).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalledWith(false)
  })
})
