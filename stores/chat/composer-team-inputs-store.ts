/**
 * The team files a composer's next message brings (ADR-0262): what the
 * `+` menu's team file picker and Files' "Use in chat" stage, shown as chips
 * over the composer and sent as the turn's `teamFileInputs`.
 *
 * Per conversation, keyed by its id. An absent id means the focused
 * conversation, as in the chat store's composer slices; with none focused
 * (the new-chat composer) the files stage under `""`. A send that goes out
 * clears its conversation's list; one that is refused keeps it, so nothing
 * picked is lost.
 *
 * Transient: a property of this visit, like the reply target. A reload
 * forgets what was staged and the files are picked again; the turns already
 * sent keep theirs on the user row.
 */

import { create } from "zustand"

import { TEAM_FILE_INPUTS_MAX } from "@/lib/chat/team-file-inputs"
import type { TeamFileRunInput } from "@/types/team-files"

import { useChatStore } from "./chat-store"

export interface ComposerTeamInputsState {
  /** Per conversation (`""` for the new-chat composer), in pick order. */
  inputs: Record<string, readonly TeamFileRunInput[]>
  /**
   * Stage files. Picking a file already staged (same workspace and path)
   * takes the newer pick's version in place. Returns how many did not fit
   * under {@link TEAM_FILE_INPUTS_MAX}.
   */
  add: (sessionId: string | null | undefined, picked: readonly TeamFileRunInput[]) => number
  remove: (sessionId: string | null | undefined, workspaceId: string, path: string) => void
  clear: (sessionId: string | null | undefined) => void
}

const keyOf = (sessionId: string | null | undefined, active?: string | null) =>
  sessionId ?? (active === undefined ? useChatStore.getState().activeSessionId : active) ?? ""
const sameFile = (a: TeamFileRunInput, b: TeamFileRunInput) =>
  a.workspaceId === b.workspaceId && a.path === b.path

export const useComposerTeamInputsStore = create<ComposerTeamInputsState>()((set, get) => ({
  inputs: {},
  add: (sessionId, picked) => {
    const key = keyOf(sessionId)
    const next = [...(get().inputs[key] ?? [])]
    let skipped = 0
    for (const input of picked) {
      const at = next.findIndex((staged) => sameFile(staged, input))
      if (at >= 0) next[at] = input
      else if (next.length < TEAM_FILE_INPUTS_MAX) next.push(input)
      else skipped += 1
    }
    set((state) => ({ inputs: { ...state.inputs, [key]: next } }))
    return skipped
  },
  remove: (sessionId, workspaceId, path) =>
    set((state) => {
      const key = keyOf(sessionId)
      const current = state.inputs[key]
      if (!current) return state
      const next = current.filter(
        (input) => input.workspaceId !== workspaceId || input.path !== path
      )
      const inputs = { ...state.inputs }
      if (next.length === 0) delete inputs[key]
      else inputs[key] = next
      return { inputs }
    }),
  clear: (sessionId) =>
    set((state) => {
      const key = keyOf(sessionId)
      if (!(key in state.inputs)) return state
      const inputs = { ...state.inputs }
      delete inputs[key]
      return { inputs }
    }),
}))

const NONE: readonly TeamFileRunInput[] = []

/** The files staged for `sessionId`'s next message, an empty list when none. */
export function composerTeamInputsOf(
  sessionId: string | null | undefined
): readonly TeamFileRunInput[] {
  return useComposerTeamInputsStore.getState().inputs[keyOf(sessionId)] ?? NONE
}

export function useComposerTeamInputs(
  sessionId: string | null | undefined
): readonly TeamFileRunInput[] {
  const active = useChatStore((state) => (sessionId == null ? state.activeSessionId : null))
  const key = keyOf(sessionId, active)
  return useComposerTeamInputsStore((state) => state.inputs[key] ?? NONE)
}
