// Start or end the pet's do not disturb (ADR-0273 §9): one serialized write of
// `petState.dndUntil`, used by the command, the tray, the figure's menu, the
// Settings pane and the paired phone alike. Main window only: it is the one
// that holds the account database.

import { updatePetState } from "@/lib/db/pet"
import { DEFAULT_PET_DND_MS, isPetDndActive, isValidPetDndDuration } from "./dnd"

export type PetDndResult =
  { ok: true; dndUntil: number | null } | { ok: false; reason: "invalid-duration" }

async function writeDndUntil(
  next: (running: number | null, now: number) => number | null,
  now: number
): Promise<PetDndResult> {
  const state = await updatePetState((current) => {
    const running = isPetDndActive(current.dndUntil, now) ? current.dndUntil : null
    const until = next(running, now)
    // Nothing to change (an end with nothing stored) leaves the row alone.
    if (until === current.dndUntil) return current
    return { ...current, dndUntil: until }
  }, now)
  return { ok: true, dndUntil: isPetDndActive(state.dndUntil, now) ? state.dndUntil : null }
}

/** Quiet for `durationMs` from now, replacing any running session's end. */
export function startPetDnd(durationMs: number, now = Date.now()): Promise<PetDndResult> {
  if (!isValidPetDndDuration(durationMs)) {
    return Promise.resolve({ ok: false, reason: "invalid-duration" })
  }
  return writeDndUntil((_running, at) => at + durationMs, now)
}

/** End a running session now; a no-op when none is running. */
export function endPetDnd(now = Date.now()): Promise<PetDndResult> {
  return writeDndUntil(() => null, now)
}

/**
 * End a running session, or start one of `DEFAULT_PET_DND_MS` when none is
 * running. Decided inside the write, so two quick presses never both start.
 */
export function togglePetDnd(now = Date.now()): Promise<PetDndResult> {
  return writeDndUntil((running, at) => (running === null ? at + DEFAULT_PET_DND_MS : null), now)
}
