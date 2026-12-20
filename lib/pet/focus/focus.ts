// Pet focus (ADR-0058), pure. Until `focusUntil` the desktop pet keeps to
// itself: no ambient bubbles, no voice, no sound effects, no wandering or idle
// motion. Attention prompts (an approval or input a run is waiting on) still
// appear, and a reply to something the person said still shows; scheduled
// reminders stay real. The end time lives on the profile row (a host-side
// field, `types/pet/host-profile.ts`), so every window and the paired mirror
// read the same state, and it ends on its own.

import type { PetProfileHostFields } from "@/types/pet/host-profile"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"

const MINUTE = 60_000

/** One-tap lengths, shortest first. */
export const PET_FOCUS_PRESETS = [
  { key: "halfHour", ms: 30 * MINUTE },
  { key: "hour", ms: 60 * MINUTE },
  { key: "twoHours", ms: 120 * MINUTE },
  { key: "fourHours", ms: 240 * MINUTE },
] as const

export type PetFocusPresetKey = (typeof PET_FOCUS_PRESETS)[number]["key"]

/** What a single toggle (command, popup) starts. */
export const DEFAULT_PET_FOCUS_MS = 60 * MINUTE

/** Longest focus session; focus is for a stretch of work, not a setting. */
export const MAX_PET_FOCUS_MS = 12 * 60 * MINUTE

/** The recorded focus end (epoch ms), or null when none is recorded. */
export function focusUntilOf(profile: PetProfile | undefined | null): number | null {
  const raw = (profile as (PetProfile & PetProfileHostFields) | undefined | null)?.focusUntil
  if (typeof raw !== "string") return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

/** True while a focus session covers `now`. */
export function isPetFocusing(profile: PetProfile | undefined | null, now: number): boolean {
  const until = focusUntilOf(profile)
  return until !== null && now < until
}

/** A valid focus length: positive and at most `MAX_PET_FOCUS_MS`. */
export function isValidPetFocusDuration(ms: number): boolean {
  return Number.isFinite(ms) && ms > 0 && ms <= MAX_PET_FOCUS_MS
}
