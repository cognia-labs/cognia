/**
 * Browser / WebView toast sink for the Notification Center (ADR-0042).
 *
 * Kept separate from `lib/notifications/runtime.ts` and loaded lazily only on
 * non-headless shells so the Node Brain / headless runtime graph never pulls
 * in React, Sonner, Lucide, Radix UI, or scheduler visual components.
 */

import { createElement } from "react"
import { toast } from "sonner"
import type { NotificationRecord } from "@/types/notifications"
import {
  dispatchNotificationCommand,
  notificationActionFailureMessageKey,
  type NotificationActionContext,
} from "./action-registry"
import { FunctionalToastCard } from "./functional-toast/card"
import { resolveFunctionalToastFactory } from "./functional-toast/registry"

/**
 * The card tier of the toast channel gets a longer dwell than sonner's
 * default — a timeline and two actions need more reading time than a title +
 * description, and a swipe still dismisses early.
 */
const FUNCTIONAL_TOAST_DURATION_MS = 8_000

/**
 * Run a toast's action and say when it took no effect, the way the center
 * does: a click that met an approval already decided elsewhere, or one past
 * its deadline, must not vanish as if it had decided anything.
 */
export async function dispatchToastAction(ctx: NotificationActionContext): Promise<void> {
  const result = await dispatchNotificationCommand(ctx)
  if (result.ok) return
  const key = notificationActionFailureMessageKey(result)
  const { getRuntimeTranslator } = await import("@/lib/i18n/runtime-translator")
  const t = await getRuntimeTranslator("notificationCenter.center")
  if (key === "actionFailed") toast.error(t(key))
  else toast.info(t(key))
}

/** Map a notification record to a sonner toast, wiring its first action button. */
export function showBrowserToast(rec: NotificationRecord): void {
  // Functional toasts claim their producers through the registry; everything
  // else keeps the plain title + description treatment below.
  if (resolveFunctionalToastFactory(rec)) {
    toast.custom(
      (id) =>
        createElement(FunctionalToastCard, {
          rec,
          onAction: (action) => {
            if (action.notificationAction) {
              void dispatchToastAction({
                notificationId: rec.id,
                command: action.notificationAction.command,
                args: action.notificationAction.args,
              })
            }
            toast.dismiss(id)
          },
          onDismiss: () => toast.dismiss(id),
        }),
      { unstyled: true, duration: FUNCTIONAL_TOAST_DURATION_MS }
    )
    return
  }
  const fn =
    rec.level === "success"
      ? toast.success
      : rec.level === "warning"
        ? toast.warning
        : rec.level === "error" || rec.level === "critical"
          ? toast.error
          : toast.info
  const first = rec.actions?.[0]
  fn(rec.title, {
    description: rec.body,
    action: first
      ? {
          label: first.label,
          onClick: () =>
            void dispatchToastAction({
              notificationId: rec.id,
              command: first.command,
              args: first.args,
            }),
        }
      : undefined,
  })
}
