"use client"

import Link from "next/link"
import { useId, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { getMemory } from "@/lib/db/memories"
import { getCapturedItem } from "@/lib/db/captured-items"
import { readRadarObligation } from "@/lib/radar/collect"
import { parseExternalRadarSource } from "@/lib/integrations/personal-sources/radar-signals"
import {
  decideRadarSuggestion,
  isSuggestionSettled,
  radarSuggestions,
  RadarSuggestionSettledError,
  suggestionSources,
  type RadarSourceRef,
} from "@/lib/radar/suggestions"
import type { ObligationKind } from "@/lib/db/obligations"
import type { RadarReport, RadarSuggestion } from "@cognia/plugin-contract/types/radar/index"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { RunArtifactLinks } from "@/components/scheduler/run-artifact-links"

export function RadarTaskResults({ taskId }: { taskId: string }) {
  const t = useTranslations("radar.decisions")
  const latest = useLiveQuery(async () => {
    try {
      return (await schedulerDb.getTaskExecutions(taskId, 1))[0] ?? null
    } catch {
      return null
    }
  }, [taskId])
  return (
    <div>
      <Link className="text-sm underline" href={`/scheduler?taskId=${encodeURIComponent(taskId)}`}>
        {t("track")}
      </Link>
      {latest?.output ? <RunArtifactLinks output={latest.output} /> : null}
    </div>
  )
}

/** What a reference still leads to, read when it is shown: a report keeps no copy. */
type SourceContent =
  | { state: "found"; text: string; obligation?: ObligationKind }
  /** Deleted or archived; for an obligation, dealt with. */
  | { state: "gone" }
  | { state: "unreadable" }

async function readSource(source: RadarSourceRef): Promise<SourceContent> {
  const found = (text: string | null | undefined): SourceContent =>
    text === null || text === undefined ? { state: "gone" } : { state: "found", text }
  try {
    switch (source.source) {
      case "memory": {
        const memory = await getMemory(source.id)
        return found(memory?.status === "active" ? memory.text : null)
      }
      case "obligation": {
        const obligation = await readRadarObligation(source.id)
        return obligation
          ? { state: "found", text: obligation.detail, obligation: obligation.kind }
          : { state: "gone" }
      }
      case "capture": {
        const capture = await getCapturedItem(source.id)
        return found(
          capture && (capture.text || capture.enrichment?.markdown || capture.sourceUrl || "")
        )
      }
      case "external":
        return { state: "gone" }
    }
  } catch {
    return { state: "unreadable" }
  }
}

export function RadarSource({ source }: { source: RadarSourceRef }) {
  const t = useTranslations("radar.decisions")
  // The app's locale, not the OS default `toLocaleString` would pick.
  const locale = useLocale()
  const external = source.source === "external" ? parseExternalRadarSource(source.id) : null
  const content = useLiveQuery(() => readSource(source), [source.source, source.id])
  return (
    <li className="text-xs text-muted-foreground">
      {t(source.source)} ·{" "}
      <time dateTime={new Date(source.at).toISOString()}>
        {new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
          source.at
        )}
      </time>
      {external ? (
        <span>
          {" — "}
          {t(`externalKind.${external.kind}`, { source: t(`sourceNames.${external.sourceId}`) })}
        </span>
      ) : content === undefined ? (
        <span> — {t("loading")}</span>
      ) : content.state === "found" ? (
        <details>
          <summary>{t("viewSource")}</summary>
          {content.obligation ? <p>{t(`obligationKind.${content.obligation}`)}</p> : null}
          <p className="whitespace-pre-wrap">{content.text.slice(0, 1200)}</p>
          {source.source === "memory" && (
            <Link href={`/memory?id=${encodeURIComponent(source.id)}`}>{t("openSource")}</Link>
          )}
        </details>
      ) : (
        <span>
          {" — "}
          {content.state === "gone" && source.source === "obligation"
            ? t("sourceSettled")
            : content.state === "gone"
              ? t("unavailable")
              : t("unreadable")}
        </span>
      )}
    </li>
  )
}

export interface RadarSuggestionCardProps {
  reportId: string
  suggestion: Pick<RadarSuggestion, "id" | "status" | "taskId" | "dispatchError">
  text: string
  sources: readonly RadarSourceRef[]
}

/**
 * One suggestion with everything a decision needs: the whole instruction, what
 * it rests on, and what accepting it does. One without a source is the model's
 * guess, so its instruction is shown for editing before it can run. The same
 * card serves a report's history and the Needs me list.
 */
export function RadarSuggestionCard({
  reportId,
  suggestion,
  text,
  sources,
}: RadarSuggestionCardProps) {
  const t = useTranslations("radar.decisions")
  const instructionId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [instruction, setInstruction] = useState<string>()
  const pending = suggestion.status === "pending"
  const settled =
    useLiveQuery(
      async () => pending && (await isSuggestionSettled(sources)),
      [pending, sources.map((row) => row.id).join("|")]
    ) === true

  const decide = async (decision: "accepted" | "dismissed") => {
    setBusy(true)
    setError(undefined)
    try {
      await decideRadarSuggestion(
        reportId,
        suggestion.id,
        decision,
        decision === "accepted" && instruction !== undefined ? { instruction } : {}
      )
    } catch (err) {
      setError(t(err instanceof RadarSuggestionSettledError ? "settled" : "failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2 rounded border p-3" data-testid={`radar-suggestion-${suggestion.id}`}>
      <p className="whitespace-pre-wrap break-words">{text}</p>
      {sources.length > 0 ? (
        <ul>
          {sources.map((source) => (
            <RadarSource key={`${source.source}:${source.id}`} source={source} />
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">{t("noEvidence")}</p>
      )}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {pending && settled ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs">{t("settled")}</p>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void decide("dismissed")}
          >
            {t("dismiss")}
          </Button>
        </div>
      ) : pending && instruction !== undefined ? (
        <div className="space-y-2">
          <label htmlFor={instructionId} className="text-xs font-medium">
            {t("reviewLabel")}
          </label>
          <Textarea
            id={instructionId}
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy || !instruction.trim()}
              onClick={() => void decide("accepted")}
            >
              {t("runReviewed")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setInstruction(undefined)}
            >
              {t("cancelReview")}
            </Button>
          </div>
        </div>
      ) : pending ? (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={busy}
            onClick={() => (sources.length > 0 ? void decide("accepted") : setInstruction(text))}
          >
            {sources.length > 0 ? t("accept") : t("review")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void decide("dismissed")}
          >
            {t("dismiss")}
          </Button>
        </div>
      ) : (
        <p className="text-xs">{t(suggestion.status)}</p>
      )}
      {suggestion.taskId ? <RadarTaskResults taskId={suggestion.taskId} /> : null}
      {suggestion.dispatchError ? (
        <div>
          <p role="status" className="text-xs">
            {t("dispatchFailed")}
          </p>
          <Button size="sm" disabled={busy} onClick={() => void decide("accepted")}>
            {t("retry")}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** A report's suggestions: decisions stay attached to the report they came from. */
export function RadarSuggestions({ report }: { report: RadarReport }) {
  const t = useTranslations("radar.decisions")
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">{t("acceptHelp")}</p>
      {radarSuggestions(report).map((suggestion) => (
        <RadarSuggestionCard
          key={suggestion.id}
          reportId={report.id}
          suggestion={suggestion}
          text={report.actions[suggestion.actionIndex] ?? ""}
          sources={suggestionSources(report, suggestion.actionIndex)}
        />
      ))}
    </div>
  )
}
