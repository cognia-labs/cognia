// The pet's record of what it said on its own today (`petState.pushLedger`),
// advanced purely. A day is the person's local calendar day.

import type { PetGreetingSlot, PetPushLedger } from "@cognia/plugin-contract/types/pet/index"

/** Local calendar day as `YYYY-MM-DD`. */
export function localDayKey(at: number): string {
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** The ledger as it stands at `now`: yesterday's counts are gone. */
export function ledgerToday(ledger: PetPushLedger, now: number): PetPushLedger {
  const day = localDayKey(now)
  return ledger.day === day ? ledger : { ...ledger, day, briefs: 0, greeted: [] }
}

/** The conversation took a push: the gap to the next one runs, nothing is spent yet. */
export function ledgerAfterAttempt(ledger: PetPushLedger, now: number): PetPushLedger {
  return { ...ledgerToday(ledger, now), lastPushAt: Math.max(ledger.lastPushAt ?? 0, now) }
}

export function ledgerAfterPush(
  ledger: PetPushLedger,
  push: { kind: "greeting"; slot: PetGreetingSlot } | { kind: "brief" } | { kind: "offer" },
  now: number
): PetPushLedger {
  // The pet's answer to a push of yesterday may end after midnight.
  if (ledger.day > localDayKey(now)) return ledger
  const today = ledgerAfterAttempt(ledger, now)
  switch (push.kind) {
    case "greeting":
      return { ...today, greeted: [...today.greeted.filter((s) => s !== push.slot), push.slot] }
    case "brief":
      return { ...today, briefs: today.briefs + 1 }
    case "offer":
      return { ...today, lastOfferAt: now }
  }
}
