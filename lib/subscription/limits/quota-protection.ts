/**
 * Official subscription pre-exhaustion soft-brake protection.
 *
 * Pauses official Anthropic / Codex requests once the 5-hour or 7-day window
 * reaches the configured threshold (default 95% / 98%) so the account does not
 * drop into reserve / hard-throttled mode while third-party providers remain
 * usable.
 *
 * Invariants:
 *  - Monotonic high-water per `(provider, providerAccountId, windowId, resetAt)` within
 *    a window so stale / out-of-order concurrent lower readings cannot lift an
 *    active pause prematurely.
 *  - Failed lookups (`error` snapshot or absent reading) retain the last known
 *    high-water reading until either `now >= resetAt` (window reset) or a fresh
 *    successful reading drops below the threshold.
 *  - Per-model window meters (e.g. `weekly_opus`, `weekly_sonnet`) pause only
 *    requests targeting that model family; account-wide meters pause all non-
 *    exempt models.
 *  - Free official utility models (`codex-auto-review`) are always admitted.
 */

import type {
  LimitsMeter,
  ProviderLimits,
  UsageSnapshot,
} from "@cognia/plugin-contract/types/subscription/index"

export const DEFAULT_QUOTA_PROTECTION_5H_PCT = 95
export const DEFAULT_QUOTA_PROTECTION_7D_PCT = 98
const FALLBACK_WINDOW_TTL_5H_MS = 5 * 60 * 60 * 1000
const FALLBACK_WINDOW_TTL_7D_MS = 7 * 24 * 60 * 60 * 1000

function fallbackTtlMs(windowId: "five_hour" | "seven_day"): number {
  return windowId === "five_hour" ? FALLBACK_WINDOW_TTL_5H_MS : FALLBACK_WINDOW_TTL_7D_MS
}

/** Official models that do not consume paid quota and are always admitted. */
export const FREE_QUOTA_EXEMPT_MODELS: ReadonlySet<string> = new Set(["codex-auto-review"])

export interface QuotaProtectionConfig {
  enabled: boolean
  fiveHourPct?: number
  sevenDayPct?: number
}

export interface NormalizedQuotaWindow {
  windowId: "five_hour" | "seven_day"
  /** Optional model-family token (e.g. "opus", "sonnet") for per-model limits. */
  modelScope?: string
  /** Utilization percentage 0..100+. */
  utilizationPct: number
  /** Window reset epoch ms, or null if unknown. */
  resetAt: number | null
  /** Original sample epoch ms (`fetchedAt`) when loaded from persisted storage. */
  observedAt?: number
}

export interface QuotaProtectionDecision {
  blocked: boolean
  code?: "official_quota_protection"
  windowId?: "five_hour" | "seven_day"
  modelScope?: string
  utilizationPct?: number
  thresholdPct?: number
  resetAt?: number | null
}

interface HighWaterRecord {
  windowId: "five_hour" | "seven_day"
  modelScope?: string
  utilizationPct: number
  resetAt: number | null
  recordedAt: number
}

/**
 * In-memory monotonic high-water ledger keyed by
 * `${provider}:${providerAccountId}:${scopeKey}`. Survives failed refreshes inside the
 * same reset window and clears automatically once `now >= resetAt`.
 */
const highWaterLedger = new Map<string, HighWaterRecord>()

/** Test-only helper to clear the high-water ledger. */
export function __resetQuotaProtectionLedgerForTesting(): void {
  highWaterLedger.clear()
}

/**
 * Normalize a 5h / 7d quota-protection threshold. Non-positive or non-finite
 * values (e.g. a cleared `<input type="number">` yielding `0`) fall back to
 * `fallback` (95 / 98) instead of clamping down to `1%`.
 */
export function normalizeQuotaProtectionPct(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback
  return Math.max(1, Math.min(100, Math.round(value)))
}

function clampThreshold(value: number | undefined, fallback: number): number {
  return normalizeQuotaProtectionPct(value, fallback)
}

function scopeKey(windowId: "five_hour" | "seven_day", modelScope?: string): string {
  return modelScope ? `${windowId}:${modelScope}` : windowId
}

function ledgerKey(provider: string, providerAccountId: string, scope: string): string {
  return `${provider}:${providerAccountId}:${scope}`
}

function modelMatchesScope(modelId: string | undefined, modelScope: string | undefined): boolean {
  if (!modelScope) return true
  if (!modelId) return false
  return modelId.toLowerCase().includes(modelScope.toLowerCase())
}

function isFreeExemptModel(modelId: string | undefined): boolean {
  if (!modelId) return false
  const normalized = modelId.trim().toLowerCase()
  return FREE_QUOTA_EXEMPT_MODELS.has(normalized)
}

/** Extract normalized 5h / 7d windows from an Anthropic `UsageSnapshot`. */
export function windowsFromAnthropicSnapshot(snapshot: UsageSnapshot): NormalizedQuotaWindow[] {
  const out: NormalizedQuotaWindow[] = []
  const observedAt =
    typeof snapshot.fetchedAt === "number" && Number.isFinite(snapshot.fetchedAt)
      ? snapshot.fetchedAt
      : undefined
  if (snapshot.fiveHour) {
    out.push({
      windowId: "five_hour",
      utilizationPct: Math.round(snapshot.fiveHour.utilization * 100),
      resetAt: snapshot.fiveHour.resetAt || null,
      ...(observedAt !== undefined ? { observedAt } : {}),
    })
  }
  if (snapshot.sevenDay) {
    out.push({
      windowId: "seven_day",
      utilizationPct: Math.round(snapshot.sevenDay.utilization * 100),
      resetAt: snapshot.sevenDay.resetAt || null,
      ...(observedAt !== undefined ? { observedAt } : {}),
    })
  }
  return out
}

/** Extract normalized 5h / 7d windows (including per-model tiers) from `ProviderLimits`. */
export function windowsFromProviderLimits(limits: ProviderLimits): NormalizedQuotaWindow[] {
  if (limits.error) return []
  const observedAt =
    typeof limits.fetchedAt === "number" && Number.isFinite(limits.fetchedAt)
      ? limits.fetchedAt
      : undefined
  const out: NormalizedQuotaWindow[] = []
  for (const meter of limits.meters) {
    const mapped = mapMeterToWindow(meter)
    if (mapped) {
      out.push(observedAt !== undefined ? { ...mapped, observedAt } : mapped)
    }
  }
  return out
}

function mapMeterToWindow(meter: LimitsMeter): NormalizedQuotaWindow | null {
  if (meter.kind !== "window" || typeof meter.usedPct !== "number") return null
  const id = meter.id.toLowerCase()
  const resetAt = typeof meter.resetAt === "number" && meter.resetAt > 0 ? meter.resetAt : null
  if (id === "session" || id === "five_hour" || id === "5h" || id.startsWith("five_hour_")) {
    const scope = id.startsWith("five_hour_") ? id.slice("five_hour_".length) : undefined
    return { windowId: "five_hour", modelScope: scope, utilizationPct: meter.usedPct, resetAt }
  }
  if (id === "weekly" || id === "seven_day" || id === "7d") {
    return { windowId: "seven_day", utilizationPct: meter.usedPct, resetAt }
  }
  if (id.startsWith("weekly_")) {
    return {
      windowId: "seven_day",
      modelScope: id.slice("weekly_".length),
      utilizationPct: meter.usedPct,
      resetAt,
    }
  }
  return null
}

/**
 * Record fresh successful window readings into the monotonic ledger.
 *
 * Within the same `resetAt` window, readings only move upward so an older
 * concurrent response cannot undo a triggered soft-brake. Once the window
 * rolls to a new `resetAt` (or a fresh reading explicitly succeeds below
 * threshold for a new window), the new reading replaces the stale record.
 */
export function recordQuotaWindows(
  provider: string,
  providerAccountId: string,
  windows: readonly NormalizedQuotaWindow[],
  now: number = Date.now()
): void {
  for (const w of windows) {
    const ttl = fallbackTtlMs(w.windowId)
    const sampleAt =
      typeof w.observedAt === "number" && Number.isFinite(w.observedAt)
        ? Math.min(w.observedAt, now)
        : now
    // Never re-arm the ledger from an already-expired persisted snapshot (e.g. a
    // stale Dexie row with `resetAt: null` older than the fallback TTL).
    if (w.resetAt != null && now >= w.resetAt) continue
    if (w.resetAt == null && now - sampleAt >= ttl) continue

    const scope = scopeKey(w.windowId, w.modelScope)
    const key = ledgerKey(provider, providerAccountId, scope)
    const prev = highWaterLedger.get(key)
    const sameReset =
      prev != null &&
      prev.resetAt != null &&
      w.resetAt != null &&
      Math.abs(prev.resetAt - w.resetAt) <= 60_000
    const sameUntimedWindow =
      prev != null && prev.resetAt == null && w.resetAt == null && now - prev.recordedAt < ttl
    const sameWindow = sameReset || sameUntimedWindow
    const nextPct = sameWindow ? Math.max(prev.utilizationPct, w.utilizationPct) : w.utilizationPct
    const nextRecordedAt = sameUntimedWindow
      ? w.utilizationPct > prev.utilizationPct
        ? Math.max(prev.recordedAt, sampleAt)
        : prev.recordedAt
      : sampleAt
    highWaterLedger.set(key, {
      windowId: w.windowId,
      modelScope: w.modelScope,
      utilizationPct: nextPct,
      resetAt: w.resetAt,
      recordedAt: nextRecordedAt,
    })
  }
}

export interface EvaluateQuotaProtectionInput {
  provider: string
  providerAccountId: string
  modelId?: string
  config: QuotaProtectionConfig
  /** Fresh successful windows from the latest snapshot, if any. Omit or pass empty on lookup failure. */
  windows?: readonly NormalizedQuotaWindow[]
  /** True when the latest lookup failed — retains prior high-water without lowering it. */
  lookupFailed?: boolean
  now?: number
}

export function evaluateOfficialQuotaProtection(
  input: EvaluateQuotaProtectionInput
): QuotaProtectionDecision {
  if (!input.config.enabled) return { blocked: false }
  if (isFreeExemptModel(input.modelId)) return { blocked: false }

  const now = input.now ?? Date.now()
  if (!input.lookupFailed && input.windows && input.windows.length > 0) {
    recordQuotaWindows(input.provider, input.providerAccountId, input.windows, now)
  }

  const threshold5h = clampThreshold(input.config.fiveHourPct, DEFAULT_QUOTA_PROTECTION_5H_PCT)
  const threshold7d = clampThreshold(input.config.sevenDayPct, DEFAULT_QUOTA_PROTECTION_7D_PCT)
  const prefix = `${input.provider}:${input.providerAccountId}:`

  for (const [key, record] of [...highWaterLedger.entries()]) {
    if (!key.startsWith(prefix)) continue
    // Lift automatically once the window resets (or fallback TTL expires when resetAt is absent).
    const expiresAt = record.resetAt ?? record.recordedAt + fallbackTtlMs(record.windowId)
    if (now >= expiresAt) {
      highWaterLedger.delete(key)
      continue
    }
    if (!modelMatchesScope(input.modelId, record.modelScope)) continue
    const threshold = record.windowId === "five_hour" ? threshold5h : threshold7d
    if (record.utilizationPct >= threshold) {
      return {
        blocked: true,
        code: "official_quota_protection",
        windowId: record.windowId,
        modelScope: record.modelScope,
        utilizationPct: record.utilizationPct,
        thresholdPct: threshold,
        resetAt: record.resetAt,
      }
    }
  }

  return { blocked: false }
}
