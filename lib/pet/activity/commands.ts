/**
 * What the activity tray's rows do in the main window (ADR-0273 §8): open the
 * work where it lives, or mark finished work as seen. A conversation goes the
 * way every "open this conversation" goes; other work goes through the island,
 * which owns those rows.
 */

import { focusSessionInItsWorkspace } from "@/lib/chat/focus-session"
import { markSessionRead } from "@/lib/db/session-state"
import { runIslandRow } from "@/lib/island/row-commands"
import { settingsHref } from "@/lib/settings/deep-link"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { activityConversationId, type PetActivity } from "./tray"

/** False when the row is no longer in the tray, or nothing could open it. */
export async function openPetActivity(
  activity: PetActivity,
  rowId: string,
  navigate: (href: string) => void
): Promise<boolean> {
  const row = activity.rows.find((candidate) => candidate.id === rowId)
  if (!row) return false
  const conversationId = activityConversationId(rowId)
  if (conversationId !== null) {
    // Refused (its workspace is archived): the main window still comes forward,
    // because the reason is told there.
    if (await focusSessionInItsWorkspace(conversationId)) navigate("/")
    await showMainWindow()
    return true
  }
  if (await runIslandRow(rowId, "open-owner")) return true
  if (row.kind !== "external") return false
  // An agent in someone's terminal has no page here: go to its terminal, or to
  // the list of monitored sessions when that terminal is gone.
  if (await runIslandRow(rowId, "focus-terminal")) return true
  navigate(settingsHref("fleet"))
  await showMainWindow()
  await runIslandRow(rowId, "acknowledge")
  return true
}

/** Mark unread rows as seen. Rows that are not unread are left alone. */
export async function clearPetActivity(
  activity: PetActivity,
  rowIds: readonly string[]
): Promise<void> {
  const wanted = new Set(rowIds)
  await Promise.all(
    activity.rows
      .filter((row) => row.section === "unread" && wanted.has(row.id))
      .map((row) => {
        const conversationId = activityConversationId(row.id)
        return conversationId === null
          ? runIslandRow(row.id, "acknowledge")
          : markSessionRead(conversationId)
      })
  )
}
