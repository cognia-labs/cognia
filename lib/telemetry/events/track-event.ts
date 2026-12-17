import { hasNoLeakingPii } from "@cognia/redact"
import type { TransportHealthSnapshot } from "@/types/logging"
import { appendBehaviorEvent } from "@/lib/db/behavior-events"
import {
  BEHAVIOR_TELEMETRY_CATEGORIES,
  getBehaviorTelemetrySettings,
  subscribeBehaviorTelemetrySettings,
  type BehaviorTelemetryCategory,
} from "./settings"
import {
  TELEMETRY_EVENT_CATALOG,
  validateTelemetryEventAttributes,
  type TelemetryEventCatalog,
  type TelemetryEventName,
} from "./catalog"

type EventAttributes = Record<string, string | number | boolean>
/** Posts one serialized OTLP `resourceLogs` payload; rejects when refused. */
type OtlpBodySender = (body: string, signal?: AbortSignal) => Promise<void>

export interface FrozenSamplingDecision {
  /** Frozen keep/drop decision captured when a multi-step attempt started. */
  decision: "in" | "out"
  /** Effective sample rate at the moment the attempt started (reported for coverage metadata). */
  sampleRate: number
}

export interface BehaviorEventDeliveryOptions {
  /**
   * Transport cancellation signal for this telemetry write ONLY — never pass a
   * business operation's already-aborted `AbortSignal` when reporting that the
   * business operation was cancelled, or delivery will skip with `"aborted"`.
   */
  signal?: AbortSignal
  /** Flush final metrics without waiting for the destination batch timer. */
  flushImmediately?: boolean
  /**
   * Events that update one measurement share a key (a Web Vital's id): the
   * first sampling decision for a key holds for every later update, so a
   * destination never keeps an early value while the final one is sampled
   * away (audit A14). Raising the rate to 1 or lowering it to 0 still wins.
   */
  samplingKey?: string
  /**
   * Correlation key shared across distinct lifecycle event names of the same
   * logical entity (for example `workflow.run:${runId}` across `started`,
   * `completed`, `failed`, and `cancelled`). Unlike `samplingKey`, it is not
   * prefixed with the event name and hashes deterministically without a
   * process-random salt so resume and cross-process cancellation share the
   * exact same keep/drop decision (WT-03).
   */
  correlationSamplingKey?: string
  /**
   * Frozen sampling decision captured when a multi-step attempt started
   * (`beginTelemetryAttempt`). Keeps all steps of the attempt consistent even
   * if fractional `sampleRate` changes mid-attempt, while still honouring
   * opt-out (`enabled: false`, category disabled, or `sampleRate <= 0`).
   */
  frozenSampling?: FrozenSamplingDecision
}

export interface BehaviorEventEnvelope {
  name: TelemetryEventName
  category: (typeof TELEMETRY_EVENT_CATALOG)[TelemetryEventName]["category"]
  at: number
  attributes: EventAttributes
  /** Effective sample rate applied to this event (`0..1`), used by exporters for coverage metadata. */
  sampleRate?: number
}

export interface BehaviorEventExporter {
  id: string
  export: (event: BehaviorEventEnvelope, options?: BehaviorEventDeliveryOptions) => Promise<void>
  /**
   * Require the account's remote-destination consent on top of the master
   * switch. Set by the generic OTLP sink, and by any destination whose host
   * offers no per-destination toggle of its own (the headless brain).
   */
  requiresRemoteConsent?: boolean
  /** Withdraw consent immediately and discard any destination-owned queue. */
  close?: () => void | Promise<void>
  /** Drop queued/retrying work without disabling a configured destination. */
  discardPending?: (filter?: { category?: BehaviorTelemetryCategory }) => void
  /** Normal runtime teardown: stop accepting events and drain pending work. */
  shutdown?: () => void | Promise<void>
  /** Current exporter delivery health for the unified Logs overview. */
  getHealth?: () => TransportHealthSnapshot
}

export type BehaviorEventSkippedReason =
  | "aborted"
  | "disabled"
  | "category-disabled"
  | "sampled-out"
  | "invalid"
  | "pii-blocked"
  | "no-destinations"

export interface BehaviorEventDeliveryResult {
  /** Destination ids that accepted the event (`local` denotes Dexie). */
  delivered: string[]
  /** Destination ids that were attempted but rejected the event. */
  failed: string[]
  /** Populated only when no destination was attempted because a gate skipped the event. */
  skippedReason?: BehaviorEventSkippedReason
}

export type BehaviorEventDeliveryStatus = "delivered" | "partial" | "failed" | "skipped"

/**
 * Classify a delivery result without conflating partial acceptance (for example
 * `local` succeeded while a remote exporter failed) with full delivery.
 */
export function classifyBehaviorEventDelivery(
  result: BehaviorEventDeliveryResult
): BehaviorEventDeliveryStatus {
  if (result.skippedReason) return "skipped"
  if (result.delivered.length > 0 && result.failed.length === 0) return "delivered"
  if (result.delivered.length > 0 && result.failed.length > 0) return "partial"
  if (result.failed.length > 0) return "failed"
  return "skipped"
}

let exporters: BehaviorEventExporter[] = []

/**
 * Per-session random salt mixed into deterministic sampling keys (audit UI16).
 * Keeps every update of one measurement consistent for the document lifetime in
 * O(1) memory — no cache eviction can re-roll a long-lived CLS/INP measurement.
 */
let samplingSalt = Math.random().toString(36).slice(2)

/** FNV-1a 32-bit hash with Murmur3 fmix32 finalizer mapped uniformly into `[0, 1)`. */
function hashToUnitInterval(input: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  // Murmur3 fmix32 avalanche finalizer keeps consecutive short keys uniformly distributed.
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return (hash >>> 0) / 0x100000000
}

/** Session-salted score for single-event-name updates (`samplingKey`). */
function samplingScore(key: string): number {
  return hashToUnitInterval(`${samplingSalt}\u0000${key}`)
}

/** Process-stable score for cross-event lifecycle correlation (`correlationSamplingKey`). */
export function correlationSamplingScore(key: string): number {
  return hashToUnitInterval(key)
}

function sampledIn(
  sampleRate: number,
  key: string | undefined,
  correlationKey: string | undefined
): boolean {
  if (sampleRate >= 1) return true
  if (sampleRate <= 0) return false
  if (correlationKey !== undefined) return correlationSamplingScore(correlationKey) < sampleRate
  if (key === undefined) return Math.random() < sampleRate
  return samplingScore(key) < sampleRate
}

subscribeBehaviorTelemetrySettings((previous, next) => {
  if (previous.enabled && !next.enabled) {
    for (const exporter of exporters) exporter.discardPending?.()
    return
  }
  if (previous.destinations.remote && !next.destinations.remote) {
    for (const exporter of exporters) {
      if (exporter.requiresRemoteConsent) exporter.discardPending?.()
    }
  }
  for (const category of BEHAVIOR_TELEMETRY_CATEGORIES) {
    if (previous.categories[category] && !next.categories[category]) {
      for (const exporter of exporters) exporter.discardPending?.({ category })
    }
  }
})

/**
 * Swap the active exporter set.
 *
 * Only exporters that are actually going away are closed: `applyTransportSettings()`
 * re-runs on every settings save and reuses live destinations, so closing the
 * whole previous list would discard a pending batch (or, worse, withdraw consent
 * on a destination the user just kept enabled).
 */
export function configureBehaviorEventExporters(next: BehaviorEventExporter[]): void {
  const retained = new Set(next)
  for (const exporter of exporters) {
    if (!retained.has(exporter)) void exporter.close?.()
  }
  exporters = [...next]
}

export async function shutdownBehaviorEventExporters(): Promise<void> {
  const shuttingDown = exporters
  exporters = []
  await Promise.allSettled(
    shuttingDown.map((exporter) =>
      Promise.resolve(exporter.shutdown ? exporter.shutdown() : exporter.close?.())
    )
  )
}

export function getBehaviorEventExporterHealthSnapshot(): Record<string, TransportHealthSnapshot> {
  return Object.fromEntries(
    exporters.flatMap((exporter) => {
      const health = exporter.getHealth?.()
      return health ? [[exporter.id, health] as const] : []
    })
  )
}

function abortablePromise<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("OTLP export aborted"))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("OTLP export aborted"))
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      }
    )
  })
}

export function createOtlpBehaviorEventExporter(exportBody: OtlpBodySender): BehaviorEventExporter {
  let closed = false
  let epoch = 0
  const categoryEpochs = new Map<BehaviorTelemetryCategory, number>()
  let discardReason = new Error("OTLP behavior exporter discarded pending requests")
  const activeControllers = new Map<AbortController, BehaviorTelemetryCategory>()
  const inFlight = new Set<Promise<void>>()

  const categoryEpoch = (category: BehaviorTelemetryCategory): number =>
    categoryEpochs.get(category) ?? 0

  const abortActive = (reason: Error, category?: BehaviorTelemetryCategory) => {
    if (category) {
      categoryEpochs.set(category, categoryEpoch(category) + 1)
      for (const [controller, controllerCategory] of activeControllers) {
        if (controllerCategory !== category) continue
        controller.abort(reason)
        activeControllers.delete(controller)
      }
      return
    }
    epoch += 1
    discardReason = reason
    for (const controller of activeControllers.keys()) controller.abort(reason)
    activeControllers.clear()
  }

  return {
    id: "otlp",
    requiresRemoteConsent: true,
    export: (event, options) => {
      const callerSignal = options?.signal
      if (callerSignal?.aborted) {
        return Promise.reject(callerSignal.reason ?? new Error("OTLP export aborted"))
      }
      if (closed) {
        return Promise.reject(new Error("OTLP behavior exporter is closed"))
      }
      const requestEpoch = epoch
      const requestCategoryEpoch = categoryEpoch(event.category)
      const controller = new AbortController()
      activeControllers.set(controller, event.category)
      const onCallerAbort = () =>
        controller.abort(callerSignal?.reason ?? new Error("OTLP export aborted"))
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
      if (callerSignal?.aborted) onCallerAbort()
      const work = (async () => {
        try {
          const body = toOtlpLogBody(event.name, event.attributes, event.at, event.sampleRate)
          await abortablePromise(exportBody(body, controller.signal), controller.signal)
          // Reject completions from a superseded epoch even when the underlying
          // sender ignored the AbortSignal (audit UI17). Note: graceful
          // `shutdown()` sets `closed` without bumping `epoch` so in-flight
          // work can drain cleanly.
          if (
            requestEpoch !== epoch ||
            requestCategoryEpoch !== categoryEpoch(event.category) ||
            controller.signal.aborted
          ) {
            throw controller.signal.reason ?? discardReason
          }
        } finally {
          callerSignal?.removeEventListener("abort", onCallerAbort)
          activeControllers.delete(controller)
        }
      })()
      inFlight.add(work)
      const releaseInFlight = () => {
        inFlight.delete(work)
      }
      // Use `.then(fn, fn)` instead of `void work.finally(fn)`: `.finally()`
      // creates a derived rejected promise with no handler, leaking an
      // unhandledrejection whenever an OTLP export fails.
      work.then(releaseInFlight, releaseInFlight)
      return work
    },
    discardPending: (filter) => {
      const reason = filter?.category
        ? new Error(`OTLP ${filter.category} behavior telemetry consent was withdrawn`)
        : new Error("OTLP behavior telemetry consent was withdrawn")
      abortActive(reason, filter?.category)
    },
    close: () => {
      closed = true
      abortActive(new Error("OTLP behavior exporter was replaced or closed"))
    },
    shutdown: async () => {
      // Normal teardown: stop accepting new events and drain in-flight requests.
      closed = true
      await Promise.allSettled([...inFlight])
    },
  }
}

function toOtlpLogBody(
  name: TelemetryEventName,
  attributes: EventAttributes,
  at: number,
  sampleRate = 1
): string {
  return JSON.stringify({
    resourceLogs: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "cognia-ai" } }] },
        scopeLogs: [
          {
            scope: { name: "cognia.behavior" },
            logRecords: [
              {
                timeUnixNano: `${at}000000`,
                body: { stringValue: name },
                attributes: [
                  { key: "event.name", value: { stringValue: name } },
                  { key: "cognia.identity_scope", value: { stringValue: "installation" } },
                  { key: "cognia.sample_rate", value: { doubleValue: sampleRate } },
                  ...Object.entries(attributes).map(([key, value]) => ({
                    key,
                    value:
                      typeof value === "boolean"
                        ? { boolValue: value }
                        : typeof value === "number"
                          ? { doubleValue: value }
                          : { stringValue: value },
                  })),
                ],
              },
            ],
          },
        ],
      },
    ],
  })
}

export async function trackEventDelivery<Name extends TelemetryEventName>(
  name: Name,
  attributes: TelemetryEventCatalog[Name],
  options?: BehaviorEventDeliveryOptions
): Promise<BehaviorEventDeliveryResult> {
  const empty = (skippedReason?: BehaviorEventSkippedReason): BehaviorEventDeliveryResult =>
    skippedReason ? { delivered: [], failed: [], skippedReason } : { delivered: [], failed: [] }
  const settings = getBehaviorTelemetrySettings()
  if (options?.signal?.aborted) return empty("aborted")
  if (!settings.enabled) return empty("disabled")
  if (!Object.prototype.hasOwnProperty.call(TELEMETRY_EVENT_CATALOG, name)) return empty("invalid")
  const definition = TELEMETRY_EVENT_CATALOG[name]
  if (!definition) return empty("invalid")
  if (!settings.categories[definition.category]) return empty("category-disabled")
  // A user-triggered delivery probe must be deterministic: it still requires
  // the master/category consent and passes every privacy gate, but sampling it
  // away would make a healthy PostHog destination appear broken at random.
  const isDeliveryProbe = name === "telemetry.posthog.test"
  const samplingKey =
    options?.samplingKey === undefined ? undefined : `${name}:${options.samplingKey}`
  let effectiveSampleRate = settings.sampleRate
  if (!isDeliveryProbe) {
    if (options?.frozenSampling) {
      const frozenRate = options.frozenSampling.sampleRate
      if (!Number.isFinite(frozenRate) || frozenRate < 0 || frozenRate > 1) {
        return empty("invalid")
      }
      if (settings.sampleRate <= 0 || options.frozenSampling.decision === "out") {
        return empty("sampled-out")
      }
      effectiveSampleRate = frozenRate
    } else if (!sampledIn(settings.sampleRate, samplingKey, options?.correlationSamplingKey)) {
      return empty("sampled-out")
    }
  } else {
    effectiveSampleRate = 1
  }
  const normalized = validateTelemetryEventAttributes(name, attributes)
  if (!normalized) return empty("invalid")
  if (!hasNoLeakingPii(JSON.stringify({ name, attributes: normalized }))) {
    return empty("pii-blocked")
  }

  const at = Date.now()
  const envelope: BehaviorEventEnvelope = {
    name,
    category: definition.category,
    at,
    attributes: normalized,
    sampleRate: effectiveSampleRate,
  }
  const sessionId = "sessionId" in normalized ? String(normalized.sessionId) : undefined
  const writes: Array<{ id: string; promise: Promise<unknown> }> = []
  if (settings.destinations.local) {
    writes.push({
      id: "local",
      promise: appendBehaviorEvent(
        { eventName: name, at, sessionId, attributes: normalized },
        { maxEntries: settings.maxStoredEvents, maxAgeDays: settings.retentionDays }
      ),
    })
  }
  for (const eventExporter of exporters) {
    if (eventExporter.requiresRemoteConsent && !settings.destinations.remote) continue
    writes.push({
      id: eventExporter.id,
      promise: options ? eventExporter.export(envelope, options) : eventExporter.export(envelope),
    })
  }
  if (writes.length === 0) return empty("no-destinations")
  const results = await Promise.allSettled(writes.map((write) => write.promise))
  return results.reduce<BehaviorEventDeliveryResult>((delivery, result, index) => {
    delivery[result.status === "fulfilled" ? "delivered" : "failed"].push(writes[index].id)
    return delivery
  }, empty())
}

export async function trackEvent<Name extends TelemetryEventName>(
  name: Name,
  attributes: TelemetryEventCatalog[Name],
  options?: BehaviorEventDeliveryOptions
): Promise<boolean> {
  const delivery = await trackEventDelivery(name, attributes, options)
  return delivery.delivered.length > 0
}

export const __TESTING__ = {
  toOtlpLogBody,
  samplingScore,
  correlationSamplingScore,
  setSamplingSalt(salt: string) {
    samplingSalt = salt
  },
}
