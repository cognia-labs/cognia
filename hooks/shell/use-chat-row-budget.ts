"use client"

/**
 * Wires the chat row's width budget (`lib/shell/chat-row-budget.ts`, ADR-0214
 * D5) to the live layout: measures the row and resolves the dock's budget
 * while preserving the user's conversation-sidebar visibility.
 *
 * The dock host owns what the budget says about the dock itself (the overlay);
 * the sidebar is a different column with its own owner. A restored or opened
 * dock must float when space is tight rather than hide that navigation.
 */

import { useEffect, useMemo } from "react"

import { useElementAxisSize } from "@/hooks/use-element-axis-size"
import {
  resolveChatRowBudget,
  type ChatRowBudget,
  type ChatRowDockFloor,
  type ChatRowSidebarState,
} from "@/lib/shell/chat-row-budget"
import { useUIStore } from "@/stores/ui/ui-store"

export interface ChatRowBudgetOptions {
  /**
   * The workspace row holds the conversation sidebar and the dock host.
   * The icon rail sits outside it on either edge (ADR-0270 §2).
   */
  row: HTMLElement | null
  dockOpen: boolean
  dockFloor: ChatRowDockFloor
  chatMinPx: number
}

export function useChatRowBudget({
  row,
  dockOpen,
  dockFloor,
  chatMinPx,
}: ChatRowBudgetOptions): ChatRowBudget | null {
  const rowPx = useElementAxisSize(row, "width")
  const sidebarCollapsed = useUIStore((state) => state.sidebarCollapsed)
  const sidebarAutoCollapsed = useUIStore((state) => state.sidebarAutoCollapsed)
  const sidebarWidth = useUIStore((state) => state.sidebarWidth)

  const sidebar: ChatRowSidebarState = sidebarAutoCollapsed
    ? "auto-folded"
    : sidebarCollapsed
      ? "user-folded"
      : "expanded"
  const { minPx: floorMinPx, minPercent: floorMinPercent } = dockFloor

  const budget = useMemo(
    () =>
      resolveChatRowBudget({
        totalPx: rowPx,
        sidebar,
        expandedSidebarPx: sidebarWidth,
        foldedSidebarPx: 0,
        foldAllowed: false,
        dockOpen,
        dockFloor: { minPx: floorMinPx, minPercent: floorMinPercent },
        chatMinPx,
      }),
    [rowPx, sidebar, sidebarWidth, dockOpen, floorMinPx, floorMinPercent, chatMinPx]
  )

  // Release a transient fold left by the previous layout policy. This never
  // opens a sidebar the user collapsed, and navigation no longer borrows it.
  useEffect(() => {
    useUIStore.getState().releaseSidebarAutoCollapse()
  }, [])

  return budget
}
