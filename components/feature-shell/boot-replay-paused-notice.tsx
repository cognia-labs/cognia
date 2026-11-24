"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { PauseCircle } from "lucide-react"

import type { BootReplayEntry } from "@/types/recovery/events"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { useTopic } from "@/hooks/use-topic"
import { cn } from "@/lib/utils"

/**
 * Work a page owns that this start holds back (ADR-0260 §4): runs, jobs or
 * deliveries left over from an earlier run, paused while boot replays are
 * held. Reads only the recovery topics, so any page may show it without
 * importing the recovery module, and offers "Resume automatic tasks" when the
 * publisher allows it. Renders nothing while nothing of the page's is held.
 */
export interface BootReplayPausedNoticeProps {
  /** The entries whose held work this page shows. */
  entries: readonly BootReplayEntry[]
  className?: string
}

export function BootReplayPausedNotice({ entries, className }: BootReplayPausedNoticeProps) {
  const t = useTranslations("featureShell.bootReplayPaused")
  const gate = useTopic("recovery.boot")
  const holds = useTopic("recovery.bootReplayHolds")
  const [resuming, setResuming] = useState(false)
  const [failed, setFailed] = useState(false)

  if (!gate || gate.allowed) return null
  const count = entries.reduce((total, entry) => total + (holds?.[entry] ?? 0), 0)
  if (count === 0) return null

  const resume = gate.resume
  const onResume = async () => {
    if (!resume) return
    setResuming(true)
    setFailed(false)
    try {
      setFailed(!(await resume()))
    } finally {
      setResuming(false)
    }
  }

  return (
    <Alert
      data-testid="boot-replay-paused"
      data-reason={gate.reason ?? "safeBoot"}
      className={cn(className)}
    >
      <PauseCircle aria-hidden />
      <AlertTitle>{t("title", { count })}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>{t(`reason.${gate.reason ?? "safeBoot"}`)}</p>
        {resume ? (
          <Button size="sm" variant="outline" disabled={resuming} onClick={() => void onResume()}>
            {t("resume")}
          </Button>
        ) : null}
        {failed ? <p className="text-destructive text-xs">{t("resumeFailed")}</p> : null}
      </AlertDescription>
    </Alert>
  )
}
