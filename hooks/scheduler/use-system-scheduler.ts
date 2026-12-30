/**
 * System Scheduler Hook
 *
 * React hook for managing system-level scheduled tasks.
 * Provides state management and actions for the system scheduler.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import { normalizedSystemTaskId, promotedAppTaskId } from "@/lib/scheduler/promote-to-system"
import {
  readSystemTaskTarget,
  systemActionTarget,
  registrationArgs,
} from "@/lib/scheduler/sources/system-source"
import { isTauri } from "@/lib/tauri"
import * as systemScheduler from "@/lib/native/system-scheduler"
import { parseInvokeError } from "@/lib/tauri/command-error"
import type {
  CreateSystemTaskInput,
  SchedulerCapabilities,
  SystemTask,
  SystemTaskId,
  TaskConfirmationRequest,
  TaskOperationResponse,
  TaskRunResult,
  ValidationResult,
} from "@/types/scheduler"
import {
  isTaskOperationSuccess,
  isConfirmationRequired,
  isTaskOperationError,
} from "@/types/scheduler"

export interface UseSystemSchedulerState {
  /** Scheduler capabilities */
  capabilities: SchedulerCapabilities | null
  /** Whether scheduler is available */
  isAvailable: boolean
  /** Whether running with elevated privileges */
  isElevated: boolean
  /** List of system tasks */
  tasks: SystemTask[]
  /** Current pending confirmation */
  pendingConfirmation: TaskConfirmationRequest | null
  /** Pending confirmation queue */
  pendingConfirmations: TaskConfirmationRequest[]
  /** Loading state */
  loading: boolean
  /** Error message */
  error: string | null
}

interface PendingPromotion {
  taskId: string
  confirmationId: string
  action: CreateSystemTaskInput["action"]
  isCurrent: () => Promise<boolean>
  isCurrentHost: () => boolean
  record: (
    systemTaskId: string,
    registrationRevision?: string,
    registrationIdentity?: string
  ) => Promise<boolean>
}

export interface UseSystemSchedulerActions {
  queuePromotion: (request: PendingPromotion) => Promise<void>
  /** Refresh capabilities and task list */
  refresh: () => Promise<void>
  /** Create a new system task */
  createTask: (input: CreateSystemTaskInput, confirmed?: boolean) => Promise<TaskOperationResponse>
  /** Update an existing task */
  updateTask: (
    taskId: SystemTaskId,
    input: CreateSystemTaskInput,
    confirmed?: boolean,
    expectedTarget?: string
  ) => Promise<TaskOperationResponse>
  /** Delete a task */
  deleteTask: (taskId: SystemTaskId) => Promise<boolean>
  /** Enable a task */
  enableTask: (taskId: SystemTaskId) => Promise<boolean>
  /** Disable a task */
  disableTask: (taskId: SystemTaskId) => Promise<boolean>
  /** Run a task immediately */
  runTaskNow: (taskId: SystemTaskId) => Promise<TaskRunResult>
  /** Confirm current pending operation */
  confirmPending: () => Promise<"confirmed" | "promoted" | "failed">
  /** Confirm a specific pending confirmation by ID */
  confirmTask: (confirmationId: string) => Promise<SystemTask | null>
  /** Cancel pending confirmation */
  cancelPending: () => Promise<void>
  /** Validate task input */
  validateTask: (input: CreateSystemTaskInput) => Promise<ValidationResult>
  /** Request admin elevation */
  requestElevation: () => Promise<boolean>
  /** Get pre-filled input for duplicating a degraded task */
  duplicateTask: (taskId: SystemTaskId) => Promise<CreateSystemTaskInput | null>
  /** Re-register a degraded task in place from the current native definition. */
  recreateTask: (taskId: SystemTaskId) => Promise<TaskOperationResponse>
  /** Clear error */
  clearError: () => void
}

export type UseSystemSchedulerReturn = UseSystemSchedulerState & UseSystemSchedulerActions

function systemTaskInput(task: SystemTask): CreateSystemTaskInput {
  const { name, description, trigger, action, run_level, tags } = task
  return { name, description, trigger, action, run_level, tags }
}

/**
 * Hook for system scheduler operations
 */
export function useSystemScheduler(): UseSystemSchedulerReturn {
  const t = useTranslations("scheduler.itemActions")
  const [capabilities, setCapabilities] = useState<SchedulerCapabilities | null>(null)
  const [isAvailable, setIsAvailable] = useState(false)
  const [isElevated, setIsElevated] = useState(false)
  const [tasks, setTasks] = useState<SystemTask[]>([])
  const [pendingConfirmation, setPendingConfirmation] = useState<TaskConfirmationRequest | null>(
    null
  )
  const [pendingConfirmations, setPendingConfirmations] = useState<TaskConfirmationRequest[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const promotions = useRef(new Map<string, PendingPromotion>())
  const listRevision = useRef(0)
  const queueRevision = useRef(0)
  const syncPendingQueue = useCallback((queue: TaskConfirmationRequest[], preferred?: string) => {
    const sorted = [...queue].sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""))
    setPendingConfirmations(sorted)
    setPendingConfirmation(
      (current) =>
        sorted.find((row) => row.confirmation_id === current?.confirmation_id) ??
        sorted.find((row) => row.confirmation_id === preferred) ??
        sorted[0] ??
        null
    )
  }, [])

  const refreshPendingQueue = useCallback(
    async (preferred?: string) => {
      const revision = ++queueRevision.current
      const queue = await systemScheduler.getPendingConfirmations()
      if (queueRevision.current === revision) syncPendingQueue(queue, preferred)
    },
    [syncPendingQueue]
  )

  const queuePromotion = useCallback(
    async (request: PendingPromotion) => {
      promotions.current.set(request.confirmationId, request)
      await refreshPendingQueue(request.confirmationId)
    },
    [refreshPendingQueue]
  )

  const refresh = useCallback(async () => {
    if (!isTauri()) return
    const list = ++listRevision.current

    // Yield to a microtask so all setState calls happen asynchronously —
    // the rule against synchronous setState-in-effect is satisfied because
    // nothing here runs in the same tick as the effect body.
    await Promise.resolve()
    if (list !== listRevision.current) return
    setLoading(true)
    setError(null)

    try {
      const revision = ++queueRevision.current
      const [caps, available, elevated, taskList, pendingQueue] = await Promise.all([
        systemScheduler.getSchedulerCapabilities(),
        systemScheduler.isSchedulerAvailable(),
        systemScheduler.isSchedulerElevated(),
        systemScheduler.listSystemTasks(),
        systemScheduler.getPendingConfirmations(),
      ])

      if (list !== listRevision.current) return
      setCapabilities(caps)
      setIsAvailable(available)
      setIsElevated(elevated)
      setTasks(taskList)
      if (revision === queueRevision.current) syncPendingQueue(pendingQueue)
    } catch (err) {
      if (list === listRevision.current) setError(parseInvokeError(err).message)
    } finally {
      if (list === listRevision.current) setLoading(false)
    }
  }, [syncPendingQueue])

  // Initial load — schedule `refresh` on a microtask via Promise.then so the
  // effect body never traces synchronously into a setState. `refresh` itself
  // also yields a microtask before calling setState.
  useEffect(() => {
    if (!isTauri()) return
    Promise.resolve().then(refresh)
  }, [refresh])

  const createTask = useCallback(
    async (input: CreateSystemTaskInput, confirmed = false): Promise<TaskOperationResponse> => {
      setLoading(true)
      setError(null)

      try {
        const response = await systemScheduler.createSystemTask(input, confirmed)

        if (isTaskOperationSuccess(response)) {
          setTasks((prev) => [...prev, response.task])
          await refresh()
        } else if (isConfirmationRequired(response)) {
          await refreshPendingQueue(response.confirmation.confirmation_id)
        } else if (isTaskOperationError(response)) {
          setError(response.message)
        }

        return response
      } catch (err) {
        const message = parseInvokeError(err).message
        setError(message)
        return { status: "error", message }
      } finally {
        setLoading(false)
      }
    },
    [refresh, refreshPendingQueue]
  )

  const operationError = useCallback(
    (error: unknown) => {
      const { message } = parseInvokeError(error)
      return message === "system_task_changed" ? t("taskChanged") : message
    },
    [t]
  )

  const withStandaloneTask = useCallback(
    async <T>(
      taskId: SystemTaskId,
      action: (task: SystemTask) => Promise<T>,
      expectedTarget?: string
    ): Promise<T> => {
      const reviewed = tasks.find((task) => task.id === taskId)
      const target =
        expectedTarget ??
        (reviewed?.registration_revision ? systemActionTarget(reviewed) : undefined)
      const { task, appId, home } = await readSystemTaskTarget(taskId, systemScheduler, target)
      if (!home.isActive()) throw new Error(t("accountChanged"))
      if (!task) throw new Error(t("missingTask"))
      if (appId !== undefined) throw new Error(t("manageMirror"))
      return action(task)
    },
    [t, tasks]
  )

  const updateTask = useCallback(
    async (
      taskId: SystemTaskId,
      input: CreateSystemTaskInput | typeof systemTaskInput,
      confirmed = false,
      expectedTarget?: string
    ): Promise<TaskOperationResponse> => {
      setLoading(true)
      setError(null)

      try {
        const response = await withStandaloneTask(
          taskId,
          (task) =>
            systemScheduler.updateSystemTask(
              taskId,
              typeof input === "function" ? input(task) : input,
              confirmed,
              ...registrationArgs(task)
            ),
          expectedTarget
        )

        if (isTaskOperationSuccess(response)) {
          setTasks((prev) => prev.map((t) => (t.id === taskId ? response.task : t)))
          await refresh()
        } else if (isConfirmationRequired(response)) {
          await refreshPendingQueue(response.confirmation.confirmation_id)
        } else if (isTaskOperationError(response)) {
          const message = operationError(response.message)
          setError(message)
          return { ...response, message }
        }

        return response
      } catch (err) {
        const message = operationError(err)
        setError(message)
        return { status: "error", message }
      } finally {
        setLoading(false)
      }
    },
    [refresh, refreshPendingQueue, withStandaloneTask, operationError]
  )

  const changeSystemTask = useCallback(
    async (taskId: SystemTaskId, change: typeof systemScheduler.deleteSystemTask) => {
      setLoading(true)
      setError(null)
      try {
        const changed = await withStandaloneTask(taskId, (task) =>
          change(taskId, ...registrationArgs(task))
        )
        if (changed) await refresh()
        return changed
      } catch (err) {
        setError(operationError(err))
        return false
      } finally {
        setLoading(false)
      }
    },
    [refresh, withStandaloneTask, operationError]
  )

  const deleteTask = useCallback(
    (id: SystemTaskId) => changeSystemTask(id, systemScheduler.deleteSystemTask),
    [changeSystemTask]
  )
  const enableTask = useCallback(
    (id: SystemTaskId) => changeSystemTask(id, systemScheduler.enableSystemTask),
    [changeSystemTask]
  )
  const disableTask = useCallback(
    (id: SystemTaskId) => changeSystemTask(id, systemScheduler.disableSystemTask),
    [changeSystemTask]
  )

  const runTaskNow = useCallback(
    async (taskId: SystemTaskId): Promise<TaskRunResult> => {
      setLoading(true)
      setError(null)

      try {
        const result = await withStandaloneTask(taskId, (task) => {
          if (task.status === "running") throw new Error(t("alreadyRunning"))
          return systemScheduler.runSystemTaskNow(taskId, ...registrationArgs(task))
        })
        await refresh()
        return result
      } catch (err) {
        const message = operationError(err)
        setError(message)
        return {
          success: false,
          error: message,
        }
      } finally {
        setLoading(false)
      }
    },
    [refresh, t, withStandaloneTask, operationError]
  )

  const duplicateTask = useCallback(
    async (taskId: SystemTaskId): Promise<CreateSystemTaskInput | null> => {
      if (!tasks.some((task) => task.id === taskId)) return null
      try {
        return await withStandaloneTask(taskId, async (task) => ({
          ...systemTaskInput(task),
          name: t("copyName", { name: task.name }),
        }))
      } catch (err) {
        setError(operationError(err))
        return null
      }
    },
    [tasks, withStandaloneTask, t, operationError]
  )

  const recreateTask = useCallback(
    async (taskId: SystemTaskId): Promise<TaskOperationResponse> => {
      if (!tasks.some((task) => task.id === taskId)) {
        return { status: "error", message: t("missingTask") }
      }
      return updateTask(taskId, systemTaskInput)
    },
    [tasks, updateTask, t]
  )

  const confirmTask = useCallback(
    async (confirmationId: string): Promise<SystemTask | null> => {
      const request = pendingConfirmations.find((row) => row.confirmation_id === confirmationId)
      if (!request) return null
      const { operation, details } = request
      const target =
        request.target_task_id ?? (operation !== "create" ? request.task_id : undefined)
      if (operation === "create" && target) return null
      if (operation !== "create" && !target) return null
      const promotion = promotions.current.get(confirmationId)
      try {
        setLoading(true)
        if (promotion || details?.promoted_app_task_id) {
          if (
            !promotion ||
            operation !== "create" ||
            details?.promoted_app_task_id !== promotion.taskId ||
            !(await promotion.isCurrent()) ||
            !promotion.isCurrentHost()
          )
            return null
        }
        const confirm = async () => {
          try {
            const result = await systemScheduler.confirmSystemTask(confirmationId)
            if (
              !result ||
              (target && normalizedSystemTaskId(target) !== normalizedSystemTaskId(result.id))
            )
              return null
            if (promotion) {
              promotions.current.delete(confirmationId)
              if (
                promotedAppTaskId(result) !== promotion.taskId ||
                result.action.type !== "open_url" ||
                promotion.action.type !== "open_url" ||
                result.action.url !== promotion.action.url ||
                !(await promotion.record(
                  result.id,
                  ...(result.registration_identity
                    ? ([result.registration_revision, result.registration_identity] as const)
                    : registrationArgs(result))
                ))
              )
                return null
            }
            return result
          } finally {
            if (!promotion || promotion.isCurrentHost()) await refresh()
          }
        }
        return target ? await withStandaloneTask(target, confirm) : await confirm()
      } catch (err) {
        setError(operationError(err))
        return null
      } finally {
        setLoading(false)
      }
    },
    [refresh, pendingConfirmations, withStandaloneTask, operationError]
  )

  const confirmPending: UseSystemSchedulerActions["confirmPending"] = useCallback(async () => {
    if (!pendingConfirmation) return "failed"
    const result = await confirmTask(pendingConfirmation.confirmation_id)
    if (!result) return "failed"
    return pendingConfirmation.details?.promoted_app_task_id ? "promoted" : "confirmed"
  }, [confirmTask, pendingConfirmation])

  const cancelPending = useCallback(async () => {
    const id = pendingConfirmation?.confirmation_id
    if (!id) return
    try {
      await systemScheduler.cancelTaskConfirmation(id)
      promotions.current.delete(id)
      await refreshPendingQueue()
    } catch (err) {
      setError(parseInvokeError(err).message)
    }
  }, [pendingConfirmation, refreshPendingQueue])

  const validateTask = useCallback(
    async (input: CreateSystemTaskInput): Promise<ValidationResult> => {
      return systemScheduler.validateSystemTask(input)
    },
    []
  )

  const requestElevation = useCallback(async (): Promise<boolean> => {
    try {
      return await systemScheduler.requestSchedulerElevation()
    } catch (err) {
      setError(parseInvokeError(err).message)
      return false
    }
  }, [])

  const clearError = useCallback(() => {
    setError(null)
  }, [])

  return {
    // State
    capabilities,
    isAvailable,
    isElevated,
    tasks,
    pendingConfirmation,
    pendingConfirmations,
    loading,
    error,
    // Actions
    refresh,
    createTask,
    updateTask,
    deleteTask,
    enableTask,
    disableTask,
    runTaskNow,
    queuePromotion,
    confirmPending,
    confirmTask,
    cancelPending,
    validateTask,
    requestElevation,
    duplicateTask,
    recreateTask,
    clearError,
  }
}
