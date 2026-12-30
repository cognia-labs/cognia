/**
 * useScheduler Hook
 * Main hook for interacting with the scheduler system
 */

"use client"

import { useCallback, useEffect, useRef } from "react"
import { loggers } from "@cognia/logging"
import { useActiveDatabaseEpoch } from "@/hooks/db/use-active-database-epoch"
import { activeDatabaseName } from "@/lib/db/schema"
import { executionChannelName } from "@/lib/scheduler/tab-lock"
import { useShallow } from "zustand/react/shallow"
import {
  useSchedulerStore,
  selectTasks,
  selectExecutions,
  selectStatistics,
  selectSelectedTaskId,
  selectSelectedTask,
  selectSchedulerStatus,
  selectFilter,
  selectIsLoading,
  selectError,
  selectIsInitialized,
} from "@/stores/scheduler"

export function useScheduler() {
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Targeted state selectors — avoid subscribing to the whole store object so
  // unrelated writes do not force re-renders or tear down BroadcastChannel and
  // auto-refresh timers.
  const tasks = useSchedulerStore(selectTasks)
  const executions = useSchedulerStore(selectExecutions)
  const statistics = useSchedulerStore(selectStatistics)
  const selectedTaskId = useSchedulerStore(selectSelectedTaskId)
  const selectedTask = useSchedulerStore(selectSelectedTask)
  const schedulerStatus = useSchedulerStore(selectSchedulerStatus)
  const filter = useSchedulerStore(selectFilter)
  const isLoading = useSchedulerStore(selectIsLoading)
  const error = useSchedulerStore(selectError)
  const isInitialized = useSchedulerStore(selectIsInitialized)
  const hasMoreExecutions = useSchedulerStore((s) => s.hasMoreExecutions)
  const autoRefreshInterval = useSchedulerStore((s) => s.autoRefreshInterval)

  // Stable action references grouped with shallow comparison
  const actions = useSchedulerStore(
    useShallow((s) => ({
      initialize: s.initialize,
      refreshAll: s.refreshAll,
      createTask: s.createTask,
      updateTask: s.updateTask,
      deleteTask: s.deleteTask,
      pauseTask: s.pauseTask,
      resumeTask: s.resumeTask,
      promoteTask: s.promoteTask,
      recordPromotion: s.recordPromotion,
      unpromoteTask: s.unpromoteTask,
      runTaskNow: s.runTaskNow,
      previewBackfill: s.previewBackfill,
      backfillTask: s.backfillTask,
      skipNextOccurrence: s.skipNextOccurrence,
      rescheduleNextOccurrence: s.rescheduleNextOccurrence,
      selectTask: s.selectTask,
      setFilter: s.setFilter,
      clearFilter: s.clearFilter,
      clearError: s.clearError,
      loadMoreExecutions: s.loadMoreExecutions,
      cleanupOldExecutions: s.cleanupOldExecutions,
      cancelExecution: s.cancelExecution,
      resendExecutionNotification: s.resendExecutionNotification,
      exportTasks: s.exportTasks,
      previewTaskImport: s.previewTaskImport,
      importTasks: s.importTasks,
      cloneTask: s.cloneTask,
    }))
  )
  const { initialize, refreshAll } = actions

  const start = useCallback(
    () =>
      initialize().catch((error) => {
        loggers.scheduler.error("Scheduler initialization failed", error)
      }),
    [initialize]
  )

  // Initialize on mount — store handles deduplication of concurrent calls
  useEffect(() => {
    if (!isInitialized) void start()
  }, [isInitialized, start])

  // Real-time execution status updates via BroadcastChannel (debounced)
  const databaseEpoch = useActiveDatabaseEpoch()
  const broadcastDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!isInitialized) return

    let channel: BroadcastChannel | null = null
    try {
      channel = new BroadcastChannel(executionChannelName(activeDatabaseName()))
      channel.onmessage = (event) => {
        if (event.data?.type === "execution-update") {
          // Debounce: coalesce rapid-fire updates into a single refresh
          if (broadcastDebounceRef.current) {
            clearTimeout(broadcastDebounceRef.current)
          }
          broadcastDebounceRef.current = setTimeout(() => {
            refreshAll()
            broadcastDebounceRef.current = null
          }, 300)
        }
      }
    } catch {
      // BroadcastChannel not available — fallback to polling
    }

    return () => {
      if (broadcastDebounceRef.current) {
        clearTimeout(broadcastDebounceRef.current)
      }
      try {
        channel?.close()
      } catch {
        /* ignore */
      }
    }
  }, [isInitialized, refreshAll, databaseEpoch])

  // Auto-refresh with visibility-aware polling (PERF-3)
  useEffect(() => {
    if (!isInitialized || autoRefreshInterval <= 0) return

    const startPolling = () => {
      if (intervalRef.current) clearInterval(intervalRef.current)
      intervalRef.current = setInterval(() => {
        refreshAll()
      }, autoRefreshInterval * 1000)
    }

    const stopPolling = () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
    }

    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopPolling()
      } else {
        // Refresh immediately when tab becomes visible, then restart polling
        refreshAll()
        startPolling()
      }
    }

    // Start polling only if tab is visible
    if (!document.hidden) {
      startPolling()
    }

    document.addEventListener("visibilitychange", handleVisibilityChange)

    return () => {
      stopPolling()
      document.removeEventListener("visibilitychange", handleVisibilityChange)
    }
  }, [isInitialized, autoRefreshInterval, refreshAll])

  return {
    // State
    tasks,
    executions,
    statistics,
    selectedTaskId,
    selectedTask,
    schedulerStatus,
    filter,
    isLoading,
    error,
    isInitialized,
    hasMoreExecutions,

    // Actions — store methods are stable references, no useCallback needed
    createTask: actions.createTask,
    updateTask: actions.updateTask,
    deleteTask: actions.deleteTask,
    pauseTask: actions.pauseTask,
    resumeTask: actions.resumeTask,
    promoteTask: actions.promoteTask,
    recordPromotion: actions.recordPromotion,
    unpromoteTask: actions.unpromoteTask,
    runTaskNow: actions.runTaskNow,
    previewBackfill: actions.previewBackfill,
    backfillTask: actions.backfillTask,
    skipNextOccurrence: actions.skipNextOccurrence,
    rescheduleNextOccurrence: actions.rescheduleNextOccurrence,
    selectTask: actions.selectTask,
    setFilter: actions.setFilter,
    clearFilter: actions.clearFilter,
    refresh: isInitialized ? refreshAll : start,
    clearError: actions.clearError,
    loadMoreExecutions: actions.loadMoreExecutions,
    cleanupOldExecutions: actions.cleanupOldExecutions,
    cancelExecution: actions.cancelExecution,
    resendExecutionNotification: actions.resendExecutionNotification,

    // Import/Export & Clone
    exportTasks: actions.exportTasks,
    previewTaskImport: actions.previewTaskImport,
    importTasks: actions.importTasks,
    cloneTask: actions.cloneTask,

    // Bulk Operations
  }
}
