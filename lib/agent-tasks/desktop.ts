/**
 * Board tasks that work in a window of this computer's desktop (ADR-0290 §7).
 * The conversation made for the work names the window. There is one mouse, so
 * one such task works at a time.
 */

import { desktopWindowOf } from "@/lib/automation/desktop-window"
import { getSession, getSessionsByIds } from "@/lib/db/sessions"
import { getDb } from "@/lib/db/schema"
import type { AgentTask } from "@/types/agent/agent-task"

import { hasOutstandingStart } from "./outstanding-start"

const REFUSED = {
  "desktop-busy": "Another task uses the desktop",
  "window-gone": "The window of this task is not open any more",
}

/** The task cannot use the desktop now. Nothing was started. */
export class AgentTaskDesktopError extends Error {
  constructor(
    readonly reason: keyof typeof REFUSED,
    /** The title of the task in the way, or the application whose window is gone. */
    readonly what: string
  ) {
    super(`${REFUSED[reason]}: ${what}`)
    this.name = "AgentTaskDesktopError"
  }
}

export async function worksOnDesktop(task: Pick<AgentTask, "conversationId">): Promise<boolean> {
  return Boolean(task.conversationId && desktopWindowOf(await getSession(task.conversationId)))
}

/** The tasks at work or about to start, which have a window of the desktop. */
export async function tasksOnDesktop(): Promise<AgentTask[]> {
  const open = await getDb()
    .agentTasks.where("status")
    .anyOf("in_progress", "pending")
    .filter(({ conversationId }) => conversationId !== undefined)
    .toArray()
  const windowed = new Set(
    (await getSessionsByIds(open.map(({ conversationId }) => conversationId!)))
      .filter((session) => desktopWindowOf(session))
      .map(({ id }) => id)
  )
  return open.filter(({ conversationId }) => windowed.has(conversationId!))
}

/** The other task that has the desktop, or waits for a slot to take it. */
export async function taskHoldingDesktop(
  taskId: string | undefined
): Promise<AgentTask | undefined> {
  for (const task of await tasksOnDesktop()) {
    if (task.id === taskId) continue
    if (task.status === "in_progress" || (await hasOutstandingStart(task))) return task
  }
  return undefined
}

/** Refuse the attempt of a task that needs the desktop while another one works there. */
export async function assertDesktopFree(
  task: Pick<AgentTask, "id" | "conversationId">
): Promise<void> {
  if (!(await worksOnDesktop(task))) return
  const other = await taskHoldingDesktop(task.id)
  if (other) throw new AgentTaskDesktopError("desktop-busy", other.title)
}
