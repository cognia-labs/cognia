import { TAKEOVER_EVENT, type TakeoverEvent } from "@/lib/automation/desktop-window"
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

/** The task whose agent works in this conversation now. */
async function taskAtWorkIn(conversationId: string): Promise<AgentTask | undefined> {
  return (await tasksOnDesktop()).find(
    (task) => task.conversationId === conversationId && task.status === "in_progress"
  )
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

async function settle({ sessionKey: conversationId, cause }: TakeoverEvent): Promise<Takeover> {
  const taken: Takeover = { conversationId, cause }
  try {
    taken.task = await taskAtWorkIn(conversationId)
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
