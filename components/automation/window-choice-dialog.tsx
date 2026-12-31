"use client"

/**
 * Where work on the desktop may click and type (ADR-0290 §7). The person picks
 * one window here before it does. Mounted once, in the main window: a call held
 * in the pet card has its window chosen here too.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { AlertTriangle, RefreshCw } from "lucide-react"

import { CaptureTargetList } from "@/components/automation/capture-target-list"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { DesktopWindow } from "@/lib/automation/desktop-window"
import { useWindowQuestion, type WindowQuestion } from "@/lib/automation/window-choice"
import { recordPreflight } from "@/lib/skills/recording/recorder-client"
import type { RecordPreflight } from "@/lib/skills/recording/types"
import { showMainWindow } from "@/lib/tauri/overlay-windows"
import { repairSelectionToolbarPermission } from "@/lib/tauri/selection-toolbar"
import { cn } from "@/lib/utils"

/** What the system has to allow, in the order it is needed. */
const PERMISSIONS = [
  "screenRecording",
  "accessibility",
  "uiAutomation",
  "inputMonitoring",
] as const satisfies readonly (keyof RecordPreflight)[]

type Checked = { missing: (typeof PERMISSIONS)[number][]; off: boolean } | "failed"

/** What still stands between a desktop task and its window, told before one starts. */
function MissingPermissions() {
  const t = useTranslations("automation.windowChoice")
  const tSystem = useTranslations("automation.diagnostics.permissions")
  const [asked, setAsked] = useState(0)
  const [state, setState] = useState<{ asked: number; checked: Checked } | null>(null)
  const checking = state?.asked !== asked

  useEffect(() => {
    let current = true
    const show = (checked: Checked) => {
      if (current) setState({ asked, checked })
    }
    void recordPreflight().then(
      (report) =>
        show({
          missing: PERMISSIONS.filter((key) => report[key] === "missing"),
          off: !report.automationEnabled || report.killSwitchEngaged,
        }),
      () => show("failed")
    )
    return () => {
      current = false
    }
  }, [asked])

  const checked = state?.checked
  if (!checked) return null
  if (checked !== "failed" && !checked.off && checked.missing.length === 0) return null

  return (
    <Alert data-testid="desktop-window-missing" variant="destructive">
      <AlertTriangle className="size-4" aria-hidden />
      <AlertDescription className="space-y-2 text-xs">
        {checked === "failed" ? <p>{tSystem("probeFailed")}</p> : null}
        {checked !== "failed" && checked.off ? <p>{t("automationOff")}</p> : null}
        {checked !== "failed" && checked.missing.length > 0 ? (
          <ul className="w-full space-y-1.5">
            {checked.missing.map((permission) => (
              <li className="flex items-center justify-between gap-2" key={permission}>
                <span>{t(`missing.${permission}`)}</span>
                {permission !== "uiAutomation" ? (
                  <Button
                    className="shrink-0"
                    onClick={() => void repairSelectionToolbarPermission(permission)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {tSystem("openSystemSettings")}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        <Button
          disabled={checking}
          onClick={() => setAsked((times) => times + 1)}
          size="sm"
          type="button"
          variant="ghost"
        >
          <RefreshCw className={cn("size-3.5", checking && "animate-spin")} aria-hidden />
          {tSystem("recheck")}
        </Button>
      </AlertDescription>
    </Alert>
  )
}

function Choice({ question: { purpose, answer } }: { question: WindowQuestion }) {
  const t = useTranslations("automation.windowChoice")
  const current = purpose.kind === "call" ? purpose.window : null
  const [picked, setPicked] = useState<DesktopWindow | null>(current)
  const pick = useCallback((target: DesktopWindow | null) => setPicked(target), [])

  // The call may be held in the pet card, with this window behind it.
  useEffect(() => void showMainWindow(), [])

  const use = () => {
    if (!picked) return
    const { processId, windowId, appName, title } = picked
    answer({ processId, windowId, appName, title })
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {purpose.kind === "call" ? t("callTitle") : t("taskTitle", { title: purpose.title })}
        </DialogTitle>
        <DialogDescription>
          {purpose.kind === "call"
            ? t("callDescription")
            : t("taskDescription", { app: purpose.appName })}
        </DialogDescription>
      </DialogHeader>
      <MissingPermissions />
      <CaptureTargetList
        byHand
        hint={t("listHint")}
        label={t("list")}
        onTargetChange={pick}
        target={picked}
      />
      <DialogFooter>
        {current ? (
          <Button className="sm:mr-auto" onClick={() => answer(null)} type="button" variant="ghost">
            {t("chooseNone")}
          </Button>
        ) : null}
        <Button onClick={() => answer(undefined)} type="button" variant="outline">
          {t("cancel")}
        </Button>
        <Button disabled={!picked} onClick={use} type="button">
          {t("use")}
        </Button>
      </DialogFooter>
    </>
  )
}

export function WindowChoiceDialog() {
  const question = useWindowQuestion((state) => state.question)
  // An answered one stays to be seen while the dialog closes.
  const [shown, setShown] = useState(question)
  if (question && question !== shown) setShown(question)
  const opener = useRef<Element | null>(null)
  return (
    <Dialog onOpenChange={(open) => !open && question?.answer(undefined)} open={question !== null}>
      <DialogContent
        data-testid="window-choice-dialog"
        // It opens by itself as well. The focus starts at the text that says why,
        // on none of the buttons, and goes back to where the person was.
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          if (opener.current instanceof HTMLElement) opener.current.focus()
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          opener.current = document.activeElement
          if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
        }}
      >
        {shown ? <Choice key={shown.id} question={shown} /> : null}
      </DialogContent>
    </Dialog>
  )
}
