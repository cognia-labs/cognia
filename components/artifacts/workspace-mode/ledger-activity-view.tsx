"use client"

/**
 * The file events the ledger observed while the runs in view were working, in
 * the Conversation changes tab's Activity view (ADR-0267): every create, edit,
 * delete and rename, with who made it and how the ledger knows (the watcher, a
 * tool call, or a reconcile after a gap), newest last.
 *
 * Several runs (a turn across repositories, the whole conversation) merge
 * into one timeline. A run whose watcher overflowed says so in its summary,
 * because its timeline was reconstructed rather than observed.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Loader2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { getTaskResourceSummary, listTaskResourceEvents } from "@/lib/task-workspace/client"
import type {
  ResourceEvent,
  TaskResourceSummary,
  TaskWorkspaceOrigin,
} from "@/lib/task-workspace/types"
import { cn } from "@/lib/utils"

import type { LedgerResourceFilters } from "./ledger-files-view"

const EVENT_PAGE = 1000

type TimeRange = "all" | "5m" | "1h" | "24h"

const RANGE_MS: Record<Exclude<TimeRange, "all">, number> = {
  "5m": 5 * 60_000,
  "1h": 60 * 60_000,
  "24h": 24 * 60 * 60_000,
}

interface RunEvents {
  runId: string
  events: ResourceEvent[]
  nextPageToken?: string
  summary: TaskResourceSummary | null
}

/** Events of several runs as one timeline, filtered, oldest first. */
export function mergeLedgerEvents(
  runs: readonly RunEvents[],
  filters: Pick<LedgerResourceFilters, "origin" | "captureClass"> & {
    kind: "all" | ResourceEvent["kind"]
  },
  cutoff: number | null
): ResourceEvent[] {
  return runs
    .flatMap((run) => run.events)
    .filter(
      (event) =>
        (filters.origin === "all" || event.origin === filters.origin) &&
        (filters.kind === "all" || event.kind === filters.kind) &&
        (filters.captureClass === "all" || event.captureClass === filters.captureClass) &&
        (cutoff === null || event.observedAt >= cutoff)
    )
    .sort((a, b) => a.observedAt - b.observedAt || a.seq - b.seq)
}

export function LedgerActivityView({
  runIds,
  layout,
  revision = 0,
  origin: hostOrigin,
}: {
  runIds: string[]
  layout: "desktop" | "mobile"
  revision?: number
  /** Originating Host for historical runs (F07). */
  origin?: TaskWorkspaceOrigin
}) {
  const t = useTranslations("artifacts.workspace.taskResources")
  const [state, setState] = useState<{
    key: string
    runs: RunEvents[]
    error: string | null
  } | null>(null)
  const [loadingMoreKey, setLoadingMoreKey] = useState<string | null>(null)
  const [origin, setOrigin] = useState<LedgerResourceFilters["origin"]>("all")
  const [kind, setKind] = useState<"all" | ResourceEvent["kind"]>("all")
  const [captureClass, setCaptureClass] = useState<LedgerResourceFilters["captureClass"]>("all")
  const [range, setRange] = useState<{ value: TimeRange; at: number }>({ value: "all", at: 0 })
  const key = JSON.stringify([runIds, hostOrigin ?? null, revision])
  const activeKeyRef = useRef(key)
  const loadMoreGenRef = useRef(0)
  const mobile = layout === "mobile"
  const loadingMore = loadingMoreKey === key

  useLayoutEffect(() => {
    activeKeyRef.current = key
  }, [key])

  useEffect(() => {
    let cancelled = false
    loadMoreGenRef.current += 1
    void Promise.all(
      runIds.map(async (runId): Promise<RunEvents> => {
        const [page, summary] = await Promise.all([
          hostOrigin
            ? listTaskResourceEvents(runId, { pageSize: EVENT_PAGE }, hostOrigin)
            : listTaskResourceEvents(runId, { pageSize: EVENT_PAGE }),
          (hostOrigin
            ? getTaskResourceSummary(runId, hostOrigin)
            : getTaskResourceSummary(runId)
          ).catch(() => null),
        ])
        return { runId, events: page.items, nextPageToken: page.nextPageToken, summary }
      })
    )
      .then((runs) => {
        if (!cancelled) setState({ key, runs, error: null })
      })
      .catch((reason: unknown) => {
        // Key the failure to `key` so the spinner stops and switching to a
        // succeeding source clears the stale error banner.
        if (!cancelled) {
          setState({
            key,
            runs: [],
            error: reason instanceof Error ? reason.message : String(reason),
          })
        }
      })
    return () => {
      cancelled = true
      // R3-P2 #7: invalidate any in-flight `loadMore` on key change or unmount.
      loadMoreGenRef.current += 1
    }
    // `key` is the value identity of `runIds`, `hostOrigin`, and `revision`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])

  const loaded = state?.key === key
  const error = loaded ? state.error : null
  const runs = useMemo(() => (loaded && !state.error ? state.runs : null), [loaded, state])
  const events = useMemo(
    () =>
      runs
        ? mergeLedgerEvents(
            runs,
            { origin, kind, captureClass },
            range.value === "all" ? null : range.at - RANGE_MS[range.value]
          )
        : [],
    [runs, origin, kind, captureClass, range]
  )
  const totals = useMemo(() => {
    const summaries = (runs ?? []).flatMap((run) => (run.summary ? [run.summary] : []))
    return {
      events: summaries.reduce((sum, summary) => sum + summary.eventCount, 0),
      source: summaries.reduce((sum, summary) => sum + summary.counts.source, 0),
      generated: summaries.reduce((sum, summary) => sum + summary.counts.generated, 0),
      overflow: summaries.reduce((sum, summary) => sum + summary.overflowCount, 0),
      completeness: summaries.find((summary) => summary.completeness !== "complete")?.completeness,
      known: summaries.length > 0,
    }
  }, [runs])
  const more = (runs ?? []).filter((run) => run.nextPageToken)

  const loadMore = useCallback(async () => {
    if (!runs) return
    // A12: tag pagination requests with the active key and generation so a
    // slow page from an earlier run can never overwrite a newly selected run.
    const requestKey = key
    const generation = ++loadMoreGenRef.current
    setLoadingMoreKey(requestKey)
    try {
      const next = await Promise.all(
        runs.map(async (run) => {
          if (!run.nextPageToken) return run
          const page = hostOrigin
            ? await listTaskResourceEvents(
                run.runId,
                { pageSize: EVENT_PAGE, pageToken: run.nextPageToken },
                hostOrigin
              )
            : await listTaskResourceEvents(run.runId, {
                pageSize: EVENT_PAGE,
                pageToken: run.nextPageToken,
              })
          return {
            ...run,
            events: [...run.events, ...page.items],
            nextPageToken: page.nextPageToken,
          }
        })
      )
      if (activeKeyRef.current !== requestKey || loadMoreGenRef.current !== generation) return
      setState({ key: requestKey, runs: next, error: null })
    } catch (reason) {
      if (activeKeyRef.current !== requestKey || loadMoreGenRef.current !== generation) return
      setState({
        key: requestKey,
        runs,
        error: reason instanceof Error ? reason.message : String(reason),
      })
    } finally {
      if (activeKeyRef.current === requestKey && loadMoreGenRef.current === generation) {
        setLoadingMoreKey((current) => (current === requestKey ? null : current))
      }
    }
  }, [key, runs, hostOrigin])

  const select = cn(
    "rounded-md border bg-background px-2",
    mobile ? "h-9 w-full min-w-0 truncate text-sm" : "h-8 text-xs"
  )
  const wrapper = mobile ? "min-w-0 w-full" : undefined

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="ledger-activity-view">
      <div
        className={cn(
          "flex shrink-0 gap-2 border-b p-2",
          mobile ? "grid grid-cols-2" : "flex-wrap"
        )}
      >
        <NativeSelect
          aria-label={t("originFilter")}
          value={origin}
          onChange={(event) => setOrigin(event.target.value as LedgerResourceFilters["origin"])}
          className={select}
          wrapperClassName={wrapper}
        >
          <option value="all">{t("allOrigins")}</option>
          <option value="agent">{t("agent")}</option>
          <option value="user">{t("user")}</option>
          <option value="unknown">{t("unknown")}</option>
        </NativeSelect>
        <NativeSelect
          aria-label={t("statusFilter")}
          value={kind}
          onChange={(event) => setKind(event.target.value as "all" | ResourceEvent["kind"])}
          className={select}
          wrapperClassName={wrapper}
        >
          <option value="all">{t("allStatuses")}</option>
          <option value="created">{t("created")}</option>
          <option value="modified">{t("modified")}</option>
          <option value="deleted">{t("deleted")}</option>
          <option value="renamed">{t("renamed")}</option>
        </NativeSelect>
        <NativeSelect
          aria-label={t("captureFilter")}
          value={captureClass}
          onChange={(event) =>
            setCaptureClass(event.target.value as LedgerResourceFilters["captureClass"])
          }
          className={select}
          wrapperClassName={wrapper}
        >
          <option value="all">{t("allCaptureClasses")}</option>
          <option value="source">{t("sourceFiles")}</option>
          <option value="generated">{t("generatedFiles")}</option>
        </NativeSelect>
        <NativeSelect
          aria-label={t("timeFilter")}
          value={range.value}
          onChange={(event) => setRange({ value: event.target.value as TimeRange, at: Date.now() })}
          className={select}
          wrapperClassName={wrapper}
        >
          <option value="all">{t("allTime")}</option>
          <option value="5m">{t("lastFiveMinutes")}</option>
          <option value="1h">{t("lastHour")}</option>
          <option value="24h">{t("lastDay")}</option>
        </NativeSelect>
      </div>
      {totals.known ? (
        <div
          className="flex shrink-0 flex-wrap items-center gap-3 border-b px-3 py-2 text-xs text-muted-foreground"
          data-testid="ledger-activity-summary"
        >
          <span>{t("eventCount", { count: totals.events })}</span>
          <span>{t("sourceEventCount", { count: totals.source })}</span>
          <span>{t("generatedEventCount", { count: totals.generated })}</span>
          <span>{t(totals.completeness ?? "complete")}</span>
          {totals.overflow > 0 ? (
            <span className="text-amber-600 dark:text-amber-400">
              {t("overflowCount", { count: totals.overflow })}
            </span>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="border-b px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto">
        {!loaded ? (
          <Loader2Icon className="mx-auto mt-8 size-5 animate-spin" aria-label={t("loading")} />
        ) : error ? null : events.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6 text-sm text-muted-foreground">
            {t("timelineEmpty")}
          </div>
        ) : (
          <ol data-testid="ledger-activity-events">
            {events.map((event) => (
              <li
                key={event.eventId}
                className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 border-b px-3 py-2 text-xs"
              >
                <span className="text-muted-foreground">#{event.seq}</span>
                <div className="min-w-0">
                  <div className="truncate font-mono">{event.path ?? t(event.kind)}</div>
                  <div className="text-muted-foreground">
                    {t(event.captureClass)} · {t(event.origin)} · {t(event.evidence)}
                  </div>
                </div>
                <div className="text-right text-muted-foreground">
                  <div>{t(event.kind)}</div>
                  <time dateTime={new Date(event.observedAt).toISOString()}>
                    {new Date(event.observedAt).toLocaleTimeString()}
                  </time>
                </div>
              </li>
            ))}
          </ol>
        )}
        {more.length > 0 ? (
          <div className="flex justify-center p-3">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loadingMore}
              onClick={() => void loadMore()}
            >
              {t("loadMoreEvents")}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
