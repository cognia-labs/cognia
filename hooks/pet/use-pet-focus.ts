"use client"

// Whether the pet is focusing (ADR-0058), read from whichever profile copy
// this window holds: the main window's live row, or the bridged projection in
// the overlay and popup. Re-renders once when the session ends on its own, so
// nothing has to write the profile for focus to lift.

import { usePetNow } from "@/hooks/pet/use-pet-now"
import { focusUntilOf } from "@/lib/pet/focus/focus"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"

export interface PetFocusState {
  focusing: boolean
  /** The running session's end (epoch ms), or null when not focusing. */
  focusUntil: number | null
}

export function usePetFocus(profile: PetProfile | undefined | null): PetFocusState {
  const until = focusUntilOf(profile)
  const now = usePetNow(until === null ? [] : [until])
  const focusing = until !== null && now < until
  return { focusing, focusUntil: focusing ? until : null }
}
