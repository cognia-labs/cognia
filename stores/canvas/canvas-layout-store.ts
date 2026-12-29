/**
 * Canvas Layout Store — persisted shell sizing for the Canvas guild.
 *
 * Owns: panel sizes (percent), per-rail collapsed flags, the active
 * right-rail tab, the set of OPEN documents (the tab strip), and runtime-only
 * mobile sheet open flags. The `<CanvasShell />` component calls `setSizes` on
 * every drag tick; persistence is debounced internally so localStorage isn't
 * thrashed.
 *
 * `openDocIds` is why closing a tab is no longer a delete. Canvas used to have
 * no "open vs all" state at all, so the tab strip's X called
 * `deleteCanvasDocument` and destroyed the document, its versions and its
 * comments. Openness is a per-user layout preference, so it lives here rather
 * than on the document row: two people sharing a document do not share a tab
 * strip.
 */

import { create } from "zustand"
import { persist } from "zustand/middleware"
import {
  keepSavedState,
  oneOf,
  persistCoalescedLocalStorage,
  restoreFields,
} from "@/stores/persist-storage"

const CANVAS_RIGHT_TABS = [
  "suggestions",
  "history",
  "comments",
  "collaboration",
  "execution",
  "outline",
] as const
export type CanvasRightTab = (typeof CANVAS_RIGHT_TABS)[number]

/** Left-rail presentation: time-grouped buckets vs a flat filename.ext list. */
export type CanvasRailViewMode = "grouped" | "files"

/**
 * Center-pane presentation: editor only, editor beside a live preview, or the
 * live preview alone. The `<CanvasPanel />` toolbar toggles between these; on
 * narrow panes / mobile "split" is treated as "code" (no side-by-side).
 */
export type CanvasPreviewMode = "code" | "split" | "preview"

/**
 * The three columns' allowed widths, in percent of the shell. One table for
 * the store's clamp and the shell's `ResizablePanel` bounds, so a drag and a
 * stored size can never disagree about what is legal.
 *
 * The right column's ceiling is everything the other two columns' floors
 * leave. It used to stop at 28%, about 403px on a 1440px shell — under the
 * 480px a context workbench needs for its vertical split, so Wide could never
 * show two panes here.
 */
export const CANVAS_LAYOUT_BOUNDS = {
  leftMin: 12,
  leftMax: 32,
  centerMin: 46,
  rightMin: 16,
  rightMax: 100 - 46 - 12,
} as const

/**
 * The right column's narrow and wide presets, in percent — what the context
 * workbench's Narrow and Wide buttons resize it to. Narrow is the shipped
 * default; Wide is widened further on a narrow shell so it can hold a split.
 */
export const CANVAS_RIGHT_MODE_PERCENT = { narrow: 20, wide: 38 } as const

/** A Narrow/Wide request from the workbench header, for the shell to apply. */
export interface CanvasRightModeRequest {
  mode: "narrow" | "wide"
  seq: number
}

export interface CanvasLayoutState {
  leftSize: number
  centerSize: number
  rightSize: number
  leftCollapsed: boolean
  rightCollapsed: boolean
  activeRightTab: CanvasRightTab
  /** How the document rail lists documents (see CanvasRailViewMode). */
  railViewMode: CanvasRailViewMode
  /** How the center pane presents the editor / live preview (see CanvasPreviewMode). */
  previewMode: CanvasPreviewMode
  mobileLeftOpen: boolean
  mobileRightOpen: boolean
  /** Bumped on reset so ResizablePanelGroup remounts with new defaults. */
  layoutVersion: number
  /**
   * The latest Narrow/Wide request, runtime only. The shell owns the group's
   * pixels, so it turns the request into a width; the workbench only says
   * which preset it wants.
   */
  rightModeRequest: CanvasRightModeRequest | null
  /** Pinned document IDs — persisted as string[] and hydrated back to Set. */
  pinnedDocIds: Set<string>
  /**
   * Documents open in the tab strip, in tab order. A document can exist in the
   * workspace without being open; closing removes it from here and touches
   * nothing else.
   */
  openDocIds: string[]

  setSizes: (sizes: number[]) => void
  /** Ask the shell to put the right column at its narrow or wide preset (opening it if shut). */
  requestRightMode: (mode: "narrow" | "wide") => void
  toggleLeft: () => void
  toggleRight: () => void
  setLeftCollapsed: (collapsed: boolean) => void
  setRightCollapsed: (collapsed: boolean) => void
  setActiveRightTab: (tab: CanvasRightTab) => void
  setRailViewMode: (mode: CanvasRailViewMode) => void
  setPreviewMode: (mode: CanvasPreviewMode) => void
  setMobileLeftOpen: (open: boolean) => void
  setMobileRightOpen: (open: boolean) => void
  resetLayout: () => void
  pinDocument: (id: string) => void
  unpinDocument: (id: string) => void
  isPinned: (id: string) => boolean
  /** Append to the tab strip if absent. Idempotent. */
  openDocument: (id: string) => void
  /**
   * Remove from the tab strip. Returns the id that should take focus when the
   * closed tab was the active one (the next tab, else the previous, else
   * `null`), so the caller does not have to re-derive tab order.
   */
  closeDocument: (id: string) => string | null
  /**
   * Drop several tabs at once, for the bulk paths that remove the documents
   * behind them (a purged workspace, a cleared conversation). Passing no ids
   * clears the strip.
   */
  closeDocuments: (ids?: string[]) => void
  isOpen: (id: string) => boolean
}

interface PersistedCanvasLayoutState {
  leftSize: number
  centerSize: number
  rightSize: number
  leftCollapsed: boolean
  rightCollapsed: boolean
  activeRightTab: CanvasRightTab
  railViewMode: CanvasRailViewMode
  previewMode: CanvasPreviewMode
  layoutVersion: number
  pinnedDocIds: string[]
  openDocIds: string[]
}

export const CANVAS_LAYOUT_DEFAULTS = {
  leftSize: 16,
  centerSize: 64,
  rightSize: CANVAS_RIGHT_MODE_PERCENT.narrow,
  leftCollapsed: false,
  rightCollapsed: false,
  activeRightTab: "suggestions" as CanvasRightTab,
  railViewMode: "grouped" as CanvasRailViewMode,
  previewMode: "split" as CanvasPreviewMode,
  layoutVersion: 0,
  pinnedDocIds: new Set<string>(),
  openDocIds: [] as string[],
}

export const CANVAS_LAYOUT_PERSIST_DEBOUNCE_MS = 150

let lastPinnedSet: Set<string> | null = null
let lastPinnedArray: string[] = []
function memoizedPinnedDocIds(pinned: Set<string>): string[] {
  if (pinned === lastPinnedSet) return lastPinnedArray
  lastPinnedSet = pinned
  lastPinnedArray = [...pinned]
  return lastPinnedArray
}

function clamp(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 100) return 100
  return value
}

export const useCanvasLayoutStore = create<CanvasLayoutState>()(
  persist(
    (set, get) => ({
      ...CANVAS_LAYOUT_DEFAULTS,
      mobileLeftOpen: false,
      mobileRightOpen: false,
      rightModeRequest: null,

      requestRightMode: (mode) =>
        set((state) => ({
          rightCollapsed: false,
          rightModeRequest: { mode, seq: (state.rightModeRequest?.seq ?? 0) + 1 },
        })),

      setSizes: (sizes) => {
        const [left, center, right] = sizes
        if (typeof left !== "number" || typeof center !== "number" || typeof right !== "number") {
          return
        }
        // Clamp each rail to its allowed range, derive center from remainder,
        // then scale so all three always sum to exactly 100.
        const { leftMin, leftMax, centerMin, rightMin, rightMax } = CANVAS_LAYOUT_BOUNDS
        const clampedLeft = clamp(Math.max(leftMin, Math.min(leftMax, left)))
        const clampedRight = clamp(Math.max(rightMin, Math.min(rightMax, right)))
        const clampedCenter = clamp(Math.max(centerMin, 100 - clampedLeft - clampedRight))
        const total = clampedLeft + clampedCenter + clampedRight
        const scale = total > 0 ? 100 / total : 1
        const leftSize = clampedLeft * scale
        const centerSize = clampedCenter * scale
        const rightSize = clampedRight * scale
        const current = get()
        if (
          current.leftSize === leftSize &&
          current.centerSize === centerSize &&
          current.rightSize === rightSize
        ) {
          return
        }
        set({ leftSize, centerSize, rightSize })
      },

      toggleLeft: () => set((state) => ({ leftCollapsed: !state.leftCollapsed })),
      toggleRight: () => set((state) => ({ rightCollapsed: !state.rightCollapsed })),
      setLeftCollapsed: (collapsed) => set({ leftCollapsed: collapsed }),
      setRightCollapsed: (collapsed) => set({ rightCollapsed: collapsed }),
      setActiveRightTab: (tab) => set({ activeRightTab: tab }),
      setRailViewMode: (mode) => set({ railViewMode: mode }),
      setPreviewMode: (mode) => set({ previewMode: mode }),
      setMobileLeftOpen: (open) => set({ mobileLeftOpen: open }),
      setMobileRightOpen: (open) => set({ mobileRightOpen: open }),
      resetLayout: () =>
        set((state) => ({
          ...CANVAS_LAYOUT_DEFAULTS,
          layoutVersion: state.layoutVersion + 1,
          rightModeRequest: null,
          mobileLeftOpen: false,
          mobileRightOpen: false,
        })),
      pinDocument: (id) =>
        set((state) => ({
          pinnedDocIds: new Set([...state.pinnedDocIds, id]),
        })),
      unpinDocument: (id) =>
        set((state) => {
          const next = new Set(state.pinnedDocIds)
          next.delete(id)
          return { pinnedDocIds: next }
        }),
      isPinned: (id) => get().pinnedDocIds.has(id),
      openDocument: (id) =>
        set((state) =>
          state.openDocIds.includes(id) ? state : { openDocIds: [...state.openDocIds, id] }
        ),
      closeDocument: (id) => {
        const { openDocIds } = get()
        const index = openDocIds.indexOf(id)
        if (index === -1) return null
        const next = openDocIds.filter((docId) => docId !== id)
        set({ openDocIds: next })
        // Focus the tab that slid into this slot, else the one before it. This
        // is the VS Code behaviour and the reason `closeDocument` returns an id
        // instead of leaving the caller to guess from a list it already lost.
        return next[index] ?? next[index - 1] ?? null
      },
      closeDocuments: (ids) =>
        set((state) =>
          ids === undefined
            ? { openDocIds: [] }
            : { openDocIds: state.openDocIds.filter((docId) => !ids.includes(docId)) }
        ),
      isOpen: (id) => get().openDocIds.includes(id),
    }),
    {
      name: "cognia-canvas-layout",
      storage: persistCoalescedLocalStorage({
        waitMs: CANVAS_LAYOUT_PERSIST_DEBOUNCE_MS,
        maxWaitMs: 500,
        skipShallowEqual: true,
      }),
      version: 6,
      // Sizes saved before 6 belong to panels this layout no longer has.
      migrate: keepSavedState({ startOverBefore: 6 }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Set → array serialization
      partialize: (state): any => ({
        leftSize: state.leftSize,
        centerSize: state.centerSize,
        rightSize: state.rightSize,
        leftCollapsed: state.leftCollapsed,
        rightCollapsed: state.rightCollapsed,
        activeRightTab: state.activeRightTab,
        railViewMode: state.railViewMode,
        previewMode: state.previewMode,
        layoutVersion: state.layoutVersion,
        pinnedDocIds: memoizedPinnedDocIds(state.pinnedDocIds),
        openDocIds: state.openDocIds,
      }),
      merge: (persisted: unknown, current: CanvasLayoutState) => {
        const defaults: PersistedCanvasLayoutState = { ...CANVAS_LAYOUT_DEFAULTS, pinnedDocIds: [] }
        const restored = restoreFields(defaults, {
          activeRightTab: oneOf(CANVAS_RIGHT_TABS, defaults.activeRightTab),
          railViewMode: oneOf(["grouped", "files"], defaults.railViewMode),
          previewMode: oneOf(["code", "split", "preview"], defaults.previewMode),
        })(persisted, defaults)
        return { ...current, ...restored, pinnedDocIds: new Set(restored.pinnedDocIds) }
      },
    }
  )
)

export default useCanvasLayoutStore
