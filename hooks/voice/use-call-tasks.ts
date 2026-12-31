"use client"

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useWaitingAgentTasks } from "@/hooks/agents/use-waiting-agent-tasks"
import { listCallTasks, tasksOfCall, type NumberedTask } from "@/lib/voice/live/tasks"

export interface CallTask extends NumberedTask {
  /** Its start waits for a free slot. */
  queued: boolean
}

export interface CallTasks {
  tasks: readonly CallTask[]
  /** The tasks could not be read, so nothing is known about them. */
  unread: boolean
}

const NONE: readonly NumberedTask[] = []

/**
 * The tasks of a call's chat that matter during the call: what still runs or
 * waits, and what changed since the call began.
 */
export function useCallTasks(chatId: string | null, since: number): CallTasks {
  // A query that throws would throw in render, so a failed look is a value.
  const rows = useLiveQuery(
    async () => (chatId ? listCallTasks(chatId).catch(() => null) : NONE),
    [chatId]
  )
  const all = rows ?? NONE
  const waiting = useWaitingAgentTasks(useMemo(() => all.map(({ task }) => task), [all]))
  const tasks = useMemo(
    () =>
      tasksOfCall(all, since, waiting).map((entry) => ({
        ...entry,
        queued: waiting.has(entry.task.id),
      })),
    [all, since, waiting]
  )
  return { tasks, unread: rows === null }
}
