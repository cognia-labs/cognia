"use client"

/**
 * The repositories of a workspace next to each other: branch, sync state and
 * changes of each one.
 *
 * The one on screen is read by the Git store, which also watches its files. The
 * others have no watcher, so they are looked at again while the page is
 * visible, one after the other, and right after something was done to them.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { gitRepoState, gitStatus } from "@/lib/git/commands"
import { gitErrorDetail } from "@/lib/git/load"
import { parseGitTarget } from "@/lib/git/target"
import { repoFolderName } from "@/lib/git/repo-label"
import { useGitStore } from "@/stores/git/git-store"
import type { GitStatus } from "@cognia/plugin-contract/types/git/index"
import type { RepositoryOptionGroup } from "./use-repository-options"

export const OVERVIEW_POLL_MS = 10_000

export interface RepositoryRow {
  /** The repository, as the Git store holds it. */
  root: string
  label: string
  title?: string
  kind: RepositoryOptionGroup["kind"] | "unlisted"
  /** `null` until it was read. */
  status: GitStatus | null
  /** Why the last look at it failed. `status` is from before then. */
  error: string | null
  active: boolean
}

interface RepositoryRead {
  /** The repository around the folder; `null` when there is none. */
  root: string | null
  status: GitStatus | null
  error: string | null
}

export interface RepositoryOverview {
  rows: RepositoryRow[]
  select: (root: string) => void
  /** Look at a repository again that something was done to. */
  refresh: (root: string) => Promise<void>
}

export function useRepositoryOverview(
  groups: readonly RepositoryOptionGroup[],
  { enabled = true }: { enabled?: boolean } = {}
): RepositoryOverview {
  const activeRoot = useGitStore((s) => s.rootDir)
  const activeStatus = useGitStore((s) => s.status)
  const activeError = useGitStore((s) => s.loadError)
  // By the folder it is offered as, which may lie inside the repository.
  const [reads, setReads] = useState<Record<string, RepositoryRead>>({})
  const found = useRef(new Map<string, string>())

  const look = useCallback(async (folder: string): Promise<void> => {
    let root = found.current.get(folder) ?? null
    try {
      if (!root) {
        const state = await gitRepoState(folder)
        root = state.isRepo ? (state.rootDir ?? folder) : null
        if (root) found.current.set(folder, root)
      }
      const at = root
      const status = at && at !== useGitStore.getState().rootDir ? await gitStatus(at) : null
      setReads((now) => ({
        ...now,
        [folder]: { root: at, status: status ?? now[folder]?.status ?? null, error: null },
      }))
    } catch (error) {
      setReads((now) => ({
        ...now,
        [folder]: {
          root: root ?? now[folder]?.root ?? folder,
          status: now[folder]?.status ?? null,
          error: gitErrorDetail(error),
        },
      }))
    }
  }, [])

  const folders = useMemo(
    () => [...new Set(groups.flatMap((group) => group.options.map((option) => option.root)))],
    [groups]
  )
  const watched = enabled && folders.length > 1
  const folderKey = folders.join("\u0000")

  useEffect(() => {
    if (!watched) return
    let stopped = false
    let running = false
    const pass = async () => {
      if (running || document.visibilityState !== "visible") return
      running = true
      try {
        for (const folder of folderKey.split("\u0000")) {
          if (stopped) return
          await look(folder)
        }
      } finally {
        running = false
      }
    }
    void pass()
    const id = window.setInterval(() => void pass(), OVERVIEW_POLL_MS)
    return () => {
      stopped = true
      window.clearInterval(id)
    }
  }, [folderKey, look, watched])

  const rows = useMemo(() => {
    const out: RepositoryRow[] = []
    const active = { status: activeStatus, error: activeError, active: true }
    for (const group of groups) {
      for (const option of group.options) {
        const read = reads[option.root]
        const root = read ? read.root : option.active ? activeRoot : undefined
        // Not read yet, or not a repository.
        if (!root) continue
        // Two folders of one repository are one repository.
        if (out.some((row) => row.root === root)) continue
        out.push({
          root,
          label: option.label,
          title: option.title,
          kind: group.kind,
          ...(root === activeRoot
            ? active
            : { status: read?.status ?? null, error: read?.error ?? null, active: false }),
        })
      }
    }
    if (activeRoot && !out.some((row) => row.active)) {
      const target = parseGitTarget(activeRoot)
      out.unshift({
        root: activeRoot,
        label: repoFolderName(activeRoot),
        title: target.kind === "local" ? activeRoot : undefined,
        kind: "unlisted",
        ...active,
      })
    }
    return out
  }, [activeError, activeRoot, activeStatus, groups, reads])

  const select = useCallback(
    (root: string) => {
      const store = useGitStore.getState()
      if (store.rootDir === root) return
      // The one being left is read from here on, starting from what is known.
      const left = store.rootDir
      const leftStatus = store.status
      if (left && leftStatus) {
        setReads((now) => {
          const next = { ...now }
          for (const [folder, read] of Object.entries(now)) {
            if (read.root === left) next[folder] = { ...read, status: leftStatus, error: null }
          }
          return next
        })
      }
      // By the folder it is offered as, which is what the switcher lists.
      const folder = folders.find((folder) => reads[folder]?.root === root)
      store.setRootDir(root, folder ?? root)
      // What the row showed stays on screen until the repository was read.
      const known = rows.find((row) => row.root === root)?.status
      if (known) store.setStatus(known)
    },
    [folders, reads, rows]
  )

  const refresh = useCallback(
    async (root: string) => {
      const folder = folders.find(
        (candidate) => candidate === root || found.current.get(candidate) === root
      )
      if (folder) await look(folder)
    },
    [folders, look]
  )

  return { rows, select, refresh }
}
