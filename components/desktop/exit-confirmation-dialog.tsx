"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { PowerIcon } from "lucide-react"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  DECISION_DIALOG_CONTENT_CLASS,
  DecisionDialogBody,
  DecisionDialogFooter,
  DecisionDialogHeader,
} from "@/components/shared/decision-dialog-shell"
import { cn } from "@/lib/utils"
import { isTauri } from "@/lib/tauri"
import { onTauriEvent, TAURI_EVENTS } from "@/lib/tauri/events"
import {
  resolveCloseRequest,
  setCloseBehavior,
  type CloseBehavior,
} from "@/lib/tauri/close-behavior"
import { loggers } from "@cognia/logging"

/**
 * Global overlay that prompts the user when the main window's close (X) button
 * is pressed and the persisted close behavior is `ask`. Rust has already called
 * `api.prevent_close()`; the chosen action is sent back through
 * `resolve_close_request`.
 *
 * Mounted by `WindowLivenessInitializers`, which is keyed only on Tauri
 * main-window — deliberately NOT by `DesktopOnlyInitializers`, which sits behind
 * `AccountGate` and the per-route `desktop-tools` boot capability. Because Rust
 * has already prevented the close, an unmounted listener does not degrade to
 * "close without asking": the window stops closing at all. This listener has to
 * outlive both gates.
 *
 * Renders nothing on web — the `app://close-requested` event only fires under
 * the desktop runtime.
 */
export function ExitConfirmationDialog() {
  const t = useTranslations("exitDialog")
  const [open, setOpen] = useState(false)
  const [remember, setRemember] = useState(false)
  const resolvedRef = useRef(false)

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    let unlisten: (() => void) | undefined

    void onTauriEvent(TAURI_EVENTS.appCloseRequested, () => {
      // Reset the checkbox each time so a remembered choice is always a
      // deliberate per-prompt decision.
      resolvedRef.current = false
      setRemember(false)
      setOpen(true)
    }).then(
      (fn) => {
        if (cancelled) fn()
        else unlisten = fn
      },
      (err) => {
        loggers.app.warn("exitDialog.subscribeFailed", { err: String(err) })
      }
    )

    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])

  const resolve = async (action: "minimize" | "quit", rememberAs: CloseBehavior) => {
    resolvedRef.current = true
    setOpen(false)
    try {
      if (remember) await setCloseBehavior(rememberAs)
      await resolveCloseRequest(action)
    } catch (err) {
      loggers.app.error("exitDialog.resolveFailed", err)
    }
  }

  const handleCancel = () => {
    if (resolvedRef.current) return
    resolvedRef.current = true
    setOpen(false)
    void resolveCloseRequest("cancel").catch((err) => {
      loggers.app.warn("exitDialog.cancelFailed", { err: String(err) })
    })
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) handleCancel()
        else setOpen(true)
      }}
    >
      <AlertDialogContent className={cn(DECISION_DIALOG_CONTENT_CLASS, "sm:max-w-md")}>
        <DecisionDialogHeader tone="neutral" icon={<PowerIcon />}>
          <AlertDialogTitle className="text-[15px] leading-snug font-semibold">
            {t("title")}
          </AlertDialogTitle>
          <AlertDialogDescription className="text-[12.5px] leading-relaxed">
            {t("description")}
          </AlertDialogDescription>
        </DecisionDialogHeader>

        <DecisionDialogBody>
          <label className="flex cursor-pointer items-center gap-2.5 rounded-lg bg-muted/70 px-3 py-2.5 text-xs">
            <Checkbox
              checked={remember}
              onCheckedChange={(checked) => setRemember(checked === true)}
              aria-label={t("remember")}
            />
            <span>{t("remember")}</span>
          </label>
        </DecisionDialogBody>

        <DecisionDialogFooter
          leading={
            <AlertDialogCancel variant="ghost" size="sm" onClick={handleCancel}>
              {t("cancel")}
            </AlertDialogCancel>
          }
        >
          <Button variant="outline" onClick={() => void resolve("minimize", "tray")}>
            {t("minimizeToTray")}
          </Button>
          <Button variant="destructive" onClick={() => void resolve("quit", "quit")}>
            {t("quit")}
          </Button>
        </DecisionDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
