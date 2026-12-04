// Start or end pet focus (ADR-0058 D18): one serialized, scope-fenced write of
// the profile's `focusUntil`, stamped monotonically like every profile write
// so a paired mirror's cursor never skips it.

import type { HostPetProfile } from "@/types/pet/host-profile"
import { nextMonotonicPetMs } from "@/lib/db/pet"
import { getDb } from "@/lib/db/schema"
import { latestTombstoneAtInDb } from "@/lib/db/tombstones"
import { DEFAULT_PET_FOCUS_MS, focusUntilOf, isValidPetFocusDuration } from "@/lib/pet/focus/focus"
import { assertPetScopeCurrent, capturePetScope, enqueuePetWork } from "@/lib/pet/runtime/pet-scope"

export type PetFocusResult =
  { ok: true; focusUntil: number | null } | { ok: false; reason: "no-profile" | "invalid-duration" }

function parseIsoMs(value: string | undefined): number {
  const ms = value ? Date.parse(value) : Number.NaN
  return Number.isFinite(ms) ? ms : 0
}

async function writeFocusUntil(
  next: (current: number | null, now: number) => number | null,
  now: number
): Promise<PetFocusResult> {
  const scope = capturePetScope()
  return enqueuePetWork(async () => {
    assertPetScopeCurrent(scope)
    const db = getDb()
    return db.transaction("rw", db.petProfile, db.syncTombstones, async () => {
      assertPetScopeCurrent(scope)
      const profile = (await db.petProfile.get("global")) as HostPetProfile | undefined
      if (!profile) return { ok: false, reason: "no-profile" } as const
      const current = focusUntilOf(profile)
      const until = next(current !== null && current > now ? current : null, now)
      // Nothing to end: leave the row (and its sync stamp) untouched.
      if (until === null && (current === null || current <= now)) {
        return { ok: true, focusUntil: null } as const
      }
      const tombstoneFloor = await latestTombstoneAtInDb(db, "petProfile")
      const writeMs = nextMonotonicPetMs(now, parseIsoMs(profile.updatedAt), tombstoneFloor)
      assertPetScopeCurrent(scope)
      const updated: HostPetProfile = {
        ...profile,
        focusUntil: until === null ? null : new Date(until).toISOString(),
        updatedAt: new Date(writeMs).toISOString(),
      }
      await db.petProfile.put(updated)
      return { ok: true, focusUntil: until } as const
    })
  })
}

/** Focus for `durationMs` from now, replacing any running session's end. */
export function startPetFocus(durationMs: number, now = Date.now()): Promise<PetFocusResult> {
  if (!isValidPetFocusDuration(durationMs)) {
    return Promise.resolve({ ok: false, reason: "invalid-duration" })
  }
  return writeFocusUntil((_current, at) => at + durationMs, now)
}

/** End a running focus session now; a no-op when none is running. */
export function endPetFocus(now = Date.now()): Promise<PetFocusResult> {
  return writeFocusUntil(() => null, now)
}

/**
 * End a running session, or start one of `DEFAULT_PET_FOCUS_MS` when none is
 * running (the command and popup toggle). Decided inside the write, so two
 * quick presses never both start.
 */
export function togglePetFocus(now = Date.now()): Promise<PetFocusResult> {
  return writeFocusUntil(
    (current, at) => (current === null ? at + DEFAULT_PET_FOCUS_MS : null),
    now
  )
}
