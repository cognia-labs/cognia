// The pet figure window's per-window state (ADR-0273): what to draw, as the
// main window last sent it over the figure bridge, and the queue of one-shot
// flourishes the figure plays (a tap, a landing).

import { create } from "zustand"
import type { PetOneShot } from "@cognia/plugin-contract/types/pet/index"
import type { PetFigureSnapshot } from "@/lib/pet/figure/bridge"

interface PetStoreState {
  /** What the figure draws. Null until the main window answers, and after it lets go. */
  figure: PetFigureSnapshot | null
  /** One-shots waiting to play, oldest first. */
  oneShotQueue: PetOneShot[]
  setFigure: (figure: PetFigureSnapshot | null) => void
  enqueueOneShot: (shot: PetOneShot) => void
  /** Take the oldest one-shot, or undefined when none waits. */
  dequeueOneShot: () => PetOneShot | undefined
  reset: () => void
}

export const usePetStore = create<PetStoreState>()((set, get) => ({
  figure: null,
  oneShotQueue: [],
  setFigure: (figure) => set((s) => (s.figure === figure ? s : { figure })),
  enqueueOneShot: (shot) => set((s) => ({ oneShotQueue: [...s.oneShotQueue, shot] })),
  dequeueOneShot: () => {
    const [head, ...rest] = get().oneShotQueue
    if (head === undefined) return undefined
    set({ oneShotQueue: rest })
    return head
  },
  reset: () => set({ figure: null, oneShotQueue: [] }),
}))
