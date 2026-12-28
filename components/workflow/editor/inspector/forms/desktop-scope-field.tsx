"use client"

/**
 * The control `trigger.desktop.event` listens to. It is pointed at, never typed:
 * a reference copied from another tool ends with the running host, and only the
 * locator of a picked control is found again after a restart.
 */

import { useEffect, useState } from "react"
import { Crosshair, X } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { useStableCallback } from "@/hooks/ui/use-stable-callback"
import { desktop } from "@/lib/automation/client"
import { isElementLocator } from "@/lib/automation/element-locator"
import {
  automationErrorMessage,
  elementRefValue,
  parseAutomationError,
  type ElementInfo,
} from "@/lib/automation/types"
import { hasCapability } from "@/lib/platform/capabilities"
import type { ConfigProps } from "./form-support"
import { Field, patchParam } from "./shared"

/** Time to bring the pointer from this form to the control. */
const PICK_SECONDS = 3

function nameOf(info: ElementInfo): string {
  const control = info.name || info.automationId || info.controlType || info.className
  const place = info.windowTitle || info.processName
  return [control, place].filter((part, at, all) => part && all.indexOf(part) === at).join(" · ")
}

function storedScope(params: Record<string, unknown>): string {
  const { scope } = params
  if (typeof scope === "string") return scope
  return Array.isArray(scope) && typeof scope[0] === "string" ? scope[0] : ""
}

export function DesktopScopeField({ params, onChange }: ConfigProps) {
  const t = useTranslations("workflows.forms.desktopEventTrigger.scope")
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const canPick = hasCapability("uia-automation")
  const scope = storedScope(params)
  const note = scope && !isElementLocator(scope) ? t("notStored") : canPick ? null : t("desktopApp")
  const label = typeof params.scopeLabel === "string" ? params.scopeLabel : ""

  // Stable: a pick ends a moment after it began, and must keep the edits made meanwhile.
  const store = useStableCallback((next?: { scope: string; label: string }) =>
    onChange(patchParam(patchParam(params, "scope", next?.scope), "scopeLabel", next?.label))
  )

  const read = useStableCallback(async (isCurrent: () => boolean) => {
    const ctx = { surface: "workflow" as const }
    try {
      const info = await desktop.pickAtPoint(await desktop.cursorPosition(ctx), ctx)
      if (!isCurrent()) return
      const picked = elementRefValue(info.elementRef)
      if (isElementLocator(picked)) store({ scope: picked, label: nameOf(info) })
      else setProblem(t("cannotKeep"))
    } catch (error) {
      if (!isCurrent()) return
      const known = parseAutomationError(error)
      setProblem(t("failed", { error: known ? automationErrorMessage(known) : String(error) }))
    }
    setSecondsLeft(null)
  })

  useEffect(() => {
    if (secondsLeft === null) return
    let current = true
    const timer = setTimeout(() => {
      if (secondsLeft > 1) setSecondsLeft(secondsLeft - 1)
      else void read(() => current)
    }, 1_000)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [secondsLeft, read])

  return (
    <Field label={t("label")} hint={t("hint")} name="scope">
      <div className="flex flex-wrap items-center gap-2" data-testid="desktop-event-scope">
        <span className="min-w-0 flex-1 basis-32 text-sm break-words">
          {secondsLeft !== null
            ? t("counting", { seconds: secondsLeft })
            : scope
              ? label || t("unnamed")
              : t("whole")}
        </span>
        {secondsLeft !== null ? (
          <Button type="button" size="sm" variant="outline" onClick={() => setSecondsLeft(null)}>
            {t("cancel")}
          </Button>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canPick}
              onClick={() => {
                setProblem(null)
                setSecondsLeft(PICK_SECONDS)
              }}
            >
              <Crosshair className="size-3.5" aria-hidden />
              {t(scope ? "pickAgain" : "pick")}
            </Button>
            {scope && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={t("clear")}
                onClick={() => store()}
              >
                <X className="size-3.5" aria-hidden />
              </Button>
            )}
          </>
        )}
      </div>
      {problem ? (
        <p role="alert" className="text-[11px] break-words text-destructive">
          {problem}
        </p>
      ) : (
        note && <p className="text-[11px] break-words text-muted-foreground">{note}</p>
      )}
    </Field>
  )
}
