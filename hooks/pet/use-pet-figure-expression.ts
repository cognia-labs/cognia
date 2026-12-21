// The pet figure's expression (ADR-0273 §4, plan WP6): the resting state and
// `speaking` flag for what the pet conversation is doing, from the figure
// snapshot the main window sends (`lib/pet/figure/activity.ts`). A newly
// arrived unread message plays a one-shot wave, the figure's cue that
// something waits; the badge and bubble then hold it while the figure goes
// back to following the pointer. Do not disturb rests the figure and holds
// the wave back. The first snapshot after the figure connects sets the count
// it compares against, so reopening the figure never waves at old messages.

"use client"

import { useEffect, useRef } from "react"
import type { PetFigureSnapshot } from "@/lib/pet/figure/bridge"
import { petFigureExpressionOf, type PetFigureExpression } from "@/lib/pet/figure/activity"
import { usePetStore } from "@/stores/pet/pet-store"

export function usePetFigureExpression(
  figure: PetFigureSnapshot | null,
  dndActive: boolean
): PetFigureExpression {
  const count = figure === null ? null : figure.unread.count
  // The unread count the figure last saw; null until a snapshot arrives.
  const seenRef = useRef<number | null>(null)
  useEffect(() => {
    const seen = seenRef.current
    seenRef.current = count
    if (seen === null || count === null || count <= seen || dndActive) return
    usePetStore.getState().enqueueOneShot("wave")
  }, [count, dndActive])
  return petFigureExpressionOf({ activity: figure?.activity ?? "idle", dndActive })
}
