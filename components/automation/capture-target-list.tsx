"use client"

/**
 * The open windows of this computer, to pick one from. A recording is limited
 * to one of them (or to its application), and so is the desktop work of a voice
 * call.
 */

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { AlertTriangle, RefreshCw } from "lucide-react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Spinner } from "@/components/ui/spinner"
import { recordListCaptureTargets } from "@/lib/skills/recording/recorder-client"
import type { CaptureTarget } from "@/lib/skills/recording/types"
import { isTauri } from "@/lib/tauri"
import { cn } from "@/lib/utils"

export interface CaptureTargetListProps {
  label: string
  /** What picking one means. */
  hint: string
  /** The windows by application alone, where the whole application is meant. */
  byApplication?: boolean
  /**
   * The person has to pick one by hand, because something will click there: none
   * is picked for them, and a minimized one, where nothing can click, not at all.
   */
  byHand?: boolean
  target: Pick<CaptureTarget, "windowId"> | null
  /** Also called with a window to begin with, and with null when there is none. */
  onTargetChange: (target: CaptureTarget | null) => void
}

export function CaptureTargetList({
  label,
  hint,
  byApplication = false,
  byHand = false,
  target,
  onTargetChange,
}: CaptureTargetListProps) {
  const t = useTranslations("automation.captureTargets")

  /**
   * The enumeration result, stamped with the request it answered.
   *
   * One state object rather than three, and written only from the async
   * callbacks: a synchronous `setLoading(true)` in the effect body is a
   * cascading render, and "loading" is derivable anyway — it is exactly "the
   * newest request has not landed yet".
   */
  const [loaded, setLoaded] = useState<{
    token: number
    targets: CaptureTarget[] | null
    failed: boolean
  }>({ token: -1, targets: null, failed: false })
  const [reloadToken, setReloadToken] = useState(0)
  const { targets, failed } = loaded
  const loading = loaded.token !== reloadToken
  /** What is picked when the list arrives, which can be later than when it was asked for. */
  const picked = useRef(target)
  useEffect(() => {
    picked.current = target
  }, [target])

  useEffect(() => {
    if (!isTauri()) return
    let cancelled = false
    void recordListCaptureTargets().then(
      (list) => {
        if (cancelled) return
        setLoaded({ token: reloadToken, targets: list, failed: false })
        // Preselect the focused window so the common case is one click, but
        // keep an existing choice if it is still open: listing again must not
        // silently change what the person picked.
        const kept = list.find((candidate) => candidate.windowId === picked.current?.windowId)
        if (byHand) onTargetChange(kept && !kept.minimized ? kept : null)
        else {
          onTargetChange(kept ?? list.find((candidate) => candidate.focused) ?? list[0] ?? null)
        }
      },
      () => {
        if (cancelled) return
        // Fail closed: without a target nothing starts, where a silent fallback
        // would have meant the whole desktop.
        setLoaded({ token: reloadToken, targets: [], failed: true })
        onTargetChange(null)
      }
    )
    return () => {
      cancelled = true
    }
  }, [byHand, reloadToken, onTargetChange])

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <Label className="text-sm font-medium">{label}</Label>
        <Button
          size="sm"
          type="button"
          variant="ghost"
          onClick={() => setReloadToken((token) => token + 1)}
          disabled={loading}
        >
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} aria-hidden />
          {t("refresh")}
        </Button>
      </div>

      {loading && targets === null ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          {t("loading")}
        </p>
      ) : null}

      {failed ? (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" aria-hidden />
          <AlertDescription className="text-xs">{t("failed")}</AlertDescription>
        </Alert>
      ) : null}

      {targets && targets.length === 0 && !failed ? (
        <p className="text-xs text-muted-foreground">{t("empty")}</p>
      ) : null}

      {targets && targets.length > 0 ? (
        <RadioGroup
          value={target ? String(target.windowId) : undefined}
          onValueChange={(value) => {
            const candidate = targets.find((item) => String(item.windowId) === value)
            if (candidate) onTargetChange(candidate)
          }}
          className="max-h-56 gap-0 overflow-y-auto border-y"
          aria-label={label}
        >
          {targets.map((candidate) => {
            const selected = candidate.windowId === target?.windowId
            const unusable = byHand && candidate.minimized
            return (
              <Label
                key={candidate.windowId}
                className={cn(
                  "flex w-full cursor-pointer items-start gap-2 border-b px-2 py-2 text-left transition-colors last:border-b-0",
                  unusable ? "cursor-not-allowed" : selected ? "bg-accent" : "hover:bg-accent/40"
                )}
              >
                <RadioGroupItem
                  value={String(candidate.windowId)}
                  className="mt-0.5"
                  disabled={unusable}
                />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm">{candidate.appName}</span>
                  {!byApplication && candidate.title ? (
                    <span className="block w-full truncate text-xs text-muted-foreground">
                      {candidate.title}
                    </span>
                  ) : null}
                  {candidate.minimized ? (
                    <span className="block text-xs text-destructive">
                      {t(unusable ? "minimizedUnusable" : "minimized")}
                    </span>
                  ) : null}
                </span>
              </Label>
            )
          })}
        </RadioGroup>
      ) : null}

      <p className="text-xs text-muted-foreground">{hint}</p>
    </section>
  )
}
