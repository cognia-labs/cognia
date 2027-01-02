import { TAKEOVER_EVENT, type TakeoverEvent } from "@/lib/automation/desktop-window"
import { getAgentTaskAttempt } from "@/lib/db/agent-tasks"
import { transport } from "@/lib/tauri"
import { loggers } from "@cognia/logging"
import type { AgentTask } from "@/types/agent/agent-task"

import { tasksOnDesktop } from "./desktop"
import { performAssistantGesture } from "./dispatch"

/** The person took the desktop back. The host has taken the hands of the work off already. */
export interface Takeover extends Pick<TakeoverEvent, "cause"> {
  conversationId: string
  /** The task that worked there. Absent when it was a turn the person wrote themself. */
  task?: AgentTask
  /**
   * What the task does now. `stopping`: its agent has not stopped yet, and the
   * task is paused once it has. `ended`: it was over before it could be paused.
   */
  now?: "paused" | "stopping" | "ended" | "not-paused"
}

/** The task whose agent the person took over from, if it is still at that work. */
async function taskAtWork(event: TakeoverEvent): Promise<AgentTask | undefined> {
  const task = (await tasksOnDesktop()).find(
    ({ conversationId, status }) => conversationId === event.sessionKey && status === "in_progress"
  )
  // An attempt that began after the run is other work in the same conversation.
  const attempt = task?.activeAttemptId && (await getAgentTaskAttempt(task.activeAttemptId))
  return attempt && (attempt.startedAt ?? attempt.createdAt) > event.runStartedAt ? undefined : task
}

async function pause(task: AgentTask): Promise<Takeover["now"]> {
  const outcome = await performAssistantGesture({
    taskId: task.id,
    gesture: { kind: "move", to: "paused" },
    by: { kind: "human" },
    confirmed: true,
  })
  if (outcome.ok) return "paused"
  if (outcome.reason === "still-running") return "stopping"
  return outcome.reason === "ended-first" ? "ended" : "not-paused"
}

async function settle(event: TakeoverEvent): Promise<Takeover> {
  const taken: Takeover = { conversationId: event.sessionKey, cause: event.cause }
  try {
    taken.task = await taskAtWork(event)
    if (taken.task) taken.now = await pause(taken.task)
  } catch (error) {
    loggers.scheduler.error("desktop takeover: the task could not be paused", error)
    taken.now = "not-paused"
  }
  return taken
}

const listeners = new Set<(taken: Takeover) => void>()
let leave: (() => void) | undefined

/**
 * Hear what became of the work whenever the person takes the desktop back. The
 * task is paused once, however many listen.
 */
export function onTakeover(listener: (taken: Takeover) => void): () => void {
  listeners.add(listener)
  leave ??= transport.subscribe<TakeoverEvent>(TAKEOVER_EVENT, (event) => {
    void settle(event).then((taken) => listeners.forEach((hear) => hear(taken)))
  })
  return () => {
    listeners.delete(listener)
    if (listeners.size) return
    leave?.()
    leave = undefined
  }
}
