"use client"

import { useState } from "react"
import { AlertTriangle, ArrowRight, Square } from "lucide-react"
import { usePluginTranslations } from "@cognia/plugin-sdk/api/i18n"
import { Button, Card, CardContent, Progress, cn } from "@cognia/plugin-ui"
import { PLUGIN_ID } from "../env"
import type { MeetingRuntime } from "../runtime"
import { isQuarantinedAttendance } from "../state-machine"
import type { MeetingSession } from "../types"
import { AttendanceBadge } from "./status-badges"
import { useElapsedClock } from "./use-meetings"

interface ActiveMeetingBannerProps {
  runtime: MeetingRuntime
  session: MeetingSession
  onOpen: (sessionId: string) => void
}

export function ActiveMeetingBanner({ runtime, session, onOpen }: ActiveMeetingBannerProps) {
  const t = usePluginTranslations(PLUGIN_ID)
  const [stopping, setStopping] = useState(false)
  const quarantined = isQuarantinedAttendance(session.attendance)
  const isLive = session.attendance === "joined"
  const elapsed = useElapsedClock(
    session.coverage.captureStartedAt ?? session.updatedAt,
    isLive || session.attendance === "waiting"
  )
  const capBytes = runtime.getConfig().maxRawBytesPerSession
  const capPercent = Math.min(100, Math.round((session.coverage.rawBytes / capBytes) * 100))

  const handleQuickStop = async () => {
    setStopping(true)
    try {
      await runtime.stopSession(session.id, "banner-quick-stop")
    } finally {
      setStopping(false)
    }
  }

  return (
    <Card
      className={cn(
        "border-l-2 shadow-none",
        quarantined
          ? "border-l-destructive bg-destructive/5"
          : isLive
            ? "border-l-emerald-500 bg-emerald-500/5"
            : "border-l-amber-500 bg-amber-500/5"
      )}
      data-testid="active-meeting-banner"
    >
      <CardContent className="flex flex-col gap-2 p-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {quarantined && (
                <AlertTriangle className="size-3.5 shrink-0 text-destructive" aria-hidden="true" />
              )}
              <span className="truncate text-xs font-semibold">
                {session.ref.topic ?? session.ref.number ?? session.id}
              </span>
              <AttendanceBadge status={session.attendance} />
            </div>
            <p className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums text-muted-foreground">
              {elapsed && <span>{elapsed}</span>}
              <span>{t("sessions.segmentCount", { count: session.coverage.segmentCount })}</span>
              {session.ref.botDisplayName && (
                <span className="font-sans">{session.ref.botDisplayName}</span>
              )}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={() => onOpen(session.id)}
            >
              {t("banner.open")}
              <ArrowRight className="size-3" aria-hidden="true" />
            </Button>
            {!quarantined && (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className="h-7 px-2 text-xs"
                disabled={stopping}
                onClick={() => void handleQuickStop()}
              >
                <Square className="size-3" aria-hidden="true" />
                {t("actions.stopBot")}
              </Button>
            )}
          </div>
        </div>

        {isLive && (
          <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
            <Progress value={capPercent} className="h-1 flex-1" />
            <span className="tabular-nums">
              {t("banner.capacityUsed", { percent: capPercent })}
            </span>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
