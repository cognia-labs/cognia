"use client"

/**
 * The pet card window's hold on its own native window (ADR-0273 §4, §6):
 * whether it is pinned, which material it is drawn on, and how often it has
 * come on screen (the composer takes focus each time). Esc collapses it
 * unless something inside the card took the key first (an open menu or
 * dialog dismisses itself and marks the event handled), and never in the
 * middle of an IME composition.
 *
 * The native window answers a pin with `pet-card://pinned`, which the main
 * window also hears and remembers; a pin the native side refused is undone
 * here. Off Tauri every native call is a no-op and the card reads as an
 * unpinned, opaque card.
 */

import { useCallback, useEffect, useState } from "react"
import {
  getPetCardWindowState,
  hidePetCard,
  onPetCardAppearance,
  onPetCardPinned,
  onPetCardVisibility,
  OPAQUE_PET_CARD_APPEARANCE,
  setPetCardPinned,
  type PetCardAppearance,
} from "@/lib/tauri/pet-card-window"
import { isImeComposing } from "@/lib/ui/ime"

export interface PetCardWindow {
  pinned: boolean
  appearance: PetCardAppearance
  /** How many times the card came on screen since it loaded. */
  shownCount: number
  /** Collapse the card: hidden, its draft and scroll position kept. */
  collapse(): void
  setPinned(pinned: boolean): void
}

export function usePetCardWindow(): PetCardWindow {
  const [pinned, setPinnedState] = useState(false)
  const [appearance, setAppearance] = useState<PetCardAppearance>(OPAQUE_PET_CARD_APPEARANCE)
  const [shownCount, setShownCount] = useState(0)

  useEffect(() => {
    let disposed = false
    // An event that lands before the first read is newer than it.
    let pinHeard = false
    let appearanceHeard = false
    const stops = [
      onPetCardPinned((next) => {
        pinHeard = true
        setPinnedState(next)
      }),
      onPetCardAppearance((next) => {
        appearanceHeard = true
        setAppearance(next)
      }),
      onPetCardVisibility((open) => {
        if (open) setShownCount((count) => count + 1)
      }),
    ]
    void getPetCardWindowState().then((state) => {
      if (disposed || !state) return
      if (!pinHeard) setPinnedState(state.pinned)
      if (!appearanceHeard) setAppearance(state.appearance)
    })
    return () => {
      disposed = true
      for (const stop of stops) stop()
    }
  }, [])

  const collapse = useCallback(() => {
    void hidePetCard()
  }, [])

  const setPinned = useCallback((next: boolean) => {
    setPinnedState(next)
    void setPetCardPinned(next).then((applied) => {
      if (!applied) setPinnedState(!next)
    })
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)) return
      event.preventDefault()
      void hidePetCard()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [])

  return { pinned, appearance, shownCount, collapse, setPinned }
}
