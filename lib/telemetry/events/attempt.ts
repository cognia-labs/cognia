import { getBehaviorTelemetrySettings, type BehaviorTelemetryCategory } from "./settings"
import type { TelemetryEventCatalog, TelemetryEventName } from "./catalog"
import {
  correlationSamplingScore,
  trackEventDelivery,
  type BehaviorEventDeliveryOptions,
  type BehaviorEventDeliveryResult,
} from "./track-event"

function randomAttemptId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export interface TelemetryAttemptSnapshot {
  attemptId: string
  category: BehaviorTelemetryCategory
  consentedAtStart: boolean
  sampledIn: boolean
  sampleRate: number
  startedAt: number
}

export interface TelemetryAttemptHandle {
  readonly attemptId: string
  readonly category: BehaviorTelemetryCategory
  readonly consentedAtStart: boolean
  readonly sampledIn: boolean
  readonly sampleRate: number
  readonly startedAt: number
  /**
   * Emit one lifecycle step of this attempt under its frozen consent and
   * sampling decision. Deliberately omits `signal` so a cancelled business
   * operation's `AbortSignal` can never skip the cancellation telemetry event.
   */
  track: <Name extends TelemetryEventName>(
    name: Name,
    attributes: TelemetryEventCatalog[Name],
    options?: Pick<BehaviorEventDeliveryOptions, "flushImmediately">
  ) => Promise<BehaviorEventDeliveryResult>
  /** Remove any `sessionStorage` snapshot persisted for cross-reload resume. */
  clearPersisted: () => void
}

function evaluateAttemptSampling(sampleRate: number, correlationKey: string): boolean {
  if (sampleRate >= 1) return true
  if (sampleRate <= 0) return false
  return correlationSamplingScore(correlationKey) < sampleRate
}

function createAttemptHandle(
  snapshot: TelemetryAttemptSnapshot,
  persistKey?: string
): TelemetryAttemptHandle {
  const clearPersisted = () => {
    if (!persistKey || typeof sessionStorage === "undefined") return
    try {
      sessionStorage.removeItem(persistKey)
    } catch {
      /* storage unavailable */
    }
  }
  return {
    attemptId: snapshot.attemptId,
    category: snapshot.category,
    consentedAtStart: snapshot.consentedAtStart,
    sampledIn: snapshot.sampledIn,
    sampleRate: snapshot.sampleRate,
    startedAt: snapshot.startedAt,
    clearPersisted,
    track: (name, attributes, options) => {
      // Never retroactively report steps of an attempt that began before consent.
      if (!snapshot.consentedAtStart) {
        return Promise.resolve({ delivered: [], failed: [], skippedReason: "disabled" })
      }
      return trackEventDelivery(name, attributes, {
        ...(options?.flushImmediately ? { flushImmediately: true } : {}),
        correlationSamplingKey: `attempt:${snapshot.attemptId}`,
        frozenSampling: {
          decision: snapshot.sampledIn ? "in" : "out",
          sampleRate: snapshot.sampleRate,
        },
      })
    },
  }
}

/**
 * Start a multi-step telemetry attempt that freezes consent eligibility and
 * its sampling decision at start time:
 * - All steps share one deterministic correlation key (never split by event name).
 * - Mid-attempt fractional `sampleRate` changes or reloads do not flip keep/drop.
 * - Enabling telemetry mid-attempt never retroactively reports pre-consent phases.
 * - Withdrawing consent or setting `sampleRate` to `0` still blocks emission immediately.
 * - Business `AbortSignal`s are excluded so cancellation outcomes remain observable.
 */
export function beginTelemetryAttempt(
  category: BehaviorTelemetryCategory,
  options?: { attemptId?: string; persistKey?: string }
): TelemetryAttemptHandle {
  const settings = getBehaviorTelemetrySettings()
  const attemptId = options?.attemptId ?? randomAttemptId()
  const consentedAtStart = settings.enabled && settings.categories[category] === true
  const correlationKey = `attempt:${attemptId}`
  const sampled = consentedAtStart && evaluateAttemptSampling(settings.sampleRate, correlationKey)
  const snapshot: TelemetryAttemptSnapshot = {
    attemptId,
    category,
    consentedAtStart,
    sampledIn: sampled,
    sampleRate: settings.sampleRate,
    startedAt: Date.now(),
  }
  if (options?.persistKey && typeof sessionStorage !== "undefined") {
    try {
      sessionStorage.setItem(options.persistKey, JSON.stringify(snapshot))
    } catch {
      /* ignore storage errors */
    }
  }
  return createAttemptHandle(snapshot, options?.persistKey)
}

/**
 * Resume a previously persisted attempt snapshot across route navigation or
 * page reload without re-rolling sampling or bypassing start-time consent.
 */
export function resumeTelemetryAttempt(
  persistKey: string,
  expectedCategory?: BehaviorTelemetryCategory
): TelemetryAttemptHandle | null {
  if (typeof sessionStorage === "undefined") return null
  try {
    const raw = sessionStorage.getItem(persistKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<TelemetryAttemptSnapshot>
    if (
      typeof parsed.attemptId !== "string" ||
      typeof parsed.category !== "string" ||
      typeof parsed.consentedAtStart !== "boolean" ||
      typeof parsed.sampledIn !== "boolean" ||
      typeof parsed.sampleRate !== "number" ||
      typeof parsed.startedAt !== "number"
    ) {
      return null
    }
    if (expectedCategory && parsed.category !== expectedCategory) return null
    return createAttemptHandle(parsed as TelemetryAttemptSnapshot, persistKey)
  } catch {
    return null
  }
}
