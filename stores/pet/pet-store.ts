// Thin transient store for the pet's runtime UI state. The canonical record
// (profile / needs / bindings / achievements) lives in Dexie and is read
// reactively via `useLiveQuery` in main; this store holds ephemeral things the
// renderer needs frame-to-frame and a read-only profile projection for
// secondary windows. Nothing here is persisted: the in-app widget whose
// placement it used to remember is gone (the desktop overlay window keeps its
// own position in `PetSettings.desktopPet`).

import { create } from "zustand"
import type { PetBubbleAction } from "@/lib/pet/bubbles/action"
import type { PetBridgeProfileSnapshot } from "@/lib/pet/events/cross-window-protocol"
import type { PetTaskList } from "@/lib/pet/tasks/task-list"
import type {
  PetLookTarget,
  PetOneShot,
  PetSkinSelection,
  PetStatKey,
  PetVisualState,
} from "@cognia/plugin-contract/types/pet/index"

export interface PetBubble {
  /** Rendered text (already localized). */
  text: string
  /** Source tag for styling/telemetry ("template" | "llm" | "system"). */
  origin: "template" | "llm" | "system"
  /**
   * Optional follow-up the bubble offers as a button (e.g. "Open Insights"
   * when a radar report lands). Rendered by `PetBubbleView` only when its host
   * passes an `onAction` handler, so a surface that cannot act shows the text
   * alone.
   */
  action?: PetBubbleAction
}

/** Transient "the pet just became unwell" signal consumed by the care-alert hook. */
export interface PetCareAlert {
  /** Epoch ms of the transition (changes each episode → re-fires the hook). */
  at: number
  /** Pet name for the notification body, or null before hatch. */
  petName: string | null
}

/**
 * A refused interaction, on its way to becoming a bubble.
 *
 * The controller decides refusals because it is the only place that sees every
 * path into the pet, but it cannot render one: bubbles need the React i18n
 * context. So it leaves a signal here, exactly the way `careAlert` works.
 */
export interface PetInteractionRefusalSignal {
  kind: string
  reason: "cooldown" | "not-hatched"
  /** Epoch ms the kind becomes available again, when the reason is a cooldown. */
  readyAtMs?: number
  /** Set fresh on every refusal so a repeat refusal re-triggers the bubble. */
  at: number
}

interface PetStoreState {
  /** Current resting/loop visual state. */
  visualState: PetVisualState
  /** FIFO queue of one-shot animations to play (drained by the animation hook). */
  oneShotQueue: PetOneShot[]
  /** Currently displayed speech bubble, or null. */
  bubble: PetBubble | null
  /** Monotonic token bumped on every bubble write so stale timers never clear newer bubbles. */
  bubbleVersion: number
  /** Stat keys that grew on the most recent event (drives the "grew" pulse). */
  lastGrewStats: PetStatKey[]
  /** Pending "became unwell" signal, or null. Set by the controller, drained
   *  by the care-alert hook which fires the gentle notification. */
  careAlert: PetCareAlert | null
  /** Pending "that interaction was refused" signal, or null. Set by the
   *  controller (the only place that can decide it), drained by the hook that
   *  turns it into a localized bubble. Never persisted. */
  interactionRefusal: PetInteractionRefusalSignal | null
  /** Effective main-window appearance mirrored to overlay/popup windows. */
  appearanceSelection: PetSkinSelection | null
  /** Transient local-only gaze sample for cross-window presentation parity. */
  lookTarget: PetLookTarget | null
  /** Main-window display projection for pet webviews without account access. */
  profileSnapshot: PetBridgeProfileSnapshot | null
  /**
   * What is going on across the app (pet audit F35), built by the main
   * window's publisher (`lib/pet/tasks/publisher.ts`) and mirrored to the
   * quick menu. Null when no main window publishes one.
   */
  taskList: PetTaskList | null

  setVisualState: (state: PetVisualState) => void
  enqueueOneShot: (shot: PetOneShot) => void
  dequeueOneShot: () => PetOneShot | null
  clearOneShots: () => void
  setBubble: (bubble: PetBubble | null) => void
  /** Clear `bubble` only when the store still holds the exact published version/reference. */
  clearBubbleIfOwner: (version: number, expected?: PetBubble) => void
  setLastGrewStats: (keys: PetStatKey[]) => void
  setCareAlert: (alert: PetCareAlert | null) => void
  setInteractionRefusal: (refusal: PetInteractionRefusalSignal | null) => void
  setAppearanceSelection: (selection: PetSkinSelection | null) => void
  setLookTarget: (target: PetLookTarget | null) => void
  setProfileSnapshot: (snapshot: PetBridgeProfileSnapshot | null) => void
  setTaskList: (list: PetTaskList | null) => void
}

export const usePetStore = create<PetStoreState>()((set, get) => ({
  visualState: "idle",
  oneShotQueue: [],
  bubble: null,
  bubbleVersion: 0,
  lastGrewStats: [],
  careAlert: null,
  interactionRefusal: null,
  appearanceSelection: null,
  lookTarget: null,
  profileSnapshot: null,
  taskList: null,

  setVisualState: (visualState) => set({ visualState }),
  enqueueOneShot: (shot) => set((s) => ({ oneShotQueue: [...s.oneShotQueue, shot] })),
  dequeueOneShot: () => {
    const [head, ...rest] = get().oneShotQueue
    if (head === undefined) return null
    set({ oneShotQueue: rest })
    return head
  },
  clearOneShots: () => set({ oneShotQueue: [] }),
  setBubble: (bubble) => set((s) => ({ bubble, bubbleVersion: s.bubbleVersion + 1 })),
  clearBubbleIfOwner: (version, expected) => {
    const state = get()
    if (state.bubbleVersion !== version) return
    if (expected !== undefined && state.bubble !== expected) return
    set({ bubble: null, bubbleVersion: state.bubbleVersion + 1 })
  },
  setLastGrewStats: (lastGrewStats) => set({ lastGrewStats }),
  setCareAlert: (careAlert) => set({ careAlert }),
  setInteractionRefusal: (interactionRefusal) => set({ interactionRefusal }),
  setAppearanceSelection: (appearanceSelection) => set({ appearanceSelection }),
  setLookTarget: (lookTarget) => set({ lookTarget }),
  setProfileSnapshot: (profileSnapshot) => set({ profileSnapshot }),
  setTaskList: (taskList) => set({ taskList }),
}))
