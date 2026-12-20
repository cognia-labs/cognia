// Do not disturb (ADR-0273 §9): the old focus mode, kept with its presets.
// Until `petState.dndUntil` the pet pauses every push and delivery and the
// figure stays still. Pure: no I/O, no clock reads beyond the injectable `now`.

const MINUTE = 60_000

/** One-tap lengths, shortest first. */
export const PET_DND_PRESETS = [
  { key: "halfHour", ms: 30 * MINUTE },
  { key: "hour", ms: 60 * MINUTE },
  { key: "twoHours", ms: 120 * MINUTE },
  { key: "fourHours", ms: 240 * MINUTE },
] as const

export type PetDndPresetKey = (typeof PET_DND_PRESETS)[number]["key"]

/** What a single toggle (command, tray, figure menu) starts. */
export const DEFAULT_PET_DND_MS = 60 * MINUTE

/** Longest session: do not disturb is for a stretch of time, not a setting. */
export const MAX_PET_DND_MS = 12 * 60 * MINUTE

/** True while do not disturb covers `now`. */
export function isPetDndActive(dndUntil: number | null | undefined, now: number): boolean {
  return typeof dndUntil === "number" && Number.isFinite(dndUntil) && now < dndUntil
}

/** A valid length: positive and at most `MAX_PET_DND_MS`. */
export function isValidPetDndDuration(ms: number): boolean {
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_PET_DND_MS
}
