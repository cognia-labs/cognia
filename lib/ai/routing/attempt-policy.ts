/** The rules one turn's attempts follow, built from the user's settings the same way on every surface. */

import type { AppSettings, BuiltinEngine, SendOptions } from "@cognia/agent-config-types"
import { isSiwcRoutingProvider } from "@cognia/provider-routing/build-preview-engine"
import type { RoutingAttemptPolicy } from "@cognia/provider-routing/routing-attempt-controller"
import type { RoutingPlan } from "@cognia/provider-types/auto-router"
import { deploymentKeyOfEntry } from "@cognia/provider-types/deployment"
import { getAllProviders } from "@cognia/provider-types/provider"

import { claudeCodeServesNatively } from "@/lib/ai/agent/runtime-catalog/types"
import { deploymentBreakerState } from "@/lib/ai/routing/breaker-state"
import { mayCogniaPickProvider } from "@/lib/ai/routing/data-policy"
import {
  credentialState,
  GATEWAY_TURN,
  isPlanPaid,
  type CredentialSettings,
  type CredentialTurn,
} from "@/lib/ai/routing/provider-credential"

export type AttemptPolicySettings = CredentialSettings &
  Partial<Pick<AppSettings, "routingFallbackEnabled" | "routingConfig" | "autoRouting">>

export interface AttemptPolicyInput extends Pick<CredentialTurn, "session" | "character"> {
  settings: AttemptPolicySettings | null | undefined
  plan?: Pick<RoutingPlan, "retryPolicy" | "specialFallbacks" | "mayChangePayer">
  /** The mapping's rules, when the turn carries them beside the plan. */
  alias?: SendOptions["aliasResolution"]
  /**
   * The engine the turn may not leave: the thread's own, or one its workspace
   * needs. Absent, each candidate runs on its provider's engine.
   */
  engine?: BuiltinEngine
  /**
   * A Router + Fusion run (ADR-0188): at most this many reroutes, and a refused
   * answer is never taken to another model.
   */
  ledgeredReroutes?: number
}

export function routingAttemptPolicy({
  settings,
  plan,
  alias,
  engine,
  session,
  character,
  ledgeredReroutes,
}: AttemptPolicyInput): RoutingAttemptPolicy {
  const max = settings?.routingConfig?.maxFallbackAttempts
  const { contentPolicy, ...special } = alias?.specialFallbacks ?? plan?.specialFallbacks ?? {}
  let keptOnPlan = false
  const payer: PayerRules = { mayChangePayer: plan?.mayChangePayer, session, character, engine }
  const startsBilling: NonNullable<RoutingAttemptPolicy["startsBilling"]> = (candidate, current) =>
    Boolean(settings) &&
    isPlanPaid(settings!, current.providerId, payer) &&
    !isPlanPaid(settings!, candidate.providerId, payer)
  return {
    fallbackEnabled: settings?.routingFallbackEnabled !== false,
    maxFallbackAttempts:
      ledgeredReroutes === undefined ? max : Math.min(max ?? ledgeredReroutes, ledgeredReroutes),
    retryPolicy: alias?.retryPolicy ?? plan?.retryPolicy,
    specialFallbacks:
      ledgeredReroutes === undefined && contentPolicy ? { ...special, contentPolicy } : special,
    allows: (candidate, current) => {
      const deployment = deploymentKeyOfEntry(candidate)
      const { providerId } = candidate
      const suits =
        mayCogniaPickProvider(providerId, settings) &&
        (engine !== "claude-agent-sdk" || claudeCodeServesNatively(providerId)) &&
        // The plan was ranked before the turn started, and a mapping's own
        // fallback lists were never ranked.
        (!deployment || deploymentBreakerState(deployment) !== "open") &&
        !(settings && credentialState(settings, providerId, payer).refused)
      if (!suits) return false
      const stays = staysOnBilling(settings, current.providerId, providerId, payer)
      keptOnPlan ||= !stays && startsBilling(candidate, current)
      return stays
    },
    startsBilling,
    keptOnPlan: () => keptOnPlan,
  }
}

/** Whose turn it is, and whether it may move from a plan to a key. */
export interface PayerRules extends CredentialTurn, Pick<RoutingPlan, "mayChangePayer"> {}

/**
 * Whether a turn may move between these providers. A plan the user signed up for
 * turns into a metered key only on an alias the user wrote and asked for, and
 * nothing moves onto or off ChatGPT's own sign-in unasked.
 */
export function staysOnBilling(
  settings: CredentialSettings | null | undefined,
  from: string,
  to: string,
  { mayChangePayer, ...turn }: PayerRules = {}
): boolean {
  if (from === to) return true
  if (!settings) return true
  if ([from, to].some((id) => isSiwcRoutingProvider(settings, id))) return false
  if (mayChangePayer) return true
  // A plugin's provider that is no longer declared: nobody can say how it was paid.
  if (
    from.includes(":") &&
    !getAllProviders()[from] &&
    !settings.customProviders?.some((provider) => provider.id === from)
  ) {
    return false
  }
  return !isPlanPaid(settings, from, turn) || isPlanPaid(settings, to, turn)
}

/** The candidates one gateway request may try in turn, without those that would change who pays. */
export function withinBilling<Candidate extends { providerId: string }>(
  settings: CredentialSettings | null | undefined,
  candidates: readonly Candidate[]
): Candidate[] {
  const kept: Candidate[] = []
  for (const candidate of candidates) {
    const last = kept.at(-1)
    if (!last || staysOnBilling(settings, last.providerId, candidate.providerId, GATEWAY_TURN)) {
      kept.push(candidate)
    }
  }
  return kept
}
