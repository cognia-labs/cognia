/**
 * Where each glance owner surface lives in the main window (ADR-0225 §1).
 *
 * Two owners are not routes. Agent Fleet on the desktop is the island window,
 * focused on a row through `island://focus-row`; the notification center is
 * the status bar's popover, opened through its request seam. Both have a
 * route fallback here for when that surface is not mounted, so a click always
 * lands somewhere real.
 */

import { remoteSessionHref } from "@/lib/companion/remote-session-link"
import { settingsHref } from "@/lib/settings/deep-link"

import type { GlanceOwnerSurface } from "./registry"
import type { GlanceFleetFilter } from "./requests"

/** The scheduler page selects an item by its unified id. */
export function schedulerHref(itemId?: string): string {
  return itemId ? `/scheduler?item=${encodeURIComponent(itemId)}` : "/scheduler"
}

/** A workflow's runs page, or the runs list without one. */
export function workflowRunsHref(workflowId?: string): string {
  return workflowId ? `/workflows/runs?id=${encodeURIComponent(workflowId)}` : "/workflows/runs"
}

/** The route an owner surface opens at. */
export function glanceOwnerHref(owner: GlanceOwnerSurface, itemId?: string): string {
  switch (owner) {
    case "workflows":
      return workflowRunsHref(itemId)
    case "usage":
      return settingsHref("subscription", { params: { subTab: "usage" } })
    case "subscription":
      return settingsHref("subscription")
    case "scheduler":
      return schedulerHref(itemId)
    case "notifications":
      return settingsHref("notifications")
    case "connectivity":
      return settingsHref("connectivity")
    case "conversations":
      return "/conversations"
    case "tray-actions":
      return settingsHref("desktop")
    case "fleet":
      // The desktop's Fleet is the island; when it cannot be opened, the run
      // history is the nearest page that lists the same work.
      return "/agent-runs"
  }
}

/**
 * The route an owner surface opens at on a phone. The phone has its own homes
 * for several owners: Agent Fleet is the `/fleet` page (where the phone's own
 * approvals live), usage and quota sit under Me › Subscription, notifications
 * under Me › Notifications, connectivity on the devices page.
 *
 * `tray-actions` returns null: on a phone the quick module's owner is the
 * layout editor's shortcut list, a sheet rather than a page, so the caller
 * opens that instead.
 */
export function glanceMobileOwnerHref(owner: GlanceOwnerSurface, itemId?: string): string | null {
  switch (owner) {
    case "fleet":
      return mobileFleetHref()
    case "workflows":
      return workflowRunsHref(itemId)
    case "usage":
      return "/me/subscription?subTab=usage"
    case "subscription":
      return "/me/subscription"
    case "scheduler":
      return schedulerHref(itemId)
    case "notifications":
      return "/me/notifications"
    case "connectivity":
      return "/devices"
    case "conversations":
      return "/conversations"
    case "tray-actions":
      return null
  }
}

/** Agent Fleet on a phone, filtered to one state or opened on one row. */
export function mobileFleetHref(at: { filter?: GlanceFleetFilter; rowId?: string } = {}): string {
  const params = new URLSearchParams()
  if (at.filter) params.set("state", at.filter)
  if (at.rowId) params.set("row", at.rowId)
  const query = params.toString()
  return query ? `/fleet?${query}` : "/fleet"
}

/** The phone page that shows, and can answer, one kind of task. */
export type MobileTaskPage = "conversation" | "run" | "squad" | "scheduler"

/**
 * Where a phone opens a Fleet row, from the row's id alone: that is all a
 * Glance snapshot carries. The ids are `taskIdentity`'s (`lib/island/owner.ts`).
 *
 * Null for the two kinds no other phone page has: an external agent lives on
 * the Fleet page itself, and a plan or budget gate is answered only by the
 * computer's own window.
 */
export function mobileTaskPage(rowId: string): { page: MobileTaskPage; href: string } | null {
  const split = rowId.indexOf(":")
  const kind = rowId.slice(0, split)
  const rest = rowId.slice(split + 1)
  if (split < 0 || !rest) return null
  switch (kind) {
    case "chat":
      return { page: "conversation", href: remoteSessionHref(rest) }
    case "run":
      return { page: "run", href: `/agent-runs?run=${encodeURIComponent(rest)}` }
    case "team": {
      const teamId = rest.slice(0, rest.indexOf(":"))
      return {
        page: "squad",
        href: teamId ? `/squads?id=${encodeURIComponent(teamId)}` : "/squads",
      }
    }
    case "scheduled":
      return { page: "scheduler", href: "/scheduler" }
    default:
      return null
  }
}
