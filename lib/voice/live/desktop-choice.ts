/**
 * The window the person chose for the desktop work of a call (ADR-0290 §7).
 * Kept in the app's main window for as long as the call goes on, whichever
 * window the call itself is held in.
 */

import { create } from "zustand"
import { localComputerUseToolSupport } from "@/lib/automation/client"
import type { DesktopWindow } from "@/lib/automation/desktop-window"
import { askForWindow } from "@/lib/automation/window-choice"
import { isLiveVoiceFocusActive } from "@/lib/runtime/audio-focus"
import { isTauri } from "@/lib/tauri"

interface DesktopChoice {
  window: DesktopWindow | null
  /** Open the list to choose from. Nobody chooses for a call that is over. */
  ask(): void
  choose(window: DesktopWindow | null): void
  /** The call is over. */
  reset(): void
}

let call = new AbortController()

export const useDesktopChoice = create<DesktopChoice>((set, get) => ({
  window: null,
  ask: () => {
    if (!isLiveVoiceFocusActive()) return
    void askForWindow({ kind: "call", window: get().window }, call.signal).then((window) => {
      if (window !== undefined) set({ window })
    })
  },
  choose: (window) => set({ window }),
  reset: () => {
    call.abort()
    call = new AbortController()
    set({ window: null })
  },
}))

/** Whether anything can click and type on the desktop of this computer from here. */
export async function desktopTasksPossible(): Promise<boolean> {
  if (!isTauri()) return false
  const supports = await localComputerUseToolSupport().catch(() => undefined)
  return supports?.("perform_action") === true
}
