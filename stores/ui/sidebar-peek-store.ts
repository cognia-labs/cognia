"use client"

/**
 * The collapsed conversation list's second handle.
 *
 * The list floats back when the pointer rests on the edge it folded into
 * (`hooks/shell/use-sidebar-peek.ts`). The navigation rail's conversations
 * button stands for the same list, so resting on it does the same; the two
 * live in different parts of the shell, and this is where the list hands the
 * rail its hover handlers. `null` while the list is open or cannot float.
 */

import { create } from "zustand"

import type { SidebarPeekHandlers } from "@/hooks/shell/use-sidebar-peek"

interface SidebarPeekState {
  handle: SidebarPeekHandlers | null
  setHandle: (handle: SidebarPeekHandlers | null) => void
}

export const useSidebarPeekStore = create<SidebarPeekState>()((set) => ({
  handle: null,
  setHandle: (handle) => set({ handle }),
}))
