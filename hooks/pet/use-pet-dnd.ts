// Whether the pet's do not disturb covers this moment (ADR-0273 §9). Re-renders
// at the end of the stretch, so a figure stops resting and a toggle flips back
// on their own when it runs out.

"use client"

import { usePetNow } from "@/hooks/pet/use-pet-now"
import { isPetDndActive } from "@/lib/pet/dnd"

export interface PetDndState {
  active: boolean
  /** The running stretch's end (epoch ms), or null when none runs. */
  until: number | null
}

export function usePetDnd(dndUntil: number | null | undefined): PetDndState {
  const edge = typeof dndUntil === "number" ? dndUntil : null
  const now = usePetNow(edge === null ? [] : [edge])
  const active = isPetDndActive(edge, now)
  return { active, until: active ? edge : null }
}
