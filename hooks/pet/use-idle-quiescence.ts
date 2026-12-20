// Thin hook around the pure `shouldQuiesce` policy: returns true once the pet
// has sat in plain idle (no one-shot) for the quiescence delay, so the SVG skin
// can stop its breathing loop. Any state / one-shot change resets it and motion
// resumes. The boolean only ever flips true from an async timer (never a sync
// set-state in the effect body), and back to false by re-keying the effect.

"use client"

import { useEffect, useMemo, useState } from "react"
import type { PetOneShot, PetVisualState } from "@cognia/plugin-contract/types/pet/index"
import { quiescenceDelay } from "@/lib/pet/animation/idle-quiescence"

export function useIdleQuiescence(
  state: PetVisualState,
  oneShot: PetOneShot | null,
  lowPower: boolean,
  active = false
): boolean {
  // A new idle stretch needs its own identity, even when it follows the
  // same idle state. A string key reuses the last timeout after a gesture.
  const stretch = useMemo(
    () => ({ state, oneShot, lowPower, active }),
    [state, oneShot, lowPower, active]
  )
  const [rested, setRested] = useState<typeof stretch | null>(null)
  useEffect(() => {
    if (stretch.state !== "idle" || stretch.oneShot !== null || stretch.active) return
    const id = setTimeout(() => setRested(stretch), quiescenceDelay(stretch.lowPower))
    return () => clearTimeout(id)
  }, [stretch])

  return rested === stretch
}
