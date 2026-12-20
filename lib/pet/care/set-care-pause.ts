// Start, change or end a care pause (ADR-0058). One serialized write per
// call, fenced to the account and pet it was asked for: it first settles needs
// and the care condition to `now` under the windows already recorded (so no
// span is ever charged twice or forgotten), then records the new window set,
// pruned to what a reader can still need.

import type { PetCarePauseWindow, HostPetProfile } from "@/types/pet/host-profile"
import { nextMonotonicPetMs } from "@/lib/db/pet"
import { getDb } from "@/lib/db/schema"
import { latestTombstoneAtInDb } from "@/lib/db/tombstones"
import { applyDecay } from "@/lib/pet/needs/decay"
import { deriveCareState } from "@/lib/pet/care/condition"
import {
  activeCarePause,
  carePausesOf,
  MAX_CARE_PAUSE_MS,
  pruneCarePauses,
} from "@/lib/pet/care/pause"
import { assertPetScopeCurrent, capturePetScope, enqueuePetWork } from "@/lib/pet/runtime/pet-scope"
import { normalizeStreak } from "@cognia/plugin-contract/types/pet/index"

export type CarePauseResult =
  | { ok: true; active: PetCarePauseWindow | null }
  | { ok: false; reason: "no-profile" | "invalid-until" }

function parseIsoMs(value: string | undefined): number {
  const ms = value ? Date.parse(value) : Number.NaN
  return Number.isFinite(ms) ? ms : 0
}

/** Start of the local day after `dayKey` (YYYY-MM-DD): the first day a streak gap can include. */
function dayAfter(dayKey: string): number {
  const day = new Date(`${dayKey}T00:00:00`)
  if (!Number.isFinite(day.getTime())) return Number.POSITIVE_INFINITY
  day.setDate(day.getDate() + 1)
  return day.getTime()
}

async function writeCarePauses(
  next: (pauses: PetCarePauseWindow[], now: number) => PetCarePauseWindow[] | "invalid-until",
  now: number
): Promise<CarePauseResult> {
  const scope = capturePetScope()
  return enqueuePetWork(async () => {
    assertPetScopeCurrent(scope)
    const db = getDb()
    return db.transaction("rw", db.petProfile, db.syncTombstones, async () => {
      assertPetScopeCurrent(scope)
      const profile = (await db.petProfile.get("global")) as HostPetProfile | undefined
      if (!profile) return { ok: false, reason: "no-profile" } as const
      const recorded = carePausesOf(profile)
      const pauses = next(recorded, now)
      if (pauses === "invalid-until") return { ok: false, reason: "invalid-until" } as const
      // Settle under the windows that covered the past, so the span up to now
      // is charged exactly as every reader charged it.
      const needs = applyDecay(profile.needs, now, undefined, recorded)
      const { care } = deriveCareState({ needs, prev: profile.care, now, pauses: recorded })
      const streak = normalizeStreak(profile.streak)
      const keepAfter = Math.min(
        now,
        care.lowSince ?? now,
        streak.lastDay ? dayAfter(streak.lastDay) : now
      )
      const carePauses = pruneCarePauses(pauses, keepAfter)
      const tombstoneFloor = await latestTombstoneAtInDb(db, "petProfile")
      const writeMs = nextMonotonicPetMs(now, parseIsoMs(profile.updatedAt), tombstoneFloor)
      assertPetScopeCurrent(scope)
      const updated: HostPetProfile = {
        ...profile,
        needs,
        care,
        carePauses,
        updatedAt: new Date(writeMs).toISOString(),
      }
      await db.petProfile.put(updated)
      return { ok: true, active: activeCarePause(carePauses, now) } as const
    })
  })
}

/**
 * Pause care until `until` (epoch ms). An active pause is changed to end then
 * instead of a second window starting; otherwise the pause starts now. `until`
 * must lie in the future and at most `MAX_CARE_PAUSE_MS` away.
 */
export function pausePetCare(until: number, now = Date.now()): Promise<CarePauseResult> {
  return writeCarePauses((pauses, at) => {
    if (!Number.isFinite(until) || until <= at || until - at > MAX_CARE_PAUSE_MS) {
      return "invalid-until"
    }
    const active = activeCarePause(pauses, at)
    const from = active ? parseIsoMs(active.from) : at
    const others = active
      ? pauses.filter((pause) => parseIsoMs(pause.until) <= parseIsoMs(active.from))
      : pauses
    return [...others, { from: new Date(from).toISOString(), until: new Date(until).toISOString() }]
  }, now)
}

/** End the active pause now; care resumes from this moment. A no-op when none is active. */
export function resumePetCare(now = Date.now()): Promise<CarePauseResult> {
  return writeCarePauses((pauses, at) => {
    const active = activeCarePause(pauses, at)
    if (!active) return pauses
    const from = parseIsoMs(active.from)
    const earlier = pauses.filter((pause) => parseIsoMs(pause.until) <= from)
    return at > from
      ? [...earlier, { from: active.from, until: new Date(at).toISOString() }]
      : earlier
  }, now)
}
