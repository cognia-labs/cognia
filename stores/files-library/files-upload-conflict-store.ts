/**
 * Serialized queue for same-name upload conflict prompts (F08): when regular
 * uploads or drag-and-drop collide with an existing team file, `useFilesActions`
 * pauses and asks the person whether to upload a new version, keep both, or skip.
 */

import { create } from "zustand"

import type { FilesUploadConflict, FilesUploadConflictResolution } from "@/lib/files-library/ops"

export interface UploadConflictDecision {
  action: FilesUploadConflictResolution
  applyToAll: boolean
}

export interface PendingUploadConflict {
  conflict: FilesUploadConflict
  remainingCount: number
  resolve: (decision: UploadConflictDecision) => void
}

interface FilesUploadConflictState {
  pending: PendingUploadConflict | null
  ask: (conflict: FilesUploadConflict, remainingCount: number) => Promise<UploadConflictDecision>
  decide: (action: FilesUploadConflictResolution, applyToAll: boolean) => void
  cancel: () => void
}

export const useFilesUploadConflictStore = create<FilesUploadConflictState>((set, get) => ({
  pending: null,
  ask: (conflict, remainingCount) =>
    new Promise<UploadConflictDecision>((resolve) => {
      const previous = get().pending
      if (previous) {
        previous.resolve({ action: "skip", applyToAll: false })
      }
      set({ pending: { conflict, remainingCount, resolve } })
    }),
  decide: (action, applyToAll) => {
    const current = get().pending
    if (!current) return
    set({ pending: null })
    current.resolve({ action, applyToAll })
  },
  cancel: () => {
    const current = get().pending
    if (!current) return
    set({ pending: null })
    current.resolve({ action: "skip", applyToAll: false })
  },
}))
