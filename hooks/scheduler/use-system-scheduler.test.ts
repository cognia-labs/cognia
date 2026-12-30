/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

const isTauriMock = jest.fn().mockReturnValue(true)
jest.mock("@/lib/tauri", () => ({
  isTauri: () => isTauriMock(),
}))

const savedOwners = jest.fn<Promise<Map<string, string | null>>, []>()
const accountActive = jest.fn()
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    pinned: () => ({
      getSystemTaskOwners: savedOwners,
      isActive: accountActive,
    }),
  },
}))

const sysSched = {
  getSystemTask: jest.fn(),
  getSchedulerCapabilities: jest.fn().mockResolvedValue(null),
  isSchedulerAvailable: jest.fn().mockResolvedValue(true),
  isSchedulerElevated: jest.fn().mockResolvedValue(false),
  listSystemTasks: jest.fn().mockResolvedValue([]),
  getPendingConfirmations: jest.fn().mockResolvedValue([]),
  createSystemTask: jest.fn(),
  updateSystemTask: jest.fn(),
  deleteSystemTask: jest.fn(),
  enableSystemTask: jest.fn(),
  disableSystemTask: jest.fn(),
  runSystemTaskNow: jest.fn(),
  confirmSystemTask: jest.fn(),
  cancelTaskConfirmation: jest.fn(),
  validateSystemTask: jest.fn(),
  requestSchedulerElevation: jest.fn(),
}

jest.mock("@/lib/native/system-scheduler", () => ({
  getSchedulerCapabilities: (...a: unknown[]) => sysSched.getSchedulerCapabilities(...a),
  isSchedulerAvailable: (...a: unknown[]) => sysSched.isSchedulerAvailable(...a),
  isSchedulerElevated: (...a: unknown[]) => sysSched.isSchedulerElevated(...a),
  listSystemTasks: (...a: unknown[]) => sysSched.listSystemTasks(...a),
  getSystemTask: (...a: unknown[]) => sysSched.getSystemTask(...a),
  getPendingConfirmations: (...a: unknown[]) => sysSched.getPendingConfirmations(...a),
  createSystemTask: (...a: unknown[]) => sysSched.createSystemTask(...a),
  updateSystemTask: (...a: unknown[]) => sysSched.updateSystemTask(...a),
  deleteSystemTask: (...a: unknown[]) => sysSched.deleteSystemTask(...a),
  enableSystemTask: (...a: unknown[]) => sysSched.enableSystemTask(...a),
  disableSystemTask: (...a: unknown[]) => sysSched.disableSystemTask(...a),
  runSystemTaskNow: (...a: unknown[]) => sysSched.runSystemTaskNow(...a),
  confirmSystemTask: (...a: unknown[]) => sysSched.confirmSystemTask(...a),
  cancelTaskConfirmation: (...a: unknown[]) => sysSched.cancelTaskConfirmation(...a),
  validateSystemTask: (...a: unknown[]) => sysSched.validateSystemTask(...a),
  requestSchedulerElevation: (...a: unknown[]) => sysSched.requestSchedulerElevation(...a),
}))

jest.mock("@/types/scheduler", () => ({
  isTaskOperationSuccess: (r: { status?: string }) => r?.status === "success",
  isConfirmationRequired: (r: { status?: string }) => r?.status === "confirmation_required",
  isTaskOperationError: (r: { status?: string }) => r?.status === "error",
}))

import type { SystemTask } from "@/types/scheduler"
import { toUnifiedSystemTask } from "@/lib/scheduler/sources/system-source"
import { useSystemScheduler } from "./use-system-scheduler"

const systemTask: SystemTask = {
  id: "t1",
  name: "Backup",
  tags: [],
  trigger: { type: "interval", seconds: 60 },
  action: { type: "run_command", command: "echo", args: ["hello"] },
  run_level: "user",
  requires_admin: false,
  metadata_state: "full",
  status: "enabled",
}

beforeEach(() => {
  isTauriMock.mockReset().mockReturnValue(true)
  Object.values(sysSched).forEach((fn) => (fn as jest.Mock).mockReset())
  sysSched.getSchedulerCapabilities.mockResolvedValue(null)
  sysSched.isSchedulerAvailable.mockResolvedValue(true)
  sysSched.isSchedulerElevated.mockResolvedValue(false)
  sysSched.listSystemTasks.mockResolvedValue([])
  savedOwners.mockReset().mockResolvedValue(new Map())
  accountActive.mockReset().mockReturnValue(true)
  sysSched.getSystemTask.mockImplementation(async (id: string) => ({ ...systemTask, id }))
  sysSched.getPendingConfirmations.mockResolvedValue([])
})

describe("useSystemScheduler", () => {
  it("non-Tauri: refresh is a no-op", async () => {
    isTauriMock.mockReturnValue(false)
    const { result } = renderHook(() => useSystemScheduler())
    await act(async () => {
      await result.current.refresh()
    })
    expect(sysSched.listSystemTasks).not.toHaveBeenCalled()
  })

  it("loads capabilities, tasks, and pending queue on mount", async () => {
    sysSched.listSystemTasks.mockResolvedValue([systemTask])
    sysSched.getPendingConfirmations.mockResolvedValue([
      { confirmation_id: "c1", task_id: "t1", created_at: "2026-01-01" },
    ])
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    expect(result.current.pendingConfirmation?.confirmation_id).toBe("c1")
  })

  it("createTask success path adds task and refreshes", async () => {
    sysSched.createSystemTask.mockResolvedValueOnce({
      status: "success",
      task: { id: "t1", name: "X" },
    })
    // refresh() fetches tasks again — return the new task so the final list
    // reflects the optimistic insert.
    sysSched.listSystemTasks.mockResolvedValueOnce([])
    sysSched.listSystemTasks.mockResolvedValueOnce([{ id: "t1", name: "X" }])
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let resp: unknown
    await act(async () => {
      resp = await result.current.createTask({} as never)
    })
    expect(resp).toMatchObject({ status: "success" })
    expect(result.current.tasks).toHaveLength(1)
  })

  it("createTask error path surfaces error", async () => {
    sysSched.createSystemTask.mockResolvedValueOnce({
      status: "error",
      message: "perm denied",
    })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.createTask({} as never)
    })
    expect(result.current.error).toBe("perm denied")
  })

  it("createTask confirmation-required refreshes the queue", async () => {
    sysSched.createSystemTask.mockResolvedValueOnce({
      status: "confirmation_required",
      confirmation: { confirmation_id: "c2", operation: "create" },
    })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    sysSched.getPendingConfirmations.mockResolvedValueOnce([
      { confirmation_id: "c2", task_id: "t-future", created_at: "2026-01-02" },
    ])
    await act(async () => {
      await result.current.createTask({} as never)
    })
    expect(result.current.pendingConfirmation?.confirmation_id).toBe("c2")
  })

  it("createTask thrown error is normalized", async () => {
    sysSched.createSystemTask.mockRejectedValueOnce(new Error("ipc-down"))
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let resp: unknown
    await act(async () => {
      resp = await result.current.createTask({} as never)
    })
    expect(resp).toEqual({ status: "error", message: "ipc-down" })
  })

  it("T080 refuses direct edits and destructive actions on an untagged mirror", async () => {
    const row = { ...systemTask, metadata_state: "degraded" }
    sysSched.listSystemTasks.mockResolvedValue([row])
    sysSched.getSystemTask.mockResolvedValue(row)
    savedOwners.mockResolvedValue(new Map([["t1", "local-app"]]))
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    await act(async () => {
      expect(await result.current.updateTask("t1", {} as never)).toMatchObject({
        status: "error",
        message: "Manage this system schedule from its app task.",
      })
      expect(await result.current.deleteTask("t1")).toBe(false)
      expect(await result.current.enableTask("t1")).toBe(false)
      expect(await result.current.disableTask("t1")).toBe(false)
      expect(await result.current.runTaskNow("t1")).toMatchObject({ success: false })
      expect(await result.current.duplicateTask("t1")).toBeNull()
      expect(await result.current.recreateTask("t1")).toMatchObject({ status: "error" })
    })
    for (const action of [
      sysSched.updateSystemTask,
      sysSched.deleteSystemTask,
      sysSched.enableSystemTask,
      sysSched.disableSystemTask,
      sysSched.runSystemTaskNow,
      sysSched.createSystemTask,
    ])
      expect(action).not.toHaveBeenCalled()
  })

  it("T080 blocks an in-flight edit if the active account changes", async () => {
    const entered = Promise.withResolvers<void>()
    const read = Promise.withResolvers<unknown>()
    sysSched.getSystemTask.mockImplementation(() => {
      entered.resolve()
      return read.promise
    })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.isAvailable).toBe(true))
    await act(async () => {
      const operation = result.current.updateTask("t1", {} as never)
      await entered.promise
      accountActive.mockReturnValue(false)
      read.resolve({ ...systemTask, tags: ["personal"] })
      await expect(operation).resolves.toMatchObject({
        status: "error",
        message: expect.stringMatching(/account changed/),
      })
    })
    expect(sysSched.updateSystemTask).not.toHaveBeenCalled()
  })

  it("T061 rejects a duplicate start in the direct system hook too", async () => {
    sysSched.getSystemTask.mockResolvedValue({
      ...systemTask,
      status: "running",
    })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.isAvailable).toBe(true))
    await act(async () => {
      expect(await result.current.runTaskNow("t1")).toEqual({
        success: false,
        error: "This task is already running.",
      })
    })
    expect(sysSched.runSystemTaskNow).not.toHaveBeenCalled()
  })

  it("keeps an open editor bound to the task reviewed before a refresh", async () => {
    const reviewed = { ...systemTask, registration_revision: "original" }
    const replacement = { ...systemTask, registration_revision: "replacement" }
    sysSched.listSystemTasks.mockResolvedValue([replacement])
    sysSched.getSystemTask.mockResolvedValue(replacement)
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.tasks).toEqual([replacement]))
    await act(async () => {
      await expect(
        result.current.updateTask(
          "t1",
          {} as never,
          false,
          toUnifiedSystemTask(reviewed).systemTarget
        )
      ).resolves.toEqual({
        status: "error",
        message: "The task changed. Refresh the schedule and reopen the task.",
      })
    })
    expect(sysSched.updateSystemTask).not.toHaveBeenCalled()
  })

  it("binds direct commands to the reviewed registration and localizes a late conflict", async () => {
    const row = { ...systemTask, registration_revision: "original" }
    sysSched.listSystemTasks.mockResolvedValue([row])
    sysSched.getSystemTask.mockResolvedValue(row)
    sysSched.updateSystemTask.mockResolvedValue({ status: "error", message: "system_task_changed" })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.tasks).toEqual([row]))
    await act(async () => {
      await expect(result.current.updateTask("t1", {} as never)).resolves.toEqual({
        status: "error",
        message: "The task changed. Refresh the schedule and reopen the task.",
      })
      await result.current.disableTask("t1")
      await result.current.runTaskNow("t1")
    })
    expect(sysSched.updateSystemTask).toHaveBeenCalledWith("t1", {}, false, "original")
    expect(sysSched.disableSystemTask).toHaveBeenCalledWith("t1", "original")
    expect(sysSched.runSystemTaskNow).toHaveBeenCalledWith("t1", "original")
    sysSched.getSystemTask.mockResolvedValue({ ...row, registration_revision: "replacement" })
    await act(async () => {
      expect(await result.current.deleteTask("t1")).toBe(false)
    })
    expect(sysSched.deleteSystemTask).not.toHaveBeenCalled()
  })

  it("updateTask success path updates the matching task", async () => {
    sysSched.listSystemTasks.mockResolvedValueOnce([{ id: "t1", name: "Old" }])
    sysSched.updateSystemTask.mockResolvedValueOnce({
      status: "success",
      task: { id: "t1", name: "New" },
    })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    await act(async () => {
      await result.current.updateTask("t1" as never, {} as never)
    })
    expect(sysSched.updateSystemTask).toHaveBeenCalledWith("t1", expect.anything(), false)
  })

  it("deleteTask refreshes when successful", async () => {
    sysSched.deleteSystemTask.mockResolvedValueOnce(true)
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let ok: boolean | undefined
    await act(async () => {
      ok = await result.current.deleteTask("t1" as never)
    })
    expect(ok).toBe(true)
  })

  it("does not restore a deleted task when the first list read finishes last", async () => {
    const first = Promise.withResolvers<unknown[]>()
    sysSched.listSystemTasks.mockReturnValueOnce(first.promise)
    sysSched.deleteSystemTask.mockResolvedValueOnce(true)
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(sysSched.listSystemTasks).toHaveBeenCalledTimes(1))
    await act(async () => {
      await result.current.deleteTask("old" as never)
      first.resolve([{ id: "old" }])
    })
    expect(sysSched.listSystemTasks).toHaveBeenCalledTimes(2)
    expect(result.current.tasks).toEqual([])
  })

  it("ignores old refresh errors and loading changes while a newer read is pending", async () => {
    const first = Promise.withResolvers<unknown[]>()
    const next = Promise.withResolvers<unknown[]>()
    sysSched.listSystemTasks.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(sysSched.listSystemTasks).toHaveBeenCalledTimes(1))
    await act(async () => {
      void result.current.refresh()
    })
    await act(async () => {
      first.reject(new Error("old"))
    })
    expect(result.current.error).toBeNull()
    expect(result.current.loading).toBe(true)
    await act(async () => {
      next.resolve([])
    })
    expect(result.current.loading).toBe(false)
  })

  it("deleteTask error returns false", async () => {
    sysSched.deleteSystemTask.mockRejectedValueOnce(new Error("locked"))
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let ok: boolean | undefined
    await act(async () => {
      ok = await result.current.deleteTask("t1" as never)
    })
    expect(ok).toBe(false)
    expect(result.current.error).toBe("locked")
  })

  it("enableTask / disableTask happy path", async () => {
    sysSched.enableSystemTask.mockResolvedValueOnce(true)
    sysSched.disableSystemTask.mockResolvedValueOnce(true)
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.enableTask("t1" as never)
      await result.current.disableTask("t1" as never)
    })
    expect(sysSched.enableSystemTask).toHaveBeenCalledWith("t1")
    expect(sysSched.disableSystemTask).toHaveBeenCalledWith("t1")
  })

  it("runTaskNow returns the manager result", async () => {
    sysSched.runSystemTaskNow.mockResolvedValueOnce({ success: true })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let runRes: unknown
    await act(async () => {
      runRes = await result.current.runTaskNow("t1" as never)
    })
    expect(runRes).toEqual({ success: true })
  })

  it("runTaskNow normalizes thrown errors", async () => {
    sysSched.runSystemTaskNow.mockRejectedValueOnce(new Error("blocked"))
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let runRes: unknown
    await act(async () => {
      runRes = await result.current.runTaskNow("t1" as never)
    })
    expect(runRes).toEqual({ success: false, error: "blocked" })
  })

  it("validateTask passes through to native validator", async () => {
    sysSched.validateSystemTask.mockResolvedValueOnce({ valid: true })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let validation: unknown
    await act(async () => {
      validation = await result.current.validateTask({} as never)
    })
    expect(validation).toEqual({ valid: true })
  })

  it("requestElevation returns native result; surfaces errors", async () => {
    sysSched.requestSchedulerElevation.mockResolvedValueOnce(true)
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let granted: boolean | undefined
    await act(async () => {
      granted = await result.current.requestElevation()
    })
    expect(granted).toBe(true)
    sysSched.requestSchedulerElevation.mockRejectedValueOnce(new Error("denied"))
    await act(async () => {
      granted = await result.current.requestElevation()
    })
    expect(granted).toBe(false)
    expect(result.current.error).toBe("denied")
  })

  it("duplicateTask returns null when task is missing, otherwise (copy)", async () => {
    sysSched.listSystemTasks.mockResolvedValueOnce([
      {
        id: "t1",
        name: "Backup",
        description: "d",
        trigger: { kind: "daily" },
        action: { kind: "exec" },
        run_level: "user",
        tags: ["x"],
      },
    ])
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    sysSched.getSystemTask.mockResolvedValue(result.current.tasks[0])
    let dup: unknown
    await act(async () => {
      dup = await result.current.duplicateTask("missing" as never)
    })
    expect(dup).toBeNull()
    await act(async () => {
      dup = await result.current.duplicateTask("t1" as never)
    })
    expect((dup as { name: string }).name).toBe("Backup (copy)")
  })

  it("recreateTask: missing task returns error", async () => {
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    let res: unknown
    await act(async () => {
      res = await result.current.recreateTask("missing" as never)
    })
    expect(res).toEqual({ status: "error", message: "Task not found" })
  })

  it("recreateTask surfaces replacement failure and preserves the original registration", async () => {
    sysSched.listSystemTasks.mockResolvedValueOnce([
      {
        id: "t1",
        name: "X",
        description: "",
        trigger: {},
        action: {},
        run_level: "user",
        tags: [],
      },
    ])
    sysSched.updateSystemTask.mockResolvedValueOnce({
      status: "error",
      message: "Registration refused",
    })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    sysSched.getSystemTask.mockResolvedValueOnce(result.current.tasks[0])
    let res: unknown
    await act(async () => {
      res = await result.current.recreateTask("t1" as never)
    })
    expect(res).toEqual({ status: "error", message: "Registration refused" })
    expect(sysSched.deleteSystemTask).not.toHaveBeenCalled()
    expect(sysSched.createSystemTask).not.toHaveBeenCalled()
    expect(result.current.tasks[0]?.name).toBe("X")
  })

  it("re-registers a degraded task without deleting its active registration first", async () => {
    const task = {
      id: "t1",
      name: "Backup",
      status: "disabled",
      metadata_state: "degraded",
      trigger: { type: "interval", seconds: 120 },
      action: { type: "run_command", command: "echo" },
      run_level: "user",
      tags: [],
    }
    sysSched.listSystemTasks.mockResolvedValue([task])
    sysSched.getSystemTask.mockResolvedValue(task)
    sysSched.updateSystemTask.mockResolvedValue({ status: "success", task })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.tasks).toHaveLength(1))
    await act(async () => {
      await expect(result.current.recreateTask("t1")).resolves.toEqual({ status: "success", task })
    })
    expect(sysSched.updateSystemTask).toHaveBeenCalledWith(
      "t1",
      expect.objectContaining({
        name: "Backup",
        action: task.action,
        trigger: task.trigger,
      }),
      false
    )
    expect(sysSched.deleteSystemTask).not.toHaveBeenCalled()
    expect(sysSched.createSystemTask).not.toHaveBeenCalled()
  })

  it("confirmTask happy path adds the new task to the list", async () => {
    sysSched.getPendingConfirmations.mockResolvedValueOnce([
      { confirmation_id: "c1", operation: "create" },
    ])
    sysSched.confirmSystemTask.mockResolvedValueOnce({ id: "tx", name: "TX" })
    sysSched.listSystemTasks.mockResolvedValueOnce([])
    sysSched.listSystemTasks.mockResolvedValueOnce([{ id: "tx", name: "TX" }])
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.pendingConfirmation?.confirmation_id).toBe("c1"))
    await act(async () => {
      await result.current.confirmTask("c1")
    })
    expect(result.current.tasks.some((t) => t.id === "tx")).toBe(true)
  })

  it("cancelPending without a pending confirmation is a no-op", async () => {
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.isAvailable).toBe(true))
    await act(async () => {
      await result.current.cancelPending()
    })
    expect(sysSched.cancelTaskConfirmation).not.toHaveBeenCalled()
  })

  it("clearError resets the error slot", async () => {
    sysSched.deleteSystemTask.mockRejectedValueOnce(new Error("x"))
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.loading).toBe(false))
    await act(async () => {
      await result.current.deleteTask("t1" as never)
    })
    expect(result.current.error).toBe("x")
    act(() => result.current.clearError())
    expect(result.current.error).toBeNull()
  })
})

describe("confirmation ownership", () => {
  const request = (id: string) => ({
    confirmation_id: id,
    operation: "create",
    created_at: id,
    details: { promoted_app_task_id: "app-" + id },
  })
  const registration = (id: string) => ({
    taskId: "app-" + id,
    confirmationId: id,
    taskUpdatedAt: 123,
    token: "token-" + id,
    action: {
      type: "open_url" as const,
      url: "cognia://scheduler/task/app-" + id + "?run=token-" + id,
    },
    isCurrent: jest.fn().mockResolvedValue(true),
    isCurrentHost: jest.fn().mockReturnValue(true),
    record: jest.fn().mockResolvedValue(true),
  })
  it("does not issue an OS confirmation after the app owner switched during review", async () => {
    const a = registration("a")
    a.isCurrent.mockImplementation(async () => {
      a.isCurrentHost.mockReturnValue(false)
      return true
    })
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.isAvailable).toBe(true))
    sysSched.getPendingConfirmations.mockResolvedValue([request("a")])
    await act(async () => {
      await result.current.queuePromotion(a)
    })
    await act(async () => {
      expect(await result.current.confirmPending()).toBe("failed")
    })
    expect(sysSched.confirmSystemTask).not.toHaveBeenCalled()
    expect(a.record).not.toHaveBeenCalled()
  })

  it("forwards a confirmed registration for cleanup without refreshing a different owner", async () => {
    const a = registration("a")
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.isAvailable).toBe(true))
    sysSched.getPendingConfirmations.mockResolvedValue([request("a")])
    await act(async () => {
      await result.current.queuePromotion(a)
    })
    sysSched.listSystemTasks.mockClear()
    sysSched.confirmSystemTask.mockImplementationOnce(async () => {
      a.isCurrentHost.mockReturnValue(false)
      return {
        id: "native-a",
        registration_revision: "reviewed",
        tags: ["cognia-promoted", "cognia-task:app-a"],
        action: a.action,
      }
    })
    a.record.mockResolvedValueOnce(false)
    await act(async () => {
      expect(await result.current.confirmPending()).toBe("failed")
    })
    expect(a.record).toHaveBeenCalledWith("native-a", "reviewed")
    expect(sysSched.listSystemTasks).not.toHaveBeenCalled()
  })

  it("T080 requires an exact non-mirror target also when confirming by ID", async () => {
    const pending = { confirmation_id: "c", operation: "update", details: {} }
    sysSched.getPendingConfirmations.mockResolvedValue([pending])
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.pendingConfirmation?.confirmation_id).toBe("c"))
    await act(async () => {
      await expect(result.current.confirmTask("c")).resolves.toBeNull()
      await expect(result.current.confirmTask("other")).resolves.toBeNull()
    })
    sysSched.getPendingConfirmations.mockResolvedValue([{ ...pending, target_task_id: "os" }])
    await act(async () => {
      await result.current.refresh()
    })
    sysSched.getSystemTask.mockResolvedValue({
      ...systemTask,
      id: "os",
      tags: ["cognia-promoted", "cognia-task:app"],
    })
    await act(async () => {
      await expect(result.current.confirmTask("c")).resolves.toBeNull()
    })
    expect(sysSched.confirmSystemTask).not.toHaveBeenCalled()
  })

  it("T080 re-reads the pending update target before confirmation", async () => {
    const pending = {
      confirmation_id: "c1",
      operation: "update",
      target_task_id: "os",
      details: {},
    }
    sysSched.getPendingConfirmations.mockResolvedValue([pending])
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.pendingConfirmation?.confirmation_id).toBe("c1"))
    sysSched.getSystemTask.mockResolvedValue({
      ...systemTask,
      id: "os",
      metadata_state: "degraded",
    })
    savedOwners.mockResolvedValueOnce(new Map([["os", "owner"]]))
    await act(async () => {
      expect(await result.current.confirmPending()).toBe("failed")
    })
    expect(sysSched.confirmSystemTask).not.toHaveBeenCalled()
    sysSched.confirmSystemTask.mockResolvedValue({ id: "os" })
    await act(async () => {
      expect(await result.current.confirmPending()).toBe("confirmed")
    })
    expect(sysSched.confirmSystemTask).toHaveBeenCalledTimes(1)
    expect(sysSched.confirmSystemTask).toHaveBeenCalledWith("c1")
  })

  it("keeps a pending list read when a promotion refreshes only the confirmation queue", async () => {
    const first = Promise.withResolvers<unknown[]>()
    sysSched.listSystemTasks.mockReturnValueOnce(first.promise)
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(sysSched.listSystemTasks).toHaveBeenCalledTimes(1))
    sysSched.getPendingConfirmations.mockResolvedValueOnce([request("a")])
    await act(async () => {
      await result.current.queuePromotion(registration("a"))
      first.resolve([{ id: "still-here" }])
    })
    expect(result.current.tasks).toEqual([{ id: "still-here" }])
    expect(result.current.pendingConfirmation?.confirmation_id).toBe("a")
  })
  it("pairs independent promotions by request ID through reverse arrival and cancellation", async () => {
    const a = registration("a"),
      b = registration("b")
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(sysSched.getPendingConfirmations).toHaveBeenCalled())
    sysSched.getPendingConfirmations.mockResolvedValue([request("a"), request("b")])
    await act(async () => {
      await result.current.queuePromotion(b)
    })
    expect(result.current.pendingConfirmation?.confirmation_id).toBe("b")
    await act(async () => {
      await result.current.queuePromotion(a)
    })
    expect(result.current.pendingConfirmation?.confirmation_id).toBe("b")
    sysSched.cancelTaskConfirmation.mockResolvedValue(true)
    sysSched.getPendingConfirmations.mockResolvedValue([request("a")])
    await act(async () => {
      await result.current.cancelPending()
    })
    expect(sysSched.cancelTaskConfirmation).toHaveBeenCalledWith("b")
    expect(result.current.pendingConfirmation?.confirmation_id).toBe("a")
    sysSched.confirmSystemTask.mockResolvedValue({
      id: "native-a",
      registration_revision: "revision-a",
      registration_identity: "approved-definition",
      tags: ["cognia-promoted", "cognia-task:app-a"],
      action: a.action,
    })
    sysSched.getPendingConfirmations.mockResolvedValue([])
    await act(async () => {
      expect(await result.current.confirmPending()).toBe("promoted")
    })
    expect(sysSched.confirmSystemTask).toHaveBeenCalledWith("a")
    expect(a.record).toHaveBeenCalledWith("native-a", "revision-a", "approved-definition")
    expect(b.record).not.toHaveBeenCalled()
  })
  it("refreshes a consumed approval even if the app promotion could not be recorded", async () => {
    const a = registration("a")
    a.record.mockResolvedValueOnce(false)
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(result.current.isAvailable).toBe(true))
    sysSched.getPendingConfirmations.mockResolvedValueOnce([request("a")])
    await act(async () => {
      await result.current.queuePromotion(a)
    })
    sysSched.confirmSystemTask.mockResolvedValueOnce({
      id: "native-a",
      tags: ["cognia-promoted", "cognia-task:app-a"],
      action: a.action,
    })
    sysSched.getPendingConfirmations.mockResolvedValue([])
    await act(async () => {
      await expect(result.current.confirmPending()).resolves.toBe("failed")
    })
    expect(a.record).toHaveBeenCalledWith("native-a")
    expect(result.current.pendingConfirmation).toBeNull()
  })

  it("refuses orphaned, stale and incorrectly targeted requests before native creation", async () => {
    const { result } = renderHook(() => useSystemScheduler())
    await waitFor(() => expect(sysSched.getPendingConfirmations).toHaveBeenCalled())
    const a = registration("a")
    sysSched.getPendingConfirmations.mockResolvedValue([request("a")])
    await act(async () => {
      await result.current.refresh()
    })
    await act(async () => {
      expect(await result.current.confirmPending()).toBe("failed")
    })
    a.isCurrent.mockResolvedValueOnce(false)
    await act(async () => {
      await result.current.queuePromotion(a)
    })
    await act(async () => {
      expect(await result.current.confirmPending()).toBe("failed")
    })
    sysSched.getPendingConfirmations.mockResolvedValue([
      { ...request("a"), operation: "update", target_task_id: "another" },
    ])
    await act(async () => {
      await result.current.refresh()
    })
    await act(async () => {
      expect(await result.current.confirmPending()).toBe("failed")
    })
    expect(sysSched.confirmSystemTask).not.toHaveBeenCalled()
    expect(a.record).not.toHaveBeenCalled()
  })
})
