"use client"

import Link from "next/link"
import { useEffect, useId, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { markRadarReportTold } from "@/lib/db/radar-reports"
import { decidePairedSuggestion, readPairedSuggestion } from "@/lib/radar/paired-suggestions"
import { readSourceContent, type RadarSourceContent } from "@/lib/radar/source-content"
import { parseExternalRadarSource } from "@/lib/integrations/personal-sources/radar-signals"
import {
  decideRadarSuggestion,
  radarSuggestions,
  RadarSuggestionNeedsReviewError,
  RadarSuggestionSettledError,
  readSuggestionGrounds,
  reopenRadarSuggestion,
  suggestionSources,
  type RadarSourceRef,
} from "@/lib/radar/suggestions"
import type { RadarReport, RadarSuggestion } from "@cognia/plugin-contract/types/radar/index"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { showScheduleOf } from "@/lib/scheduler/scheduler-host-target"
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
      <Link
        className="text-sm underline"
        href={`/scheduler?taskId=${encodeURIComponent(taskId)}`}
        onClick={() => showScheduleOf("local")}
      >
        {t("track")}
      </Link>
      {latest?.output ? <RunArtifactLinks output={latest.output} /> : null}
    </div>
  )
}

/** `content` for a source of the paired Host: this device's own rows would not say. */
export function RadarSource({
  source,
  content: given,
}: {
  source: RadarSourceRef
  content?: RadarSourceContent | "loading"
}) {
  const t = useTranslations("radar.decisions")
  // The app's locale, not the OS default `toLocaleString` would pick.
  const locale = useLocale()
  const external = source.source === "external" ? parseExternalRadarSource(source.id) : null
  const own = useLiveQuery(
    async () => (given ? undefined : readSourceContent(source)),
    [given === undefined, source.source, source.id]
  )
  const content = given === "loading" ? undefined : (given ?? own)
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
          <p className="whitespace-pre-wrap">{content.text}</p>
          {source.source === "memory" && !given && (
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
  /**
   * The suggestion is the paired Host's: it is looked up and decided there.
   * Called after a decision, for the list to be read again.
   */
  onHost?: { decided: () => Promise<void> }
}

const GONE: RadarSourceContent = { state: "gone" }
const UNREADABLE: RadarSourceContent = { state: "unreadable" }

/** Why an instruction is to be checked before it runs. */
const REVIEW_REASONS = {
  none: "noEvidence",
  changed: "groundsChanged",
  unchecked: "groundsUnchecked",
} as const

/**
 * One suggestion with everything a decision needs: the whole instruction, what
 * it rests on, and what accepting it does. When nothing backs it, or what did
 * is not as the report found it, its instruction is shown for editing before it
 * can run. The same card serves a report's history and the Needs me list.
 */
export function RadarSuggestionCard({
  reportId,
  suggestion,
  text,
  sources,
  onHost,
}: RadarSuggestionCardProps) {
  const t = useTranslations("radar.decisions")
  const instructionId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [instruction, setInstruction] = useState<string>()
  const pending = suggestion.status === "pending"
  const remote = onHost !== undefined
  const view = useLiveQuery(async () => {
    if (!remote) return { grounds: pending ? await readSuggestionGrounds(sources) : "open" }
    try {
      const found = await readPairedSuggestion(reportId, suggestion.id)
      return found ?? { grounds: "settled" as const, contents: sources.map(() => GONE) }
    } catch {
      return { grounds: "unchecked" as const, contents: sources.map(() => UNREADABLE) }
    }
  }, [
    remote,
    reportId,
    suggestion.id,
    pending,
    sources.map((row) => `${row.id}@${row.rev ?? row.at}`).join("|"),
  ])
  const contents = view && "contents" in view ? view.contents : undefined
  const grounds = view?.grounds
  const reviewReason =
    grounds === "none" || grounds === "changed" || grounds === "unchecked"
      ? REVIEW_REASONS[grounds]
      : null

  // Who sees it here needs no notice of it.
  useEffect(() => {
    if (pending && !remote) void markRadarReportTold(reportId).catch(() => undefined)
  }, [pending, remote, reportId])

  const reopen = async () => {
    setBusy(true)
    setError(undefined)
    try {
      await reopenRadarSuggestion(reportId, suggestion.id)
    } catch {
      setError(t("failed"))
    } finally {
      setBusy(false)
    }
  }

  const decide = async (decision: "accepted" | "dismissed") => {
    setBusy(true)
    setError(undefined)
    try {
      await (onHost ? decidePairedSuggestion : decideRadarSuggestion)(
        reportId,
        suggestion.id,
        decision,
        decision === "accepted" && instruction !== undefined ? { instruction } : {}
      )
      await onHost?.decided()
    } catch (err) {
      // It changed between the look and the click.
      if (err instanceof RadarSuggestionNeedsReviewError) setInstruction(text)
      else setError(t(err instanceof RadarSuggestionSettledError ? "settled" : "failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2 rounded border p-3" data-testid={`radar-suggestion-${suggestion.id}`}>
      <p className="whitespace-pre-wrap break-words">{text}</p>
      {sources.length > 0 ? (
        <ul>
          {sources.map((source, index) => (
            <RadarSource
              key={`${source.source}:${source.id}`}
              source={source}
              {...(remote ? { content: contents?.[index] ?? "loading" } : {})}
            />
          ))}
        </ul>
      ) : null}
      {pending && reviewReason ? (
        <p className="text-xs text-muted-foreground">{t(reviewReason)}</p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {pending && grounds === "settled" ? (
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
            disabled={busy || grounds === undefined}
            onClick={() => (reviewReason ? setInstruction(text) : void decide("accepted"))}
          >
            {reviewReason ? t("review") : t("accept")}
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
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs">{t(suggestion.status)}</p>
          {suggestion.status === "dismissed" ? (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void reopen()}>
              {t("reopen")}
            </Button>
          ) : null}
        </div>
      )}
      {suggestion.taskId && !remote ? <RadarTaskResults taskId={suggestion.taskId} /> : null}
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
