/**
 * Take one of the Get started module's first steps (ADR-0270 amendment A3).
 *
 * Each step opens the door that step already has; nothing is created on the
 * user's behalf:
 *
 * - **folder:** the workspace dialog host's Open folder, the request the
 *   switcher and the command palette send. The host decides between the
 *   desktop's native chooser and a paired client's host-filesystem picker.
 * - **group-chat:** the welcome of the most recently updated group chat, as
 *   its row's "+" opens it: the conversation is created on send. With no
 *   group chat at all, Settings › Group chats, where the sidebar's "Create
 *   group chat" goes.
 * - **schedule:** the scheduler's create sheet, through the draft handoff the
 *   composer's schedule suggestion uses, with nothing filled in.
 *
 * Runs in the window that navigates: the desktop's main window (the tray asks
 * it over IPC) or the phone itself.
 */

import { getDb } from "@/lib/db/schema"
import { stageScheduledTaskDraft } from "@/lib/scheduler/task-draft-handoff"
import { settingsHref } from "@/lib/settings/deep-link"
import {
  hasWorkspaceDialogHost,
  requestWorkspaceDialog,
} from "@/lib/workspace/workspace-dialog-request"
import { useUIStore } from "@/stores/ui"

import { schedulerHref } from "./owner-routes"
import type { GlancePlatform } from "./registry"
import type { GlanceStartStepId } from "./snapshot"

export interface GlanceStartStepDeps {
  navigate: (path: string) => void
  platform: GlancePlatform
}

/**
 * The phone's scheduler. `/scheduler` redirects there, so a phone goes
 * straight to it: the page that mounts first is the one that takes the draft.
 */
export const MOBILE_SCHEDULER_ROUTE = "/me/scheduler"

/** Resolves to null, or a `glance.errors.*` key when the step's door is not there. */
export async function runGlanceStartStep(
  step: GlanceStartStepId,
  deps: GlanceStartStepDeps
): Promise<string | null> {
  switch (step) {
    case "folder":
      // Guard against shells or contexts without a mounted workspace dialog
      // host; a request nobody hears would otherwise be a silent click.
      if (!hasWorkspaceDialogHost()) return "errors.commandUnavailable"
      requestWorkspaceDialog("openFolder")
      return null
    case "group-chat": {
      const db = getDb()
      const team =
        (await db.teams.orderBy("updatedAt").last()) ?? (await db.teams.toCollection().first())
      if (!team) {
        deps.navigate(settingsHref("teams"))
        return null
      }
      useUIStore.getState().requestChatHome({ kind: "team", teamId: team.id })
      deps.navigate("/")
      return null
    }
    case "schedule":
      stageScheduledTaskDraft({})
      deps.navigate(deps.platform === "mobile" ? MOBILE_SCHEDULER_ROUTE : schedulerHref())
      return null
  }
}
