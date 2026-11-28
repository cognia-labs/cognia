"use client"

/**
 * Main-window half of the desktop region picker (plan §1 steps 1 and 5).
 *
 * - Registers `chat.captureDesktopRegion`, the command the global shortcut
 *   (Settings → Shortcuts, unbound by default) and the command palette run,
 *   on a desktop that supports the picker. Linux and every non-desktop shell
 *   never register it (plan D2).
 * - Takes every confirmed result into the chat (`deliverRegionPickResult`),
 *   including the ones confirmed while this window was not listening: it
 *   catches up on mount.
 * - Says why a session ended when the user should know — a missing
 *   permission (with a way to System Settings), a failed capture, a session
 *   the kill switch, an account switch or a display change closed.
 *
 * Mounted from `DesktopOnlyInitializers`, so it exists only in the main
 * desktop window; the host sends results and end notices to `main` alone.
 */

import { useEffect, useRef } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  CAPTURE_DESKTOP_REGION_COMMAND_ID,
  deliverRegionPickResult,
  startDesktopRegionCapture,
} from "@/lib/chat/desktop-region-delivery"
import { registerCommand } from "@/lib/plugin/commands/registry"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import {
  getRegionPickerCapabilities,
  listenRegionPickerEnded,
  listenRegionPickerResult,
  pendingRegionPickerResults,
  type RegionPickerEndedNotice,
} from "@/lib/tauri/region-picker"
import { repairSelectionToolbarPermission } from "@/lib/tauri/selection-toolbar"

type Translate = (key: string) => string

function reportEnded(notice: RegionPickerEndedNotice, t: Translate): void {
  const error = notice.error
  switch (notice.reason) {
    case "completed":
    case "cancelled":
      return
    case "killSwitch":
      toast.message(t("ended.killSwitch"))
      return
    case "accountChanged":
      toast.message(t("ended.accountChanged"))
      return
    case "displayChanged":
      toast.message(t("ended.displayChanged"))
      return
    case "focusLost":
      toast.message(t("ended.focusLost"))
      return
    case "timedOut":
      toast.message(t("ended.timedOut"))
      return
    case "failed":
      break
  }
  if (error?.code === "busy") {
    toast.message(t("ended.busy"))
    return
  }
  // A failure the user has to act on: bring the window forward, since the
  // picker may have been opened over another app with this one hidden.
  void showMainWindow()
  if (error?.code === "permissionRequired") {
    const permission = error.permission
    toast.error(
      permission === "screenRecording" ? t("ended.screenRecording") : t("ended.accessibility"),
      {
        action: {
          label: t("ended.openSettings"),
          onClick: () => void repairSelectionToolbarPermission(permission).catch(() => {}),
        },
      }
    )
    return
  }
  if (error?.code === "unsupported") {
    toast.error(t("ended.unsupported"))
    return
  }
  toast.error(t("ended.captureFailed"))
}

export function RegionCaptureInitializer() {
  const t = useTranslations("regionPicker")
  const router = useRouter()
  // The listeners outlive renders; read the latest translator and router.
  const tRef = useRef(t)
  const routerRef = useRef(router)
  useEffect(() => {
    tRef.current = t
    routerRef.current = router
  }, [t, router])

  useEffect(() => {
    let alive = true
    const unlisteners: Array<() => void> = []
    const keep = (unlisten: () => void) => {
      if (alive) unlisteners.push(unlisten)
      else unlisten()
    }
    // A result arrives once through the event and once more through the
    // catch-up read when the two race; it is taken once either way.
    const inFlight = new Set<string>()

    const deliver = async (resultId: string) => {
      if (inFlight.has(resultId)) return
      inFlight.add(resultId)
      try {
        const outcome = await deliverRegionPickResult(resultId, {
          navigateToChat: () => routerRef.current.push("/"),
        })
        if (!alive || outcome.kind === "gone") return
        void showMainWindow()
        if (outcome.kind === "refused") {
          // The composer's gate already said why (full, too large).
          toast.warning(tRef.current("delivery.refused"), {
            action: {
              label: tRef.current("delivery.reselect"),
              onClick: () => startDesktopRegionCapture(),
            },
          })
        }
      } catch (error) {
        console.warn("region picker: the result could not be delivered", error)
        if (alive) toast.error(tRef.current("delivery.failed"))
      } finally {
        inFlight.delete(resultId)
      }
    }

    void listenRegionPickerResult((notice) => void deliver(notice.resultId)).then(keep)
    void listenRegionPickerEnded((notice) => {
      if (alive) reportEnded(notice, tRef.current)
    }).then(keep)
    void pendingRegionPickerResults()
      .then((pending) => {
        for (const meta of pending) void deliver(meta.resultId)
      })
      .catch(() => {})

    // The command exists only where the picker does.
    void getRegionPickerCapabilities().then((capabilities) => {
      if (!alive || !capabilities.supported) return
      keep(
        registerCommand({
          id: CAPTURE_DESKTOP_REGION_COMMAND_ID,
          pluginId: null,
          category: "Chat",
          title: tRef.current("command.title"),
          handler: () => startDesktopRegionCapture(),
        })
      )
    })

    return () => {
      alive = false
      for (const unlisten of unlisteners) unlisten()
    }
  }, [])

  return null
}
