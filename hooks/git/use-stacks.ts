"use client"

/**
 * The stacks in the open repository, and the things a person does to one.
 *
 * There is no stack table to read: the parent pointers in git config are the
 * record, and `discoverStacks` walks them. That means this hook re-reads git
 * rather than a cache, and a stack created in a terminal — or on another
 * machine, after a pull — shows up here without anything having to sync.
 *
 * Validation is a second read, per stack, because a stack that LOOKS fine and
 * is not is the failure this whole subsystem exists to prevent. It is what
 * decides whether the panel offers "restack" or tells the user to close a
 * worktree first.
 *
 * The previous tips are a third read, one `for-each-ref` per branch. It buys
 * an undo that survives a reload: a restack pins every branch's old tip under
 * `refs/cognia/stack-history/` before moving it, and an undo that is only
 * offered in the toast of the restack that caused it is not an undo — the
 * moment someone needs it most is after they have closed the panel and looked
 * at the damage.
 *
 * A read that fails is said to have failed. An empty list means no stacks, a
 * layer without earlier tips means none were kept; neither may also mean that
 * Git could not be asked. What was last read stays on screen meanwhile.
 *
 * Every write is a person's button, so it goes through `personStackGit`.
 */

import { useCallback, useEffect, useState } from "react"

import { useGitCan } from "@/hooks/git/use-git-can"
import { gitStackHistory, gitStackPending, gitStackValidate } from "@/lib/git/commands"
import { readStackGraph, type StackGraph } from "@/lib/stack/discover"
import type { Stack } from "@/lib/stack/model"
import { personStackGit, STACK_ACTION_COMMANDS, type StackAction } from "@/lib/stack/person-git"
import {
  restackStack,
  type RestackAnnouncement,
  type RestackStackResult,
} from "@/lib/stack/restack"
import { validateStack, type StackVerdict } from "@/lib/stack/validate"
import { gitErrorDetail } from "@/lib/utils/git-error"
import type {
  GitPendingRestack,
  GitRestackOutcome,
  GitStackLayerState,
} from "@cognia/plugin-contract/types/git/index"

/** A tip a restack pinned before moving the branch off it. */
export interface StackHistoryEntry {
  /** Full ref under `refs/cognia/stack-history/`, newest first. */
  ref: string
  oid: string
}

export interface StackRow {
  stack: Stack
  /** `null` when the layers could not be read, which {@link readError} explains. */
  verdict: StackVerdict | null
  readError: string | null
  /** Per-branch truth, so a row can point at the layer that is wrong. */
  states: GitStackLayerState[]
  /** Previous tips per branch, newest first. Empty when nothing moved it. */
  history: Record<string, StackHistoryEntry[]>
  /** Why {@link history} is incomplete. */
  historyError: string | null
}

/** How a restack is run: locally, or pushed with a note on each pull request. */
export interface RestackOptions {
  /** Push the moved branches here. Omit for a local-only restack. */
  remote?: string
  /** Told what moved, after the push. */
  announce?: (updates: readonly RestackAnnouncement[]) => Promise<void>
}

export interface UseStacksDeps {
  discover(repositoryRoot: string): Promise<StackGraph>
  validate(repositoryRoot: string, branches: string[]): Promise<GitStackLayerState[]>
  /** The restack that waits for its conflict to be resolved, if there is one. */
  pending(repositoryRoot: string): Promise<GitPendingRestack | null>
  restack(stack: Stack, options: RestackOptions): Promise<RestackStackResult>
  /** Go on with {@link pending}. */
  resume(repositoryRoot: string, pending: GitPendingRestack): Promise<GitRestackOutcome>
  /** Throw {@link pending} away. No branch has moved by then. */
  abandon(repositoryRoot: string): Promise<void>
  setParent(repositoryRoot: string, branch: string, parent: string | null): Promise<void>
  /** Previously pinned tips for a branch, newest first, as `[ref, oid]`. */
  history(repositoryRoot: string, branch: string): Promise<Array<[string, string]>>
  /** Put a branch back on a pinned tip. */
  revert(repositoryRoot: string, branch: string, historyRef: string): Promise<string>
}

const DEFAULT_DEPS: UseStacksDeps = {
  discover: (repositoryRoot) => readStackGraph({ repositoryRoot }),
  validate: gitStackValidate,
  pending: gitStackPending,
  restack: (stack, options) =>
    restackStack(
      {
        stack,
        ...(options.remote ? { remote: options.remote } : {}),
        ...(options.announce ? { announce: options.announce } : {}),
      },
      personStackGit
    ),
  resume: (repositoryRoot, pending) =>
    personStackGit.restack(repositoryRoot, pending.onto, pending.branches),
  abandon: personStackGit.cancel,
  setParent: personStackGit.setParent,
  history: gitStackHistory,
  revert: personStackGit.revert,
}

export interface UseStacksResult {
  rows: StackRow[]
  /** Branches recorded as each other's parent, which belong to no stack. */
  loops: string[][]
  pending: GitPendingRestack | null
  /** Why the last read failed. What is shown is then from the read before. */
  error: string | null
  loading: boolean
  /** Id of the stack, or name of the branch, being acted on, or null. */
  busy: string | null
  /** Whether this client may do all that `action` takes. */
  can: (action: StackAction) => boolean
  refresh: () => void
  restack: (stack: Stack, options?: RestackOptions) => Promise<RestackStackResult | null>
  resume: () => Promise<GitRestackOutcome | null>
  abandon: () => Promise<void>
  /** Record or clear a branch's parent — this is how a stack gets built. */
  setParent: (branch: string, parent: string | null) => Promise<void>
  /**
   * Put a branch back on a tip a restack pinned.
   *
   * Local only, deliberately. The remote still holds the restacked commits, so
   * an undo that also force-pushed would be a second rewrite on top of the
   * first — publish is where the user says that out loud.
   */
  undo: (branch: string, historyRef: string) => Promise<void>
}

/** What `busy` says while the waiting restack is continued or given up. */
export const PENDING_RESTACK = "pending-restack"

interface StacksRead {
  root: string
  rows: StackRow[]
  loops: string[][]
  pending: GitPendingRestack | null
  error: string | null
}

const NOTHING_READ: Omit<StacksRead, "root" | "error"> = { rows: [], loops: [], pending: null }

async function readRow(stack: Stack, deps: UseStacksDeps): Promise<StackRow> {
  const root = stack.repositoryRoot
  const branches = [...stack.layers]
    .sort((left, right) => left.order - right.order)
    .map((layer) => layer.branch)
  const [states, pinned] = await Promise.all([
    deps.validate(root, branches).then(
      (value) => ({ value, error: null }),
      (error: unknown) => ({ value: null, error: gitErrorDetail(error) })
    ),
    Promise.allSettled(branches.map((branch) => deps.history(root, branch))),
  ])
  const unread = pinned.find((entry) => entry.status === "rejected")
  return {
    stack,
    states: states.value ?? [],
    verdict: states.value ? validateStack({ stack, states: states.value }) : null,
    readError: states.error,
    history: Object.fromEntries(
      branches.map((branch, index) => {
        const entry = pinned[index]!
        const tips = entry.status === "fulfilled" ? entry.value : []
        return [branch, tips.map(([ref, oid]) => ({ ref, oid }))]
      })
    ),
    historyError: unread ? gitErrorDetail(unread.reason) : null,
  }
}

export function useStacks(
  repositoryRoot: string | null | undefined,
  deps?: Partial<UseStacksDeps>
): UseStacksResult {
  const root = repositoryRoot?.trim() ?? ""
  const canRun = useGitCan()
  const [nonce, setNonce] = useState(0)
  const [read, setRead] = useState<StacksRead | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  useEffect(() => {
    if (!root) return
    let cancelled = false
    const resolved: UseStacksDeps = { ...DEFAULT_DEPS, ...deps }
    void (async () => {
      try {
        const [graph, pending] = await Promise.all([
          resolved.discover(root),
          resolved.pending(root),
        ])
        const rows = await Promise.all(graph.stacks.map((stack) => readRow(stack, resolved)))
        if (!cancelled) setRead({ root, rows, loops: graph.loops, pending, error: null })
      } catch (error) {
        if (cancelled) return
        setRead((last) => ({
          ...(last?.root === root ? last : NOTHING_READ),
          root,
          error: gitErrorDetail(error),
        }))
      }
    })()
    return () => {
      cancelled = true
    }
    // `deps` is a test seam and stable in production; an inline object would
    // re-read git on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce, root])

  const current = read?.root === root ? read : null
  const refresh = useCallback(() => setNonce((value) => value + 1), [])

  /** Run one write, then read again: also one that failed may have moved something. */
  const act = useCallback(
    async <T>(subject: string, write: (deps: UseStacksDeps) => Promise<T>): Promise<T> => {
      setBusy(subject)
      try {
        return await write({ ...DEFAULT_DEPS, ...deps })
      } finally {
        setBusy(null)
        refresh()
      }
    },
    [deps, refresh]
  )

  const restack = useCallback(
    async (stack: Stack, options: RestackOptions = {}) =>
      root ? act(stack.id, (git) => git.restack(stack, options)) : null,
    [root, act]
  )
  const pending = current?.pending ?? null
  const resume = useCallback(
    async () => (root && pending ? act(PENDING_RESTACK, (git) => git.resume(root, pending)) : null),
    [root, pending, act]
  )
  const abandon = useCallback(async () => {
    if (root) await act(PENDING_RESTACK, (git) => git.abandon(root))
  }, [root, act])
  const setParent = useCallback(
    async (branch: string, parent: string | null) => {
      if (root) await act(branch, (git) => git.setParent(root, branch, parent))
    },
    [root, act]
  )
  const undo = useCallback(
    async (branch: string, historyRef: string) => {
      if (root) await act(branch, (git) => git.revert(root, branch, historyRef))
    },
    [root, act]
  )
  const can = useCallback(
    (action: StackAction) => STACK_ACTION_COMMANDS[action].every((command) => canRun(command)),
    [canRun]
  )

  return {
    rows: current?.rows ?? NOTHING_READ.rows,
    loops: current?.loops ?? NOTHING_READ.loops,
    pending,
    error: current?.error ?? null,
    loading: Boolean(root) && !current,
    busy,
    can,
    refresh,
    restack,
    resume,
    abandon,
    setParent,
    undo,
  }
}
