/**
 * @jest-environment jsdom
 */

import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: (scope: string) => (key: string, values?: Record<string, unknown>) => {
    if (scope === "diagnostics.code") return scope + "." + key
    return key === "backfill.error" ? key + " " + values?.message : key
  },
}))

import { BackfillDialog } from "./backfill-dialog"
import { SchedulerApprovalCancelledError, SchedulerError } from "@/lib/scheduler/errors"
import {
  emptyBackfillSummary,
  type BackfillSummary,
  type BackfillSlot,
} from "@/lib/scheduler/backfill"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"

function makeExecution(id: string, status: TaskExecution["status"]): TaskExecution {
  return {
    id,
    taskId: "bf-1",
    taskName: "Backfill Task",
    taskType: "custom",
    status,
    retryAttempt: 0,
    scheduledFor: new Date("2026-02-01T01:00:00"),
    startedAt: new Date("2026-02-01T01:00:00"),
    logs: [],
  }
}

function makeSummary(overrides: Partial<BackfillSummary> = {}): BackfillSummary {
  return { ...emptyBackfillSummary(), ...overrides }
}

function buildTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "bf-1",
    name: "Backfill Task",
    type: "custom",
    trigger: { type: "interval", intervalMs: 3_600_000 },
    config: { timeout: 1000, maxRetries: 0, retryDelay: 100, runMissedOnStartup: false },
    notification: { onStart: false, onComplete: false, onError: false },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date("2026-01-01T00:00:00"),
    updatedAt: new Date("2026-01-01T00:00:00"),
    ...overrides,
  }
}

describe("BackfillDialog", () => {
  const onOpenChange = jest.fn()
  const preview = jest.fn(async (): Promise<BackfillSlot[]> =>
    Array.from({ length: 24 }, (_, hour) => ({
      status: "missing",
      scheduledFor: new Date(2026, 1, 1, hour),
    }))
  )

  beforeEach(() => jest.clearAllMocks())

  describe.each(["preview", "submit"])("localized %s failures", (phase) => {
    it.each([
      [
        "future slot",
        SchedulerError.invalidTrigger("backfill_future_slots"),
        "backfill.endMustBePast",
      ],
      [
        "legacy future slot",
        new Error("Backfill cannot run future slots"),
        "backfill.endMustBePast",
      ],
      [
        "unsupported trigger",
        SchedulerError.invalidTrigger("backfill_unsupported_trigger"),
        "backfill.unsupportedTrigger",
      ],
      [
        "legacy trigger",
        "Backfill supports cron and interval triggers only",
        "backfill.unsupportedTrigger",
      ],
      [
        "changed task",
        { code: "operation_failed", message: "SchedulerError: backfill_task_changed" },
        "backfill.taskChanged",
      ],
      ["deleted task without detail", { code: "TASK_NOT_FOUND" }, "backfill.taskChanged"],
      [
        "changed account",
        Object.assign(new Error("original database inactive"), {
          name: "SchedulerDatabaseMovedError",
        }),
        "itemActions.accountChanged",
      ],
      [
        "changed device",
        { code: "approval_target_changed", message: "original device disconnected" },
        "backfill.taskChanged",
      ],
      [
        "deprecated task",
        SchedulerError.deprecatedTaskType("old-task"),
        "hostSupport.reason.deprecated-type",
      ],
      [
        "unsupported host",
        Object.assign(new Error("old paired host"), { code: "unsupported-on-remote" }),
        "hostSupport.unsupportedOperation",
      ],
      [
        "unsupported command",
        { code: "unknown_command", message: "missing command on device" },
        "hostSupport.unsupportedOperation",
      ],
      [
        "permission",
        { code: "interactive_approval_required", message: "device rejected" },
        "diagnostics.code.permissionDenied.label",
      ],
      [
        "timeout",
        { code: "timeout", message: "remote request expired" },
        "diagnostics.code.timeout.label",
      ],
      ["unknown failure", new Error("private host diagnostics"), "notify.unknownError"],
      ["missing failure detail", null, "notify.unknownError"],
    ] as const)("shows %s without displaying server text", async (_kind, error, expected) => {
      if (phase === "preview") preview.mockRejectedValueOnce(error)
      const submit = jest.fn().mockRejectedValueOnce(error)
      render(
        <BackfillDialog
          open
          task={buildTask()}
          onOpenChange={onOpenChange}
          previewBackfill={preview}
          onBackfill={submit}
        />
      )
      for (const label of ["backfill.start", "backfill.end"]) {
        fireEvent.change(screen.getByLabelText(label), { target: { value: "2026-02-01" } })
      }
      const confirm = screen.getByRole("button", { name: "backfill.confirm" })
      if (phase === "submit") {
        await waitFor(() => expect(confirm).toBeEnabled())
        fireEvent.click(confirm)
      }
      expect(await screen.findByRole("alert")).toHaveTextContent(`backfill.error ${expected}`)
      expect(submit).toHaveBeenCalledTimes(phase === "preview" ? 0 : 1)
      if (phase === "preview") expect(confirm).toBeDisabled()
      if (error) {
        const raw =
          typeof error === "string" ? error : "message" in error ? error.message : error.code
        expect(screen.getByRole("dialog")).not.toHaveTextContent(raw)
      }
    })
  })

  it.each(["preview", "submit"])("localizes a deleted task during %s", async (phase) => {
    const error = Object.assign(new Error("Task not found: bf-1"), { code: "TASK_NOT_FOUND" })
    if (phase === "preview") preview.mockRejectedValueOnce(error)
    render(
      <BackfillDialog
        open
        task={buildTask()}
        onOpenChange={onOpenChange}
        previewBackfill={preview}
        onBackfill={jest.fn().mockRejectedValueOnce(error)}
      />
    )
    fireEvent.change(screen.getByTestId("backfill-start-date"), { target: { value: "2026-02-01" } })
    fireEvent.change(screen.getByTestId("backfill-end-date"), { target: { value: "2026-02-01" } })
    if (phase === "submit") {
      await waitFor(() => expect(screen.getByTestId("backfill-confirm")).toBeEnabled())
      fireEvent.click(screen.getByTestId("backfill-confirm"))
    }
    expect(await screen.findByText(/backfill.taskChanged/)).toBeVisible()
    expect(screen.queryByText(/Task not found/)).not.toBeInTheDocument()
  })

  it.each(["completed", "running", "empty"] as const)(
    "distinguishes %s slots from an empty range",
    async (status) => {
      preview.mockResolvedValueOnce(
        status === "empty" ? [] : [{ status, scheduledFor: new Date() }]
      )
      render(
        <BackfillDialog
          open
          task={buildTask()}
          onOpenChange={onOpenChange}
          previewBackfill={preview}
          onBackfill={jest.fn()}
        />
      )
      fireEvent.change(screen.getByTestId("backfill-start-date"), {
        target: { value: "2026-02-01" },
      })
      fireEvent.change(screen.getByTestId("backfill-end-date"), { target: { value: "2026-02-01" } })
      expect(await screen.findByTestId("backfill-preview")).toHaveTextContent(
        status === "empty" ? "backfill.slotCount" : "backfill.noneEligible"
      )
      expect(screen.getByTestId("backfill-confirm")).toBeDisabled()
    }
  )

  it("previews the slot count for a valid past range", async () => {
    render(
      <BackfillDialog
        previewBackfill={preview}
        open
        onOpenChange={onOpenChange}
        task={buildTask()}
        onBackfill={jest.fn(async () => makeSummary())}
      />
    )

    fireEvent.change(screen.getByTestId("backfill-start-date"), {
      target: { value: "2026-02-01" },
    })
    fireEvent.change(screen.getByTestId("backfill-end-date"), {
      target: { value: "2026-02-01" },
    })

    // Hourly interval over one day → preview text rendered (mock t returns key).
    expect(await screen.findByTestId("backfill-preview")).toHaveTextContent("backfill.slotCount")
  })

  it("rejects an inverted range", () => {
    render(
      <BackfillDialog
        previewBackfill={preview}
        open
        onOpenChange={onOpenChange}
        task={buildTask()}
        onBackfill={jest.fn(async () => makeSummary())}
      />
    )

    fireEvent.change(screen.getByTestId("backfill-start-date"), {
      target: { value: "2026-03-01" },
    })
    fireEvent.change(screen.getByTestId("backfill-end-date"), {
      target: { value: "2026-02-01" },
    })

    expect(screen.getByTestId("backfill-validation")).toHaveTextContent("backfill.rangeInvalid")
    expect(screen.getByTestId("backfill-confirm")).toBeDisabled()
  })

  it("rejects a range ending in the future", () => {
    render(
      <BackfillDialog
        previewBackfill={preview}
        open
        onOpenChange={onOpenChange}
        task={buildTask()}
        onBackfill={jest.fn(async () => makeSummary())}
      />
    )

    const future = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10)
    fireEvent.change(screen.getByTestId("backfill-start-date"), {
      target: { value: "2026-02-01" },
    })
    fireEvent.change(screen.getByTestId("backfill-end-date"), {
      target: { value: future },
    })

    expect(screen.getByTestId("backfill-validation")).toHaveTextContent("backfill.endMustBePast")
  })

  it("shows the unsupported notice for non-recurring tasks", () => {
    render(
      <BackfillDialog
        previewBackfill={preview}
        open
        onOpenChange={onOpenChange}
        task={buildTask({ trigger: { type: "event", eventType: "custom" } })}
        onBackfill={jest.fn(async () => makeSummary())}
      />
    )
    expect(screen.getByTestId("backfill-validation")).toHaveTextContent(
      "backfill.unsupportedTrigger"
    )
  })

  it("runs the backfill and reports success only when every requested slot completed", async () => {
    const onBackfill = jest.fn(async () =>
      makeSummary({
        total: 24,
        completed: 24,
      })
    )
    render(
      <BackfillDialog
        previewBackfill={preview}
        open
        onOpenChange={onOpenChange}
        task={buildTask()}
        onBackfill={onBackfill}
      />
    )

    fireEvent.change(screen.getByTestId("backfill-start-date"), {
      target: { value: "2026-02-01" },
    })
    fireEvent.change(screen.getByTestId("backfill-end-date"), {
      target: { value: "2026-02-01" },
    })
    await waitFor(() => expect(screen.getByTestId("backfill-confirm")).toBeEnabled())
    fireEvent.click(screen.getByTestId("backfill-confirm"))

    await waitFor(() => expect(screen.getByTestId("backfill-result")).toBeInTheDocument())
    expect(onBackfill).toHaveBeenCalledWith({
      start: expect.any(Date),
      end: expect.any(Date),
      expectedTask: {
        id: "bf-1",
        createdAt: buildTask().createdAt.toISOString(),
        updatedAt: buildTask().updatedAt.toISOString(),
      },
      reprocess: "missing",
      concurrency: 1,
    })
    expect(screen.getByTestId("backfill-result")).toHaveTextContent("backfill.success")
    expect(screen.getByTestId("backfill-result")).toHaveAttribute("data-tone", "success")
  })

  it("distinguishes failed, skipped, and queued rows instead of reporting them as completed (F05)", async () => {
    const executions = [
      makeExecution("e-fail", "failed"),
      makeExecution("e-skip", "skipped"),
      makeExecution("e-pend", "pending"),
    ]
    const onOpenRun = jest.fn()
    const onBackfill = jest.fn(async () =>
      makeSummary({
        total: 3,
        completed: 0,
        failed: 1,
        skipped: 1,
        pending: 1,
        executions,
      })
    )
    render(
      <BackfillDialog
        previewBackfill={preview}
        open
        onOpenChange={onOpenChange}
        task={buildTask({ trigger: { type: "interval", intervalMs: 8 * 3_600_000 } })}
        onBackfill={onBackfill}
        onOpenRun={onOpenRun}
      />
    )

    fireEvent.change(screen.getByTestId("backfill-start-date"), {
      target: { value: "2026-02-01" },
    })
    fireEvent.change(screen.getByTestId("backfill-end-date"), {
      target: { value: "2026-02-01" },
    })
    await waitFor(() => expect(screen.getByTestId("backfill-confirm")).toBeEnabled())
    fireEvent.click(screen.getByTestId("backfill-confirm"))

    await waitFor(() => expect(screen.getByTestId("backfill-result")).toBeInTheDocument())
    const result = screen.getByTestId("backfill-result")
    expect(result).not.toHaveTextContent("backfill.success")
    expect(result).toHaveAttribute("data-tone", "error")
    const breakdown = screen.getByTestId("backfill-breakdown")
    expect(breakdown).toHaveTextContent("backfill.counts.accepted")
    expect(breakdown).toHaveTextContent("backfill.counts.completed")
    expect(breakdown).toHaveTextContent("backfill.counts.failed")
    expect(breakdown).toHaveTextContent("backfill.counts.skipped")
    expect(breakdown).toHaveTextContent("backfill.counts.pending")

    await act(async () => {
      fireEvent.click(screen.getByTestId("backfill-open-run-e-fail"))
    })
    expect(onOpenRun).toHaveBeenCalledWith("e-fail")
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("reports when a backfill batch stops early before processing all requested slots", async () => {
    const onBackfill = jest.fn(async () =>
      makeSummary({
        total: 1,
        completed: 1,
        executions: [makeExecution("e-1", "completed")],
      })
    )
    render(
      <BackfillDialog
        previewBackfill={preview}
        open
        onOpenChange={onOpenChange}
        task={buildTask()}
        onBackfill={onBackfill}
      />
    )

    fireEvent.change(screen.getByTestId("backfill-start-date"), {
      target: { value: "2026-02-01" },
    })
    fireEvent.change(screen.getByTestId("backfill-end-date"), {
      target: { value: "2026-02-01" },
    })
    await waitFor(() => expect(screen.getByTestId("backfill-confirm")).toBeEnabled())
    fireEvent.click(screen.getByTestId("backfill-confirm"))

    await waitFor(() => expect(screen.getByTestId("backfill-result")).toBeInTheDocument())
    expect(screen.getByTestId("backfill-result")).toHaveTextContent("backfill.stoppedEarly")
    expect(screen.getByTestId("backfill-result")).toHaveAttribute("data-tone", "warning")
  })

  it("clears replay consent without posting a failed batch when approval is dismissed", async () => {
    const submit = jest.fn().mockRejectedValueOnce(new SchedulerApprovalCancelledError())
    render(
      <BackfillDialog
        previewBackfill={preview}
        open
        onOpenChange={onOpenChange}
        task={buildTask()}
        onBackfill={submit}
      />
    )
    for (const label of ["backfill.start", "backfill.end"]) {
      fireEvent.change(screen.getByLabelText(label), { target: { value: "2026-02-01" } })
    }
    fireEvent.click(await screen.findByLabelText("backfill.mode.all"))
    const consent = () => screen.getByRole("checkbox", { name: "backfill.approveReplay" })
    const confirm = () => screen.getByRole("button", { name: "backfill.confirm" })
    fireEvent.click(consent())
    await waitFor(() => expect(confirm()).toBeEnabled())
    fireEvent.click(confirm())
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(consent()).not.toBeChecked())
    expect(confirm()).toBeDisabled()
    expect(screen.queryByText(/backfill.error/)).not.toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it("surfaces backfill errors", async () => {
    const onBackfill = jest.fn(async () => {
      throw new Error("boom")
    })
    render(
      <BackfillDialog
        previewBackfill={preview}
        open
        onOpenChange={onOpenChange}
        task={buildTask()}
        onBackfill={onBackfill}
      />
    )

    fireEvent.change(screen.getByTestId("backfill-start-date"), {
      target: { value: "2026-02-01" },
    })
    fireEvent.change(screen.getByTestId("backfill-end-date"), {
      target: { value: "2026-02-01" },
    })
    await waitFor(() => expect(screen.getByTestId("backfill-confirm")).toBeEnabled())
    fireEvent.click(screen.getByTestId("backfill-confirm"))

    await waitFor(() =>
      expect(screen.getByTestId("backfill-result")).toHaveTextContent("backfill.error")
    )
    expect(screen.getByTestId("backfill-result")).toHaveTextContent("notify.unknownError")
    expect(screen.getByTestId("backfill-result")).not.toHaveTextContent("boom")
  })

  it("distinguishes prior outcomes, excludes running slots and requires explicit replay of successes", async () => {
    const task = buildTask({ definitionRevision: "approved" })
    task.config.overlapPolicy = "allow"
    const status: BackfillSlot["status"][] = ["missing", "running", "completed", "failed"]
    preview.mockResolvedValueOnce(
      status.map((status, hour) => ({ status, scheduledFor: new Date(2026, 1, 1, hour) }))
    )
    const submit = jest.fn(async () => makeSummary({ total: 3, completed: 3 }))
    render(
      <BackfillDialog
        open
        task={task}
        onOpenChange={onOpenChange}
        onBackfill={submit}
        previewBackfill={preview}
      />
    )
    fireEvent.change(screen.getByTestId("backfill-start-date"), { target: { value: "2026-02-01" } })
    fireEvent.change(screen.getByTestId("backfill-end-date"), { target: { value: "2026-02-01" } })
    expect(screen.getByTestId("backfill-confirm")).toBeDisabled()
    await screen.findByTestId("backfill-preview")
    for (const kind of status) expect(screen.getByText("backfill.statuses." + kind)).toBeVisible()
    expect(screen.getByTestId("backfill-confirm")).toHaveAttribute("data-count", "1")
    fireEvent.click(screen.getByLabelText("backfill.mode.failed"))
    expect(screen.getByTestId("backfill-confirm")).toHaveAttribute("data-count", "1")
    fireEvent.click(screen.getByLabelText("backfill.mode.all"))
    expect(screen.getByTestId("backfill-confirm")).toBeDisabled()
    expect(screen.getByTestId("backfill-confirm")).toHaveAttribute("data-count", "3")
    fireEvent.click(screen.getByRole("checkbox", { name: "backfill.approveReplay" }))
    fireEvent.change(screen.getByLabelText("backfill.parallelism"), { target: { value: "2" } })
    fireEvent.click(screen.getByTestId("backfill-confirm"))
    const expectedTask = {
      id: task.id,
      definitionRevision: "approved",
      createdAt: task.createdAt.toISOString(),
      updatedAt: task.updatedAt.toISOString(),
    }
    expect(preview).toHaveBeenCalledWith(task.id, expect.objectContaining({ expectedTask }))
    expect(submit).toHaveBeenCalledWith({
      start: expect.any(Date),
      end: expect.any(Date),
      expectedTask,
      reprocess: "all",
      concurrency: 2,
    })
    await screen.findByTestId("backfill-result")
    expect(preview).toHaveBeenCalledTimes(2)
  })
  it("suppresses a stale preview after the date range changes", async () => {
    let finish!: (v: BackfillSlot[]) => void
    preview.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    preview.mockResolvedValueOnce([{ status: "completed", scheduledFor: new Date() }])
    render(
      <BackfillDialog
        open
        task={buildTask()}
        onOpenChange={onOpenChange}
        onBackfill={jest.fn()}
        previewBackfill={preview}
      />
    )
    fireEvent.change(screen.getByTestId("backfill-start-date"), { target: { value: "2026-02-01" } })
    fireEvent.change(screen.getByTestId("backfill-end-date"), { target: { value: "2026-02-01" } })
    fireEvent.change(screen.getByTestId("backfill-end-date"), { target: { value: "2026-02-02" } })
    await screen.findByTestId("backfill-preview")
    finish([{ status: "missing", scheduledFor: new Date() }])
    await waitFor(() => expect(screen.getByTestId("backfill-confirm")).toBeDisabled())
  })
})
