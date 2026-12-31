"use client"

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import type { AgentTask } from "@/types/agent/agent-task"

/**
 * The tasks that were started and wait for a free slot. The queue is kept by
 * the computer that runs them, so a phone sees none.
 */
export function useWaitingAgentTasks(tasks: readonly AgentTask[]): ReadonlySet<string> {
  const startable = tasks.filter(
    (task) => task.scheduledTaskId && (task.status === "pending" || task.status === "failed")
  )
  const key = startable.map((task) => task.scheduledTaskId).join()
  const starts = useLiveQuery(() => schedulerDb.getWaitingStarts(key ? key.split(",") : []), [key])
  const waiting = startable
    .filter((task) => starts?.has(task.scheduledTaskId!))
    .map((task) => task.id)
    .join()
  return useMemo(() => new Set(waiting ? waiting.split(",") : []), [waiting])
}
