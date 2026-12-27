/**
 * The production entry point for the USD cost budget.
 *
 * One call, made before a turn spends anything:
 *
 *   const decision = await enforceCostBudget({ providerId, runId, signal })
 *   if (!decision.allowed) return    // the user declined the overrun
 *
 * It reads the ceilings from settings, reads the spend from the durable
 * rollup, announces any newly-crossed threshold, and — at 100% — blocks until
 * a human approves exactly one more request.
 *
 * ## What it can and cannot promise
 *
 * The spend it reads is BOOKED spend: a request still running has not been
 * booked yet. Far from a ceiling that is harmless. Near one, two requests let
 * in together could each fit and still overrun it together ($9 of $10 booked,
 * two $2 requests: $13). So once a scope is past its warning level, a request
 * that passes holds that scope until its turn settles, and the next request
 * waits for it and re-reads the spend. It is still not a hard cap — a single
 * request can cost more than the room left, which only a reservation can
 * prevent (Router + Fusion holds the money before the call, ADR-0188).
 *
 * A configured ceiling whose spend or settings cannot be read asks a person
 * (or, for work nobody waits on, counts as exhausted); it never lets the
 * request through unchecked.
 *
 * ## Why blocking, when the routing budget only warns
 *
 * `ProviderConstraint.dailyCostBudget` is advisory by design: it deprioritises
 * an over-budget provider and, if it was the only candidate, shows a toast and
 * proceeds. That is the right behaviour for a routing PREFERENCE. It is the
 * wrong behaviour for a spending LIMIT — a warning that scrolls past is how
 * people discover a budget was exceeded by reading the invoice. The two coexist:
 * routing still steers, this still stops.
 */

import type { AppSettings, SendOptions } from "@cognia/agent-config-types"
import { loggers } from "@cognia/logging"
import { formatErrorValue } from "@/lib/error/serialize-error"
import { providerIdForPreset } from "@/lib/ai/agent/external/config/preset-provider"
import { externalAgentIdFromProviderId } from "@/lib/ai/agent/external/session/session-models"

import { useSettingsStore } from "@/stores/settings"
import type { ProviderLimits } from "@cognia/plugin-contract/types/subscription/index"
import {
  evaluateOfficialQuotaProtection,
  recordQuotaWindows,
  windowsFromAnthropicSnapshot,
  windowsFromProviderLimits,
  type NormalizedQuotaWindow,
  type QuotaProtectionDecision,
} from "@/lib/subscription/limits/quota-protection"

import {
  evaluateCostBudget,
  exceededScopes,
  hasAnyCostCeiling,
  projectHasCostCeiling,
  worstCostBudgetVerdict,
  type CostBudgetLevel,
  type CostBudgetPolicy,
  type CostBudgetVerdict,
} from "./cost-budget"
import {
  notifyCostBudgetThreshold,
  readCostBudgetSpend,
  requestCostBudgetOverride,
  requestUncheckedBudgetApproval,
} from "./cost-budget-runtime"
import {
  blockingCostBudgetHold,
  releaseCostBudgetHolds,
  resetCostBudgetHolds,
  takeCostBudgetHold,
  waitForCostBudgetHold,
} from "./cost-budget-holds"

export interface EnforceCostBudgetInput {
  /** Provider about to be charged. Scopes the per-provider ceilings. */
  providerId?: string
  /** Optional external agent preset/id (e.g. "codex", "codex-app-server", "claude-code"). */
  externalAgentPreset?: string
  /** Model being called (used for per-model quota limits & free-model exemptions). */
  modelId?: string
  /** Active provider subscription login (ADR-0028), if known. Not the local profile. */
  providerAccountId?: string
  /** True when the turn explicitly authenticates with a pay-as-you-go API key instead of an OAuth subscription. */
  usesApiKeyAuth?: boolean
  /** Workspace the send belongs to. Scopes the per-project ceilings (ADR-0204). */
  projectId?: string
  /**
   * Run this send belongs to — labels the HITL gate, and owns the in-flight
   * hold near a ceiling, released when that run's turn settles.
   */
  runId?: string
  /** Session the run belongs to: a session's turn settling releases its holds too. */
  sessionId?: string
  signal?: AbortSignal
  /** Injected for tests; defaults to the persisted settings singleton. */
  loadSettings?: () => Promise<AppSettings | undefined>
  now?: number
}

export interface CostBudgetGateResult {
  allowed: boolean
  /** The most severe scope evaluated, or `null` when no ceiling is configured. */
  verdict: CostBudgetVerdict | null
  /** Scopes that blocked, when `allowed` is false. */
  blockedBy: CostBudgetVerdict[]
  /** Present when an official subscription pre-exhaustion soft-brake paused the turn. */
  quotaProtection?: QuotaProtectionDecision
}

const ALLOW_UNCONFIGURED: CostBudgetGateResult = { allowed: true, verdict: null, blockedBy: [] }

/** Highest level already announced per scope, per process. */
const announced = new Map<string, CostBudgetLevel>()

/** Test-only: forget which thresholds have been announced, and every hold. */
export function __resetCostBudgetGateForTesting(): void {
  announced.clear()
  resetCostBudgetHolds()
}

interface HydratedSettingsSnapshot {
  readable: boolean
  settings: AppSettings | undefined
}

/**
 * Read the hydrated settings store without conflating "genuinely unconfigured"
 * with "store unreadable / failed to load". When the store throws or reports
 * `loadFailed`, we cannot safely claim no spending ceiling exists.
 */
function readHydratedSettings(): HydratedSettingsSnapshot {
  try {
    const state = useSettingsStore.getState() as {
      settings?: AppSettings | null
      loadFailed?: boolean
    }
    if (state?.loadFailed) {
      loggers.store.warn(
        "cost-budget-gate: settings store is in loadFailed state; refusing fail-open"
      )
      return { readable: false, settings: undefined }
    }
    return { readable: true, settings: state?.settings ?? undefined }
  } catch (err) {
    loggers.store.warn("cost-budget-gate: failed to read hydrated settings store", {
      error: formatErrorValue(err),
    })
    return { readable: false, settings: undefined }
  }
}

/**
 * Synchronous pre-check: is any ceiling configured at all?
 *
 * The send path calls this FIRST so the default install — which configures no
 * budget — pays nothing for the feature. `enforceCostBudget` is async, and
 * awaiting it unconditionally would add a hop to every turn purely to discover
 * there is no limit to check. Reads the hydrated settings store, not Dexie, for
 * the same reason.
 *
 * If the hydrated store cannot be read or failed to load, returns `true` so
 * callers take the async `enforceCostBudget` path instead of silently skipping
 * budget enforcement.
 */
function hasQuotaProtectionConfigured(settings: AppSettings | null | undefined): boolean {
  return (
    settings?.subscriptionSettings?.quotaProtectionEnabled === true ||
    settings?.codexSubscriptionSettings?.quotaProtectionEnabled === true
  )
}

export function isCostBudgetConfigured(): boolean {
  const snapshot = readHydratedSettings()
  if (!snapshot.readable) return true
  return (
    hasAnyCostCeiling(snapshot.settings?.costBudget ?? {}) ||
    hasQuotaProtectionConfigured(snapshot.settings)
  )
}

/** Shared rejection code for send/dispatch callers so quota soft-brake is never misreported as USD overrun. */
export function budgetRejectionCode(
  decision: Pick<CostBudgetGateResult, "quotaProtection">
): "official_quota_protection" | "cost_budget_exceeded" {
  return decision.quotaProtection?.blocked ? "official_quota_protection" : "cost_budget_exceeded"
}

/** Shared scalar diagnostic extras for send/dispatch callers. */
export function budgetRejectionMeta(
  decision: Pick<CostBudgetGateResult, "blockedBy" | "quotaProtection">
): Record<string, string | number | boolean> {
  const qp = decision.quotaProtection
  if (qp?.blocked) {
    return {
      quotaWindow: qp.windowId ?? "unknown",
      utilizationPct: qp.utilizationPct ?? 0,
      thresholdPct: qp.thresholdPct ?? 0,
      ...(qp.modelScope ? { modelScope: qp.modelScope } : {}),
      ...(qp.resetAt != null ? { resetAt: qp.resetAt } : {}),
    }
  }
  return { blockedBy: decision.blockedBy.map((v) => v.scopeKey).join(",") }
}

/**
 * Resolve which official subscription provider (`"anthropic"` | `"codex"`) a
 * turn consumes, including external agent lanes encoded as
 * `cognia:external-agent:<agentId>` or passed via `externalAgentPreset`.
 */
export function resolveQuotaProtectionProvider(
  providerId?: string,
  externalAgentPreset?: string
): "anthropic" | "codex" | null {
  if (providerId === "anthropic" || providerId === "codex") return providerId
  const candidates = [externalAgentPreset, externalAgentIdFromProviderId(providerId)]
  for (const candidate of candidates) {
    const mapped = providerIdForPreset(candidate)
    if (mapped === "anthropic") return "anthropic"
    if (mapped === "codex") return "codex"
  }
  return null
}

/**
 * True when a send is paid with a pay-as-you-go API key (or a relay's) rather than
 * a plan. Cognia's own loop sends the request's credential and nothing else, while
 * Claude Code prefers the sign-in in its environment.
 */
export function isApiKeyAuth(
  options?: Pick<SendOptions, "env" | "execution" | "providerCredentials"> | null
): boolean {
  if (!options || options.providerCredentials?.plan) return false
  if (options.execution?.runtimeAdapter === "ai-sdk") return true
  if (options.env?.CLAUDE_CODE_OAUTH_TOKEN?.trim()) return false
  return Boolean(
    options.env?.ANTHROPIC_API_KEY?.trim() || options.providerCredentials?.apiKey?.trim()
  )
}

async function resolveActiveSubscriptionAccountId(
  provider: "anthropic" | "codex",
  explicitAccountId: string | undefined
): Promise<string | null> {
  if (explicitAccountId && explicitAccountId.trim()) return explicitAccountId.trim()
  try {
    const { isTauri } = await import("@/lib/tauri")
    if (!isTauri()) return null
    const { getActiveAccount } = await import("@/lib/subscription/core/transport")
    const res = await getActiveAccount(provider)
    return res.activeAccountId ?? null
  } catch {
    return null
  }
}

/** Persisted quota rows keep their provider login under the contract's indexed key. */
function rowProviderAccountId(row: ProviderLimits): string | undefined {
  return row.accountId
}

async function readStoredQuotaWindows(
  provider: "anthropic" | "codex",
  providerAccountId: string | null
): Promise<{
  providerAccountId: string
  windows: NormalizedQuotaWindow[]
  priorGoodWindows: NormalizedQuotaWindow[]
  lookupFailed: boolean
}> {
  try {
    const { getDb } = await import("@/lib/db/schema")
    const db = getDb()
    const limitRows = await db.providerLimits.where("provider").equals(provider).toArray()
    const filteredLimits = providerAccountId
      ? limitRows.filter((row) => rowProviderAccountId(row) === providerAccountId)
      : limitRows
    const sorted = [...filteredLimits].sort((a, b) => b.fetchedAt - a.fetchedAt)
    const latestLimits = sorted[0] ?? null
    const latestSnap =
      provider === "anthropic" ? await db.subscriptionUsage.orderBy("fetchedAt").last() : undefined
    const effectiveAccountId =
      providerAccountId ??
      (latestLimits ? rowProviderAccountId(latestLimits) : undefined) ??
      `${provider}-default`

    // For Anthropic, `providerLimits` (OAuth endpoint poll) and `subscriptionUsage`
    // (live chat response headers) both carry 5h/7d windows. Honour newest-wins
    // by `fetchedAt`, matching `resolveUsageWindows`, while keeping any per-model
    // meters (weekly_opus / weekly_sonnet) from the freshest non-error poll.
    if (latestSnap && (!latestLimits || latestSnap.fetchedAt > latestLimits.fetchedAt)) {
      const snapWindows = windowsFromAnthropicSnapshot(latestSnap)
      if (snapWindows.length > 0) {
        const lastGood = sorted.find(
          (row) => rowProviderAccountId(row) === effectiveAccountId && !row.error
        )
        const perModelWindows = lastGood
          ? windowsFromProviderLimits(lastGood).filter((w) => Boolean(w.modelScope))
          : []
        return {
          providerAccountId: effectiveAccountId,
          windows: [...snapWindows, ...perModelWindows],
          priorGoodWindows: [],
          lookupFailed: false,
        }
      }
    }

    if (latestLimits) {
      const scoped = sorted.filter((row) => rowProviderAccountId(row) === effectiveAccountId)
      if (latestLimits.error) {
        const lastGood = scoped.find((row) => !row.error)
        const lastGoodWindows = lastGood ? windowsFromProviderLimits(lastGood) : []
        const snapWindows = latestSnap ? windowsFromAnthropicSnapshot(latestSnap) : []
        const preferSnap =
          latestSnap != null &&
          snapWindows.length > 0 &&
          (!lastGood || latestSnap.fetchedAt > lastGood.fetchedAt)
        const perModelFromGood = lastGoodWindows.filter((w) => Boolean(w.modelScope))
        return {
          providerAccountId: effectiveAccountId,
          windows: [],
          priorGoodWindows: preferSnap ? [...snapWindows, ...perModelFromGood] : lastGoodWindows,
          lookupFailed: true,
        }
      }
      const windows = windowsFromProviderLimits(latestLimits)
      if (windows.length > 0) {
        return {
          providerAccountId: effectiveAccountId,
          windows,
          priorGoodWindows: [],
          lookupFailed: false,
        }
      }
    }

    if (latestSnap) {
      return {
        providerAccountId: effectiveAccountId,
        windows: windowsFromAnthropicSnapshot(latestSnap),
        priorGoodWindows: [],
        lookupFailed: false,
      }
    }
    return {
      providerAccountId: effectiveAccountId,
      windows: [],
      priorGoodWindows: [],
      lookupFailed: false,
    }
  } catch {
    return {
      providerAccountId: providerAccountId ?? `${provider}-default`,
      windows: [],
      priorGoodWindows: [],
      lookupFailed: true,
    }
  }
}

async function checkOfficialQuotaSoftBrake(
  settings: AppSettings | null | undefined,
  input: Pick<
    EnforceCostBudgetInput,
    | "providerId"
    | "externalAgentPreset"
    | "modelId"
    | "providerAccountId"
    | "usesApiKeyAuth"
    | "now"
  >
): Promise<QuotaProtectionDecision | null> {
  const provider = resolveQuotaProtectionProvider(input.providerId, input.externalAgentPreset)
  if (!provider) return null
  // An external Codex signs in by itself, whatever key its options carry.
  if (input.usesApiKeyAuth && (provider === "anthropic" || input.providerId === "codex")) {
    return null
  }
  const cfg =
    provider === "anthropic" ? settings?.subscriptionSettings : settings?.codexSubscriptionSettings
  if (!cfg?.quotaProtectionEnabled) return null
  const resolvedAccountId = await resolveActiveSubscriptionAccountId(
    provider,
    input.providerAccountId
  )
  const stored = await readStoredQuotaWindows(provider, resolvedAccountId)
  const now = input.now ?? Date.now()
  if (stored.lookupFailed && stored.priorGoodWindows.length > 0) {
    recordQuotaWindows(provider, stored.providerAccountId, stored.priorGoodWindows, now)
  }
  const decision = evaluateOfficialQuotaProtection({
    provider,
    providerAccountId: stored.providerAccountId,
    modelId: input.modelId,
    config: {
      enabled: true,
      fiveHourPct: cfg.quotaProtection5hPct,
      sevenDayPct: cfg.quotaProtection7dPct,
    },
    windows: stored.windows,
    lookupFailed: stored.lookupFailed,
    now,
  })
  return decision.blocked ? decision : null
}

/**
 * Evaluate ONLY the official subscription pre-exhaustion soft-brake (without
 * evaluating USD cost ceilings). Used on Router + Fusion paths where USD
 * budgets are governed by the fusion run while official subscription windows
 * must still be protected.
 */
export async function enforceOfficialQuotaProtection(
  input: Pick<
    EnforceCostBudgetInput,
    | "providerId"
    | "externalAgentPreset"
    | "modelId"
    | "providerAccountId"
    | "usesApiKeyAuth"
    | "loadSettings"
    | "now"
  > = {}
): Promise<CostBudgetGateResult> {
  if (!resolveQuotaProtectionProvider(input.providerId, input.externalAgentPreset)) {
    return ALLOW_UNCONFIGURED
  }
  let settings: AppSettings | undefined
  try {
    settings = await (input.loadSettings ?? defaultLoadSettings)()
  } catch {
    try {
      settings = useSettingsStore.getState().settings ?? undefined
    } catch {
      settings = undefined
    }
  }
  const brake = await checkOfficialQuotaSoftBrake(settings, input)
  if (brake) {
    return { allowed: false, verdict: null, blockedBy: [], quotaProtection: brake }
  }
  return ALLOW_UNCONFIGURED
}

async function defaultLoadSettings(): Promise<AppSettings | undefined> {
  const { getSettings } = await import("@/lib/db/settings")
  return getSettings()
}

/**
 * Evaluate the budget for one prospective send.
 *
 * With no ceiling configured it allows without reading anything. With one
 * configured and the settings or the spend unreadable, it asks a person to let
 * this one request through unchecked: the user asked not to overspend, and a
 * request nobody checked is the one that can.
 */
export async function enforceCostBudget(
  input: EnforceCostBudgetInput = {}
): Promise<CostBudgetGateResult> {
  let settings: AppSettings | undefined
  let policy: CostBudgetPolicy
  try {
    settings = await (input.loadSettings ?? defaultLoadSettings)()
    policy = settings?.costBudget ?? {}
  } catch {
    const snapshot = readHydratedSettings()
    if (!snapshot.readable) return allowUnchecked(input)
    const hydratedBrake = await checkOfficialQuotaSoftBrake(snapshot.settings, input)
    if (hydratedBrake) {
      return { allowed: false, verdict: null, blockedBy: [], quotaProtection: hydratedBrake }
    }
    if (!hasAnyCostCeiling(snapshot.settings?.costBudget ?? {})) return ALLOW_UNCONFIGURED
    return allowUnchecked(input)
  }

  const quotaBrake = await checkOfficialQuotaSoftBrake(settings, input)
  if (quotaBrake) {
    return { allowed: false, verdict: null, blockedBy: [], quotaProtection: quotaBrake }
  }

  if (!hasAnyCostCeiling(policy)) return ALLOW_UNCONFIGURED

  for (;;) {
    let verdicts: CostBudgetVerdict[]
    try {
      const spend = await readCostBudgetSpend(
        input.now,
        input.projectId && projectHasCostCeiling(policy, input.projectId) ? [input.projectId] : []
      )
      verdicts = evaluateCostBudget(policy, spend, input.providerId, input.projectId)
    } catch {
      return allowUnchecked(input)
    }

    // Near a ceiling the booked spend misses whatever is still running: wait
    // for the request holding the scope, then judge again on what it booked.
    const near = verdicts.filter((verdict) => verdict.level !== "ok").map((v) => v.scopeKey)
    const holder = near.length > 0 ? blockingCostBudgetHold(near, input.runId) : undefined
    if (holder) {
      try {
        await waitForCostBudgetHold(holder, input.signal)
      } catch {
        return { allowed: false, verdict: worstCostBudgetVerdict(verdicts), blockedBy: [] }
      }
      continue
    }
    // Held from here, before any await, so a concurrent request waits for
    // this one's approval and its spend instead of racing it.
    if (near.length > 0 && input.runId) {
      takeCostBudgetHold({
        runId: input.runId,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        scopes: near,
      })
    }

    await announceThresholds(verdicts, input.now)

    const blocking = exceededScopes(verdicts)
    const worst = worstCostBudgetVerdict(verdicts)
    if (blocking.length === 0) return { allowed: true, verdict: worst, blockedBy: [] }

    // Every blocking scope needs its own answer: approving the daily overrun
    // does not authorise blowing through the monthly one.
    for (const verdict of blocking) {
      const decision = await requestCostBudgetOverride(verdict, {
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      })
      if (!decision.approved) {
        if (input.runId) releaseCostBudgetHolds({ runId: input.runId })
        return { allowed: false, verdict: worst, blockedBy: blocking }
      }
    }
    return { allowed: true, verdict: worst, blockedBy: [] }
  }
}

/** A ceiling is configured but could not be checked: one person-approved request. */
async function allowUnchecked(input: EnforceCostBudgetInput): Promise<CostBudgetGateResult> {
  const decision = await requestUncheckedBudgetApproval({
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  })
  return { allowed: decision.approved, verdict: null, blockedBy: [] }
}

/**
 * Whether a send now would exceed a ceiling, without asking anyone. For work
 * nobody is waiting on, such as a background job's wake (ADR-0249 §4): such
 * work is not started over budget, and no person is asked to approve it. A
 * configured ceiling that cannot be read counts as exhausted, the same answer
 * {@link enforceCostBudget} gets from a person who is not there.
 */
/**
 * Non-interactive exhaustion check returning the specific refusal code
 * (`"official_quota_protection"` vs `"cost_budget_exceeded"`) or `null` when
 * admitted. Shared by background/paired callers so official quota pauses are
 * not misreported as USD spending overruns.
 */
export async function checkCostBudgetExhaustedReason(
  input: Pick<
    EnforceCostBudgetInput,
    | "providerId"
    | "externalAgentPreset"
    | "modelId"
    | "providerAccountId"
    | "usesApiKeyAuth"
    | "projectId"
    | "loadSettings"
    | "now"
  > = {}
): Promise<"official_quota_protection" | "cost_budget_exceeded" | null> {
  let settings: AppSettings | undefined
  let policy: CostBudgetPolicy
  try {
    settings = await (input.loadSettings ?? defaultLoadSettings)()
    policy = settings?.costBudget ?? {}
  } catch {
    const snapshot = readHydratedSettings()
    if (!snapshot.readable) return "cost_budget_exceeded"
    if (await checkOfficialQuotaSoftBrake(snapshot.settings, input)) {
      return "official_quota_protection"
    }
    return hasAnyCostCeiling(snapshot.settings?.costBudget ?? {}) ? "cost_budget_exceeded" : null
  }
  if (await checkOfficialQuotaSoftBrake(settings, input)) return "official_quota_protection"
  if (!hasAnyCostCeiling(policy)) return null
  try {
    const spend = await readCostBudgetSpend(
      input.now,
      input.projectId && projectHasCostCeiling(policy, input.projectId) ? [input.projectId] : []
    )
    return exceededScopes(evaluateCostBudget(policy, spend, input.providerId, input.projectId))
      .length > 0
      ? "cost_budget_exceeded"
      : null
  } catch {
    return "cost_budget_exceeded"
  }
}

export async function isCostBudgetExhausted(
  input: Pick<
    EnforceCostBudgetInput,
    | "providerId"
    | "externalAgentPreset"
    | "modelId"
    | "providerAccountId"
    | "usesApiKeyAuth"
    | "projectId"
    | "loadSettings"
    | "now"
  > = {}
): Promise<boolean> {
  return (await checkCostBudgetExhaustedReason(input)) !== null
}

/** Notify once per scope per level; re-arm when a scope falls back to ok. */
async function announceThresholds(
  verdicts: readonly CostBudgetVerdict[],
  now?: number
): Promise<void> {
  for (const verdict of verdicts) {
    if (verdict.level === "ok") {
      // A new day or a raised ceiling must be able to warn again.
      announced.delete(verdict.scopeKey)
      continue
    }
    if (announced.get(verdict.scopeKey) === verdict.level) continue
    announced.set(verdict.scopeKey, verdict.level)
    try {
      await notifyCostBudgetThreshold(verdict, now)
    } catch {
      // A failed notification must not block the send it was warning about.
    }
  }
}
