/**
 * The Get started slice (ADR-0270 amendment A3): three first steps, each
 * checked against live state on the device that shows them.
 *
 * - **Open a project folder:** some workspace, not archived, has a root
 *   folder. The Default workspace a new device creates has none.
 * - **Talk in a group chat:** a group-chat conversation has a message. The
 *   built-in group chats a new device seeds give the step a place to start;
 *   with every group chat deleted, its door creates one first.
 * - **Create a scheduled task:** the scheduler holds a task the user set up.
 *   A new device's scheduler seeds the app's own upkeep (auto-archive, trash
 *   purge, provider diagnostics) and plugins add their own; neither counts.
 *
 * A step this device cannot take and has not taken is left out: a browser
 * with no folder chooser and no paired host to walk cannot open a folder, and
 * a device whose scheduled tasks run on another host cannot read them. A
 * module waiting on a step the user cannot do would never leave.
 */

import { isMaintenanceTask } from "@/lib/scheduler/maintenance-tasks"
import type { ScheduledTask } from "@/types/scheduler"

import type { GlanceStartSlice, GlanceStartStep } from "./snapshot"

export interface StartSourceInput {
  /** The desktop's folder chooser, or a paired host's filesystem to walk. */
  canOpenFolder: boolean
  /** Some workspace, not archived, has a root folder. */
  hasRootedWorkspace: boolean
  /** A group chat exists to start a conversation in. */
  hasGroupChat: boolean
  /** A group-chat conversation has at least one message. */
  groupChatStarted: boolean
  /** Scheduled tasks run on this device, so their table is readable here. */
  schedulerLocal: boolean
  /** The scheduler holds a task the user set up ({@link isUserScheduledTask}). */
  hasScheduledTask: boolean
}

/**
 * Whether a scheduled task is one the user set up: not the app's own upkeep
 * (`isMaintenanceTask`, which a new device's scheduler seeds on first start)
 * and not one a plugin created. A task an agent created in the user's
 * conversation counts: the user asked for it.
 */
export function isUserScheduledTask(
  task: Pick<ScheduledTask, "type" | "tags" | "createdBy">
): boolean {
  if (isMaintenanceTask(task)) return false
  return task.createdBy?.kind !== "plugin"
}

export function buildStartSlice(input: StartSourceInput, now: number): GlanceStartSlice {
  const steps: GlanceStartStep[] = []
  if (input.hasRootedWorkspace || input.canOpenFolder) {
    steps.push({ id: "folder", done: input.hasRootedWorkspace })
  }
  steps.push({
    id: "group-chat",
    done: input.groupChatStarted,
    create: !input.hasGroupChat && !input.groupChatStarted,
  })
  if (input.schedulerLocal) {
    steps.push({ id: "schedule", done: input.hasScheduledTask })
  }
  return { updatedAt: now, steps }
}

/** How many steps are done, and how many are listed. */
export function startProgress(slice: GlanceStartSlice): { done: number; total: number } {
  return {
    done: slice.steps.filter((step) => step.done).length,
    total: slice.steps.length,
  }
}

/** The first step not yet taken, or null when every listed step is done. */
export function nextStartStep(slice: GlanceStartSlice): GlanceStartStep | null {
  return slice.steps.find((step) => !step.done) ?? null
}
