/**
 * Attention Radar runner — orchestrates collect → generate → persist.
 *
 * Guards (mirroring OpenWiki): skip when fewer than `RADAR_MIN_ITEMS` items are
 * available, or when the last report is newer than `intervalDays` (unless
 * `force`). Reads settings + resolves the utility LLM client the same way the
 * conversation-title generator does.
 */

import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import { activeDatabaseEpoch, activeDatabaseName, onActiveDatabaseChange } from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { collectRadarItems, computeHeatmap } from "./collect"
import { generateRadarReport } from "./generate"
import {
  getLatestRadarReport,
  saveRadarReport,
  pruneRadarReports,
  RadarAccountChangedError,
} from "@/lib/db/radar-reports"
import {
  DEFAULT_RADAR_SETTINGS,
  RADAR_MIN_ITEMS,
  type RadarReport,
} from "@cognia/plugin-contract/types/radar/index"

const DAY_MS = 86_400_000
/** Short duplicate-fire guard for cron-scheduled briefings. */
const SCHEDULED_DEDUPE_WINDOW_MS = 5 * 60 * 1_000

/** Thrown when no renderer-side LLM key resolves for the radar. */
export class NoRadarModelError extends Error {
  constructor(message = "No LLM API key configured for the attention radar.") {
    super(message)
    this.name = "NoRadarModelError"
  }
}

export interface RunRadarOptions {
  /** Bypass the interval + skip guards (the "Run now" button). */
  force?: boolean
  /**
   * True when triggered by the cron scheduler (`daily` / `weekly` / `custom`).
   * Scheduled fires honor their own cron cadence rather than `intervalDays` so
   * daily briefings are not silently skipped under default `intervalDays: 3`.
   */
  scheduled?: boolean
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

interface InFlightRadarRun {
  promise: Promise<RadarReport | null>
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

function awaitWithCallerSignal(
  flight: InFlightRadarRun,
  callerSignal?: AbortSignal
): Promise<RadarReport | null> {
  if (callerSignal?.aborted) {
    throwIfAborted(callerSignal)
  }
  const subscriber = { aborted: false }
  flight.subscribers.add(subscriber)

  return new Promise<RadarReport | null>((resolve, reject) => {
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

/**
 * Generate a radar report. Returns the saved report, or `null` when a guard
 * skipped generation (too soon since the last report, too few items, or all
 * sources deleted before commit). Throws {@link NoRadarModelError} when no
 * model key is available.
 *
 * Overlapping calls on the same database scope share a single in-flight
 * generation by default (`B3`); pass `fresh: true` to supersede an in-flight
 * run and start anew with fresh collection.
 */
export async function runRadarReport(opts: RunRadarOptions = {}): Promise<RadarReport | null> {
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
      return awaitWithCallerSignal(existing, opts.signal)
    }
  }

  const settings = await getSettings()
  if (opts.signal?.aborted) throwIfAborted(opts.signal)
  if (activeDatabaseName() !== expectedDatabase || activeDatabaseEpoch() !== expectedEpoch) {
    throw new RadarAccountChangedError(expectedDatabase, activeDatabaseName())
  }
  const radar = settings?.attentionRadar ?? DEFAULT_RADAR_SETTINGS
  if (!opts.force && !radar.enabled) return null
  const now = opts.now ?? Date.now()
  const windowDays = radar.windowDays ?? DEFAULT_RADAR_SETTINGS.windowDays
  const intervalDays = radar.intervalDays ?? DEFAULT_RADAR_SETTINGS.intervalDays

  if (!opts.force) {
    const latest = await getLatestRadarReport("self", dbGuard)
    if (opts.signal?.aborted) throwIfAborted(opts.signal)
    if (activeDatabaseName() !== expectedDatabase || activeDatabaseEpoch() !== expectedEpoch) {
      throw new RadarAccountChangedError(expectedDatabase, activeDatabaseName())
    }
    const minGapMs = opts.scheduled ? SCHEDULED_DEDUPE_WINDOW_MS : intervalDays * DAY_MS
    if (latest && now - latest.generatedAt < minGapMs) {
      return null
    }
  }

  // Re-check single-flight in case another caller entered generation while we
  // were checking settings/interval guards.
  const raced = inFlightByScope.get(scopeKey)
  if (raced && !raced.controller.signal.aborted) {
    if (opts.fresh) {
      raced.superseded = true
      inFlightByScope.delete(scopeKey)
      const supersedeErr = new Error("Radar report superseded by force regenerate")
      supersedeErr.name = "AbortError"
      raced.controller.abort(supersedeErr)
    } else {
      return awaitWithCallerSignal(raced, opts.signal)
    }
  }

  const runController = new AbortController()
  const flight: InFlightRadarRun = {
    controller: runController,
    subscribers: new Set(),
    superseded: false,
    promise: Promise.resolve(null),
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
        const items = await collectRadarItems({
          windowDays,
          now,
          ...(radar.externalSources ? { externalSources: radar.externalSources } : {}),
          signal: runController.signal,
        })
        assertActiveAndNotAborted()
        const hasUrgentPersonalSignal = items.some(
          (item) => item.source === "obligation" || item.source === "external"
        )
        if (items.length === 0 || (!hasUrgentPersonalSignal && items.length < RADAR_MIN_ITEMS)) {
          return null
        }

        const corpusKey = items.map((item) => `${item.source}:${item.id}:${item.at}`).join("|")
        if (attempt > 0 && corpusKey === previousCorpusKey) {
          return null
        }
        previousCorpusKey = corpusKey

        if (!client) throw new NoRadarModelError()

        const out = await generateRadarReport(client, {
          items,
          locale: settings?.language,
          signal: runController.signal,
        })
        assertActiveAndNotAborted()
        if (
          !out.verdict.trim() &&
          out.atAGlance.length === 0 &&
          out.actions.length === 0 &&
          out.topicCloud.length === 0
        ) {
          return null
        }
        const reportId = newReportId(now)
        const report: RadarReport = {
          id: reportId,
          scope: "self",
          generatedAt: now,
          windowDays,
          itemCount: items.length,
          heatmap: computeHeatmap(items, windowDays, now),
          ...out,
          sources: items.map(({ id, source, at }) => ({ id, source, at })),
          suggestions: out.actions.map((_, actionIndex) => ({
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
            // `saveRadarReport` returns `null` when `verifyLiveSources` rejects
            // a report tainted by deleted/ineligible sources (`B1`), and
            // `undefined` in legacy void mocks.
            savedReport = persisted === null ? null : (persisted ?? report)
            if (savedReport !== null) {
              await pruneRadarReports(undefined, dbGuard)
            }
          })()
          await commitPromise
        } finally {
          unregisterFlusher()
        }
        if (savedReport !== null) {
          return savedReport
        }
      }
      return null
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
