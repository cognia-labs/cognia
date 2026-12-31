"use client"

import { useTranslations } from "next-intl"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import type { RadarSourceCoverage } from "@cognia/plugin-contract/types/radar/index"

/**
 * What a report could not show: a source it failed to read, or items that did
 * not fit. Renders nothing when everything was read. `title` names what is
 * incomplete when it is not a report.
 */
export function RadarCoverageNotice({
  coverage,
  title,
}: {
  coverage: readonly RadarSourceCoverage[] | undefined
  title?: string
}) {
  const t = useTranslations("radar.coverage")
  const gaps = (coverage ?? []).filter((row) => row.status !== "ok")
  if (gaps.length === 0) return null
  return (
    <Alert data-testid="radar-coverage">
      <AlertTitle>{title ?? t("title")}</AlertTitle>
      <AlertDescription>
        <ul className="list-disc space-y-0.5 pl-4">
          {gaps.flatMap((row) => {
            const source = t(`sources.${row.source}`)
            const lines = []
            if (row.status === "unavailable")
              lines.push(
                t("unavailable", { source, reason: t(`reasons.${row.reason ?? "failed"}`) })
              )
            else if (row.reason)
              lines.push(t("partial", { source, reason: t(`reasons.${row.reason}`) }))
            if (row.omitted)
              lines.push(
                t(row.onlyMail ? "omittedMail" : "omitted", { source, count: row.omitted })
              )
            return lines.map((line) => <li key={line}>{line}</li>)
          })}
        </ul>
      </AlertDescription>
    </Alert>
  )
}
