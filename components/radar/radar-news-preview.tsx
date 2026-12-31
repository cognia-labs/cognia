"use client"

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Loader2Icon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { previewRadarReport, type RadarPreview } from "@/lib/radar/radar-runner"
import type { RadarSettings } from "@cognia/plugin-contract/types/radar/index"
import { sameValue } from "@/lib/utils/stable-json"
import { RadarCoverageNotice } from "./radar-coverage"

/**
 * What a scheduled run with these settings, saved or not, would find now, and
 * whether it would make a report of it.
 */
export function RadarNewsPreview({ settings }: { settings: RadarSettings }) {
  const t = useTranslations("radar.preview")
  const tSkip = useTranslations("radar.skip")
  const tSource = useTranslations("radar.coverage.sources")
  /** The settings an answer is for, or is being looked up for. Other settings have none yet. */
  const [asked, setAsked] = useState<RadarSettings | null>(null)
  const [answer, setAnswer] = useState<{ preview?: RadarPreview; error?: string } | null>(null)
  const running = useRef<AbortController | null>(null)

  useEffect(() => () => running.current?.abort(), [])

  const look = async () => {
    running.current?.abort()
    const controller = new AbortController()
    running.current = controller
    setAsked(settings)
    setAnswer(null)
    try {
      const preview = await previewRadarReport(settings, {
        signal: controller.signal,
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
      if (!controller.signal.aborted) setAnswer({ preview })
    } catch (error) {
      if (!controller.signal.aborted) {
        setAnswer({ error: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  const current = asked !== null && sameValue(asked, settings)
  const busy = current && answer === null
  const found = current ? answer : null
  const preview = found?.preview
  return (
    <div className="space-y-2">
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void look()}
        aria-label={t("actionAria")}
      >
        {busy ? <Loader2Icon className="size-3.5 animate-spin" /> : null}
        {t("action")}
      </Button>
      <div role="status" className="space-y-2 text-xs text-muted-foreground">
        {found?.error ? <p>{t("failed", { message: found.error })}</p> : null}
        {preview ? (
          <>
            <p className="text-foreground">
              {preview.reason ? t("wouldNot", { reason: tSkip(preview.reason) }) : t("would")}
            </p>
            {preview.news.length > 0 ? (
              <div>
                <p>{t("sources")}</p>
                <ul className="list-disc pl-4">
                  {preview.news.map(({ source, count }) => (
                    <li key={source}>
                      {t("news", {
                        source: source === "saved" ? t("saved") : tSource(source),
                        count,
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p>{t("none")}</p>
            )}
            <RadarCoverageNotice title={t("incomplete")} coverage={preview.coverage} />
          </>
        ) : null}
      </div>
    </div>
  )
}
