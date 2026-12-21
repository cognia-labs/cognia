// Pure idle-quiescence policy for the skins. The SVG skin's framer-motion loop
// runs at a constant 60fps whenever the pet is visible (the Live2D ticker caps
// its frame rate instead); once the pet has been sitting idle (no state change,
// no one-shot) for a while, there is nothing to animate, so we collapse to a
// still frame and stop the loop — zero rAF churn until something happens. Any
// state/one-shot/interaction change resumes motion immediately.
//
// A state that waits on the person (an approval, unseen finished work, a
// failed turn) can last hours (ADR-0273: the pet figure follows its
// conversation). It moves long enough to be noticed, then holds its face still
// the same way. States that end on their own (thinking, greeting, ...) keep
// moving.

import type { PetOneShot, PetVisualState } from "@cognia/plugin-contract/types/pet/index"

/** Idle time before the breathing loop quiesces (ms). */
export const QUIESCE_MS = 12_000
/** Shorter dwell under low power (battery-friendly). */
export const QUIESCE_MS_LOW_POWER = 6_000

/** How long a state that waits on the person moves before it holds still (ms). */
export const ATTENTION_QUIESCE_MS = 30_000
/** Shorter dwell under low power. */
export const ATTENTION_QUIESCE_MS_LOW_POWER = 15_000

/** The states that wait on the person. */
const ATTENTION_STATES: ReadonlySet<PetVisualState> = new Set(["waiting", "review", "error"])

export function quiescenceDelay(lowPower: boolean): number {
  return lowPower ? QUIESCE_MS_LOW_POWER : QUIESCE_MS
}

/**
 * How long `state` moves before the renderer holds a still frame, or null for
 * a state that keeps moving until it ends.
 */
export function quiescenceDelayFor(state: PetVisualState, lowPower: boolean): number | null {
  if (state === "idle") return quiescenceDelay(lowPower)
  if (ATTENTION_STATES.has(state)) {
    return lowPower ? ATTENTION_QUIESCE_MS_LOW_POWER : ATTENTION_QUIESCE_MS
  }
  return null
}

/**
 * True when the pet has sat in a quiescing state (no one-shot) for longer than
 * that state's delay — the renderer should hold a still frame.
 */
export function shouldQuiesce(
  state: PetVisualState,
  oneShot: PetOneShot | null,
  msSinceLastChange: number,
  opts: { lowPower: boolean }
): boolean {
  if (oneShot !== null) return false
  const delay = quiescenceDelayFor(state, opts.lowPower)
  return delay !== null && msSinceLastChange > delay
}
