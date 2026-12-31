/**
 * Attention Radar runner — orchestrates collect → generate → persist.
 *
 * How often a report is made is the schedule's business alone; a run that makes
 * none says why. Reads settings + resolves the utility LLM client the same way
 * the conversation-title generator does.
 */

import { registerPendingAccountWriteFlusher } from "@/lib/accounts/pending-write-flush"
import {
  activeDatabaseEpoch,
  activeDatabaseName,
  getDb,
  onActiveDatabaseChange,
} from "@/lib/db/schema"
import { getSettings } from "@/lib/db/settings"
import type { BackgroundModelRefusal } from "@/lib/ai/background-model"
import { buildUtilityLlmClient, utilityCallRefusal } from "@/lib/ai/generation/utility-client"
import { readOpenObligation } from "@/lib/db/obligations"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import {
  holdsPersonalSourceGrants,
  personalSourceGrantTables,
  readPersonalSourceGrants,
} from "@/lib/integrations/personal-sources/grants"
import { parseExternalRadarSource } from "@/lib/integrations/personal-sources/radar-signals"
import { resolveFormattingTimeZone } from "@/lib/profile/timezone"
import { collectRadarItems, computeHeatmap, type RadarCollection } from "./collect"
import { generateRadarReport } from "./generate"
import { reportSourcesHold, reportSourceTables } from "./live-sources"
import { isAllClear, isNews, newSince, sourceRefKey } from "./news"
import { isCommitment } from "./item-kinds"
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
/** How many of the things that did not fit a report it remembers. */
const MAX_UNLISTED = 500

const REFUSALS: Record<BackgroundModelRefusal, string> = {
  "not-configured":
    "No model can write the report here. Add a provider with an API key in Settings → Providers.",
  "data-policy":
    "Not sent: the data policy allows none of the connected providers. Change it in the provider settings, or connect an allowed provider.",
}

/** Thrown when no model may or can write the report. */
export class NoRadarModelError extends Error {
  constructor(readonly refusal: BackgroundModelRefusal = "not-configured") {
    super(REFUSALS[refusal])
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
  /** On whose behalf it reads their calendars, mail and tasks. */
  credentialContext?: PersonalCredentialContext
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
  /** What the report was written from was deleted, or may no longer be read. */
  | "sources-changed"
  /** The model answered without content. */
  | "empty-result"

export type RadarRunOutcome =
  | { status: "saved"; report: RadarReport }
  | { status: "skipped"; reason: RadarSkipReason; coverage?: RadarSourceCoverage[] }

interface InFlightRadarRun {
  trigger: RunRadarOptions["trigger"]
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

/** Why the schedule makes no report at this moment, whatever there is to say. */
function reasonScheduleRests(
  radar: RadarSettings,
  last: RadarReport | undefined,
  now: number
): RadarSkipReason | null {
  if (!radar.enabled) return "disabled"
  if ((radar.schedule?.mode ?? "off") === "off") return "schedule-off"
  return last && now - last.generatedAt < SCHEDULED_DEDUPE_WINDOW_MS ? "recent-report" : null
}

/** Whether these items are worth a report, and if not, why. */
function reasonToSkip(
  items: readonly RadarDataItem[],
  coverage: readonly RadarSourceCoverage[]
): RadarSkipReason | null {
  if (items.length >= RADAR_MIN_ITEMS || items.some(isCommitment)) return null
  if (coverage.some((row) => row.status === "unavailable" || (row.reason && !row.onlyMail))) {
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
  { signal, credentialContext }: Pick<RunRadarOptions, "signal" | "credentialContext"> = {}
): Promise<RadarPreview> {
  const [settings, last] = await Promise.all([getSettings(), getLatestRadarReport("self")])
  const found = await collectRadarItems({
    windowDays: radar.windowDays,
    timeZone: resolveFormattingTimeZone(settings?.profile),
    ...(last?.unlisted ? { passedOver: last.unlisted } : {}),
    ...(radar.externalSources ? { externalSources: radar.externalSources } : {}),
    ...(credentialContext ? { credentialContext } : {}),
    ...(signal ? { signal } : {}),
  })
  const { commitments, mails, saved } = newSince(last, found)
  const counts = new Map<RadarPreview["news"][number]["source"], number>()
  for (const { source, id } of [...commitments, ...mails]) {
    const from = source === "external" ? parseExternalRadarSource(id)?.sourceId : "obligation"
    if (from) counts.set(from, (counts.get(from) ?? 0) + 1)
  }
  if (saved > 0) counts.set("saved", saved)
  return {
    reason:
      reasonScheduleRests(radar, last, Date.now()) ?? reasonForScheduleToSkip(radar, last, found),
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
  const grounds = { ...out, sources: [...items] }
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

/** A run the person asked for says nothing about whether the schedule may make one. */
function isPersonsRun(flight: InFlightRadarRun, opts: RunRadarOptions): boolean {
  return opts.trigger === "schedule" && flight.trigger === "manual"
}

/**
 * Share a run in progress. One the schedule had no use for, or whose sources
 * did not open to it, is made after all when the person asks.
 */
async function joinRun(flight: InFlightRadarRun, opts: RunRadarOptions): Promise<RadarRunOutcome> {
  const outcome = await awaitWithCallerSignal(flight, opts.signal)
  const scheduleOnly =
    outcome.status === "skipped" &&
    (outcome.reason === "unchanged" ||
      outcome.reason === "all-clear" ||
      outcome.reason === "sources-unavailable")
  return opts.trigger === "manual" && scheduleOnly ? runRadarReport(opts) : outcome
}

/**
 * Wait for a report the person asked for, without holding on to it. The
 * schedule decides by itself afterwards: whether it may make one at all, and
 * whether this one was just made.
 */
async function letFinish(flight: InFlightRadarRun, signal?: AbortSignal): Promise<void> {
  const cancelled = new Promise<void>((resolve) =>
    signal?.addEventListener("abort", () => resolve(), { once: true })
  )
  await Promise.race([
    flight.promise.then(
      () => undefined,
      () => undefined
    ),
    cancelled,
  ])
  throwIfAborted(signal)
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
    } else if (!isPersonsRun(existing, opts)) {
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

  const latest = await getLatestRadarReport("self", dbGuard)
  if (opts.signal?.aborted) throwIfAborted(opts.signal)
  if (activeDatabaseName() !== expectedDatabase || activeDatabaseEpoch() !== expectedEpoch) {
    throw new RadarAccountChangedError(expectedDatabase, activeDatabaseName())
  }
  if (opts.trigger === "schedule") {
    const rests = reasonScheduleRests(radar, latest, now)
    if (rests) return skipped(rests)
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
    } else if (isPersonsRun(raced, opts)) {
      await letFinish(raced, opts.signal)
      return runRadarReport(opts)
    } else {
      return joinRun(raced, opts)
    }
  }

  const runController = new AbortController()
  const flight: InFlightRadarRun = {
    trigger: opts.trigger,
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
      const model = { session: null, appSettings: settings, featureId: "attention-radar" }
      const client = buildUtilityLlmClient(model)
      let previousCorpusKey: string | undefined

      // Up to two passes: if a source is deleted, corrected or made ineligible
      // while the model runs, `saveRadarReport` refuses the tainted report
      // (`null`) so derived prose never lands (B1). Re-collect
      // once from surviving sources when the live corpus actually changed. The
      // same goes for a personal source the person switches off or reconnects
      // meanwhile: what was read of it is neither sent nor stored.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        assertActiveAndNotAborted()
        const db = getDb()
        const grants = await readPersonalSourceGrants(db)
        assertActiveAndNotAborted()
        const found = await collectRadarItems({
          windowDays,
          now,
          timeZone,
          ...(latest?.unlisted ? { passedOver: latest.unlisted } : {}),
          externalSources: grants.sources,
          ...(opts.credentialContext ? { credentialContext: opts.credentialContext } : {}),
          signal: runController.signal,
        })
        assertActiveAndNotAborted()
        if (!(await holdsPersonalSourceGrants(db, grants))) continue
        assertActiveAndNotAborted()
        const { items, unlisted, coverage, activity } = found
        const reason =
          opts.trigger === "schedule"
            ? reasonForScheduleToSkip(radar, latest, found)
            : reasonToSkip(items, coverage)
        if (reason) return skipped(reason, coverage)

        const corpusKey = [JSON.stringify(grants), ...items.map(sourceRefKey)].join("|")
        if (attempt > 0 && corpusKey === previousCorpusKey) {
          return skipped("sources-changed", coverage)
        }
        previousCorpusKey = corpusKey

        if (!client) throw new NoRadarModelError(utilityCallRefusal(model) ?? undefined)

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
          ...(unlisted.length > 0
            ? { unlisted: unlisted.slice(0, MAX_UNLISTED).map(sourceRefKey) }
            : {}),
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
              stillHolds: {
                tables: [...reportSourceTables(db), ...personalSourceGrantTables(db)],
                check: async () =>
                  (await reportSourcesHold(db, report.sources ?? [], now)) &&
                  (await holdsPersonalSourceGrants(db, grants)),
              },
            })
            // `null`: a source of the report was deleted, corrected or became
            // ineligible (`B1`), or is no longer the person's to read.
            savedReport = persisted
            if (savedReport !== null) {
              await pruneRadarReports(suggestionKey, undefined, dbGuard)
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
