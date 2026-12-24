"use client"

import { useLocale, useTranslations } from "next-intl"
import type { RadarSourceRead } from "@/lib/radar/source-reads"
import type { RadarExternalSourceId } from "@cognia/plugin-contract/types/radar/index"

/** Whether a report really got anything from the source, next to whether its tools were found. */
export function SourceLastRead({
  id,
  read,
}: {
  id: RadarExternalSourceId
  read?: RadarSourceRead
}) {
  const t = useTranslations("settings.connections.personalSources.lastRead")
  const tReason = useTranslations("radar.coverage.reasons")
  const locale = useLocale()
  const format = (at: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(at)
  return (
    <div
      className="space-y-0.5 text-[11px] text-muted-foreground"
      data-testid={`personal-source-last-read-${id}`}
    >
      {read?.failure ? (
        <p className="text-destructive">
          {t("failed", {
            date: format(read.failure.at),
            reason: tReason(read.failure.reason),
          })}
        </p>
      ) : null}
      <p>{read?.readAt !== undefined ? t("read", { date: format(read.readAt) }) : t("never")}</p>
    </div>
  )
}
