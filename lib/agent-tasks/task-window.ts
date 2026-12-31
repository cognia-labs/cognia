/**
 * The window of the desktop a task was given (ADR-0290 §7), at the moment a
 * person has it start or go on. An application that was closed, or the whole
 * computer, takes the window with it. Another one is never put in its place
 * without the person.
 */

import {
  desktopWindowOf,
  type DesktopWindow,
  type SessionDesktopWindow,
} from "@/lib/automation/desktop-window"
import { askForWindow } from "@/lib/automation/window-choice"
import { getAgentTask } from "@/lib/db/agent-tasks"
import { getSession, updateSession } from "@/lib/db/sessions"
import { recordListCaptureTargets } from "@/lib/skills/recording/recorder-client"
import type { AgentTask } from "@/types/agent/agent-task"
import type { ChatSession } from "@cognia/agent-config-types"

import { AgentTaskDesktopError } from "./desktop"

/** The numbers of a window are given out again, so its application counts as well. */
export async function isWindowOpen(window: DesktopWindow): Promise<boolean> {
  return (await recordListCaptureTargets()).some(
    ({ windowId, processId, appName }) =>
      windowId === window.windowId && processId === window.processId && appName === window.appName
  )
}

/** Undefined for a task without one. */
export async function windowOfTask(
  task: Pick<AgentTask, "conversationId">
): Promise<DesktopWindow | undefined> {
  const { conversationId } = task
  return (conversationId && desktopWindowOf(await getSession(conversationId))) || undefined
}

export async function assertTaskWindowOpen(task: Pick<AgentTask, "conversationId">): Promise<void> {
  const window = await windowOfTask(task)
  if (window && !(await isWindowOpen(window))) {
    throw new AgentTaskDesktopError("window-gone", window.appName)
  }
}

/** The person chose this window for the task from now on. */
export async function giveTaskWindow(taskId: string, desktopWindow: DesktopWindow): Promise<void> {
  const task = await getAgentTask(taskId)
  if (!task?.conversationId) return
  const patch: Partial<ChatSession> & SessionDesktopWindow = { desktopWindow }
  await updateSession(task.conversationId, patch)
}

/** Have the person choose another window for a task whose own is gone. False when they did not. */
export async function askForTaskWindow(taskId: string): Promise<boolean> {
  const task = await getAgentTask(taskId)
  const window = task && (await windowOfTask(task))
  if (!window) return false
  const chosen = await askForWindow({ kind: "task", title: task.title, appName: window.appName })
  if (!chosen) return false
  await giveTaskWindow(taskId, chosen)
  return true
}
