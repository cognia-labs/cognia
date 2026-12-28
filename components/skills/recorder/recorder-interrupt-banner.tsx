"use client"

/**
 * What happened when a recording ended without the user asking.
 *
 * Two things it always says: *why*, and whether anything was lost. The journal
 * is preserved on every interrupt path, so reviewing what was captured is a real
 * offer rather than a hope — and saying so is what stops a kill switch feeling
 * like a data-loss event.
 *
 * Reviewing never records again, so it is offered whatever the reason was.
 */

import { useTranslations } from "next-intl"
import { AlertTriangle } from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import type { InterruptReason } from "@/lib/skills/recording/types"

interface Props {
  reason: InterruptReason
  stepCount: number
  onReview: () => void
  onStartOver: () => void
  onDiscard: () => void
}

export function RecorderInterruptBanner({
  reason,
  stepCount,
  onReview,
  onStartOver,
  onDiscard,
}: Props) {
  const t = useTranslations("skills.recorder.interrupt")
  const captured = stepCount > 0

  return (
    <Alert>
      <AlertTriangle className="size-4" aria-hidden />
      <AlertTitle>{t("title")}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p className="text-xs">{t(`reason.${reason}`)}</p>
        <p className="text-xs text-muted-foreground">
          {captured ? t("recoverable") : t("nothingCaptured")}
        </p>
        <div className="flex gap-2">
          {captured ? (
            <>
              <Button size="sm" onClick={onReview}>
                {t("review")}
              </Button>
              <Button size="sm" variant="ghost" onClick={onDiscard}>
                {t("discard")}
              </Button>
            </>
          ) : (
            <Button size="sm" onClick={onStartOver}>
              {t("startOver")}
            </Button>
          )}
        </div>
      </AlertDescription>
    </Alert>
  )
}
