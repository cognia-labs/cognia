// The pet figure window's per-window state (ADR-0273): what to draw, as the
// main window last sent it over the figure bridge, and the queue of one-shot
// flourishes the figure plays (a tap, a landing).

import { petSkinAssetKey } from "@/lib/pet/skin-governance"
import { create } from "zustand"
import type { PetOneShot } from "@cognia/plugin-contract/types/pet/index"
import type { PetFigureSnapshot } from "@/lib/pet/figure/bridge"

export type PetActionName = PetOneShot | "runLeft" | "runRight"
export interface PetAction {
  name: PetActionName
  source: "unread" | "touch" | "landing"
  queuedAt: number
}

interface PetStoreState {
  /** What the figure draws. Null until the main window answers, and after it lets go. */
  figure: PetFigureSnapshot | null
  /** One-shots waiting to play, oldest first. */
  oneShotQueue: PetAction[]
  setFigure: (figure: PetFigureSnapshot | null) => void
  enqueueOneShot: (shot: PetActionName, source?: PetAction["source"]) => void
  clearOneShots: () => void
  /** Take the oldest one-shot, or undefined when none waits. */
  dequeueOneShot: (expected?: PetAction) => PetActionName | undefined
  reset: () => void
}

export const usePetStore = create<PetStoreState>()((set, get) => ({
  figure: null,
  oneShotQueue: [],
  setFigure: (figure) =>
    set((s) => {
      if (s.figure === figure) return s
      if (
        !figure ||
        !s.figure ||
        s.figure.characterId !== figure.characterId ||
        petSkinAssetKey(s.figure.look.selection) !== petSkinAssetKey(figure.look.selection)
      ) {
        return { figure, oneShotQueue: [] }
      }
      return { figure }
    }),
  enqueueOneShot: (name, source = "touch") =>
    set((s) => {
      const active = s.oneShotQueue[0]
      if (source === "unread" && active) return s
      const next = { name, source, queuedAt: Date.now() }
      if (!active || active.source === "unread" || source === "landing")
        return { oneShotQueue: [next] }
      if (active.name === name) return s
      return { oneShotQueue: [active, next] }
    }),
  clearOneShots: () => set((s) => (s.oneShotQueue.length ? { oneShotQueue: [] } : s)),
  dequeueOneShot: (expected) => {
    const [head, next] = get().oneShotQueue
    if (!head || (expected && expected !== head)) return
    set({ oneShotQueue: next && Date.now() - next.queuedAt < 1000 ? [next] : [] })
    return head.name
  },
  reset: () => set({ figure: null, oneShotQueue: [] }),
}))
