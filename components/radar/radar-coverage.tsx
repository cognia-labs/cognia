"use client"

import { useTranslations } from "next-intl"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import type { RadarSourceCoverage } from "@cognia/plugin-contract/types/radar/index"

/**
 * What a report could not show: a source it failed to read, or items that did
 * not fit. Renders nothing when everything was read.
 */
export function RadarCoverageNotice({
  coverage,
}: {
  coverage: readonly RadarSourceCoverage[] | undefined
}) {
  const t = useTranslations("radar.coverage")
  const gaps = (coverage ?? []).filter((row) => row.status !== "ok")
  if (gaps.length === 0) return null
  return (
    <Alert data-testid="radar-coverage">
      <AlertTitle>{t("title")}</AlertTitle>
      <AlertDescription>
        <ul className="list-disc space-y-0.5 pl-4">
          {gaps.map((row) => {
            const source = t(`sources.${row.source}`)
            return (
              <li key={row.source}>
                {row.status === "unavailable"
                  ? t("unavailable", { source, reason: t(`reasons.${row.reason ?? "failed"}`) })
                  : row.reason
                    ? t("partial", { source, reason: t(`reasons.${row.reason}`) })
                    : null}
                {row.omitted ? (
                  <span>
                    {row.reason ? " " : null}
                    {t("omitted", { source, count: row.omitted })}
                  </span>
                ) : null}
              </li>
            )
          })}
        </ul>
      </AlertDescription>
    </Alert>
  )
}
