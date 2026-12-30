/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
    loading: jest.fn(() => "toast-1"),
    dismiss: jest.fn(),
  },
}))

import { toast } from "sonner"

const mockReceipt = jest.fn()
let mockPairing: string | undefined
let mockConnection = 0
jest.mock("@/lib/scheduler/scheduler-data-source", () => ({
  getSchedulerDataSource: () => ({
    host: mockPairing ? "remote" : "local",
    getExecution: mockReceipt,
  }),
}))
jest.mock("@/lib/scheduler/scheduler-host-target", () => ({
  ...jest.requireActual("@/lib/scheduler/scheduler-host-target"),
  pairedSchedulerHostIdentity: () => JSON.stringify([mockPairing, mockConnection]),
  schedulerPairingKey: () => mockPairing,
}))
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import * as native from "@/lib/native/system-scheduler"
import { SchedulerApprovalCancelledError } from "@/lib/scheduler/errors"
import { createBackupSource } from "@/lib/scheduler/sources/backup-source"
import { createSystemSource } from "@/lib/scheduler/sources/system-source"
import { useSchedulerStore } from "@/stores/scheduler/scheduler-store"
import { makeScheduledTask } from "@/lib/storybook/fixtures/scheduler"
import type { TaskExecution } from "@/types/scheduler"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"
import type { UnifiedExecutionRun } from "@/types/scheduler/unified-runs"

import {
  isAppTableKind,
  taskAnnouncesOutcome,
  useSchedulerItemActions,
  useSchedulerRunActions,
  useSchedulerTaskActions,
  type SchedulerItemActionsDeps,
} from "./use-scheduler-item-actions"

const toastMock = toast as unknown as {
  success: jest.Mock
  error: jest.Mock
  info: jest.Mock
  warning: jest.Mock
  loading: jest.Mock
  dismiss: jest.Mock
}

const pairedTarget = {
  expectedCreatedAt: "2026-01-01T00:00:00.000Z",
  expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
  expectedDefinitionRevision: "a1",
}

function item(overrides: Partial<UnifiedScheduledItem> = {}): UnifiedScheduledItem {
  return {
    unifiedId: "app:t1",
    kind: "app",
    sourceId: "t1",
    name: "Nightly build",
    status: "active",
    triggerSummary: { type: "cron", cron: "0 2 * * *" },
    origin: { deepLinkHref: "/scheduler" },
    capabilities: { runNow: true, pause: true, edit: true, delete: true },
    ...(mockPairing && { actionTarget: pairedTarget }),
    ...overrides,
  }
}

function runningRun(itemUnifiedId: string, id = "app:r1"): UnifiedExecutionRun {
  return {
    unifiedId: id,
    kind: "app",
    itemUnifiedId,
    itemName: "Nightly build",
    status: "running",
    startedAt: Date.now(),
    origin: { tableName: "scheduledTaskRuns", nativeId: "r1" },
  } as UnifiedExecutionRun
}

function source() {
  return {
    runNow: jest.fn(async () => undefined),
    pause: jest.fn(async () => undefined),
    resume: jest.fn(async () => undefined),
    delete: jest.fn(async () => undefined),
  }
}

function deps(overrides: Partial<SchedulerItemActionsDeps> = {}): SchedulerItemActionsDeps {
  const src = source()
  return {
    runTaskNow: jest.fn(async () => ({ id: "exec-1", status: "completed" }) as TaskExecution),
    pauseTask: jest.fn(async () => true),
    resumeTask: jest.fn(async () => true),
    deleteTask: jest.fn(async () => true),
    runs: [],
    onOpenRun: jest.fn(),
    registry: { getSource: jest.fn(() => src) } as never,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPairing = undefined
  mockReceipt.mockReset().mockResolvedValue(null)
  useSchedulerStore.setState({ error: null })
})

describe("isAppTableKind", () => {
  it("is true for the kinds stored in the app scheduler's own table", () => {
    expect(isAppTableKind("app")).toBe(true)
    expect(isAppTableKind("plugin")).toBe(true)
    expect(isAppTableKind("connector")).toBe(true)
    expect(isAppTableKind("workflow")).toBe(false)
    expect(isAppTableKind(undefined)).toBe(false)
  })
})

describe("useSchedulerItemActions · pause / resume", () => {
  it("says it paused, and marks the item pending until it has", async () => {
    let resolvePause: (ok: boolean) => void = () => {}
    const d = deps({
      pauseTask: jest.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolvePause = resolve
          })
      ),
    })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    act(() => result.current.pause(item()))
    expect(result.current.pending["app:t1"]).toBe("pausing")
    await act(async () => resolvePause(true))
    expect(result.current.pending["app:t1"]).toBeUndefined()
    expect(toastMock.success).toHaveBeenCalledWith("Paused Nightly build")
  })

  it("reports the store's refusal instead of staying silent on a false", async () => {
    const d = deps({
      resumeTask: jest.fn(async () => {
        useSchedulerStore.setState({ error: "Scheduled task t1 could not be resumed." })
        return false
      }),
    })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.resume(item({ status: "paused" })))
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled())
    expect(toastMock.error.mock.calls[0][1]).toEqual({
      description: "Scheduled task t1 could not be resumed.",
    })
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("routes other kinds to their source and reports a rejection", async () => {
    const src = source()
    src.pause.mockRejectedValueOnce(new Error("trigger is gone"))
    const d = deps({ registry: { getSource: jest.fn(() => src) } as never })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () =>
      result.current.pause(item({ unifiedId: "workflow:w1", kind: "workflow", sourceId: "w1" }))
    )
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled())
    expect(src.pause).toHaveBeenCalledWith("w1")
    expect(d.pauseTask).not.toHaveBeenCalled()
    expect(toastMock.error.mock.calls[0][1]).toEqual({ description: "trigger is gone" })
  })
})

describe("useSchedulerItemActions · run now", () => {
  it.each([
    ["contract_incompatible", "Update the paired host to use this action."],
    ["unknown_command", "Update the paired host to use this action."],
    ["unsupported-on-remote", "Update the paired host to use this action."],
    ["validation_failed", "Invalid request"],
    ["contract_input_violation", "Invalid request"],
    ["remote_control_forbidden", "Forbidden"],
    ["missing_capability", "Forbidden"],
    ["execution_isolation_unavailable", "Running work is unavailable on this Host"],
    ["idempotency_key_required", "Invalid request"],
    ["headless_unsupported", "Running work is unavailable on this Host"],
  ])(
    "T033/T130 forgets a paired start refused with %s, including on remount",
    async (code, description) => {
      mockPairing = "refused-" + code
      const runTaskNow = jest
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error("host detail"), { code, retryable: false }))
        .mockResolvedValueOnce(null)
      const d = deps({ runTaskNow })
      const first = renderHook(() => useSchedulerItemActions(d))
      await act(async () => first.result.current.runNow(item()))
      expect(first.result.current.pending).toEqual({})
      expect(toastMock.error).toHaveBeenCalledWith("Could not update “Nightly build”", {
        id: "toast-1",
        description,
      })
      expect(toastMock.warning).not.toHaveBeenCalled()
      first.unmount()
      const next = renderHook(() => useSchedulerItemActions(d))
      expect(mockReceipt).not.toHaveBeenCalled()
      await act(async () => next.result.current.runNow(item()))
      expect(runTaskNow.mock.calls[1][1].requestId).not.toBe(runTaskNow.mock.calls[0][1].requestId)
    }
  )

  it("T033 settles a rejected submission even after its page is gone", async () => {
    mockPairing = "detached-refusal"
    const response = Promise.withResolvers<TaskExecution | null>()
    const d = deps({ runTaskNow: jest.fn(() => response.promise) })
    const first = renderHook(() => useSchedulerItemActions(d))
    act(() => first.result.current.runNow(item()))
    first.unmount()
    await act(async () => response.reject({ code: "validation_failed", message: "host detail" }))
    renderHook(() => useSchedulerItemActions(d))
    expect(mockReceipt).not.toHaveBeenCalled()
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it.each(["network", "contract_output_violation", "idempotency_indeterminate"])(
    "T033 keeps the same id after %s even if a later attempt is refused",
    async (code) => {
      mockPairing = "uncertain-" + code
      const runTaskNow = jest
        .fn()
        .mockRejectedValueOnce({ code, message: "reply unavailable", retryable: false })
        .mockRejectedValueOnce({ code: "contract_incompatible", message: "host changed" })
        .mockResolvedValueOnce(null)
      const d = deps({ runTaskNow })
      const first = renderHook(() => useSchedulerItemActions(d))
      await act(async () => first.result.current.runNow(item()))
      const request = runTaskNow.mock.calls[0][1]
      expect(mockReceipt).toHaveBeenCalledWith("manual-" + request.requestId, { receiptOnly: true })
      await act(async () => first.result.current.runNow(item()))
      expect(toastMock.warning).toHaveBeenLastCalledWith(
        "The host has not confirmed whether Nightly build started. Retrying will reuse this request.",
        { id: "toast-1", description: "Update the paired host to use this action." }
      )
      first.unmount()
      const next = renderHook(() => useSchedulerItemActions(d))
      await act(async () => next.result.current.runNow(item()))
      expect(runTaskNow).toHaveBeenNthCalledWith(2, "t1", request)
      expect(runTaskNow).toHaveBeenNthCalledWith(3, "t1", request)
    }
  )

  it.each([
    "reload",
    "click-during-recovery",
    "retry",
    "expired",
    "replacement",
    "new-definition",
    "new-account",
    "new-pairing",
  ] as const)(
    "T062 preserves only the original paired start across a cold %s",
    async (scenario) => {
      mockPairing = "private-pair-" + scenario
      const sourceId = "private-id-" + scenario
      const selected = item({
        unifiedId: "app:" + sourceId,
        sourceId,
        name: "Private scheduled job",
        description: "Private details",
      })
      const saved: [string, string][] = []
      const runTaskNow = jest.fn(async (_taskId: string, { requestId }: { requestId: string }) => {
        if (!saved.length) {
          for (const [key, value] of Object.entries(localStorage)) {
            if (key.includes(requestId) || value.includes(requestId)) saved.push([key, value])
          }
        }
        return null
      })
      const d = deps({ runTaskNow })
      const first = renderHook(() => useSchedulerItemActions(d))
      await act(async () => first.result.current.runNow(selected))
      first.unmount()
      expect(saved).toHaveLength(1)
      const [key, persisted] = saved[0]
      expect(localStorage.getItem(key)).toBeNull()
      for (const secret of [mockPairing, sourceId, selected.name, selected.description!])
        expect(key + persisted).not.toContain(secret)
      const requestId = runTaskNow.mock.calls[0][1].requestId
      const id = "manual-" + requestId
      localStorage.setItem(key, persisted)
      if (scenario === "new-pairing") mockPairing = "another-pair"
      if (scenario === "new-account") activateAccountDatabase("next-receipt-tenant")
      const receipt = {
        id,
        taskId: sourceId,
        taskType: "chat",
        taskName: selected.name,
        status: "completed",
      }
      const lookup = Promise.withResolvers<typeof receipt>()
      if (scenario === "reload") mockReceipt.mockResolvedValueOnce(receipt)
      if (scenario === "click-during-recovery") mockReceipt.mockReturnValueOnce(lookup.promise)
      const fresh = renderHook(() => useSchedulerItemActions(d))
      try {
        if (scenario === "click-during-recovery") {
          expect(mockReceipt).toHaveBeenCalledWith(id, { receiptOnly: true })
          act(() => fresh.result.current.runNow(selected))
          await act(async () => lookup.resolve(receipt))
        }
        if (scenario === "reload" || scenario === "click-during-recovery") {
          await waitFor(() =>
            expect(toastMock.success).toHaveBeenCalledWith(
              "Private scheduled job finished",
              expect.anything()
            )
          )
          expect(mockReceipt).toHaveBeenCalledWith(id, { receiptOnly: true })
          expect(mockReceipt).toHaveBeenCalledTimes(1)
          expect(toastMock.success).toHaveBeenCalledTimes(1)
          expect(runTaskNow).toHaveBeenCalledTimes(1)
          expect(localStorage.getItem(key)).toBeNull()
          return
        }
        const target = { ...pairedTarget, expectedUpdatedAt: "2026-01-04T00:00:00.000Z" }
        if (scenario === "replacement") target.expectedCreatedAt = "2026-01-03T00:00:00.000Z"
        if (scenario === "new-definition") target.expectedDefinitionRevision = "edited"
        if (scenario === "expired") target.expectedDefinitionRevision = "advanced"
        await act(async () =>
          fresh.result.current.runNow({
            ...selected,
            status: scenario === "expired" ? "expired" : "active",
            actionTarget: target,
          })
        )
        expect(runTaskNow).toHaveBeenCalledTimes(2)
        if (scenario === "retry" || scenario === "expired") {
          expect(mockReceipt).toHaveBeenCalledWith(id, { receiptOnly: true })
          expect(runTaskNow).toHaveBeenLastCalledWith(sourceId, {
            requestId,
            target: {
              ...(scenario === "expired" ? pairedTarget : target),
              expectedNextRunAt: null,
              expectedManualException: null,
            },
          })
          expect(localStorage.getItem(key)).toBeNull()
        } else {
          expect(runTaskNow.mock.calls[1][1].requestId).not.toBe(requestId)
          if (scenario === "new-account" || scenario === "new-pairing")
            expect(mockReceipt).not.toHaveBeenCalled()
        }
      } finally {
        fresh.unmount()
        localStorage.removeItem(key)
        if (scenario === "new-account") clearAccountDatabaseSelection()
      }
    }
  )

  it("T062 refuses a new paired start when storage cannot record the intent", async () => {
    mockPairing = "no-persistence"
    const d = deps()
    const { result } = renderHook(() => useSchedulerItemActions(d))
    const storage = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota")
    })
    try {
      await act(async () => result.current.runNow(item()))
      expect(d.runTaskNow).not.toHaveBeenCalled()
      expect(result.current.pending).toEqual({})
      expect(toastMock.error).toHaveBeenCalledWith("Could not update “Nightly build”", {
        id: "toast-1",
        description:
          "Could not save the run request on this device. The task was not sent to the host.",
      })
    } finally {
      storage.mockRestore()
    }
  })

  it("T062 never submits a paired row without an identity to bind its retry", async () => {
    mockPairing = "no-version"
    const d = deps()
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.runNow(item({ actionTarget: undefined })))
    expect(d.runTaskNow).not.toHaveBeenCalled()
    expect(toastMock.error).toHaveBeenCalledWith(
      "Could not update “Nightly build”",
      expect.objectContaining({
        description: "The task changed. Refresh the schedule and reopen the task.",
      })
    )
  })

  it("reuses the outstanding paired RPC on remount before the first response", async () => {
    mockPairing = "device-in-flight"
    const response = Promise.withResolvers<TaskExecution | null>()
    const runTaskNow = jest.fn(() => response.promise)
    const d = deps({ runTaskNow })
    const first = renderHook(() => useSchedulerItemActions(d))
    act(() => first.result.current.runNow(item()))
    first.unmount()
    const second = renderHook(() => useSchedulerItemActions(d))
    act(() => second.result.current.runNow(item()))
    expect(runTaskNow).toHaveBeenCalledTimes(1)
    await act(async () => response.resolve({ id: "run", status: "running" } as TaskExecution))
    expect(toastMock.success).toHaveBeenCalledTimes(1)
    expect(mockReceipt).not.toHaveBeenCalled()
  })

  it("T011 recovers on remount when the original start times out after the remount", async () => {
    mockPairing = "remounted-before-timeout"
    const response = Promise.withResolvers<TaskExecution | null>()
    const runTaskNow = jest.fn().mockReturnValue(response.promise)
    const d = deps({ runTaskNow })
    const first = renderHook(() => useSchedulerItemActions(d))
    act(() => first.result.current.runNow(item()))
    const id = "manual-" + runTaskNow.mock.calls[0][1].requestId
    first.unmount()
    mockReceipt.mockResolvedValueOnce({ id, taskId: "t1", taskType: "chat", status: "completed" })
    renderHook(() => useSchedulerItemActions(d))
    expect(mockReceipt).not.toHaveBeenCalled()
    await act(async () => response.reject(new Error("timeout")))
    expect(mockReceipt).toHaveBeenCalledTimes(1)
    expect(mockReceipt).toHaveBeenCalledWith(id, { receiptOnly: true })
    expect(runTaskNow).toHaveBeenCalledTimes(1)
    expect(toastMock.success).toHaveBeenCalledTimes(1)
  })

  it("retries an uncertain start with its original request on remount and starts the engine once", async () => {
    mockPairing = "device-a"
    const started = new Set<string>()
    const runTaskNow = jest.fn(async (taskId: string, { requestId }: { requestId: string }) => {
      started.add(requestId)
      if (runTaskNow.mock.calls.length === 1) throw new Error("timeout")
      return {
        id: "manual-" + requestId,
        status: "running",
        taskId,
        taskType: "chat",
      } as TaskExecution
    })
    const d = deps({ runTaskNow })
    const first = renderHook(() => useSchedulerItemActions(d))
    await act(async () => first.result.current.runNow(item()))
    const request = runTaskNow.mock.calls[0][1]
    expect(mockReceipt).toHaveBeenCalledWith("manual-" + request.requestId, { receiptOnly: true })
    expect(toastMock.error).not.toHaveBeenCalled()
    expect(toastMock.warning).toHaveBeenCalled()
    first.unmount()
    mockConnection++
    const retry = renderHook(() => useSchedulerItemActions(d))
    await act(async () => retry.result.current.runNow(item()))
    expect(runTaskNow).toHaveBeenNthCalledWith(2, "t1", request)
    expect(started.size).toBe(1)
    expect(toastMock.success).toHaveBeenCalledTimes(1)
    await act(async () => retry.result.current.runNow(item()))
    expect(started.size).toBe(2)
  })

  it.each(["active", "expired"] as const)(
    "T011 T130 checks the original receipt before retrying after the task becomes %s",
    async (status) => {
      mockPairing = "retry-receipt-" + status
      const runTaskNow = jest
        .fn()
        .mockRejectedValueOnce(new Error("timeout"))
        .mockResolvedValue(null)
      const d = deps({ runTaskNow, onOpenRun: jest.fn() })
      const { result } = renderHook(() => useSchedulerItemActions(d))
      const target = {
        expectedCreatedAt: "2026-01-01T00:00:00.000Z",
        expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
        expectedDefinitionRevision: "v1",
      }
      await act(async () => result.current.runNow(item({ actionTarget: target })))
      const id = "manual-" + runTaskNow.mock.calls[0][1].requestId
      mockReceipt.mockResolvedValueOnce({ id, taskId: "t1", taskType: "chat", status: "completed" })
      await act(async () =>
        result.current.runNow(
          item({
            status,
            actionTarget: {
              ...target,
              expectedUpdatedAt: "2026-01-03T00:00:00.000Z",
              expectedDefinitionRevision: status === "expired" ? "auto-expired" : "v1",
            },
          })
        )
      )
      expect(mockReceipt).toHaveBeenNthCalledWith(2, id, { receiptOnly: true })
      expect(runTaskNow).toHaveBeenCalledTimes(1)
      expect(toastMock.success).toHaveBeenCalledTimes(1)
      toastMock.success.mock.calls[0][1].action.onClick()
      expect(d.onOpenRun).toHaveBeenCalledWith("app:" + id)
      expect(result.current.pending).toEqual({})
    }
  )

  it.each(["null", "network", "unsupported-on-remote"])(
    "T011 bounds %s receipt polling across remounts and keeps the original request for a manual retry",
    async (mode) => {
      jest.useFakeTimers()
      mockPairing = "bounded-" + mode
      if (mode !== "null")
        mockReceipt.mockRejectedValue(
          Object.assign(new Error("receipt unavailable"), { code: mode })
        )
      const runTaskNow = jest
        .fn()
        .mockRejectedValueOnce(new Error("timeout"))
        .mockResolvedValue(null)
      const d = deps({ runTaskNow })
      const first = renderHook(() => useSchedulerItemActions(d))
      try {
        await act(async () => first.result.current.runNow(item()))
        const request = runTaskNow.mock.calls[0][1]
        await act(async () => jest.advanceTimersByTimeAsync(10000))
        expect(mockReceipt).toHaveBeenCalledTimes(mode === "unsupported-on-remote" ? 1 : 2)
        await act(async () => jest.advanceTimersByTimeAsync(300000))
        expect(mockReceipt.mock.calls.length).toBeLessThanOrEqual(5)
        const count = mockReceipt.mock.calls.length
        first.unmount()
        const retry = renderHook(() => useSchedulerItemActions(d))
        await act(async () => jest.advanceTimersByTimeAsync(300000))
        expect(mockReceipt).toHaveBeenCalledTimes(count)
        expect(runTaskNow).toHaveBeenCalledTimes(1)
        await act(async () => retry.result.current.runNow(item()))
        expect(runTaskNow).toHaveBeenNthCalledWith(2, "t1", request)
        retry.unmount()
      } finally {
        jest.useRealTimers()
      }
    }
  )

  it.each([{ id: "another" }, { taskId: "another" }, { taskType: "plugin" }])(
    "T130 rejects a mismatched receipt %j and keeps the original request and target on expiry",
    async (mismatch) => {
      mockPairing = "mismatch-" + Object.keys(mismatch)[0]
      const runTaskNow = jest
        .fn()
        .mockRejectedValueOnce(new Error("timeout"))
        .mockResolvedValue(null)
      const d = deps({ runTaskNow })
      const { result } = renderHook(() => useSchedulerItemActions(d))
      const target = {
        expectedCreatedAt: "2026-01-01T00:00:00.000Z",
        expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
        expectedDefinitionRevision: "first",
      }
      await act(async () => result.current.runNow(item({ actionTarget: target })))
      const request = runTaskNow.mock.calls[0][1]
      const id = "manual-" + request.requestId
      mockReceipt.mockResolvedValueOnce({
        id,
        taskId: "t1",
        taskType: "chat",
        status: "completed",
        ...mismatch,
      })
      await act(async () =>
        result.current.runNow(
          item({
            status: "expired",
            actionTarget: { ...target, expectedDefinitionRevision: "expired" },
          })
        )
      )
      expect(mockReceipt).toHaveBeenNthCalledWith(2, id, { receiptOnly: true })
      expect(runTaskNow).toHaveBeenCalledTimes(2)
      expect(runTaskNow).toHaveBeenNthCalledWith(2, "t1", request)
      expect(toastMock.success).not.toHaveBeenCalled()
    }
  )

  it("T011 reuses a pending receipt read across a remount and an explicit retry", async () => {
    mockPairing = "receipt-pending"
    const read = Promise.withResolvers<TaskExecution | null>()
    mockReceipt.mockReturnValueOnce(read.promise)
    const runTaskNow = jest.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(null)
    const d = deps({ runTaskNow })
    const first = renderHook(() => useSchedulerItemActions(d))
    await act(async () => first.result.current.runNow(item()))
    const id = "manual-" + runTaskNow.mock.calls[0][1].requestId
    first.unmount()
    const next = renderHook(() => useSchedulerItemActions(d))
    act(() => next.result.current.runNow(item()))
    await act(async () =>
      read.resolve({ id, taskId: "t1", taskType: "chat", status: "running" } as TaskExecution)
    )
    expect(mockReceipt).toHaveBeenCalledTimes(1)
    expect(runTaskNow).toHaveBeenCalledTimes(1)
    expect(toastMock.success).toHaveBeenCalledTimes(1)
    expect(next.result.current.pending).toEqual({})
  })

  it("T011 never resends on a host selected while the receipt lookup is pending", async () => {
    mockPairing = "read-old"
    const runTaskNow = jest.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(null)
    const d = deps({ runTaskNow })
    const first = renderHook(() => useSchedulerItemActions(d))
    await act(async () => first.result.current.runNow(item()))
    const request = runTaskNow.mock.calls[0][1]
    const read = Promise.withResolvers<TaskExecution | null>()
    mockReceipt.mockReturnValueOnce(read.promise)
    act(() => first.result.current.runNow(item()))
    mockPairing = "read-new"
    await act(async () => read.resolve(null))
    expect(runTaskNow).toHaveBeenCalledTimes(1)
    expect(toastMock.error).not.toHaveBeenCalled()
    first.unmount()
    mockPairing = "read-old"
    const returned = renderHook(() => useSchedulerItemActions(d))
    await act(async () => returned.result.current.runNow(item()))
    expect(runTaskNow).toHaveBeenNthCalledWith(2, "t1", request)
  })

  it("recovers a timed-out start from the exact receipt and stops polling after settlement", async () => {
    jest.useFakeTimers()
    mockPairing = "device-b"
    const d = deps({ runTaskNow: jest.fn().mockRejectedValue(new Error("timeout")) })
    mockReceipt
      .mockImplementationOnce(async (id: string) => ({
        id,
        taskId: "other",
        taskType: "chat",
        status: "completed",
      }))
      .mockImplementationOnce(async (id: string) => ({
        id,
        taskId: "t1",
        taskType: "chat",
        status: "completed",
      }))
    const { result, unmount } = renderHook(() => useSchedulerItemActions(d))
    try {
      await act(async () => result.current.runNow(item()))
      expect(toastMock.success).not.toHaveBeenCalled()
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5000)
      })
      expect(toastMock.success).toHaveBeenCalledTimes(1)
      expect(mockReceipt.mock.calls[0]).toEqual(mockReceipt.mock.calls[1])
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5000)
      })
      expect(mockReceipt).toHaveBeenCalledTimes(2)
      expect(d.runTaskNow).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
      jest.useRealTimers()
    }
  })

  it("does not share unresolved requests across hosts or retry a known refusal", async () => {
    mockPairing = "device-old"
    const runTaskNow = jest.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValue(null)
    const d = deps({ runTaskNow })
    const initial = renderHook(() => useSchedulerItemActions(d))
    await act(async () => initial.result.current.runNow(item()))
    initial.unmount()
    mockPairing = "device-new"
    const target = renderHook(() => useSchedulerItemActions(d))
    await act(async () => target.result.current.runNow(item()))
    await act(async () => target.result.current.runNow(item()))
    expect(new Set(runTaskNow.mock.calls.map(([, options]) => options.requestId)).size).toBe(3)
    expect(toastMock.error).toHaveBeenCalledTimes(2)
    expect(mockReceipt).toHaveBeenCalledTimes(1)
    target.unmount()
    mockPairing = "device-old"
    const original = renderHook(() => useSchedulerItemActions(d))
    await act(async () => original.result.current.runNow(item()))
    expect(runTaskNow.mock.calls[3][1]).toEqual(runTaskNow.mock.calls[0][1])
  })
  it("follows one toast from starting to started once the run shows up", async () => {
    const d = deps({ runTaskNow: jest.fn(() => new Promise<TaskExecution | null>(() => {})) })
    const { result, rerender } = renderHook(
      (props: SchedulerItemActionsDeps) => useSchedulerItemActions(props),
      { initialProps: d }
    )
    act(() => result.current.runNow(item()))
    expect(toastMock.loading).toHaveBeenCalledWith("Starting Nightly build…")
    expect(result.current.pending["app:t1"]).toBe("starting")

    rerender({ ...d, runs: [runningRun("app:t1")] })
    expect(result.current.pending["app:t1"]).toBe("starting")
    const requestId = jest.mocked(d.runTaskNow).mock.calls[0][1]?.requestId
    expect(requestId).toEqual(expect.any(String))
    rerender({ ...d, runs: [runningRun("app:t1", "app:manual-" + requestId)] })
    expect(result.current.pending["app:t1"]).toBeUndefined()
    const [message, options] = toastMock.success.mock.calls[0]
    expect(message).toBe("Nightly build is running")
    expect(options.id).toBe("toast-1")
    options.action.onClick()
    expect(d.onOpenRun).toHaveBeenCalledWith("app:manual-" + requestId)
  })

  it("does not let an old toast open another host's run or re-submit its actions", async () => {
    const d = deps()
    const { result, unmount } = renderHook(() => useSchedulerItemActions(d))
    const old = result.current
    await act(async () => old.runNow(item()))
    const [, options] = toastMock.success.mock.calls[0]
    unmount()
    useSchedulerStore.getState().reset()
    options.action.onClick()
    old.runNow(item())
    old.pause(item())
    await old.remove(item())
    expect(d.onOpenRun).not.toHaveBeenCalled()
    expect(d.runTaskNow).toHaveBeenCalledTimes(1)
    expect(d.pauseTask).not.toHaveBeenCalled()
    expect(d.deleteTask).not.toHaveBeenCalled()
  })

  it("dismisses a pending toast without publishing the next host's store error", async () => {
    let finish!: (result: TaskExecution | null) => void
    const d = deps({
      runTaskNow: jest.fn(
        () =>
          new Promise<TaskExecution | null>((resolve) => {
            finish = resolve
          })
      ),
    })
    const { result, unmount } = renderHook(() => useSchedulerItemActions(d))
    act(() => result.current.runNow(item()))
    unmount()
    useSchedulerStore.getState().reset()
    useSchedulerStore.setState({ error: "current host error" })
    finish(null)
    await Promise.resolve()
    expect(toastMock.dismiss).toHaveBeenCalledWith("toast-1")
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it("does not assume acceptance or allow repeat clicks after three seconds", async () => {
    jest.useFakeTimers()
    try {
      const d = deps({ runTaskNow: jest.fn(() => new Promise<TaskExecution | null>(() => {})) })
      const { result } = renderHook(() => useSchedulerItemActions(d))
      act(() => result.current.runNow(item()))
      act(() => {
        jest.advanceTimersByTime(3050)
      })
      act(() => result.current.runNow(item()))
      expect(d.runTaskNow).toHaveBeenCalledTimes(1)
      expect(result.current.pending["app:t1"]).toBe("starting")
      expect(toastMock.success).not.toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it("ignores a second press while the first is still starting", () => {
    const d = deps({ runTaskNow: jest.fn(() => new Promise<TaskExecution | null>(() => {})) })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    act(() => result.current.runNow(item()))
    act(() => result.current.runNow(item()))
    expect(d.runTaskNow).toHaveBeenCalledTimes(1)
  })

  it("turns the same toast into an error when the task no longer exists", async () => {
    const d = deps({
      runTaskNow: jest.fn(async () => {
        useSchedulerStore.setState({ error: "Scheduled task t1 was not found." })
        return null
      }),
    })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.runNow(item()))
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled())
    expect(toastMock.error.mock.calls[0][1]).toEqual({
      id: "toast-1",
      description: "Scheduled task t1 was not found.",
    })
  })

  it("says a failed run failed, with the way to open it", async () => {
    const d = deps({
      runTaskNow: jest.fn(
        async () => ({ id: "exec-9", status: "failed", error: "exit 1" }) as TaskExecution
      ),
    })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.runNow(item()))
    await waitFor(() => expect(toastMock.error).toHaveBeenCalled())
    const [message, options] = toastMock.error.mock.calls[0]
    expect(message).toBe("Nightly build failed")
    expect(options).toMatchObject({ id: "toast-1", description: "exit 1" })
    options.action.onClick()
    expect(d.onOpenRun).toHaveBeenCalledWith("app:exec-9")
  })

  it("says a run that finished before it was seen running is done", async () => {
    const d = deps()
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.runNow(item()))
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
    expect(toastMock.success.mock.calls[0][0]).toBe("Nightly build finished")
  })

  it("says a start held behind the running one is queued, not finished", async () => {
    const d = deps({
      runTaskNow: jest.fn(async () => ({ id: "placeholder", status: "pending" }) as TaskExecution),
      announcesOutcome: () => true,
    })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.runNow(item()))
    await waitFor(() => expect(toastMock.info).toHaveBeenCalled())
    const [message, options] = toastMock.info.mock.calls[0]
    expect(message).toBe("Nightly build will run when the current run finishes")
    // The placeholder is never persisted, so there is no run to open.
    expect(options).toEqual({ id: "toast-1" })
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(toastMock.dismiss).not.toHaveBeenCalled()
  })

  it("says a skipped start did not run, with the scheduler's reason", async () => {
    const d = deps({
      runTaskNow: jest.fn(
        async () =>
          ({
            id: "exec-s",
            status: "skipped",
            logs: [{ message: "Skipped: concurrent execution not allowed (overlap policy: skip)" }],
          }) as unknown as TaskExecution
      ),
    })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.runNow(item()))
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalled())
    const [message, options] = toastMock.warning.mock.calls[0]
    expect(message).toBe("Nightly build did not run")
    expect(options).toMatchObject({
      id: "toast-1",
      description: "Skipped: concurrent execution not allowed (overlap policy: skip)",
    })
    options.action.onClick()
    expect(d.onOpenRun).toHaveBeenCalledWith("app:exec-s")
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("says a cancelled run was cancelled rather than finished", async () => {
    const d = deps({
      runTaskNow: jest.fn(async () => ({ id: "exec-c", status: "cancelled" }) as TaskExecution),
    })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.runNow(item()))
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalled())
    expect(toastMock.warning.mock.calls[0][0]).toBe("Nightly build was cancelled")
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("uses the connector source for detail actions even while the app store manages a paired host", async () => {
    const src = source()
    const d = deps({ registry: { getSource: () => src } as never })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    const digest = item({ kind: "connector", sourceId: "d", unifiedId: "connector:d" })
    await act(async () => result.current.pause(digest))
    await act(async () => result.current.resume(digest))
    await act(async () => result.current.runNow(digest))
    await act(async () => {
      await result.current.remove(digest)
    })
    expect(src.pause).toHaveBeenCalledWith("d")
    expect(src.resume).toHaveBeenCalledWith("d")
    expect(src.runNow).toHaveBeenCalled()
    expect(src.delete).toHaveBeenCalledWith("d")
    for (const fn of [d.pauseTask, d.resumeTask, d.runTaskNow, d.deleteTask])
      expect(fn).not.toHaveBeenCalled()
  })

  it.each(["failed", "skipped"])(
    "surfaces source %s results with no success toast",
    async (status) => {
      const src = {
        ...source(),
        runNow: jest.fn(async () => ({ status, reason: "source reason" })),
      }
      const d = deps({ registry: { getSource: () => src } as never })
      const { result } = renderHook(() => useSchedulerItemActions(d))
      await act(async () =>
        result.current.runNow(
          item({ kind: "backup", sourceId: "default", unifiedId: "backup:default" })
        )
      )
      expect(toastMock.success).not.toHaveBeenCalled()
      expect(status === "failed" ? toastMock.error : toastMock.warning).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ description: "source reason" })
      )
    }
  )

  it("rejects an old row action across an account switch before the scheduler initializes", async () => {
    const system = source()
    const d = deps({ registry: { getSource: () => system } as never })
    const { result, unmount } = renderHook(() => useSchedulerItemActions(d))
    const remove = result.current.remove
    try {
      act(() => activateAccountDatabase("changed-owner"))
      await act(async () => {
        await expect(
          remove(item({ kind: "system", sourceId: "os", unifiedId: "system:os" }))
        ).resolves.toBe(false)
      })
      expect(system.delete).not.toHaveBeenCalled()
    } finally {
      unmount()
      clearAccountDatabaseSelection()
    }
  })

  it("T038/T061 warns about missing backup history while retaining the completed result", async () => {
    const src = createBackupSource({
      runNow: async () => ({ status: "completed", unrecorded: ["local", "webdav"] }),
    })
    const d = deps({ registry: { getSource: () => src } as never })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () =>
      result.current.runNow(
        item({ unifiedId: "backup:default", sourceId: "default", kind: "backup", name: "Backup" })
      )
    )
    expect(toastMock.warning).toHaveBeenCalledWith("Backup finished", {
      id: "toast-1",
      description:
        "Could not save the backup history for 2 destinations. Check the backups before running again.",
    })
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(toastMock.error).not.toHaveBeenCalled()
    expect(result.current.pending).toEqual({})
  })

  it("T038/T061 localizes a backup skipped after its destination changed", async () => {
    const src = createBackupSource({
      runNow: async () => ({ status: "skipped", reason: "changed" }),
    })
    const d = deps({ registry: { getSource: () => src } as never })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () =>
      result.current.runNow(
        item({ unifiedId: "backup:default", sourceId: "default", kind: "backup", name: "Backup" })
      )
    )
    expect(toastMock.warning).toHaveBeenCalledWith("Backup did not run", {
      id: "toast-1",
      description: "The task changed. Refresh the schedule and reopen the task.",
    })
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("routes the reviewed registration on all system row actions", async () => {
    const system = source()
    const d = deps({ registry: { getSource: () => system } as never })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    const reviewed = item({
      kind: "system",
      unifiedId: "system:os",
      sourceId: "os",
      systemTarget: "revision-1",
    })
    for (const operation of ["runNow", "pause", "resume", "remove"] as const) {
      await act(async () => {
        await result.current[operation](reviewed)
      })
      expect(system[operation === "remove" ? "delete" : operation]).toHaveBeenCalledWith(
        "os",
        "revision-1"
      )
    }
  })

  it("T061 explains the skipped request when the system task is already running", async () => {
    const runSystemTaskNow = jest.fn()
    const src = createSystemSource({
      native: {
        ...native,
        getSystemTask: async (id) => ({
          id,
          name: "Nightly build",
          status: "running",
          trigger: { type: "interval", seconds: 60 },
          action: { type: "run_command", command: "echo" },
          run_level: "user",
          requires_admin: false,
          metadata_state: "full",
          tags: ["personal"],
        }),
        runSystemTaskNow,
      },
    })
    const d = deps({ registry: { getSource: () => src } as never })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () =>
      result.current.runNow(item({ unifiedId: "system:os", kind: "system", sourceId: "os" }))
    )
    await waitFor(() => {
      expect(toastMock.error).not.toHaveBeenCalled()
      expect(toastMock.warning).toHaveBeenCalledWith(
        "Nightly build did not run",
        expect.objectContaining({ description: "This task is already running." })
      )
    })
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(d.runTaskNow).not.toHaveBeenCalled()
    expect(runSystemTaskNow).not.toHaveBeenCalled()
  })

  it.each(["runNow", "pause", "resume", "remove"] as const)(
    "T061 keeps missing native identifiers out of the %s failure toast",
    async (operation) => {
      const src = createSystemSource({ native: { ...native, getSystemTask: async () => null } })
      const d = deps({ registry: { getSource: () => src } as never })
      const { result } = renderHook(() => useSchedulerItemActions(d))
      const task = item({ unifiedId: "system:private-id", sourceId: "private-id", kind: "system" })
      await act(async () => {
        await result.current[operation](task)
      })
      await waitFor(() => expect(toastMock.error).toHaveBeenCalledTimes(1))
      expect(toastMock.error.mock.calls[0][0]).toBe("Could not update “Nightly build”")
      expect(toastMock.error.mock.calls[0][1]).not.toHaveProperty("description")
      expect(result.current.pending).toEqual({})
    }
  )

  it("starts other kinds through their source", async () => {
    const src = source()
    const d = deps({ registry: { getSource: jest.fn(() => src) } as never })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () =>
      result.current.runNow(item({ unifiedId: "backup:b", kind: "backup", sourceId: "b" }))
    )
    await waitFor(() => expect(toastMock.success).toHaveBeenCalled())
    expect(src.runNow).toHaveBeenCalledWith("b")
    expect(d.runTaskNow).not.toHaveBeenCalled()
  })
})

describe("useSchedulerItemActions · remove", () => {
  it("clears pending deletion without a failure toast when approval is dismissed", async () => {
    mockPairing = "cancel-delete"
    const deleteTask = jest.fn().mockRejectedValueOnce(new SchedulerApprovalCancelledError())
    const { result } = renderHook(() => useSchedulerItemActions(deps({ deleteTask })))
    await act(async () => {
      await expect(result.current.remove(item())).resolves.toBe(false)
    })
    expect(result.current.pending).toEqual({})
    expect(toastMock.error).not.toHaveBeenCalled()
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(deleteTask).toHaveBeenCalledTimes(1)
  })

  it("resolves true and says so when the delete lands", async () => {
    const d = deps()
    const { result } = renderHook(() => useSchedulerItemActions(d))
    let removed = false
    await act(async () => {
      removed = await result.current.remove(item())
    })
    expect(removed).toBe(true)
    expect(toastMock.success).toHaveBeenCalledWith("Deleted Nightly build")
  })

  it("resolves false and reports it when the store refused", async () => {
    const d = deps({ deleteTask: jest.fn(async () => false) })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    let removed = true
    await act(async () => {
      removed = await result.current.remove(item())
    })
    expect(removed).toBe(false)
    expect(toastMock.error).toHaveBeenCalled()
    expect(result.current.pending["app:t1"]).toBeUndefined()
  })
})

describe("taskAnnouncesOutcome", () => {
  const notification = (over: Record<string, unknown>) =>
    ({
      notification: {
        onStart: false,
        onComplete: true,
        onError: true,
        channels: ["toast"],
        ...over,
      },
    }) as never

  it("is true only when the task toasts that outcome itself", () => {
    expect(taskAnnouncesOutcome(notification({}), "complete")).toBe(true)
    expect(taskAnnouncesOutcome(notification({ onComplete: false }), "complete")).toBe(false)
    expect(taskAnnouncesOutcome(notification({ channels: ["desktop"] }), "error")).toBe(false)
    expect(taskAnnouncesOutcome(undefined, "error")).toBe(false)
  })
})

describe("useSchedulerItemActions · one toast per outcome", () => {
  it("steps aside when the task announces its own completion", async () => {
    const d = deps({ announcesOutcome: () => true })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.runNow(item()))
    await waitFor(() => expect(toastMock.dismiss).toHaveBeenCalledWith("toast-1"))
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("steps aside when the task announces its own failure", async () => {
    const d = deps({
      runTaskNow: jest.fn(async () => ({ id: "e", status: "failed" }) as TaskExecution),
      announcesOutcome: (_item, outcome) => outcome === "error",
    })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    await act(async () => result.current.runNow(item()))
    await waitFor(() => expect(toastMock.dismiss).toHaveBeenCalledWith("toast-1"))
    expect(toastMock.error).not.toHaveBeenCalled()
  })
})

describe("scoped run actions", () => {
  const run: UnifiedExecutionRun = { ...runningRun("app:t1"), status: "succeeded" }
  const delivery = { status: "delivered", eventType: "complete", channels: [], updatedAt: 42 }
  const cancelExecution = jest.fn()
  const resendExecutionNotification = jest.fn()
  const setup = (scopedRuns: UnifiedExecutionRun[] = [run], visibleItems = ["app:t1"]) =>
    renderHook(() =>
      useSchedulerRunActions({
        scopedItemIds: new Set(visibleItems),
        scopedRuns,
        cancelExecution,
        resendExecutionNotification,
      })
    ).result.current

  const reviewed: UnifiedExecutionRun = {
    ...run,
    unifiedId: "app:manual-same",
    runRevision: "first",
    origin: { ...run.origin, nativeId: "manual-same" },
  }

  it.each([
    ["another admission", { runRevision: "replacement" }],
    ["another task still visible", { itemUnifiedId: "app:t2" }],
    ["an unversioned replacement", { runRevision: undefined }],
  ] as const)(
    "T051 rejects stale history actions on %s under a reused ID",
    async (_label, changed) => {
      cancelExecution.mockResolvedValue({ cancelled: true })
      resendExecutionNotification.mockResolvedValue({ ok: true, delivery })
      const actions = setup([{ ...reviewed, ...changed }], ["app:t1", "app:t2"])
      await actions.handleCancelRun(reviewed)
      await actions.handleResendNotification(reviewed)
      expect(cancelExecution).not.toHaveBeenCalled()
      expect(resendExecutionNotification).not.toHaveBeenCalled()
      expect(toastMock.error).toHaveBeenCalledTimes(2)
      expect(toastMock.success).not.toHaveBeenCalled()
    }
  )

  it("T051 refuses a legacy row when a replacement carries a new revision", async () => {
    cancelExecution.mockResolvedValue({ cancelled: true })
    resendExecutionNotification.mockResolvedValue({ ok: true, delivery })
    const actions = setup([reviewed])
    const old = { ...reviewed, runRevision: undefined }
    await actions.handleCancelRun(old)
    await actions.handleResendNotification(old)
    expect(cancelExecution).not.toHaveBeenCalled()
    expect(resendExecutionNotification).not.toHaveBeenCalled()
  })

  it.each(["app", "plugin", "connector"] as const)(
    "T095/T108 pins standalone %s history actions after the recent list rolls off",
    async (kind) => {
      const selected = {
        ...reviewed,
        kind,
        unifiedId: kind + ":manual-same",
        itemUnifiedId: kind + ":t1",
      }
      cancelExecution.mockResolvedValue({ cancelled: true })
      resendExecutionNotification.mockResolvedValue({ ok: true, delivery })
      const actions = setup([], [selected.itemUnifiedId])
      await actions.handleCancelRun(selected)
      await actions.handleResendNotification(selected)
      expect(cancelExecution).toHaveBeenCalledWith(
        "manual-same",
        "t1",
        kind === "connector",
        "first"
      )
      expect(resendExecutionNotification).toHaveBeenCalledWith(
        "manual-same",
        {
          expectedTaskId: "t1",
          failedOnly: true,
          expectedRunRevision: "first",
        },
        kind === "connector"
      )
    }
  )

  it("T108 uses the current revision when cancelling from overview and keeps legacy calls unchanged", async () => {
    cancelExecution.mockResolvedValue({ cancelled: true })
    const actions = setup([reviewed, run])
    actions.handleCancelRunId(reviewed.unifiedId)
    await actions.handleCancelRun(run)
    expect(cancelExecution.mock.calls).toEqual([
      ["manual-same", "t1", false, "first"],
      ["r1", "t1", false],
    ])
  })

  it("does not report a delivery failure when approval to resend is dismissed", async () => {
    resendExecutionNotification.mockRejectedValueOnce(new SchedulerApprovalCancelledError())
    await setup().handleResendNotification(run)
    expect(resendExecutionNotification).toHaveBeenCalledTimes(1)
    expect(toastMock.error).not.toHaveBeenCalled()
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(toastMock.info).not.toHaveBeenCalled()
  })

  it.each([
    ["target-changed", "The notification destination changed"],
    ["no-failed-channels", "No failed channels to retry"],
  ])("explains why there are no eligible channels for %s", async (skipReason, message) => {
    resendExecutionNotification.mockResolvedValue({
      ok: false,
      reason: "no-channels",
      skipReason,
      delivery,
    })
    await setup().handleResendNotification(run)
    expect(toastMock.info).toHaveBeenCalledWith(expect.stringContaining(message))
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("reports a skipped attempt despite an earlier delivery", async () => {
    resendExecutionNotification.mockResolvedValue({
      ok: false,
      reason: "delivery-failed",
      skipReason: "preferences",
      delivery,
      attemptDelivery: { ...delivery, status: "skipped" },
    })
    await setup().handleResendNotification(run)
    expect(resendExecutionNotification).toHaveBeenCalledWith(
      "r1",
      { expectedTaskId: "t1", failedOnly: true },
      false
    )
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(toastMock.info).toHaveBeenCalledWith(
      expect.stringContaining("Held back by your notification settings")
    )
  })

  it("shows queued instead of sent when the platform has not confirmed this attempt", async () => {
    resendExecutionNotification.mockResolvedValue({
      ok: true,
      delivery,
      attemptDelivery: { ...delivery, status: "queued" },
    })
    await setup().handleResendNotification(run)
    expect(toastMock.success).not.toHaveBeenCalled()
    expect(toastMock.info).toHaveBeenCalledWith("Queued for delivery")
  })

  it("binds the selected run to its scheduler host even when both IDs are reused", async () => {
    cancelExecution.mockResolvedValue({ cancelled: true })
    resendExecutionNotification.mockResolvedValue({ ok: true, delivery })
    const stale = setup()
    act(() => useSchedulerStore.getState().reset())
    await stale.handleResendNotification(run)
    await stale.handleCancelRun(run)
    expect(cancelExecution).not.toHaveBeenCalled()
    expect(resendExecutionNotification).not.toHaveBeenCalled()
  })

  it("rejects actions when a row belongs to another owner or source", async () => {
    const actions = setup()
    await actions.handleResendNotification({ ...run, itemUnifiedId: "app:t2" })
    await actions.handleCancelRun({
      ...run,
      origin: { tableName: "connectorAudit", nativeId: "r1" },
    })
    await actions.handleCancelRun({ ...run, origin: { ...run.origin, nativeId: "r2" } })
    expect(resendExecutionNotification).not.toHaveBeenCalled()
    expect(cancelExecution).not.toHaveBeenCalled()
  })
})

describe("task editing and occurrence requests", () => {
  const task = makeScheduledTask({ id: "T", definitionRevision: "first" })
  const stamp = {
    expectedCreatedAt: task.createdAt.toISOString(),
    expectedUpdatedAt: task.updatedAt.toISOString(),
    expectedDefinitionRevision: "first",
  }
  const slot = { ...stamp, expectedNextRunAt: task.nextRunAt!.toISOString() }
  const replacement = { ...task, definitionRevision: "second" }

  function setup() {
    const actions = {
      openDraft: jest.fn(),
      onEditClosed: jest.fn(),
      onEditRefused: jest.fn(),
      cloneTask: jest.fn(),
      updateTask: jest.fn().mockResolvedValue(null),
      rescheduleNextOccurrence: jest.fn().mockResolvedValue(null),
      skipNextOccurrence: jest.fn().mockResolvedValue(null),
      loadMoreExecutions: jest.fn(),
    }
    return {
      ...actions,
      ...renderHook((selectedAppTask) => useSchedulerTaskActions({ selectedAppTask, ...actions }), {
        initialProps: task,
      }),
    }
  }

  it("T060 only skips the displayed slot even when the same task id is reused", async () => {
    const { result, rerender, skipNextOccurrence } = setup()
    const skip = result.current.handleSkipNextOccurrence
    rerender(replacement)
    await skip()
    expect(skipNextOccurrence).toHaveBeenCalledWith(task.id, slot)
  })

  it("T079 reschedules only the slot captured when the dialog opened", async () => {
    const { result, rerender, rescheduleNextOccurrence } = setup()
    act(() => result.current.openRescheduleDialog())
    rerender(replacement)
    const moved = new Date("2031-01-01T08:00:00Z")
    await result.current.handleRescheduleNextOccurrence(moved)
    expect(rescheduleNextOccurrence).toHaveBeenCalledWith(task.id, moved, slot)
    expect(result.current.reschedulingTask).toBe(task)
    expect(toastMock.success).not.toHaveBeenCalled()
  })

  it("T066 keeps the deadline and the occurrence from the same reviewed task", async () => {
    const { result, rerender, rescheduleNextOccurrence } = setup()
    const nextRunAt = new Date(2030, 5, 5, 10, 30)
    const endAt = new Date(2030, 5, 5, 11)
    rerender({ ...task, trigger: { type: "once", runAt: nextRunAt }, nextRunAt, endAt })
    act(() => result.current.openRescheduleDialog())
    rerender({ ...replacement, endAt: new Date(2030, 5, 5, 12) })
    expect(result.current.reschedulingTask).toMatchObject({ nextRunAt, endAt })
    const moved = new Date(2030, 5, 5, 10, 59)
    await result.current.handleRescheduleNextOccurrence(moved)
    expect(rescheduleNextOccurrence).toHaveBeenCalledWith(task.id, moved, {
      ...stamp,
      expectedNextRunAt: nextRunAt.toISOString(),
    })
  })

  it.each(["saved", "refused", "interrupted"])(
    "T055 keeps a newer editor independent from a delayed %s response",
    async (outcome) => {
      const { result, rerender, updateTask, onEditClosed, onEditRefused } = setup()
      const saving = Promise.withResolvers<typeof task | null>()
      updateTask.mockReturnValueOnce(saving.promise)
      act(() => result.current.openEditSheet())
      let pending!: Promise<void>
      act(() => {
        pending = result.current.handleEditTask({ name: "Saved" })
      })
      act(() => result.current.closeTaskDialog())
      rerender(replacement)
      act(() => result.current.openEditSheet())
      const busyBeforeReply = result.current.isSavingEdit
      await act(async () => {
        if (outcome === "interrupted") saving.reject(new Error("Disconnected"))
        else saving.resolve(outcome === "saved" ? task : null)
        await pending
      })
      expect(result.current.editingTask).toBe(replacement)
      expect(onEditRefused).not.toHaveBeenCalled()
      expect(onEditClosed).toHaveBeenCalledTimes(1)
      expect(toastMock.error).not.toHaveBeenCalled()
      expect(busyBeforeReply).toBe(false)
    }
  )

  it("T055 binds the editor until dismissal, then reopens on the current revision", async () => {
    const { result, rerender, updateTask } = setup()
    act(() => result.current.openEditSheet())
    rerender(replacement)
    const patch = { name: "corrected" }
    await act(async () => result.current.handleEditTask(patch))
    expect(updateTask).toHaveBeenCalledWith(task.id, patch, { source: "user", ...stamp })
    expect(result.current.editingTask).toBe(task)
    expect(toastMock.success).not.toHaveBeenCalled()
    act(() => result.current.closeTaskDialog())
    act(() => result.current.openEditSheet())
    expect(result.current.editingTask).toBe(replacement)
    updateTask.mockResolvedValueOnce({ ...replacement, ...patch })
    await act(async () => result.current.handleEditTask(patch))
    expect(updateTask).toHaveBeenLastCalledWith(task.id, patch, {
      source: "user",
      ...stamp,
      expectedDefinitionRevision: "second",
    })
    expect(result.current.editingTask).toBeUndefined()
  })
})

it("uses one localized refusal for all occurrence and pagination operations on older hosts", async () => {
  const refused = jest
    .fn()
    .mockRejectedValue(Object.assign(new Error("old host"), { code: "unsupported-on-remote" }))
  const { result } = renderHook(() =>
    useSchedulerTaskActions({
      selectedAppTask: makeScheduledTask({ id: "T" }),
      updateTask: refused,
      openDraft: jest.fn(),
      cloneTask: jest.fn(),
      rescheduleNextOccurrence: refused,
      skipNextOccurrence: refused,
      loadMoreExecutions: refused,
    })
  )
  await result.current.handleSkipNextOccurrence()
  act(() => result.current.openRescheduleDialog())
  expect(await result.current.handleRescheduleNextOccurrence(new Date())).toBeNull()
  await result.current.handleLoadMoreRuns()
  act(() => result.current.openEditSheet())
  await act(async () => result.current.handleEditTask({ name: "New" }))
  expect(toastMock.success).not.toHaveBeenCalled()
  expect(toastMock.error).toHaveBeenCalledTimes(4)
  expect(toastMock.error).toHaveBeenCalledWith("Update the paired host to use this action.")
})

it("does not forward old occurrence actions into another managed host", async () => {
  const old = jest.fn().mockResolvedValue(null)
  const { result, unmount } = renderHook(() =>
    useSchedulerTaskActions({
      selectedAppTask: makeScheduledTask({ id: "same" }),
      updateTask: old,
      openDraft: jest.fn(),
      cloneTask: old,
      skipNextOccurrence: old,
      rescheduleNextOccurrence: old,
      loadMoreExecutions: old,
    })
  )
  act(() => result.current.openEditSheet())
  const edit = result.current.handleEditTask
  act(() => result.current.openRescheduleDialog())
  const actions = result.current
  unmount()
  useSchedulerStore.getState().reset()
  await edit({ name: "A" })
  await actions.handleSkipNextOccurrence()
  await actions.handleRescheduleNextOccurrence(new Date())
  await actions.handleCloneTask()
  await actions.handleLoadMoreRuns()
  expect(old).not.toHaveBeenCalled()
})

it.each(["app", "plugin", "connector"] as const)(
  "T033/T130 keeps the selected %s version through all four actions",
  async (kind) => {
    const src = source()
    const d = deps({ registry: { getSource: () => src } as never })
    const { result } = renderHook(() => useSchedulerItemActions(d))
    const target = {
      expectedCreatedAt: "2026-01-01T00:00:00.000Z",
      expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
      expectedDefinitionRevision: "first",
    }
    const reviewed = { limit: true, once: false }
    const selected = item({
      kind,
      unifiedId: kind + ":t1",
      actionTarget: target,
      triggerSummary: { type: "cron", remainingRuns: 0 },
      nextRunAt: 1234,
    })
    const start = {
      ...target,
      expectedNextRunAt: new Date(1234).toISOString(),
      expectedManualException: reviewed,
    }
    await act(async () => result.current.runNow(selected, reviewed))
    await act(async () => result.current.pause(selected))
    await act(async () => result.current.resume(selected))
    await act(async () => {
      await result.current.remove(selected)
    })
    if (kind === "connector") {
      expect(src.runNow).toHaveBeenCalledWith("t1", start)
      for (const fn of [src.pause, src.resume, src.delete])
        expect(fn).toHaveBeenCalledWith("t1", target)
    } else {
      expect(d.runTaskNow).toHaveBeenCalledWith("t1", {
        requestId: expect.any(String),
        target: start,
      })
      expect(d.pauseTask).toHaveBeenCalledWith("t1", target)
      expect(d.resumeTask).toHaveBeenCalledWith("t1", target, { source: "user" })
      expect(d.deleteTask).toHaveBeenCalledWith("t1", undefined, target)
    }
  }
)

it.each([
  [{ expectedUpdatedAt: "2026-01-03T00:00:00.000Z" }, true],
  [{ expectedDefinitionRevision: "next" }, false],
  [{ expectedCreatedAt: "2025-12-01T00:00:00.000Z" }, false],
] as const)(
  "T011 keeps the original request only for the same definition after %j",
  async (change, same) => {
    mockPairing = "bound-" + Object.keys(change)[0]
    const runTaskNow = jest
      .fn()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(null)
    const d = deps({ runTaskNow })
    const target = {
      expectedCreatedAt: "2026-01-01T00:00:00.000Z",
      expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
      expectedDefinitionRevision: "first",
    }
    const first = renderHook(() => useSchedulerItemActions(d))
    await act(async () => first.result.current.runNow(item({ actionTarget: target })))
    first.unmount()
    const next = renderHook(() => useSchedulerItemActions(d))
    await act(async () =>
      next.result.current.runNow(item({ actionTarget: { ...target, ...change } }))
    )
    expect(runTaskNow).toHaveBeenCalledTimes(2)
    const [a, b] = runTaskNow.mock.calls
    expect(a[1].requestId === b[1].requestId).toBe(same)
    expect(b[1].target).toEqual({
      ...target,
      ...change,
      expectedNextRunAt: null,
      expectedManualException: null,
    })
    next.unmount()
  }
)
