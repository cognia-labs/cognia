/**
 * The welcome's notice queue (ADR-0270, amendment A1).
 *
 * Sources live in different trees — the shells mount the built-in ones, the
 * welcome mounts the ones modules contribute — and every pane's welcome reads
 * the same answer, so the queue is one small store rather than a context.
 * Sources write through `useReportWelcomeNotice` (`hooks/chat`), never here
 * directly.
 *
 * Reports are kept per mounted instance, not per source id: two split panes
 * each mount the welcome's module sources, and one pane closing must not take
 * back the notice the other pane's copy still reports. Both copies report the
 * same notice under the same source id, so the pick is unaffected.
 */

import { create } from "zustand"

import type {
  WelcomeNotice,
  WelcomeNoticeEntry,
  WelcomeNoticeSourceKey,
} from "@/lib/chat/welcome-notice"

interface WelcomeNoticeState {
  /** The current report of each mounted source instance that has one. */
  entries: Readonly<Record<string, WelcomeNoticeEntry>>
  /**
   * Put a source instance's notice in the queue, or take it out with `null`.
   * `instance` tells apart two mounts of the same source.
   */
  report: (source: WelcomeNoticeSourceKey, instance: string, notice: WelcomeNotice | null) => void
}

const entryKey = (sourceId: string, instance: string) => `${sourceId}\u0000${instance}`

export const useWelcomeNoticeStore = create<WelcomeNoticeState>((set) => ({
  entries: {},
  report: (source, instance, notice) =>
    set((state) => {
      const key = entryKey(source.id, instance)
      const current = state.entries[key]
      if (notice === null) {
        if (!current) return state
        const next = { ...state.entries }
        delete next[key]
        return { entries: next }
      }
      if (current && current.notice === notice && current.priority === source.priority) {
        return state
      }
      return {
        entries: {
          ...state.entries,
          [key]: { id: source.id, priority: source.priority, notice },
        },
      }
    }),
}))
