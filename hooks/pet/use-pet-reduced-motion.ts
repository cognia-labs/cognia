"use client"

import { usePrefersReducedMotion } from "@/hooks/ui/use-media-query"
import type { PetMotionPreference } from "@cognia/plugin-contract/types/pet/index"

export function usePetReducedMotion(preference: PetMotionPreference): boolean {
  const system = usePrefersReducedMotion()
  return preference === "reduced" || (preference === "auto" && system)
}
