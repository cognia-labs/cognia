"use client"

/**
 * Main-window half of the desktop region picker (plan §1 steps 1 and 5).
 *
 * - Registers `chat.captureDesktopRegion`, the command the global shortcut
 *   (Settings → Shortcuts, unbound by default) and the command palette run,
 *   while the picker is available: on macOS and Windows once its Settings
 *   switch is on (unregistered again when it is turned off), never on Linux
 *   or a non-desktop shell (plan D2).
 * - Takes every confirmed result into the chat (`deliverRegionPickResult`),
 *   including the ones confirmed while this window was not listening: it
 *   catches up on mount.
 * - Says why a session ended when the user should know — a missing
 *   permission (with a way to System Settings), a failed capture, a session
 *   the kill switch, an account switch, a display change or the Settings
 *   switch closed, a start refused because the picker is switched off (with
 *   a way to the switch).
 * - Development builds only: shows what the hand-test fixture's calibration
 *   card says about a capture of it (`pnpm smoke:region-picker:fixture`,
 *   plan §7 A5). Production builds never read a capture back.
 *
 * Mounted from `DesktopOnlyInitializers` outside its desktop-tools bundle, so
 * it exists in the main desktop window on every route, including the
 * development build's lazy boot profile; the host sends results and end
 * notices to `main` alone.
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
import { fixtureMismatchTotal, type FixtureReport } from "@/lib/chat/region-capture-fixture-check"
import { useRegionPickerCapabilities } from "@/hooks/chat/use-region-picker-capabilities"
import { registerCommand } from "@/lib/plugin/commands/registry"
import { settingsHref } from "@/lib/settings/deep-link"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import {
  listenRegionPickerEnded,
  listenRegionPickerResult,
  pendingRegionPickerResults,
  type RegionPickerEndedNotice,
} from "@/lib/tauri/region-picker"
import { repairSelectionToolbarPermission } from "@/lib/tauri/selection-toolbar"
import { useAccountStore } from "@/stores/account/account-store"

type Translate = (key: string, values?: Record<string, string | number>) => string

/** Where the region picker's switches are (`components/settings/region-picker-switches.tsx`). */
export const REGION_PICKER_SETTINGS_HREF = settingsHref("desktop", "region-picker")

/**
 * Whether captures are read back for the hand-test fixture's calibration
 * card. Off in production builds, where nothing decodes a capture after
 * delivery; the test pins both builds.
 */
export const FIXTURE_CHECKS = process.env.NODE_ENV !== "production"

/** The fixture card's verdict, as a toast (development builds). */
export function reportFixture(report: FixtureReport, t: Translate): void {
  const drift =
    report.colorDrift === null
      ? undefined
      : { description: t("fixture.colorDrift", { drift: report.colorDrift }) }
  switch (report.verdict) {
    case "pass":
      toast.success(t("fixture.pass", { x: report.cardX, y: report.cardY }), drift)
      return
    case "clipped":
      toast.warning(
        t("fixture.clipped", {
          sides: report.clippedSides.map((side) => t(`fixture.side.${side}`)).join(", "),
        }),
        drift
      )
      return
    case "scaled":
      toast.error(t("fixture.scaled", { scale: report.scale }))
      return
    case "fail":
      toast.error(t("fixture.fail", { count: fixtureMismatchTotal(report) }), drift)
      return
  }
}

function reportEnded(
  notice: RegionPickerEndedNotice,
  t: Translate,
  openSettings: () => void
): void {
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
    case "disabled":
      toast.message(t("ended.disabled"))
      return
    case "failed":
      break
  }
  if (error?.code === "busy") {
    toast.message(t("ended.busy"))
    return
  }
  if (error?.code === "disabled") {
    // A start raced the switch being turned off (a stale toolbar, a shortcut).
    toast.message(t("ended.disabled"), {
      action: { label: t("ended.openAppSettings"), onClick: openSettings },
    })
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
  const accountRevision = useAccountStore((state) => state.accountRevision)
  const unlockedAccountId = useAccountStore((state) => state.unlockedAccountId)
  // The listeners outlive renders; read the latest translator and router.
  const tRef = useRef(t)
  const routerRef = useRef(router)
  useEffect(() => {
    tRef.current = t
    routerRef.current = router
  }, [t, router])

  useEffect(() => {
    let alive = true
    const owner = useAccountStore.getState()
    const isOwnerActive = () => {
      const current = useAccountStore.getState()
      return (
        alive &&
        !current.locked &&
        current.unlockedAccountId === owner.unlockedAccountId &&
        current.accountRevision === owner.accountRevision
      )
    }
    const unlisteners: Array<() => void> = []
    const keep = (unlisten: () => void) => {
      if (alive) unlisteners.push(unlisten)
      else unlisten()
    }
    // A result arrives once through the event and once more through the
    // catch-up read when the two race; it is taken once either way.
    const inFlight = new Set<string>()

    const deliver = async (resultId: string) => {
      if (!isOwnerActive() || inFlight.has(resultId)) return
      inFlight.add(resultId)
      try {
        const outcome = await deliverRegionPickResult(resultId, {
          navigateToChat: () => routerRef.current.push("/"),
          isOwnerActive,
          onFixtureReport: FIXTURE_CHECKS
            ? (report) => {
                if (isOwnerActive()) reportFixture(report, tRef.current)
              }
            : undefined,
        })
        if (!isOwnerActive() || outcome.kind === "gone") return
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
        if (isOwnerActive()) toast.error(tRef.current("delivery.failed"))
      } finally {
        inFlight.delete(resultId)
      }
    }

    void listenRegionPickerResult((notice) => void deliver(notice.resultId)).then(keep)
    void listenRegionPickerEnded((notice) => {
      if (!isOwnerActive()) return
      reportEnded(notice, tRef.current, () => {
        void showMainWindow()
        routerRef.current.push(REGION_PICKER_SETTINGS_HREF)
      })
    }).then(keep)
    void pendingRegionPickerResults()
      .then((pending) => {
        if (!isOwnerActive()) return
        for (const meta of pending) void deliver(meta.resultId)
      })
      .catch(() => {})

    return () => {
      alive = false
      for (const unlisten of unlisteners) unlisten()
    }
  }, [accountRevision, unlockedAccountId])

  // The command exists only while the picker does: it follows the Settings
  // switch, which the hook hears as it changes.
  const available = useRegionPickerCapabilities()?.supported === true
  useEffect(() => {
    if (!available) return
    return registerCommand({
      id: CAPTURE_DESKTOP_REGION_COMMAND_ID,
      pluginId: null,
      category: "Chat",
      title: tRef.current("command.title"),
      handler: () => startDesktopRegionCapture(),
    })
  }, [available])

  return null
}
