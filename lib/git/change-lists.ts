/**
 * Named lists of changed files: what belongs to one piece of work, kept apart
 * from the rest of the working tree and committed on its own.
 *
 * Git knows nothing of them. They live on this device, per repository, and only
 * say which files a commit takes. A file is in one list at most, and leaves it
 * when a commit took it: see {@link pruneCommitted}. Pure.
 */

import type { GitFileChange } from "@cognia/plugin-contract/types/git/index"
import { changePaths } from "./change-paths"

export interface GitChangeList {
  id: string
  name: string
  paths: string[]
  collapsed?: boolean
}

export interface GitChangeLists {
  /** The commit the repository was on when the files were last compared. */
  head: string | null
  lists: GitChangeList[]
  /** The list the commit box is set to; `null` commits what is staged. */
  target: string | null
}

export const CHANGE_LIST_BOUNDS = {
  /** Lists in one repository. */
  listMax: 20,
  nameMax: 80,
  /** Files in one list. Past this it is not a selection anybody made by hand. */
  pathMax: 2_000,
  /** Repositories whose lists are kept. */
  repositoryMax: 50,
} as const

export const NO_CHANGE_LISTS: GitChangeLists = { head: null, lists: [], target: null }

export interface ListedChanges {
  list: GitChangeList
  changes: GitFileChange[]
}

/** The unstaged changes by list, and the ones in none. */
export function groupChangesByList(
  changes: readonly GitFileChange[],
  lists: readonly GitChangeList[]
): { listed: ListedChanges[]; rest: GitFileChange[] } {
  const owner = new Map<string, number>()
  lists.forEach((list, index) => list.paths.forEach((path) => owner.set(path, index)))
  const listed = lists.map((list): ListedChanges => ({ list, changes: [] }))
  const rest: GitFileChange[] = []
  for (const change of changes) {
    // A file that was moved since still belongs where its old name was put.
    const at = changePaths(change)
      .reverse()
      .map((path) => owner.get(path))
      .find((index) => index !== undefined)
    if (at === undefined) rest.push(change)
    else listed[at].changes.push(change)
  }
  return { listed, rest }
}

/** A name that says something and is not taken, or `null`. */
export function usableListName(
  lists: readonly GitChangeList[],
  name: string,
  except?: string
): string | null {
  const trimmed = name.trim().slice(0, CHANGE_LIST_BOUNDS.nameMax)
  if (!trimmed) return null
  return lists.some((list) => list.id !== except && list.name === trimmed) ? null : trimmed
}

export function addList(
  state: GitChangeLists,
  list: { id: string; name: string },
  paths: readonly string[] = []
): GitChangeLists {
  const name = usableListName(state.lists, list.name)
  if (!name || state.lists.length >= CHANGE_LIST_BOUNDS.listMax) return state
  const next = { ...state, lists: [...state.lists, { id: list.id, name, paths: [] }] }
  return moveToList(next, paths, list.id)
}

/** Put files into a list, out of whatever list they are in. `null`: in none. */
export function moveToList(
  state: GitChangeLists,
  paths: readonly string[],
  listId: string | null
): GitChangeLists {
  if (paths.length === 0) return state
  const moving = new Set(paths)
  return {
    ...state,
    lists: state.lists.map((list) => {
      const kept = list.paths.filter((path) => !moving.has(path))
      if (list.id === listId) {
        return { ...list, paths: [...kept, ...moving].slice(-CHANGE_LIST_BOUNDS.pathMax) }
      }
      return kept.length === list.paths.length ? list : { ...list, paths: kept }
    }),
  }
}

export function patchList(
  state: GitChangeLists,
  listId: string,
  patch: { name?: string; collapsed?: boolean }
): GitChangeLists {
  const name =
    patch.name === undefined ? undefined : usableListName(state.lists, patch.name, listId)
  if (name === null) return state
  return {
    ...state,
    lists: state.lists.map((list) =>
      list.id === listId
        ? {
            ...list,
            ...(name === undefined ? {} : { name }),
            ...(patch.collapsed === undefined ? {} : { collapsed: patch.collapsed }),
          }
        : list
    ),
  }
}

/** The list goes; its files are changes like any other again. */
export function removeList(state: GitChangeLists, listId: string): GitChangeLists {
  return {
    ...state,
    lists: state.lists.filter((list) => list.id !== listId),
    target: state.target === listId ? null : state.target,
  }
}

/**
 * Let go of the files a commit took: the repository moved to another commit
 * and they are no longer changed. Without that move a file that stopped being
 * changed was stashed or discarded, and may well come back.
 */
export function pruneCommitted(
  state: GitChangeLists,
  head: string | null,
  changes: readonly GitFileChange[]
): GitChangeLists {
  if (state.head === head) return state
  const changed = new Set(changes.flatMap(changePaths))
  return {
    ...state,
    head,
    lists: state.lists.map((list) => {
      const paths = list.paths.filter((path) => changed.has(path))
      return paths.length === list.paths.length ? list : { ...list, paths }
    }),
  }
}

/** The key a list's own commit message is kept under, beside the repository's. */
export function commitDraftKey(rootDir: string, listId: string | null): string {
  return listId === null ? rootDir : `${rootDir}\u0000list\u0000${listId}`
}
