// Anthropic windowed-usage limits source.
//
// Reads the free `GET /api/oauth/usage` endpoint (`anthropic/usage-endpoint.ts`):
// zero token cost, and it carries the 7-day opus/sonnet windows the header path
// can't show. It never sends an inference request. The one that spends quota
// belongs to the probe loop the user turns on (`anthropic/scheduler.ts`).

import { classifyUsageError, fetchOAuthUsage } from "@/lib/subscription/anthropic/usage-endpoint"
import type { OAuthUsageResult } from "@/lib/subscription/anthropic/usage-endpoint"

import { isVendorEndpoint } from "@cognia/provider-core/providers/endpoint-origin"

import { errorLimits } from "../meters"

import type {
  LimitsMeter,
  LimitsSource,
  LimitsSourceContext,
  ProviderLimits,
} from "@cognia/plugin-contract/types/subscription/index"

export type FetchUsageFn = (
  token: string,
  deps: { authedGet: LimitsSourceContext["authedGet"] }
) => Promise<OAuthUsageResult>

export interface AnthropicLimitsSourceOptions {
  /** Free OAuth-usage fetcher. Tests inject a stub. */
  fetchUsage?: FetchUsageFn
}

/** Assemble a successful snapshot for this account. */
function snapshotOf(ctx: LimitsSourceContext, meters: LimitsMeter[]): ProviderLimits {
  return {
    provider: "anthropic",
    accountId: ctx.accountId,
    accountLabel: ctx.accountLabel,
    fetchedAt: ctx.now,
    meters,
  }
}

/**
 * `fetchOAuthUsage` reports failures rather than throwing, but an injected stub
 * may still throw — normalize both into the same result shape.
 */
async function callUsage(
  fetchUsage: FetchUsageFn,
  token: string,
  ctx: LimitsSourceContext
): Promise<OAuthUsageResult> {
  try {
    return await fetchUsage(token, { authedGet: ctx.authedGet })
  } catch (err) {
    return classifyUsageError(err)
  }
}

/**
 * Build the Anthropic limits source. Matches only the `anthropic` provider at
 * Anthropic's own address: a relay's key must not go to Anthropic.
 */
export function createAnthropicLimitsSource(
  options: AnthropicLimitsSourceOptions = {}
): LimitsSource {
  const fetchUsage = options.fetchUsage ?? fetchOAuthUsage

  return {
    key: "anthropic",
    matches(q) {
      return q.provider === "anthropic" && isVendorEndpoint("anthropic", q.baseUrl)
    },
    async fetch(ctx: LimitsSourceContext): Promise<ProviderLimits | null> {
      if (!ctx.token) return null
      let token = ctx.token

      let result = await callUsage(fetchUsage, token, ctx)

      // Refresh and retry only on a real 401/403, so a throttled or reshaped
      // response burns no token refresh. This keeps the panel alive past the
      // ~8h bearer expiry.
      if (!result.ok && result.kind === "auth" && ctx.refreshToken) {
        const refreshed = await ctx.refreshToken().catch(() => null)
        if (refreshed && refreshed !== token) {
          token = refreshed
          result = await callUsage(fetchUsage, token, ctx)
        }
      }

      // A throttle / outage / expired bearer / broken contract is NOT "no
      // windows": surface it (cc-switch returns the HTTP status + body the same
      // way) instead of a blank panel next to a stale number.
      if (!result.ok) return errorLimits(ctx, "anthropic", result.message)
      return result.meters.length > 0 ? snapshotOf(ctx, result.meters) : null
    },
  }
}

/** Default instance used by the registry. */
export const anthropicLimitsSource = createAnthropicLimitsSource()
