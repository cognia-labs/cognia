/**
 * What the user is told about a route they did not see change: that a key now
 * pays instead of their plan, that Auto stays on the plan instead, and which
 * refused credential was passed over.
 */

import { createDiagnostic } from "@cognia/diagnostics"
import type { RoutingPlan } from "@cognia/provider-types/auto-router"

import { announceRefusedCredential, providerLabel } from "@/lib/ai/routing/provider-credential"
import { localDayString } from "@/lib/db/provider-cost-daily"
import { dispatchHostDiagnostic } from "@/lib/diagnostics/bus"
import { LruCache } from "@/lib/utils/lru"

/** Told once a day for each conversation: the turns after it are no news. */
const told = new LruCache<string, true>({ maxEntries: 256 })

function firstToday(...parts: (string | undefined)[]): boolean {
  const key = [localDayString(), ...parts].join("|")
  if (told.has(key)) return false
  told.set(key, true)
  return true
}

/** An alias moved from a plan to a metered key. False when the user knows already. */
export function announceBillingStart(from: string, to: string, sessionId?: string): boolean {
  if (!firstToday("billing", sessionId, from, to)) return false
  dispatchHostDiagnostic(
    createDiagnostic("billingStarted", {
      source: "provider",
      meta: {
        providerId: to,
        ...(sessionId ? { sessionId } : {}),
        extra: { plan: providerLabel(from), provider: providerLabel(to) },
      },
    })
  )
  return true
}

/** Auto had a key to move to and stayed on the plan that failed. */
export function announceKeptPlan(planProviderId: string, sessionId?: string): void {
  if (!firstToday("kept", sessionId, planProviderId)) return
  dispatchHostDiagnostic(
    createDiagnostic("autoKeepsPlan", {
      source: "provider",
      meta: { providerId: planProviderId, ...(sessionId ? { sessionId } : {}) },
    })
  )
}

/** The plan of a turn passed over a provider for the credential it refused. */
export function announceRefusedChoice({ passedOver }: Pick<RoutingPlan, "passedOver">): void {
  if (passedOver?.reasonCode === "credential-refused") {
    announceRefusedCredential(passedOver.providerId)
  }
}

/** What the plan of a turn passed over, once its first request was sent. */
export function announcePlan(
  plan: Pick<RoutingPlan, "passedOver" | "selected">,
  sessionId?: string
): void {
  announceRefusedChoice(plan)
  if (plan.passedOver?.startsBilling) {
    announceBillingStart(plan.passedOver.providerId, plan.selected.providerId, sessionId)
  }
}

export function __resetRouteNoticesForTesting(): void {
  told.clear()
}
