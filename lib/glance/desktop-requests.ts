/**
 * How a glance request runs in the desktop's main window (ADR-0225 §7), for
 * every desktop surface: the tray panel (through the publisher) and the rich
 * welcome's overview (ADR-0270 amendment A3).
 *
 * Routes, quota actions, pet care, plugin actions and Get started steps mean
 * the same thing on each surface. Layout requests do not: each surface edits its own stored
 * layout, so it passes `applyLayout`, and a surface without some setting (the
 * welcome has no width, height or delegate bar) answers with an error key.
 *
 * Nothing here approves, stops or answers a task: those requests do not exist
 * (ADR-0225 §1). A Fleet click opens the island on that row instead.
 */

import { sendIslandFocusRow } from "@/lib/island/client"
import { requestIslandFocus } from "@/lib/island/focus-request"
import { getIslandProjection } from "@/lib/island/projection-store"
import { requestNotificationCenter } from "@/lib/notifications/center-request"
import { executeCommand, getCommand } from "@/lib/plugin/commands/registry"
import { isTauri } from "@/lib/tauri"
import { isIslandWindowOpen, openIslandWindow } from "@/lib/tauri/fleet"
import { useChatStore } from "@/stores/chat"
import { useUIStore } from "@/stores/ui"
import type { GlanceUsageScope } from "@cognia/plugin-contract/types/glance/layout"

import { glanceOwnerHref } from "./owner-routes"
import { runGlancePluginAction } from "./plugin-actions"
import type { GlanceRequestBody } from "./requests"
import { runGlanceStartStep } from "./start-steps"

/** The requests that edit a surface's stored layout. */
export type GlanceLayoutRequest = Extract<
  GlanceRequestBody,
  {
    kind:
      | "set-scope"
      | "set-usage-scope"
      | "set-show-spend"
      | "set-activity-range"
      | "set-max-height"
      | "set-width"
      | "set-layout"
      | "apply-preset"
      | "set-delegate-visible"
      | "hide-module"
  }
>

export interface DesktopGlanceRequestDeps {
  /** The surface's quota source (`useGlanceSources().quota`). */
  quota: {
    refreshAll: () => Promise<void>
    refreshOne: (key: string) => Promise<boolean>
    enable: (provider: string, providerAccountId: string) => Promise<boolean>
  }
  /** Re-read the external usage index (`useGlanceSources().refreshUsage`). */
  refreshUsage: () => Promise<void>
  /** The usage scope the surface shows now: `refresh` re-reads the external index only for all-tools. */
  usageScope: () => GlanceUsageScope
  /** Apply a layout request to the surface's own stored layout. Null, or a `glance.errors.*` key. */
  applyLayout: (request: GlanceLayoutRequest) => Promise<string | null>
  navigate: (path: string) => void
}

async function focusMainWindow(): Promise<void> {
  if (!isTauri()) return
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window")
    const window = getCurrentWindow()
    await window.show()
    await window.setFocus()
  } catch {
    // Focusing is a courtesy; the navigation already happened.
  }
}

/** Run one validated request. Resolves to the result's `errorKey`, or null on success. */
export async function executeDesktopGlanceRequest(
  request: GlanceRequestBody,
  deps: DesktopGlanceRequestDeps
): Promise<string | null> {
  switch (request.kind) {
    case "refresh":
      await Promise.all([
        deps.quota.refreshAll(),
        deps.usageScope() === "all-tools" ? deps.refreshUsage() : Promise.resolve(),
      ])
      return null
    case "open-fleet": {
      // A count click names a state, not a row: focus the first row in it, so
      // "2 awaiting" lands on a task that is actually waiting.
      const rowId =
        request.rowId ??
        (request.filter
          ? (getIslandProjection()?.rows.find(
              (row) =>
                (request.filter === "awaiting" && row.status === "blocked") ||
                (request.filter === "working" && row.status === "working") ||
                (request.filter === "failed" && row.status === "failed")
            )?.id ?? null)
          : null)
      const opened = await requestIslandFocus(rowId, {
        isOpen: isIslandWindowOpen,
        open: () => openIslandWindow(),
        send: sendIslandFocusRow,
        now: Date.now,
      })
      if (opened) return null
      // No island (it failed to open): the run history lists the same work.
      deps.navigate(glanceOwnerHref("fleet"))
      await focusMainWindow()
      return null
    }
    case "open-owner":
      await focusMainWindow()
      if (request.owner === "notifications" && requestNotificationCenter()) return null
      deps.navigate(glanceOwnerHref(request.owner, request.itemId))
      return null
    case "open-session":
      useChatStore.getState().setActiveSession(request.sessionId)
      useUIStore.getState().setSelectedGuild({ kind: "dm" })
      deps.navigate("/")
      await focusMainWindow()
      return null
    case "quota-refresh":
      return (await deps.quota.refreshOne(request.key)) ? null : "errors.quotaRefresh"
    case "quota-enable":
      return (await deps.quota.enable(request.provider, request.accountId))
        ? null
        : "errors.quotaEnable"
    case "set-scope":
    case "set-usage-scope":
    case "set-show-spend":
    case "set-activity-range":
    case "set-max-height":
    case "set-width":
    case "set-layout":
    case "apply-preset":
    case "set-delegate-visible":
    case "hide-module":
      return deps.applyLayout(request)
    case "pet-care":
      if (!getCommand(request.command)) return "errors.commandUnavailable"
      await executeCommand(request.command)
      return null
    case "plugin-action":
      return runGlancePluginAction(request.entryId, request.actionId)
    case "start-step": {
      // The step's door is in the main window: bring it forward first, so a
      // folder chooser or a create sheet opened from the tray is in view.
      await focusMainWindow()
      return runGlanceStartStep(request.step, { navigate: deps.navigate, platform: "desktop" })
    }
  }
}
