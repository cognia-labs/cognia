"use client"

/**
 * Live layout facts about the shell's columns, as rendered.
 *
 * The title bar hosts each column's header (see
 * `components/shell/title-bar-outlets.tsx`), so its start / end zones have to
 * be exactly as wide as the conversation rail and the artifact dock beneath
 * them — including mid-animation, when the rail is sliding to zero and the
 * dock is snapping to a preset. Neither store that *owns* those widths says
 * what is on screen right now (`sidebarWidth` is the resting width, the dock's
 * `dockSize` is a percentage of a group whose width the bar cannot see), so
 * the columns report what they measure and the bar reads it here. The nav
 * rail reports too: it hides below `md` and when the View menu turns it off,
 * and the bar's outlets are offset by whatever it really draws.
 *
 * Runtime-only, never persisted: measurements, not preferences.
 */

import { create } from "zustand"

export type ShellColumn = "rail" | "sidebar" | "dock"

export interface ShellColumnsState {
  /** Rendered border-box width per column, `0` while unmounted or collapsed. */
  widths: Record<ShellColumn, number>
  setColumnWidth: (column: ShellColumn, px: number) => void
  /**
   * Where an in-flight edge-panel gesture will land, per column, or `null`
   * once it settles. Under a View Transition the DOM arrives at that width in
   * one frame, so the live measurement can no longer tell the title bar where
   * the column is *going* — the column publishes its resting width itself and
   * the bar's outlets animate to it on the same clock instead of snapping to
   * the post-gesture measurement mid-motion. `null` while nothing animates,
   * which is also what keeps manual resizes tracking live measurements: a
   * drag reports no target, so the outlets follow the pointer frame for frame
   * instead of rubber-banding behind it.
   */
  targets: Record<ShellColumn, number | null>
  setColumnTarget: (column: ShellColumn, px: number | null) => void
}

export const useShellColumnsStore = create<ShellColumnsState>()((set) => ({
  widths: { rail: 0, sidebar: 0, dock: 0 },
  setColumnWidth: (column, px) =>
    set((state) => {
      const next = Math.max(0, Math.round(px))
      if (state.widths[column] === next) return state
      return { widths: { ...state.widths, [column]: next } }
    }),
  targets: { rail: null, sidebar: null, dock: null },
  setColumnTarget: (column, px) =>
    set((state) => {
      if (state.targets[column] === px) return state
      return { targets: { ...state.targets, [column]: px } }
    }),
}))
