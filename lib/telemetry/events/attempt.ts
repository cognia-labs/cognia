import {
  BEHAVIOR_TELEMETRY_CATEGORIES,
  getBehaviorTelemetrySettings,
  subscribeBehaviorTelemetrySettings,
  type BehaviorTelemetryCategory,
} from "./settings"
import {
  TELEMETRY_EVENT_CATALOG,
  type TelemetryEventCatalog,
  type TelemetryEventName,
} from "./catalog"
import {
  correlationSamplingScore,
  trackEventDelivery,
  type BehaviorEventDeliveryOptions,
  type BehaviorEventDeliveryResult,
} from "./track-event"

/** Maximum age for a persisted attempt snapshot before it is discarded as stale. */
const DEFAULT_PERSISTED_ATTEMPT_TTL_MS = 30 * 60 * 1000
const MAX_ATTEMPT_ID_LENGTH = 128

const VALID_CATEGORIES = new Set<string>(BEHAVIOR_TELEMETRY_CATEGORIES)
const consentWithdrawalEpochs = new Map<BehaviorTelemetryCategory, number>()

function currentConsentEpoch(category: BehaviorTelemetryCategory): number {
  return consentWithdrawalEpochs.get(category) ?? 0
}

subscribeBehaviorTelemetrySettings((previous, next) => {
  if (previous.enabled && !next.enabled) {
    for (const category of BEHAVIOR_TELEMETRY_CATEGORIES) {
      consentWithdrawalEpochs.set(category, currentConsentEpoch(category) + 1)
    }
    return
  }
  for (const category of BEHAVIOR_TELEMETRY_CATEGORIES) {
    if (previous.categories[category] && !next.categories[category]) {
      consentWithdrawalEpochs.set(category, currentConsentEpoch(category) + 1)
    }
  }
})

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
  consentEpoch: number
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

function removePersistedKey(persistKey?: string): void {
  if (!persistKey || typeof sessionStorage === "undefined") return
  try {
    sessionStorage.removeItem(persistKey)
  } catch {
    /* storage unavailable */
  }
}

function createAttemptHandle(
  snapshot: TelemetryAttemptSnapshot,
  persistKey?: string
): TelemetryAttemptHandle {
  const clearPersisted = () => removePersistedKey(persistKey)
  return {
    attemptId: snapshot.attemptId,
    category: snapshot.category,
    consentedAtStart: snapshot.consentedAtStart,
    sampledIn: snapshot.sampledIn,
    sampleRate: snapshot.sampleRate,
    startedAt: snapshot.startedAt,
    clearPersisted,
    track: (name, attributes, options) => {
      if (!Object.prototype.hasOwnProperty.call(TELEMETRY_EVENT_CATALOG, name)) {
        return Promise.resolve({ delivered: [], failed: [], skippedReason: "invalid" })
      }
      const definition = TELEMETRY_EVENT_CATALOG[name]
      // Enforce category binding so an attempt started under one consented
      // category can never emit events belonging to a different category.
      if (definition.category !== snapshot.category) {
        return Promise.resolve({ delivered: [], failed: [], skippedReason: "invalid" })
      }
      // Never retroactively report steps of an attempt that began before consent,
      // or an attempt whose consent was withdrawn and later re-enabled.
      if (
        !snapshot.consentedAtStart ||
        snapshot.consentEpoch !== currentConsentEpoch(snapshot.category)
      ) {
        clearPersisted()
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
 * - Enabling telemetry mid-attempt never retroactively reports pre-consent phases,
 *   and no storage is written when consent is off at start.
 * - Withdrawing consent permanently invalidates the attempt even if re-enabled later.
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
    consentEpoch: currentConsentEpoch(category),
  }
  // Never write tracking state to storage when telemetry consent is OFF.
  if (consentedAtStart && options?.persistKey && typeof sessionStorage !== "undefined") {
    try {
      sessionStorage.setItem(options.persistKey, JSON.stringify(snapshot))
    } catch {
      /* ignore storage errors */
    }
  } else if (!consentedAtStart && options?.persistKey) {
    removePersistedKey(options.persistKey)
  }
  return createAttemptHandle(snapshot, options?.persistKey)
}

/**
 * Resume a previously persisted attempt snapshot across route navigation or
 * page reload without re-rolling sampling or bypassing start-time consent.
 * Corrupted, impossible, expired, or consent-invalidated snapshots are purged.
 */
export function resumeTelemetryAttempt(
  persistKey: string,
  expectedCategory?: BehaviorTelemetryCategory,
  maxAgeMs = DEFAULT_PERSISTED_ATTEMPT_TTL_MS
): TelemetryAttemptHandle | null {
  if (typeof sessionStorage === "undefined") return null
  try {
    const raw = sessionStorage.getItem(persistKey)
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      removePersistedKey(persistKey)
      return null
    }
    const candidate = parsed as Partial<TelemetryAttemptSnapshot>
    const categoryValid =
      typeof candidate.category === "string" && VALID_CATEGORIES.has(candidate.category)
    const sampleRateValid =
      typeof candidate.sampleRate === "number" &&
      Number.isFinite(candidate.sampleRate) &&
      candidate.sampleRate >= 0 &&
      candidate.sampleRate <= 1
    const startedAtValid =
      typeof candidate.startedAt === "number" &&
      Number.isFinite(candidate.startedAt) &&
      candidate.startedAt >= 0
    const attemptIdValid =
      typeof candidate.attemptId === "string" &&
      candidate.attemptId.length > 0 &&
      candidate.attemptId.length <= MAX_ATTEMPT_ID_LENGTH
    const consentEpochValid =
      typeof candidate.consentEpoch === "number" &&
      Number.isInteger(candidate.consentEpoch) &&
      candidate.consentEpoch >= 0
    if (
      !attemptIdValid ||
      !categoryValid ||
      typeof candidate.consentedAtStart !== "boolean" ||
      typeof candidate.sampledIn !== "boolean" ||
      !sampleRateValid ||
      !startedAtValid ||
      !consentEpochValid
    ) {
      removePersistedKey(persistKey)
      return null
    }
    if (!candidate.consentedAtStart && candidate.sampledIn) {
      removePersistedKey(persistKey)
      return null
    }
    if (candidate.sampleRate! <= 0 && candidate.sampledIn) {
      removePersistedKey(persistKey)
      return null
    }
    const category = candidate.category as BehaviorTelemetryCategory
    if (expectedCategory && category !== expectedCategory) return null
    if (candidate.consentEpoch !== currentConsentEpoch(category)) {
      removePersistedKey(persistKey)
      return null
    }
    if (maxAgeMs > 0 && Date.now() - candidate.startedAt! > maxAgeMs) {
      removePersistedKey(persistKey)
      return null
    }
    return createAttemptHandle(candidate as TelemetryAttemptSnapshot, persistKey)
  } catch {
    removePersistedKey(persistKey)
    return null
  }
}
