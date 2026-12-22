// Whether the pet may say something on its own now (ADR-0273 §9). Every push
// passes here before anything is searched or sent. Do not disturb stops all of
// them, quiet hours all but reminders, and the daily limits and the gap between
// two pushes hold greetings, briefs and offers. Pure: the caller brings the
// clock, the settings and the ledger.

import { isInQuietHours } from "@/lib/notifications/policy/quiet-hours"
import { isPetDndActive } from "@/lib/pet/dnd"
import type { PetPushSettings, PetState } from "@cognia/plugin-contract/types/pet/index"

import { ledgerToday } from "./ledger"

export type PetPushSource = "greeting" | "brief" | "offer" | "reminder"

export type PetPushRefusal =
  "disabled" | "dnd" | "quiet" | "cap" | "gap" | "busy" | "pii" | "no-news" | "no-pet"

export const BRIEFS_PER_DAY = 2
/** Between two pushes that are not reminders. */
export const PUSH_GAP_MS = 10 * 60_000
/** Between two offers to watch a topic. */
export const OFFER_GAP_MS = 3 * 24 * 60 * 60_000

export function petPushGate(input: {
  source: PetPushSource
  settings: PetPushSettings
  state: Pick<PetState, "dndUntil" | "pushLedger">
  now: number
  timezone: string
}): PetPushRefusal | null {
  const { source, settings, state, now } = input
  const enabled = source === "offer" ? settings.brief : settings[source]
  if (!enabled) return "disabled"
  if (isPetDndActive(state.dndUntil, now)) return "dnd"
  if (source === "reminder") return null
  if (isInQuietHours(now, settings.quietHours, input.timezone)) return "quiet"
  const ledger = ledgerToday(state.pushLedger, now)
  if (source === "brief" && ledger.briefs >= BRIEFS_PER_DAY) return "cap"
  if (source === "offer" && ledger.lastOfferAt !== null && now - ledger.lastOfferAt < OFFER_GAP_MS)
    return "cap"
  if (ledger.lastPushAt !== null && now - ledger.lastPushAt < PUSH_GAP_MS) return "gap"
  return null
}
