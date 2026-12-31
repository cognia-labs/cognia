"use client"

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useWaitingAgentTasks } from "@/hooks/agents/use-waiting-agent-tasks"
import {
  useAutomationConsent,
  type AutomationConsentStream,
} from "@/hooks/automation/use-automation-consent"
import type { PendingConsent } from "@/lib/automation/consent-stream"
import { isTauri } from "@/lib/tauri"
import { listCallTasks, taskAtWorkIn, tasksOfCall, type NumberedTask } from "@/lib/voice/live/tasks"

export interface CallTask extends NumberedTask {
  /** Its start waits for a free slot. */
  queued: boolean
  /** The step the desktop asks about before it makes it. */
  step?: PendingConsent
}

export interface CallTasks {
  tasks: readonly CallTask[]
  /** How many wait for the person to allow something. */
  asking: number
  /** The tasks could not be read, so nothing is known about them. */
  unread: boolean
  /** Answer what the desktop asks. */
  answerStep: AutomationConsentStream["respond"]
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
  const { queue, respond } = useAutomationConsent({ enabled: isTauri() && chatId !== null })
  const tasks = useMemo(() => {
    const steps = new Map(
      // Of several, the oldest is asked first.
      [...queue].reverse().map((step) => [taskAtWorkIn(all, step.sessionKey)?.task.id, step])
    )
    return tasksOfCall(all, since, waiting).map((entry): CallTask => {
      const step = steps.get(entry.task.id)
      return { ...entry, queued: waiting.has(entry.task.id), ...(step ? { step } : {}) }
    })
  }, [all, queue, since, waiting])
  return {
    tasks,
    asking: tasks.filter(({ approvals, step }) => approvals.length > 0 || step).length,
    unread: rows === null,
    answerStep: respond,
  }
}
