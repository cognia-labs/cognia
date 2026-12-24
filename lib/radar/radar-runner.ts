/**
 * Attention Radar runner — orchestrates collect → generate → persist.
 *
 * How often a report is made is the schedule's business alone; a run that makes
 * none says why. Reads settings + resolves the utility LLM client the same way
 * the conversation-title generator does.
 */

import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import { activeDatabaseEpoch, activeDatabaseName, onActiveDatabaseChange } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { readOpenObligation } from "@/lib/db/obligations"
import { parseExternalRadarSource } from "@/lib/integrations/personal-sources/radar-signals"
import { resolveFormattingTimeZone } from "@/lib/profile/timezone"
import { collectRadarItems, computeHeatmap, type RadarCollection } from "./collect"
import { generateRadarReport } from "./generate"
import { isAllClear, isNews, newSince } from "./news"
import { isCommitment } from "./prefilter"
import { askedBefore, suggestionKey } from "./suggestions"
import {
  getLatestRadarReport,
  saveRadarReport,
  pruneRadarReports,
  RadarAccountChangedError,
} from "@/lib/db/radar-reports"
import {
  DEFAULT_RADAR_SETTINGS,
  RADAR_MIN_ITEMS,
  type RadarDataItem,
  type RadarLlmOutput,
  type RadarReport,
  type RadarSettings,
  type RadarSourceCoverage,
} from "@cognia/plugin-contract/types/radar/index"

/**
 * A scheduled run this soon after a report repeats it: a catch-up run and the
 * regular one that follow each other, or a cron finer than a report is worth.
 */
const SCHEDULED_DEDUPE_WINDOW_MS = 5 * 60 * 1_000

/** Thrown when no renderer-side LLM key resolves for the radar. */
export class NoRadarModelError extends Error {
  constructor(message = "No LLM API key configured for the attention radar.") {
    super(message)
    this.name = "NoRadarModelError"
  }
}

export interface RunRadarOptions {
  /**
   * Who asks. The person may always have a report; the schedule only while the
   * radar is on and has a schedule, read when the run starts.
   */
  trigger: "manual" | "schedule"
  /**
   * Supersede any in-flight generation for the active account instead of
   * joining it (the "Force regenerate" action, B3).
   */
  fresh?: boolean
  /** Injected clock for tests. */
  now?: number
  /** Cancellation signal from scheduler or UI lifecycle. */
  signal?: AbortSignal
}

/** Why a run ended without a new report. */
export type RadarSkipReason =
  | "disabled"
  | "schedule-off"
  | "recent-report"
  /** Every source answered, and nothing is open or was saved. */
  | "nothing-to-report"
  /** Nothing was found, but not every source could be read. */
  | "sources-unavailable"
  /** Nothing is open, and too little was saved to say anything about. */
  | "too-few-items"
  /** Nothing is new since the last report. */
  | "unchanged"
  /** Every source answered and nothing is left to do; the schedule was to stop then. */
  | "all-clear"
  /** What the report was written from was deleted meanwhile. */
  | "sources-changed"
  /** The model answered without content. */
  | "empty-result"

export type RadarRunOutcome =
  | { status: "saved"; report: RadarReport }
  | { status: "skipped"; reason: RadarSkipReason; coverage?: RadarSourceCoverage[] }

interface InFlightRadarRun {
  promise: Promise<RadarRunOutcome>
  controller: AbortController
  subscribers: Set<{ aborted: boolean }>
  superseded: boolean
}

const inFlightByScope = new Map<string, InFlightRadarRun>()

function newReportId(now: number): string {
  return `radar_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const err = new Error(
    typeof signal.reason === "string" && signal.reason ? signal.reason : "Radar report cancelled"
  )
  err.name = "AbortError"
  throw err
}

function skipped(reason: RadarSkipReason, coverage?: RadarSourceCoverage[]): RadarRunOutcome {
  return { status: "skipped", reason, ...(coverage ? { coverage } : {}) }
}

/** Whether these items are worth a report, and if not, why. */
function reasonToSkip(
  items: readonly RadarDataItem[],
  coverage: readonly RadarSourceCoverage[]
): RadarSkipReason | null {
  if (items.length >= RADAR_MIN_ITEMS || items.some(isCommitment)) return null
  if (coverage.some((row) => row.status === "unavailable" || row.reason === "failed")) {
    return "sources-unavailable"
  }
  return items.length === 0 ? "nothing-to-report" : "too-few-items"
}

/** Why the schedule makes no report of what it found, if so. The person asking always gets one. */
function reasonForScheduleToSkip(
  radar: RadarSettings,
  last: RadarReport | undefined,
  found: RadarCollection
): RadarSkipReason | null {
  if (radar.stopWhenClear && isAllClear(found.items, found.coverage)) return "all-clear"
  const reason = reasonToSkip(found.items, found.coverage)
  if (reason) return reason
  return radar.onlyWhenNew !== false && !isNews(newSince(last, found)) ? "unchanged" : null
}

export interface RadarPreview {
  /** Why the schedule would make no report of it now; `null` when it would. */
  reason: RadarSkipReason | null
  /** What is new since the last report, by where it is. */
  news: { source: RadarSourceCoverage["source"] | "saved"; count: number }[]
  coverage: RadarSourceCoverage[]
}

/** What a scheduled run with these settings would find now. Reads the sources, asks no model. */
export async function previewRadarReport(
  radar: RadarSettings,
  signal?: AbortSignal
): Promise<RadarPreview> {
  const [settings, last] = await Promise.all([getSettings(), getLatestRadarReport("self")])
  const found = await collectRadarItems({
    windowDays: radar.windowDays,
    timeZone: resolveFormattingTimeZone(settings?.profile),
    ...(radar.externalSources ? { externalSources: radar.externalSources } : {}),
    ...(signal ? { signal } : {}),
  })
  const { commitments, saved } = newSince(last, found)
  const counts = new Map<RadarPreview["news"][number]["source"], number>()
  for (const { source, id } of commitments) {
    const from = source === "external" ? parseExternalRadarSource(id)?.sourceId : "obligation"
    if (from) counts.set(from, (counts.get(from) ?? 0) + 1)
  }
  if (saved > 0) counts.set("saved", saved)
  return {
    reason: reasonForScheduleToSkip(radar, last, found),
    news: [...counts].map(([source, count]) => ({ source, count })),
    coverage: found.coverage,
  }
}

/**
 * The actions still worth offering. Left out is one that rests only on
 * obligations the person has settled while the model wrote (an obligation that
 * cannot be read counts as open), and one they already accepted or dismissed
 * while what it rests on has not changed since.
 */
async function openActionIndexes(
  out: RadarLlmOutput,
  items: readonly RadarDataItem[],
  generatedAt: number
): Promise<number[]> {
  const now = Date.now()
  const asked = await askedBefore(generatedAt)
  const grounds = { actionEvidence: out.actionEvidence, sources: [...items] }
  const settled = async (item: RadarDataItem | undefined) =>
    item?.source === "obligation" &&
    (await readOpenObligation(item.id, now).catch(() => undefined)) === null
  const open = await Promise.all(
    out.actions.map(async (_, index) => {
      const evidence = out.actionEvidence?.[index] ?? []
      if (evidence.length === 0) return true
      if (asked.get(suggestionKey(grounds, index) ?? "") === "decided") return false
      const done = await Promise.all(evidence.map((source) => settled(items[source])))
      return !done.every(Boolean)
    })
  )
  return out.actions.flatMap((_, index) => (open[index] ? [index] : []))
}

function awaitWithCallerSignal(
  flight: InFlightRadarRun,
  callerSignal?: AbortSignal
): Promise<RadarRunOutcome> {
  if (callerSignal?.aborted) {
    throwIfAborted(callerSignal)
  }
  const subscriber = { aborted: false }
  flight.subscribers.add(subscriber)

  return new Promise<RadarRunOutcome>((resolve, reject) => {
    const cleanup = () => {
      callerSignal?.removeEventListener("abort", onCallerAbort)
      flight.subscribers.delete(subscriber)
    }
    const onCallerAbort = () => {
      subscriber.aborted = true
      const hasLiveSubscriber = Array.from(flight.subscribers).some((s) => !s.aborted)
      if (!hasLiveSubscriber && !flight.controller.signal.aborted) {
        flight.controller.abort(callerSignal?.reason)
      }
      cleanup()
      try {
        throwIfAborted(callerSignal)
      } catch (err) {
        reject(err)
      }
    }
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
    flight.promise.then(
      (result) => {
        cleanup()
        if (callerSignal?.aborted) {
          try {
            throwIfAborted(callerSignal)
          } catch (err) {
            reject(err)
          }
          return
        }
        resolve(result)
      },
      (err) => {
        cleanup()
        reject(err)
      }
    )
  })
}

/** Share a run in progress. One that only the schedule had no use for is made after all when asked. */
async function joinRun(flight: InFlightRadarRun, opts: RunRadarOptions): Promise<RadarRunOutcome> {
  const outcome = await awaitWithCallerSignal(flight, opts.signal)
  const scheduleOnly =
    outcome.status === "skipped" &&
    (outcome.reason === "unchanged" || outcome.reason === "all-clear")
  return opts.trigger === "manual" && scheduleOnly ? runRadarReport(opts) : outcome
}

/**
 * Generate a radar report. Returns the saved report, or why none was made.
 * Throws {@link NoRadarModelError} when no model key is available.
 *
 * Overlapping calls on the same database scope share a single in-flight
 * generation by default (`B3`); pass `fresh: true` to supersede an in-flight
 * run and start anew with fresh collection.
 */
export async function runRadarReport(opts: RunRadarOptions): Promise<RadarRunOutcome> {
  if (opts.signal?.aborted) {
    throwIfAborted(opts.signal)
  }
  const expectedDatabase = activeDatabaseName()
  const expectedEpoch = activeDatabaseEpoch()
  const scopeKey = `${expectedDatabase}#${expectedEpoch}`
  const dbGuard = { expectDatabase: expectedDatabase, expectEpoch: expectedEpoch }

  const existing = inFlightByScope.get(scopeKey)
  if (existing && !existing.controller.signal.aborted) {
    if (opts.fresh) {
      existing.superseded = true
      inFlightByScope.delete(scopeKey)
      const supersedeErr = new Error("Radar report superseded by force regenerate")
      supersedeErr.name = "AbortError"
      existing.controller.abort(supersedeErr)
    } else {
      return joinRun(existing, opts)
    }
  }

  const settings = await getSettings()
  if (opts.signal?.aborted) throwIfAborted(opts.signal)
  if (activeDatabaseName() !== expectedDatabase || activeDatabaseEpoch() !== expectedEpoch) {
    throw new RadarAccountChangedError(expectedDatabase, activeDatabaseName())
  }
  const radar = settings?.attentionRadar ?? DEFAULT_RADAR_SETTINGS
  const now = opts.now ?? Date.now()
  const windowDays = radar.windowDays ?? DEFAULT_RADAR_SETTINGS.windowDays
  const timeZone = resolveFormattingTimeZone(settings?.profile)

  let latest: RadarReport | undefined
  if (opts.trigger === "schedule") {
    if (!radar.enabled) return skipped("disabled")
    if ((radar.schedule?.mode ?? "off") === "off") return skipped("schedule-off")
    latest = await getLatestRadarReport("self", dbGuard)
    if (opts.signal?.aborted) throwIfAborted(opts.signal)
    if (activeDatabaseName() !== expectedDatabase || activeDatabaseEpoch() !== expectedEpoch) {
      throw new RadarAccountChangedError(expectedDatabase, activeDatabaseName())
    }
    if (latest && now - latest.generatedAt < SCHEDULED_DEDUPE_WINDOW_MS) {
      return skipped("recent-report")
    }
  }

  // Re-check single-flight in case another caller entered generation while we
  // were reading settings.
  const raced = inFlightByScope.get(scopeKey)
  if (raced && !raced.controller.signal.aborted) {
    if (opts.fresh) {
      raced.superseded = true
      inFlightByScope.delete(scopeKey)
      const supersedeErr = new Error("Radar report superseded by force regenerate")
      supersedeErr.name = "AbortError"
      raced.controller.abort(supersedeErr)
    } else {
      return joinRun(raced, opts)
    }
  }

  const runController = new AbortController()
  const flight: InFlightRadarRun = {
    controller: runController,
    subscribers: new Set(),
    superseded: false,
    promise: Promise.resolve(skipped("nothing-to-report")),
  }
  const stopDbWatch = onActiveDatabaseChange((nextName) => {
    runController.abort(new RadarAccountChangedError(expectedDatabase, nextName))
  })

  const assertActiveAndNotAborted = () => {
    if (activeDatabaseName() !== expectedDatabase || activeDatabaseEpoch() !== expectedEpoch) {
      throw new RadarAccountChangedError(expectedDatabase, activeDatabaseName())
    }
    throwIfAborted(runController.signal)
  }

  flight.promise = (async () => {
    try {
      const client = buildUtilityLlmClient({
        session: null,
        appSettings: settings,
        featureId: "attention-radar",
      })
      let previousCorpusKey: string | undefined

      // Up to two passes: if a source is deleted or made ineligible while the
      // model runs, `saveRadarReport(..., { verifyLiveSources: true })` refuses
      // the tainted report (`null`) so derived prose never lands (B1). Re-collect
      // once from surviving sources when the live corpus actually changed.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        assertActiveAndNotAborted()
        const found = await collectRadarItems({
          windowDays,
          now,
          timeZone,
          ...(radar.externalSources ? { externalSources: radar.externalSources } : {}),
          signal: runController.signal,
        })
        assertActiveAndNotAborted()
        const { items, coverage, activity } = found
        const reason =
          opts.trigger === "schedule"
            ? reasonForScheduleToSkip(radar, latest, found)
            : reasonToSkip(items, coverage)
        if (reason) return skipped(reason, coverage)

        const corpusKey = items.map((item) => `${item.source}:${item.id}:${item.at}`).join("|")
        if (attempt > 0 && corpusKey === previousCorpusKey) {
          return skipped("sources-changed", coverage)
        }
        previousCorpusKey = corpusKey

        if (!client) throw new NoRadarModelError()

        const out = await generateRadarReport(client, {
          items,
          locale: settings?.language,
          now,
          timeZone,
          coverage,
          signal: runController.signal,
        })
        assertActiveAndNotAborted()
        if (
          !out.verdict.trim() &&
          out.atAGlance.length === 0 &&
          out.actions.length === 0 &&
          out.topicCloud.length === 0
        ) {
          return skipped("empty-result", coverage)
        }
        const actionIndexes = await openActionIndexes(out, items, now)
        assertActiveAndNotAborted()
        const reportId = newReportId(now)
        const report: RadarReport = {
          id: reportId,
          scope: "self",
          generatedAt: now,
          windowDays,
          itemCount: items.length,
          heatmap: computeHeatmap(activity, windowDays, now, timeZone),
          ...out,
          coverage,
          sources: items.map(({ id, source, at, rev }) => ({
            id,
            source,
            at,
            ...(rev !== undefined ? { rev } : {}),
          })),
          suggestions: actionIndexes.map((actionIndex) => ({
            id: `${reportId}:action:${actionIndex}`,
            actionIndex,
            status: "pending",
          })),
        }

        let savedReport: RadarReport | null = report
        let commitPromise: Promise<void> | undefined
        const unregisterFlusher = registerPendingAccountWriteFlusher(async () => {
          await commitPromise
        })
        try {
          assertActiveAndNotAborted()
          commitPromise = (async () => {
            const persisted = await saveRadarReport(report, {
              ...dbGuard,
              verifyLiveSources: true,
              now,
            })
            // `null`: a source of the report was deleted or became ineligible (`B1`).
            savedReport = persisted
            if (savedReport !== null) {
              await pruneRadarReports(undefined, dbGuard)
            }
          })()
          await commitPromise
        } finally {
          unregisterFlusher()
        }
        if (savedReport !== null) {
          return { status: "saved", report: savedReport }
        }
      }
      return skipped("sources-changed")
    } finally {
      stopDbWatch()
      if (inFlightByScope.get(scopeKey) === flight) {
        inFlightByScope.delete(scopeKey)
      }
    }
  })()

  inFlightByScope.set(scopeKey, flight)
  return awaitWithCallerSignal(flight, opts.signal)
}
