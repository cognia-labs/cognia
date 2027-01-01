"use client"

/**
 * Source Control store. Holds the active repo binding and all backend-derived
 * panel state. Persistence is deliberately narrow (`partialize`): only the UI
 * shape survives reloads — every backend-derived field is transient and
 * re-fetched fresh, so the panel never shows stale repo state. Mirrors the
 * persist/partialize/DEFAULTS/BOUNDS conventions of `stores/terminal` and
 * `stores/ui`.
 */

import { useMemo } from "react"
import { create } from "zustand"
import { persist } from "zustand/middleware"
import { persistCoalescedLocalStorage } from "@/stores/persist-storage"
import type {
  GitBranch,
  GitWorktree,
  GitCommit,
  GitConflict,
  GitDiff,
  GitFileChange,
  GitHeadExpectation,
  GitRepoSnapshot,
  GitRepoState,
  GitStashEntry,
  GitStatus,
  GitStatusGroup,
} from "@cognia/plugin-contract/types/git/index"
import {
  CHANGE_LIST_BOUNDS,
  NO_CHANGE_LISTS,
  pruneCommitted,
  type GitChangeLists,
} from "@/lib/git/change-lists"
import { conflictId, type ConflictChoice } from "@/lib/git/conflict-merge"
import { fileDiffKey, isWorkingDiffKey } from "@cognia/plugin-contract/types/git/index"

/** In-flight operation keys (drive spinners + disable buttons). */
export type GitOp =
  | "status"
  | "init"
  | "commit"
  | "push"
  | "pull"
  | "fetch"
  | "sync"
  | "stage"
  | "unstage"
  | "checkout"
  | "stash"
  | "discard"
  | "restore"
  | "resolve"
  | "branch"
  | "remote"
  | "tag"
  | "reset"
  | "sequence"
  | "ignore"
  | "submodule"
  | "lfs"

/** One operation that has started and not finished, on the repository it runs in. */
export interface RunningGitOp {
  id: string
  op: GitOp
  rootDir: string
}

/** The commit an amend replaces, as it was when amending was chosen. */
export interface AmendTarget extends GitHeadExpectation {
  rootDir: string
}

export type TimelineScope = "repo" | "file"

export const GIT_DEFAULTS = {
  commitBoxRows: 3,
} as const

export const GIT_BOUNDS = {
  /** Max cached file diffs before LRU eviction. */
  diffCacheMax: 50,
  /** Max persisted per-repo commit drafts retained in localStorage. */
  commitDraftMax: 50,
} as const

const TRANSIENT_REPO_RESET = {
  repoState: null,
  status: null,
  loadingStatus: false,
  loadError: null,
  selectedPath: null,
  selectedCommit: null,
  diffCache: {} as Record<string, GitDiff>,
  diffCacheOrder: [] as string[],
  branches: [] as GitBranch[],
  stashes: [] as GitStashEntry[],
  conflicts: [] as GitConflict[],
  worktrees: [] as GitWorktree[],
  stackParents: [] as Array<[string, string]>,
  timelineRepo: [] as GitCommit[],
  timelineFile: [] as GitCommit[],
  amendTarget: null,
  lastError: null,
}

/** Shared LRU upsert over a Record + insertion-order array. */
export function upsertLruRecord<T>(
  map: Record<string, T>,
  order: string[],
  key: string,
  value: T,
  cap: number
): { map: Record<string, T>; order: string[] } {
  const nextOrder = order.filter((k) => k !== key)
  nextOrder.push(key)
  const nextMap = { ...map, [key]: value }
  while (nextOrder.length > cap) {
    const evicted = nextOrder.shift()
    if (evicted) delete nextMap[evicted]
  }
  return { map: nextMap, order: nextOrder }
}

const DEFAULT_EXPANDED: Record<GitStatusGroup, boolean> = {
  merge: true,
  staged: true,
  changes: true,
}

/** The busy flags of one repository: what is running in another is not its business. */
function opsFor(rootDir: string | null, running: readonly RunningGitOp[]): Record<GitOp, boolean> {
  const ops: Record<GitOp, boolean> = {
    status: false,
    init: false,
    commit: false,
    push: false,
    pull: false,
    fetch: false,
    sync: false,
    stage: false,
    unstage: false,
    checkout: false,
    stash: false,
    discard: false,
    restore: false,
    resolve: false,
    branch: false,
    remote: false,
    tag: false,
    reset: false,
    sequence: false,
    ignore: false,
    submodule: false,
    lfs: false,
  }
  for (const entry of running) if (entry.rootDir === rootDir) ops[entry.op] = true
  return ops
}

let opSequence = 0

function sameConflicts(a: readonly GitConflict[], b: readonly GitConflict[]): boolean {
  return (
    a.length === b.length &&
    a.every((one, index) => {
      const other = b[index]
      return one.path === other.path && conflictId(one) === conflictId(other)
    })
  )
}

/** The record with one draft set or, for `null`, taken out. */
function withDraft<T>(drafts: Record<string, T>, key: string, draft: T | null): Record<string, T> {
  if (draft !== null) return { ...drafts, [key]: draft }
  if (!(key in drafts)) return drafts
  const next = { ...drafts }
  delete next[key]
  return next
}

/** The record with `key` set as the newest entry, and the oldest beyond `max` gone. */
function withRecent<T>(
  record: Record<string, T>,
  key: string,
  value: T | null,
  max: number
): Record<string, T> {
  const next = { ...record }
  delete next[key]
  if (value !== null) next[key] = value
  for (const stale of Object.keys(next).slice(0, -max)) delete next[stale]
  return next
}

/**
 * Whether two worktree lists describe the same thing, for the identity guard
 * in `setWorktrees`. Compares only the fields the UI reads; `head` moves on
 * every commit inside a worktree and would defeat the guard without changing
 * anything a caller renders.
 */
function sameWorktrees(a: readonly GitWorktree[], b: readonly GitWorktree[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  return a.every((left, index) => {
    const right = b[index]
    return (
      right !== undefined &&
      left.path === right.path &&
      left.branch === right.branch &&
      left.locked === right.locked &&
      left.lockReason === right.lockReason &&
      left.prunable === right.prunable &&
      left.isMain === right.isMain
    )
  })
}

function sameChange(a: GitFileChange, b: GitFileChange): boolean {
  return (
    a.path === b.path &&
    a.origPath === b.origPath &&
    a.status === b.status &&
    a.staged === b.staged &&
    a.group === b.group &&
    a.stamp === b.stamp &&
    a.submodule?.commitChanged === b.submodule?.commitChanged &&
    a.submodule?.modified === b.submodule?.modified &&
    a.submodule?.untracked === b.submodule?.untracked
  )
}

function sameChanges(a: readonly GitFileChange[], b: readonly GitFileChange[]): boolean {
  return a.length === b.length && a.every((change, index) => sameChange(change, b[index]))
}

/**
 * Whether two reads of the working tree say the same. A row without a stamp
 * cannot promise that its file is untouched, so it always counts as news.
 */
function sameStatus(a: GitStatus, b: GitStatus): boolean {
  return (
    a.branch === b.branch &&
    a.headOid === b.headOid &&
    a.upstream === b.upstream &&
    a.upstreamOid === b.upstreamOid &&
    a.publishRemote === b.publishRemote &&
    a.ahead === b.ahead &&
    a.behind === b.behind &&
    a.isRebasing === b.isRebasing &&
    a.isMerging === b.isMerging &&
    b.merge.length === 0 &&
    sameChanges(a.staged, b.staged) &&
    sameChanges(a.changes, b.changes) &&
    a.merge.length === 0 &&
    [...b.staged, ...b.changes].every((change) => change.stamp !== undefined)
  )
}

/** The cached diffs a row still vouches for: same row, same stamp, before and after. */
function vouchedDiffKeys(before: GitStatus | null, after: GitStatus | null): Set<string> {
  const keys = new Set<string>()
  if (!before || !after) return keys
  for (const group of ["staged", "changes"] as const) {
    const previous = new Map(before[group].map((change) => [change.path, change]))
    for (const change of after[group]) {
      const old = previous.get(change.path)
      if (old && change.stamp !== undefined && sameChange(old, change)) {
        keys.add(fileDiffKey(change.path, group === "staged"))
      }
    }
  }
  return keys
}

/**
 * The diff cache minus the working-tree and staged entries whose file may have
 * changed, or `null` when there is none to drop (so the caller can keep the
 * cache's identity).
 */
function withoutOutdatedDiffs(
  cache: Record<string, GitDiff>,
  order: string[],
  vouched: ReadonlySet<string>
): { diffCache: Record<string, GitDiff>; diffCacheOrder: string[] } | null {
  const kept = order.filter((key) => !isWorkingDiffKey(key) || vouched.has(key))
  if (kept.length === order.length) return null
  const diffCache: Record<string, GitDiff> = {}
  for (const key of kept) {
    const diff = cache[key]
    if (diff) diffCache[key] = diff
  }
  return { diffCache, diffCacheOrder: kept }
}

/** Unsaved text typed into a working-tree diff, and the disk text it started from. */
export interface DiffEditDraft {
  content: string
  base: string
}

/** A resolution somebody is working on. */
export interface ConflictDraft {
  /** `conflictId` it was made for. The path can conflict again with other content. */
  conflict: string
  /** What was picked, by conflict index. */
  choices: Record<number, ConflictChoice>
  /** The whole file, once it is being written by hand. */
  text: string | null
  /** Text written for an earlier conflict at this path. Never applied, only kept to copy. */
  earlier: string | null
}

/** Store key for {@link GitState.diffEdits} and {@link GitState.conflictDrafts}. */
export function diffEditKey(rootDir: string, path: string): string {
  return `${rootDir}\u0000${path}`
}

export interface GitState {
  // --- repo binding ---
  rootDir: string | null
  /**
   * The folder `rootDir` was found from. A project or a link may name a folder
   * inside a repository, or one that leads there; what is offered by folder
   * compares with this.
   */
  rootFolder: string | null
  repoState: GitRepoState | null

  // --- status ---
  status: GitStatus | null
  loadingStatus: boolean
  loadError: string | null

  // --- selection ---
  selectedPath: string | null
  selectedStaged: boolean
  selectedCommit: string | null

  // --- diff cache (transient, LRU) ---
  diffCache: Record<string, GitDiff>
  diffCacheOrder: string[]

  // --- expanded groups (persisted) ---
  expandedGroups: Record<GitStatusGroup, boolean>

  // --- unsaved edits made in a diff's modified side ---
  /**
   * Keyed by `diffEditKey(rootDir, path)`. `base` is the disk text the edit
   * started from: the viewer keeps showing it to Monaco while `content` is
   * unsaved, so a diff refresh never replaces the buffer, and a `base` that no
   * longer matches the disk is how it knows the file moved on underneath.
   * In memory only: survives switching files and leaving the review, not a
   * reload.
   */
  diffEdits: Record<string, DiffEditDraft>

  // --- conflicts being resolved ---
  /**
   * Keyed by `diffEditKey(rootDir, path)`. In memory only, like `diffEdits`:
   * looking at another file must not lose half a resolution.
   */
  conflictDrafts: Record<string, ConflictDraft>

  // --- commit box ---
  commitDraft: Record<string, string> // commitDraftKey -> message (persisted)
  /** Named lists of changed files, by repository (persisted, on this device). */
  changeLists: Record<string, GitChangeLists>
  /**
   * The commit an amend replaces, or `null` when committing normally. Cleared
   * as soon as the repository is on another branch or commit: amending is a
   * choice about one commit, and the message kept in the box is not.
   */
  amendTarget: AmendTarget | null

  // --- branch / stash / conflicts ---
  branches: GitBranch[]
  stashes: GitStashEntry[]
  conflicts: GitConflict[]

  // --- worktrees / stacks ---
  /**
   * Every linked worktree of the bound repository, main checkout included.
   *
   * Backend-derived and deliberately NOT persisted: another process can prune
   * a worktree while the app is closed, so a restored list would be a claim
   * about the disk that nothing checked. The fs watcher keeps it fresh (it
   * learned to see `.git/worktrees/` for exactly this).
   */
  worktrees: GitWorktree[]
  /**
   * `[child, parent]` pairs from `branch.<name>.cognia-parent` (ADR-0151).
   * Git config is the record, so this is a cache of it, not a second truth.
   */
  stackParents: Array<[string, string]>

  // --- timeline ---
  timelineRepo: GitCommit[]
  timelineFile: GitCommit[]
  timelineScope: TimelineScope // persisted

  // --- ops / errors ---
  /** Every operation in flight, in any repository. */
  running: RunningGitOp[]
  /** What is running in `rootDir`. */
  ops: Record<GitOp, boolean>
  lastError: { op: GitOp; message: string } | null

  // actions
  setRootDir: (rootDir: string | null, folder?: string | null) => void
  /**
   * A repository the user pinned the panel to, holding it against the
   * conversation-follow rule.
   *
   * Deliberately NOT persisted. Pinning is a comparison act — "what does this
   * look like on main" — and a pin that survived a restart would silently keep
   * the panel off the conversation days later, which is the exact confusion
   * following exists to remove. See `lib/workspace/panel-follow.ts`.
   */
  pinnedRoot: string | null
  setPinnedRoot: (rootDir: string | null) => void
  setRepoState: (state: GitRepoState | null) => void
  /** Write one read of the repository, or clear it all with `null`. */
  applySnapshot: (snapshot: GitRepoSnapshot | null) => void
  setStatus: (status: GitStatus | null) => void
  setLoadingStatus: (loading: boolean) => void
  setLoadError: (message: string | null) => void
  selectFile: (path: string | null, staged: boolean) => void
  selectCommit: (sha: string | null) => void
  cacheDiff: (key: string, diff: GitDiff) => void
  getCachedDiff: (key: string) => GitDiff | undefined
  invalidateDiff: (key: string) => void
  /** Record unsaved diff edits for `key`, or clear them with `null`. */
  setDiffEdit: (key: string, draft: DiffEditDraft | null) => void
  setConflictDraft: (key: string, draft: ConflictDraft | null) => void
  toggleGroup: (group: GitStatusGroup) => void
  setCommitDraft: (key: string, message: string) => void
  /** Change the named lists of one repository, with the functions of `change-lists`. */
  updateChangeLists: (rootDir: string, update: (lists: GitChangeLists) => GitChangeLists) => void
  setAmend: (amend: boolean) => void
  setBranches: (branches: GitBranch[]) => void
  setStashes: (stashes: GitStashEntry[]) => void
  setConflicts: (conflicts: GitConflict[]) => void
  setWorktrees: (worktrees: GitWorktree[]) => void
  setStackParents: (pairs: Array<[string, string]>) => void
  setTimeline: (scope: TimelineScope, commits: GitCommit[]) => void
  setTimelineScope: (scope: TimelineScope) => void
  /**
   * Mark an operation as running in `rootDir` until the returned function is
   * called. Two of a kind may overlap; each only ends itself.
   */
  beginOp: (op: GitOp, rootDir: string, id?: string) => () => void
  setError: (op: GitOp, message: string) => void
  clearError: () => void
  reset: () => void
}

export const useGitStore = create<GitState>()(
  persist(
    (set, get) => ({
      rootDir: null,
      rootFolder: null,
      pinnedRoot: null,
      repoState: null,
      status: null,
      loadingStatus: false,
      loadError: null,
      selectedPath: null,
      selectedStaged: false,
      selectedCommit: null,
      diffCache: {},
      diffCacheOrder: [],
      diffEdits: {},
      conflictDrafts: {},
      expandedGroups: { ...DEFAULT_EXPANDED },
      commitDraft: {},
      changeLists: {},
      amendTarget: null,
      branches: [],
      stashes: [],
      conflicts: [],
      worktrees: [],
      stackParents: [],
      timelineRepo: [],
      timelineFile: [],
      timelineScope: "repo",
      running: [],
      ops: opsFor(null, []),
      lastError: null,

      setPinnedRoot: (pinnedRoot) => set({ pinnedRoot }),

      setRootDir: (rootDir, rootFolder = rootDir) => {
        if (rootDir === get().rootDir) {
          if (rootFolder !== get().rootFolder) set({ rootFolder })
          return
        }
        // Switching repos clears all transient backend-derived state.
        set((s) => ({
          ...TRANSIENT_REPO_RESET,
          rootDir,
          rootFolder,
          ops: opsFor(rootDir, s.running),
        }))
      },

      setRepoState: (repoState) => set({ repoState }),
      applySnapshot: (snapshot) => {
        const store = get()
        store.setRepoState(snapshot?.repoState ?? null)
        store.setStatus(snapshot?.status ?? null)
        store.setBranches(snapshot?.branches ?? [])
        store.setStashes(snapshot?.stashes ?? [])
        store.setConflicts(snapshot?.conflicts ?? [])
        store.setWorktrees(snapshot?.worktrees ?? [])
        store.setStackParents(snapshot?.stackParents ?? [])
      },
      // A status write means the working tree or index may have moved: the fs
      // watcher republishes on every relevant write (an agent's edit, an
      // editor save), a mutation refreshes on success, a paired client polls.
      // Working-tree and staged diffs are derived from exactly that state, so
      // those whose row moved leave with it; an open `DiffPane` then re-reads
      // its file instead of showing the diff from before the edit. Commit
      // diffs are immutable per sha and stay. A read that found nothing new
      // changes nothing, so a poll does not fetch the open diff again.
      setStatus: (status) =>
        set((s) => {
          if (status && s.status && sameStatus(s.status, status)) return s
          const amend = s.amendTarget
          const moved =
            amend !== null &&
            (status === null ||
              status.branch !== amend.branch ||
              (status.headOid ?? null) !== amend.head)
          const lists = s.rootDir ? s.changeLists[s.rootDir] : undefined
          const pruned =
            lists && status
              ? pruneCommitted(lists, status.headOid ?? null, [
                  ...status.merge,
                  ...status.staged,
                  ...status.changes,
                ])
              : lists
          return {
            status,
            ...(moved ? { amendTarget: null } : {}),
            ...(pruned && pruned !== lists
              ? { changeLists: { ...s.changeLists, [s.rootDir!]: pruned } }
              : {}),
            ...withoutOutdatedDiffs(
              s.diffCache,
              s.diffCacheOrder,
              vouchedDiffKeys(s.status, status)
            ),
          }
        }),
      setLoadingStatus: (loadingStatus) => set({ loadingStatus }),
      setLoadError: (loadError) => set({ loadError }),

      selectFile: (path, staged) =>
        set({ selectedPath: path, selectedStaged: staged, selectedCommit: null }),

      selectCommit: (sha) => set({ selectedCommit: sha, selectedPath: null }),

      cacheDiff: (key, diff) =>
        set((s) => {
          const { map: diffCache, order: diffCacheOrder } = upsertLruRecord(
            s.diffCache,
            s.diffCacheOrder,
            key,
            diff,
            GIT_BOUNDS.diffCacheMax
          )
          return { diffCache, diffCacheOrder }
        }),

      getCachedDiff: (key) => get().diffCache[key],

      invalidateDiff: (key) =>
        set((s) => {
          if (!(key in s.diffCache)) return s
          const cache = { ...s.diffCache }
          delete cache[key]
          return { diffCache: cache, diffCacheOrder: s.diffCacheOrder.filter((k) => k !== key) }
        }),

      toggleGroup: (group) =>
        set((s) => ({
          expandedGroups: { ...s.expandedGroups, [group]: !s.expandedGroups[group] },
        })),

      setDiffEdit: (key, draft) =>
        set((s) => {
          const diffEdits = withDraft(s.diffEdits, key, draft)
          return diffEdits === s.diffEdits ? s : { diffEdits }
        }),
      setConflictDraft: (key, draft) =>
        set((s) => {
          const conflictDrafts = withDraft(s.conflictDrafts, key, draft)
          return conflictDrafts === s.conflictDrafts ? s : { conflictDrafts }
        }),

      setCommitDraft: (key, message) =>
        set((s) => {
          if ((s.commitDraft[key] ?? "") === message) return s
          return {
            commitDraft: withRecent(
              s.commitDraft,
              key,
              message === "" ? null : message,
              GIT_BOUNDS.commitDraftMax
            ),
          }
        }),

      updateChangeLists: (rootDir, update) =>
        set((s) => {
          const before = s.changeLists[rootDir] ?? {
            ...NO_CHANGE_LISTS,
            head: (s.rootDir === rootDir ? s.status?.headOid : null) ?? null,
          }
          const after = update(before)
          if (after === before) return s
          return {
            changeLists: withRecent(
              s.changeLists,
              rootDir,
              after.lists.length === 0 ? null : after,
              CHANGE_LIST_BOUNDS.repositoryMax
            ),
          }
        }),

      setAmend: (amend) =>
        set((s) => {
          // Before the first commit there is nothing to amend.
          const head = s.status?.headOid
          if (!amend || !s.rootDir || !s.status || !head) return { amendTarget: null }
          return { amendTarget: { rootDir: s.rootDir, branch: s.status.branch, head } }
        }),
      setBranches: (branches) => set({ branches }),
      setStashes: (stashes) => set({ stashes }),
      // Identity-stable while they are the same conflicts: the resolver lines up
      // both whole files whenever it is handed another one.
      setConflicts: (conflicts) =>
        set((s) => (sameConflicts(s.conflicts, conflicts) ? s : { conflicts })),
      // Identity-stable when nothing moved. Worktrees change orders of
      // magnitude less often than status, and the fs watcher republishes on
      // every relevant write, so without this guard each tick would hand
      // consumers a fresh array and re-run every `useMemo` keyed on it.
      setWorktrees: (worktrees) =>
        set((s) => (sameWorktrees(s.worktrees, worktrees) ? s : { worktrees })),
      setStackParents: (stackParents) => set({ stackParents }),

      setTimeline: (scope, commits) =>
        set(scope === "repo" ? { timelineRepo: commits } : { timelineFile: commits }),

      setTimelineScope: (timelineScope) => set({ timelineScope }),

      beginOp: (op, rootDir, id = `git-op-${++opSequence}`) => {
        const change = (running: RunningGitOp[]) =>
          set((s) => ({ running, ops: opsFor(s.rootDir, running) }))
        const entry: RunningGitOp = { id, op, rootDir }
        change([...get().running, entry])
        return () => change(get().running.filter((other) => other !== entry))
      },

      setError: (op, message) => set({ lastError: { op, message } }),
      clearError: () => set({ lastError: null }),

      reset: () =>
        set({
          ...TRANSIENT_REPO_RESET,
          running: [],
          ops: opsFor(null, []),
        }),
    }),
    {
      name: "cognia-git-ui",
      version: 1,
      storage: persistCoalescedLocalStorage({ skipShallowEqual: true }),
      // Persist only durable UI shape; everything backend-derived is transient.
      partialize: (s) => ({
        expandedGroups: s.expandedGroups,
        commitDraft: s.commitDraft,
        changeLists: s.changeLists,
        timelineScope: s.timelineScope,
        selectedStaged: s.selectedStaged,
      }),
    }
  )
)

// ----------------------------------------------------------------- selectors

export const useGitRootDir = () => useGitStore((s) => s.rootDir)
export const useGitStatus = () => useGitStore((s) => s.status)
export const useGitConflicts = () => useGitStore((s) => s.conflicts)
export const useGitOp = (op: GitOp) => useGitStore((s) => s.ops[op])

/**
 * Branch + divergence shared by the panel header AND the StatusBar. Selects
 * primitives individually and memoizes the returned object so downstream
 * `useMemo`/`React.memo` consumers observe a stable reference.
 */
export function useGitBranchInfo(): {
  branch: string | null
  upstream: string | null
  ahead: number
  behind: number
} {
  const branch = useGitStore((s) => s.status?.branch ?? null)
  const upstream = useGitStore((s) => s.status?.upstream ?? null)
  const ahead = useGitStore((s) => s.status?.ahead ?? 0)
  const behind = useGitStore((s) => s.status?.behind ?? 0)
  return useMemo(() => ({ branch, upstream, ahead, behind }), [branch, upstream, ahead, behind])
}

/** True when any network/long op is running (for the StatusBar sync spinner). */
export function useGitBusy(): boolean {
  return useGitStore((s) => s.ops.sync || s.ops.push || s.ops.pull || s.ops.fetch)
}
