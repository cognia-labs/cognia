"use client"

/** The named change lists of one repository, and what can be done with them. */

import { useMemo } from "react"
import { nanoid } from "nanoid"
import {
  addList,
  moveToList,
  NO_CHANGE_LISTS,
  patchList,
  removeList,
  type GitChangeList,
} from "@/lib/git/change-lists"
import { useGitStore } from "@/stores/git/git-store"

export interface UseChangeListsResult {
  lists: readonly GitChangeList[]
  /** The list the commit box commits; `null` commits what is staged. */
  target: string | null
  setTarget: (listId: string | null) => void
  /** Make a list and put `paths` in it. Nothing happens for a taken name. */
  create: (name: string, paths?: readonly string[]) => void
  rename: (listId: string, name: string) => void
  toggle: (listId: string) => void
  move: (paths: readonly string[], listId: string | null) => void
  remove: (listId: string) => void
}

export function useChangeLists(rootDir: string): UseChangeListsResult {
  const state = useGitStore((s) => s.changeLists[rootDir]) ?? NO_CHANGE_LISTS
  const update = useGitStore((s) => s.updateChangeLists)
  return useMemo(
    () => ({
      lists: state.lists,
      target: state.target,
      setTarget: (target) =>
        update(rootDir, (now) => (now.target === target ? now : { ...now, target })),
      create: (name, paths = []) =>
        update(rootDir, (now) => addList(now, { id: nanoid(8), name }, paths)),
      rename: (listId, name) => update(rootDir, (now) => patchList(now, listId, { name })),
      toggle: (listId) =>
        update(rootDir, (now) =>
          patchList(now, listId, {
            collapsed: !now.lists.find((list) => list.id === listId)?.collapsed,
          })
        ),
      move: (paths, listId) => update(rootDir, (now) => moveToList(now, paths, listId)),
      remove: (listId) => update(rootDir, (now) => removeList(now, listId)),
    }),
    [rootDir, state, update]
  )
}
