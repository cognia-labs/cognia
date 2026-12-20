// Volcengine & BytePlus ModelArk Agent/Coding Plan windowed-usage source.
//
// Unlike the Bearer coding-plan providers (GLM/Kimi/MiniMax, which ship as
// declarative descriptors), Volcengine's usage OpenAPI requires a SigV4
// signature over an AccessKey ID + Secret — a second credential distinct from
// the inference bearer the account stores. This source reads the AK/SK (and
// optional enterprise seat ID) from:
//   1. `ctx.credential.usageCredentials` (first-class vault storage for
//      subscription-plugin accounts, never exposed in summaries or chat headers),
//   2. legacy preset `x-cognia-volc-*` extraHeaders (stripped by the sidecar
//      env-builder so the account-wide AK/SK never ride on a chat request),
// and calls the Rust `subscription_volcengine_usage` command, which handles
// SigV4 signing + SKU-specific OpenAPI calls.

import { volcengineUsage as defaultQuery } from "@/lib/subscription/core/transport"
import type {
  VolcengineUsageQueryOptions,
  VolcengineUsageResult,
} from "@/lib/subscription/core/transport"
import {
  isBytePlusHost,
  isVolcengineHost,
  type VolcengineUsageProduct,
} from "@cognia/plugin-contract/types/subscription/provider-definition"

import { errorLimits, windowMeter } from "../meters"

import type {
  LimitsMeter,
  LimitsSource,
  LimitsSourceContext,
  ProviderLimits,
} from "@cognia/plugin-contract/types/subscription/index"

export type VolcengineQueryFn = (
  accessKeyId: string,
  secretAccessKey: string,
  baseUrl: string,
  options?: VolcengineUsageQueryOptions
) => Promise<VolcengineUsageResult>

/** Preset extraHeaders keys holding the AK/SK/SeatID (case-insensitive; `x-cognia-*`). */
const AK_KEYS = ["x-cognia-volc-access-key-id", "x-cognia-volc-accesskey-id", "x-cognia-volc-ak"]
const SK_KEYS = ["x-cognia-volc-secret-access-key", "x-cognia-volc-secretkey", "x-cognia-volc-sk"]
const SEAT_KEYS = ["x-cognia-volc-seat-id", "x-cognia-volc-seatid"]

const LABEL_KEY: Record<string, string> = {
  session: "subscription.limits.meter.session",
  weekly: "subscription.limits.meter.weekly",
  monthly: "subscription.limits.meter.monthly",
}

/** Case-insensitive lookup of the first non-empty value among `keys`. */
function headerLookup(headers: Record<string, string> | undefined, keys: string[]): string | null {
  if (!headers) return null
  const lower: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v
  for (const k of keys) {
    const v = lower[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return null
}

function resolveVolcengineCredentials(ctx: LimitsSourceContext): {
  accessKeyId: string
  secretAccessKey: string
  seatId?: string
} | null {
  if (ctx.credential?.provider === "api-key") {
    const secrets = ctx.credential.usageSecrets
    const fields = ctx.credential.usageFields
    const genericAk = secrets?.accessKeyId?.trim()
    const genericSk = secrets?.secretAccessKey?.trim()
    if (genericAk && genericSk) {
      const seatId =
        fields?.seatId?.trim() || ctx.credential.usageCredentials?.seatId?.trim() || undefined
      return { accessKeyId: genericAk, secretAccessKey: genericSk, ...(seatId ? { seatId } : {}) }
    }
    if (ctx.credential.usageCredentials) {
      const ak = ctx.credential.usageCredentials.accessKeyId.trim()
      const sk = ctx.credential.usageCredentials.secretAccessKey.trim()
      const seatId =
        fields?.seatId?.trim() || ctx.credential.usageCredentials.seatId?.trim() || undefined
      if (ak && sk) {
        return { accessKeyId: ak, secretAccessKey: sk, ...(seatId ? { seatId } : {}) }
      }
    }
  }
  const accessKeyId = headerLookup(ctx.presetHeaders, AK_KEYS)
  const secretAccessKey = headerLookup(ctx.presetHeaders, SK_KEYS)
  if (!accessKeyId || !secretAccessKey) return null
  const seatId = headerLookup(ctx.presetHeaders, SEAT_KEYS) ?? undefined
  return { accessKeyId, secretAccessKey, ...(seatId ? { seatId } : {}) }
}

export interface VolcengineLimitsSourceOptions {
  /** The usage query. Tests inject a stub; defaults to the Rust command. */
  query?: VolcengineQueryFn
  /** Explicit SKU from a plugin usage adapter declaration (avoids cross-plan guessing). */
  product?: VolcengineUsageProduct
}

/**
 * Build the Volcengine limits source. Matches the `volcengine-agentplan` relay
 * preset, any `volces.com` / `bytepluses.com` baseUrl, or an explicit
 * `product`-scoped plugin adapter. Returns `null` when the AK/SK aren't
 * configured (quota simply unavailable) or when the account has no subscription;
 * surfaces an auth failure inline so the user knows to fix the AK/SK.
 */
export function createVolcengineLimitsSource(
  options: VolcengineLimitsSourceOptions = {}
): LimitsSource {
  const query = options.query ?? defaultQuery
  const product = options.product

  return {
    key: product ? `volcengine:${product}` : "volcengine",
    matches(q) {
      if (product) return true
      if (q.providerKey === "volcengine-agentplan") return true
      if (!q.baseUrl) return false
      try {
        const host = new URL(q.baseUrl).hostname
        return isVolcengineHost(host) || isBytePlusHost(host)
      } catch {
        return false
      }
    },
    async fetch(ctx: LimitsSourceContext): Promise<ProviderLimits | null> {
      if (!ctx.baseUrl) return null
      const creds = resolveVolcengineCredentials(ctx)
      // AK/SK not configured → quota unavailable (don't error, just no meters).
      if (!creds) return null

      const queryOptions: VolcengineUsageQueryOptions | undefined =
        product || creds.seatId
          ? {
              ...(product ? { product } : {}),
              ...(creds.seatId ? { seatId: creds.seatId } : {}),
            }
          : undefined

      let result: VolcengineUsageResult
      try {
        result = queryOptions
          ? await query(creds.accessKeyId, creds.secretAccessKey, ctx.baseUrl, queryOptions)
          : await query(creds.accessKeyId, creds.secretAccessKey, ctx.baseUrl)
      } catch (err) {
        return errorLimits(ctx, "volcengine", err instanceof Error ? err.message : String(err))
      }

      if (!result.ok) {
        // Always surface auth failures, and surface deterministic API/seat/plan
        // errors for explicit SKU adapters where there is no fallback source.
        // Only the legacy auto-probing relay path falls through to `null`.
        if (result.auth_error) {
          return errorLimits(ctx, "volcengine", result.error ?? "Volcengine authentication failed")
        }
        if (product) {
          return errorLimits(ctx, "volcengine", result.error ?? "Volcengine usage query failed")
        }
        return null
      }

      const meters: LimitsMeter[] = []
      for (const tier of result.tiers) {
        const labelKey = LABEL_KEY[tier.name] ?? LABEL_KEY.session
        const parsed = tier.resets_at ? Date.parse(tier.resets_at) : NaN
        const meter = windowMeter(tier.name, labelKey, {
          utilization: tier.utilization,
          resetAt: Number.isFinite(parsed) ? parsed : null,
        })
        if (typeof tier.used === "number" && Number.isFinite(tier.used)) {
          meter.used = tier.used
        }
        if (typeof tier.quota === "number" && Number.isFinite(tier.quota)) {
          meter.total = tier.quota
        }
        if (tier.unit?.trim()) {
          meter.unit = tier.unit.trim()
        }
        meters.push(meter)
      }
      if (meters.length === 0) return null

      const planLabel = result.plan?.trim()
      return {
        provider: "volcengine",
        accountId: ctx.accountId,
        accountLabel: ctx.accountLabel,
        fetchedAt: ctx.now,
        meters,
        ...(planLabel ? { notice: planLabel } : {}),
      }
    },
  }
}

/** Default instance used by the registry. */
export const volcengineLimitsSource = createVolcengineLimitsSource()
