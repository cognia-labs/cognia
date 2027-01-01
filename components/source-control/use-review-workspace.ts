"use client"

/**
 * State and actions behind the unified review sheet.
 *
 * Extracted from the 488-line sheet so the multi-repository rules are testable
 * without rendering, and so the sheet is layout again rather than layout plus a
 * publish pipeline.
 *
 * Four things it does that the inline version could not:
 *
 *  - **Per-repository everything.** Branch, pull request and refs are keyed by
 *    root. The sheet used to collect scope across every selected root and then
 *    run `lookup` / `push` / `create` against `rootDir` alone, so a two-root
 *    review produced one pull request on the primary repository.
 *  - **Lazy hunks.** Listing costs one RPC per root; a file's diff is fetched
 *    when it is opened. Files that already carry a stored comment are loaded up
 *    front regardless — a stored comment on an unopened file would otherwise be
 *    missing from the bundle, silently dropping review someone had written.
 *  - **A load is one result.** Files, hunks, comments and the refs they were
 *    read at change together. A file that could not be read shows no earlier
 *    hunks, and publishing waits until it has been read again: its stored
 *    comments would be anchored to the wrong commit, or silently missing.
 *  - **A delivery, not a boolean.** Publishing returns per-repository legs, so
 *    a failure in one root neither hides the others' success nor forces a retry
 *    that re-posts to them.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { gitStatus } from "@/lib/git/commands"
import { createReviewComment } from "@/lib/review/contracts"
import {
  publishReviewFeedback,
  retryableLegs,
  uncertainLegs,
  type ReviewDeliveryTarget,
} from "@/lib/review/delivery"
import { mapBounded } from "@/lib/utils/map-bounded"
import {
  listReviewScopeFiles,
  loadReviewScopeFile,
  refsForRoot,
  refsForSelection,
  requestForSelection,
  selectionFromScope,
  type ReviewScopeFileRef,
  type ReviewScopeRequest,
  type ReviewScopedHunk,
  type UnavailableReviewRoot,
} from "@/lib/review/scope"
import { useDiffReviewStore } from "@/stores/git/diff-review-store"
import type {
  PullRequestProvider,
  PullRequestRef,
  ReviewDelivery,
  ReviewFeedbackBundle,
  ReviewRepositoryRefs,
  ReviewScope,
  ReviewScopeSelection,
} from "@/types/review"

export type AuthState = "authenticated" | "unauthenticated" | "unavailable"

/** Commented files read at once while a scope loads. */
const LOAD_CONCURRENCY = 4

/**
 * Why the review on screen must not be published: the scope or refs changed
 * since it was read (`stale`), the last load did not finish (`loadFailed`), or
 * files that carry comments have not been read (`unreadFiles`).
 */
export type PublishBlock = "stale" | "loadFailed" | "unreadFiles"

type TurnSelection = Extract<ReviewScopeSelection, { scope: "lastTurn" }>

/** The step that failed last, so Retry repeats that one and not another. */
type ReviewStep =
  | { kind: "load" }
  | { kind: "file"; ref: ReviewScopeFileRef }
  | { kind: "unreadFiles" }
  | { kind: "lookup" }
  | { kind: "push"; repositoryRoot: string }
  | { kind: "create"; repositoryRoot: string; input: PullRequestDraft }
  | { kind: "publish"; retry: boolean }

export interface PullRequestDraft {
  title: string
  body: string
  draft: boolean
}

interface LoadedReviewFile {
  hunks: ReviewScopedHunk[]
  /** Stored comments placed on a hunk, by {@link reviewHunkKey}. */
  stored: Record<string, string>
  /** Stored comments whose hunk is gone or no longer unique. */
  stale: number
}

function causeMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export interface ReviewRootState {
  repositoryRoot: string
  branch: string | null
  pullRequest: PullRequestRef | null
  refs: ReviewRepositoryRefs
}

export function reviewFileKey(
  file: Pick<ReviewScopeFileRef, "repositoryRoot" | "path" | "staged">
): string {
  return `${file.repositoryRoot}\n${file.path}\n${Boolean(file.staged)}`
}

export function reviewHunkKey(file: ReviewScopeFileRef, hunk: ReviewScopedHunk): string {
  return `${reviewFileKey(file)}\n${hunk.hunkHash}\n${hunk.index}`
}

/**
 * A hunk whose content hash appears once in its file.
 *
 * A comment is anchored by content, so a hash that appears twice cannot be
 * placed — `remapReviewComment` marks that case stale rather than guessing, and
 * the composer refuses to author one in the first place.
 */
export function isUniqueHunk(hunks: readonly ReviewScopedHunk[], hunk: ReviewScopedHunk): boolean {
  return hunks.filter((candidate) => candidate.hunkHash === hunk.hunkHash).length === 1
}

export interface UseReviewWorkspaceOptions {
  rootDir: string
  repositoryRoots: string[]
  provider: PullRequestProvider
  open: boolean
}

export function useReviewWorkspace(options: UseReviewWorkspaceOptions) {
  const { provider, repositoryRoots, rootDir, open } = options

  const [scope, setScope] = useState<ReviewScope>("uncommitted")
  // A turn is reviewed in the roots it wrote in, which need not be the
  // project's own (a linked worktree, a second repository).
  const [turn, setTurn] = useState<TurnSelection | null>(null)
  const turnRequest = useMemo(
    () => (scope === "lastTurn" && turn ? requestForSelection(rootDir, turn) : null),
    [scope, turn, rootDir]
  )
  // Callers build the list while rendering, so its identity says nothing.
  const projectRootsKey = JSON.stringify(repositoryRoots.length > 0 ? repositoryRoots : [rootDir])
  const availableRoots = useMemo(
    () => turnRequest?.repositoryRoots ?? (JSON.parse(projectRootsKey) as string[]),
    [turnRequest, projectRootsKey]
  )
  const [deselectedRoots, setDeselectedRoots] = useState<ReadonlySet<string>>(new Set())
  const selectedRoots = useMemo(
    () => new Set(availableRoots.filter((root) => !deselectedRoots.has(root))),
    [availableRoots, deselectedRoots]
  )
  const [roots, setRoots] = useState<Record<string, ReviewRootState>>({})
  const [files, setFiles] = useState<ReviewScopeFileRef[]>([])
  const [hunksByFile, setHunksByFile] = useState<Record<string, ReviewScopedHunk[]>>({})
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set())
  const [comments, setComments] = useState<Record<string, string>>({})
  const [staleByFile, setStaleByFile] = useState<Record<string, number>>({})
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({})
  // Files the last load owed their stored comments to and could not read.
  const [unreadKeys, setUnreadKeys] = useState<ReadonlySet<string>>(new Set())
  const [unavailableRoots, setUnavailableRoots] = useState<UnavailableReviewRoot[]>([])
  const [summary, setSummary] = useState("")
  const [authByRoot, setAuthByRoot] = useState<Record<string, AuthState>>({})
  const authForRoot = useCallback(
    (repositoryRoot: string): AuthState => authByRoot[repositoryRoot] ?? "unavailable",
    [authByRoot]
  )
  const selectedAuth = [...selectedRoots].map(authForRoot)
  const auth: AuthState = selectedAuth.includes("authenticated")
    ? "authenticated"
    : selectedAuth.includes("unauthenticated")
      ? "unauthenticated"
      : "unavailable"
  // A count, not a flag: an earlier step finishing must not end a later one's.
  const [running, setRunning] = useState(0)
  const busy = running > 0
  const [failure, setFailure] = useState<{ step: ReviewStep; message: string } | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [delivery, setDelivery] = useState<ReviewDelivery | null>(null)
  const [loadedSnapshot, setLoadedSnapshot] = useState<ReviewScopeRequest | null>(null)
  const loadEpochRef = useRef(0)
  const editRevisionRef = useRef(0)
  const publishedSnapshotRef = useRef<{
    bundle: ReviewFeedbackBundle
    revision: number
  } | null>(null)
  const setStoredComment = useDiffReviewStore((state) => state.setComment)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void Promise.all(
      [...selectedRoots].map(
        async (root) =>
          [
            root,
            await provider.getAuthenticationState(root).catch(() => "unavailable" as const),
          ] as const
      )
    ).then((entries) => {
      if (!cancelled) setAuthByRoot(Object.fromEntries(entries))
    })
    return () => {
      cancelled = true
    }
  }, [open, provider, selectedRoots])

  const rootState = useCallback(
    (repositoryRoot: string): ReviewRootState =>
      roots[repositoryRoot] ?? {
        repositoryRoot,
        branch: null,
        pullRequest: null,
        refs: {},
      },
    [roots]
  )

  const patchRoot = useCallback((repositoryRoot: string, patch: Partial<ReviewRootState>) => {
    setRoots((current) => {
      const existing = current[repositoryRoot] ?? {
        repositoryRoot,
        branch: null,
        pullRequest: null,
        refs: {},
      }
      return { ...current, [repositoryRoot]: { ...existing, ...patch } }
    })
  }, [])

  const setRootRefs = useCallback((repositoryRoot: string, refs: Partial<ReviewRepositoryRefs>) => {
    setRoots((current) => {
      const existing = current[repositoryRoot] ?? {
        repositoryRoot,
        branch: null,
        pullRequest: null,
        refs: {},
      }
      return {
        ...current,
        [repositoryRoot]: { ...existing, refs: { ...existing.refs, ...refs } },
      }
    })
  }, [])

  /** Take a picker choice. A turn is shown whole: every root it wrote in is selected. */
  const selectScope = useCallback(
    (selection: ReviewScopeSelection) => {
      setScope(selection.scope)
      if (selection.scope !== "lastTurn") {
        setRootRefs(rootDir, refsForSelection(selection))
        return
      }
      setTurn(selection)
      const { repositoryRoots: turnRoots } = requestForSelection(rootDir, selection)
      setDeselectedRoots(
        (current) => new Set([...current].filter((root) => !turnRoots.includes(root)))
      )
    },
    [rootDir, setRootRefs]
  )

  /** What the picker shows: a turn is known by its own run, not by one root's. */
  const selection = useMemo(
    (): ReviewScopeSelection =>
      scope === "lastTurn" && turn ? turn : selectionFromScope(scope, rootState(rootDir).refs),
    [scope, turn, rootState, rootDir]
  )

  const toggleRoot = useCallback((repositoryRoot: string, on: boolean) => {
    setDeselectedRoots((current) => {
      const next = new Set(current)
      if (on) next.delete(repositoryRoot)
      else next.add(repositoryRoot)
      return next
    })
  }, [])

  const toggleFile = useCallback((key: string, on: boolean) => {
    editRevisionRef.current += 1
    setSelectedFiles((current) => {
      const next = new Set(current)
      if (on) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])

  const updateSummary = useCallback((next: string) => {
    editRevisionRef.current += 1
    setSummary(next)
  }, [])

  const scopeRequest = useMemo((): ReviewScopeRequest => {
    const selected = [...selectedRoots]
    return {
      scope,
      repositoryRoots: selected,
      refsByRoot: Object.fromEntries(
        selected.map((repositoryRoot) => [
          repositoryRoot,
          turnRequest
            ? refsForRoot(turnRequest, repositoryRoot)
            : { ...rootState(repositoryRoot).refs },
        ])
      ),
    }
  }, [scope, selectedRoots, rootState, turnRequest])

  const run = useCallback(async (step: ReviewStep, operation: () => Promise<void>) => {
    setRunning((current) => current + 1)
    setFailure(null)
    try {
      await operation()
    } catch (cause) {
      setFailure({ step, message: causeMessage(cause) })
    } finally {
      setRunning((current) => current - 1)
    }
  }, [])

  /**
   * Read one file's hunks and re-attach any comment stored against them.
   *
   * Counts the stored comments that could not be placed: their hunk is gone, or
   * its content now appears more than once. Those are reported, not silently
   * dropped.
   */
  const loadFileInternal = useCallback(
    async (request: ReviewScopeRequest, ref: ReviewScopeFileRef): Promise<LoadedReviewFile> => {
      const loaded = await loadReviewScopeFile(request, ref)
      const stored: Record<string, string> = {}
      let stale = 0
      const decisions = useDiffReviewStore
        .getState()
        .getFileDecisions(ref.repositoryRoot, ref.reviewKey)
      for (const decision of decisions) {
        if (!decision.comment?.trim()) continue
        const matches = loaded.hunks.filter((hunk) => hunk.hunkHash === decision.hash)
        if (matches.length !== 1) {
          stale += 1
          continue
        }
        stored[reviewHunkKey(ref, matches[0])] = decision.comment
      }
      return { hunks: loaded.hunks, stored, stale }
    },
    []
  )

  const snapshotStale = useMemo(() => {
    if (!loadedSnapshot) return false
    if (loadedSnapshot.scope !== scopeRequest.scope) return true
    if (loadedSnapshot.repositoryRoots.length !== scopeRequest.repositoryRoots.length) return true
    const loadedRoots = [...loadedSnapshot.repositoryRoots].sort()
    const liveRoots = [...scopeRequest.repositoryRoots].sort()
    for (let i = 0; i < loadedRoots.length; i++) {
      if (loadedRoots[i] !== liveRoots[i]) return true
      const root = loadedRoots[i]
      const a = loadedSnapshot.refsByRoot?.[root] ?? {}
      const b = scopeRequest.refsByRoot?.[root] ?? {}
      if (
        (a.baseRef ?? "") !== (b.baseRef ?? "") ||
        (a.targetRef ?? "") !== (b.targetRef ?? "") ||
        (a.commitSha ?? "") !== (b.commitSha ?? "") ||
        (a.lastTurnRunId ?? "") !== (b.lastTurnRunId ?? "")
      ) {
        return true
      }
    }
    return false
  }, [loadedSnapshot, scopeRequest])

  /** Selected files whose stored comments the review would go out without. */
  const unreadFiles = useMemo(
    () =>
      files.filter((ref) => {
        const key = reviewFileKey(ref)
        return unreadKeys.has(key) && selectedFiles.has(key)
      }),
    [files, unreadKeys, selectedFiles]
  )

  const publishBlock: PublishBlock | null = loadFailed
    ? "loadFailed"
    : snapshotStale
      ? "stale"
      : unreadFiles.length > 0
        ? "unreadFiles"
        : null

  /**
   * Read `refs` at `request` and show what came back. Files that failed are
   * recorded with their reason; the first reason is thrown once the rest is in.
   */
  const readFiles = useCallback(
    async (request: ReviewScopeRequest, refs: readonly ReviewScopeFileRef[], epoch: number) => {
      const results = await mapBounded(refs, LOAD_CONCURRENCY, async (ref) => {
        const key = reviewFileKey(ref)
        // A newer load makes the rest of this one pointless.
        if (loadEpochRef.current !== epoch) return { key, skipped: true as const }
        try {
          return { key, file: await loadFileInternal(request, ref) }
        } catch (cause) {
          return { key, error: causeMessage(cause) }
        }
      })
      return loadEpochRef.current === epoch ? results : null
    },
    [loadFileInternal]
  )

  const openFiles = useCallback(
    async (refs: readonly ReviewScopeFileRef[]) => {
      if (!loadedSnapshot) return
      const results = await readFiles(loadedSnapshot, refs, loadEpochRef.current)
      if (!results) return
      const read = results.flatMap((entry) =>
        entry.file ? [[entry.key, entry.file] as const] : []
      )
      const failed = results.flatMap((entry) =>
        entry.error !== undefined ? [[entry.key, entry.error] as const] : []
      )
      editRevisionRef.current += 1
      setHunksByFile((current) => ({
        ...current,
        ...Object.fromEntries(read.map(([key, file]) => [key, file.hunks])),
      }))
      setComments((current) => Object.assign({}, ...read.map(([, file]) => file.stored), current))
      setStaleByFile((current) => ({
        ...current,
        ...Object.fromEntries(read.map(([key, file]) => [key, file.stale])),
      }))
      setFileErrors((current) => {
        const next = { ...current, ...Object.fromEntries(failed) }
        for (const [key] of read) delete next[key]
        return next
      })
      setUnreadKeys((current) => {
        const next = new Set(current)
        for (const [key] of read) next.delete(key)
        return next
      })
      if (failed[0]) throw new Error(failed[0][1])
    },
    [loadedSnapshot, readFiles]
  )

  const loadFile = useCallback(
    (ref: ReviewScopeFileRef) => run({ kind: "file", ref }, () => openFiles([ref])),
    [run, openFiles]
  )

  /** Read again only the files the last load could not. */
  const loadUnreadFiles = useCallback(
    () => run({ kind: "unreadFiles" }, () => openFiles(unreadFiles)),
    [run, openFiles, unreadFiles]
  )

  const loadScope = useCallback(
    () =>
      run({ kind: "load" }, async () => {
        const epoch = ++loadEpochRef.current
        const request: ReviewScopeRequest = {
          scope: scopeRequest.scope,
          repositoryRoots: [...scopeRequest.repositoryRoots],
          refsByRoot: Object.fromEntries(
            Object.entries(scopeRequest.refsByRoot ?? {}).map(([root, refs]) => [root, { ...refs }])
          ),
        }
        let listing: Awaited<ReturnType<typeof listReviewScopeFiles>>
        try {
          listing = await listReviewScopeFiles(request)
        } catch (cause) {
          // What is on screen is what the person just asked to replace.
          if (loadEpochRef.current === epoch) setLoadFailed(true)
          throw cause
        }
        if (loadEpochRef.current !== epoch) return
        const refs = listing.files

        // A file the user already commented on MUST be loaded now: its comments
        // reach the bundle only through the hunks, so leaving it collapsed would
        // quietly drop review that was already written.
        const store = useDiffReviewStore.getState()
        const withStoredComments = refs.filter((ref) =>
          store
            .getFileDecisions(ref.repositoryRoot, ref.reviewKey)
            .some((decision) => Boolean(decision.comment?.trim()))
        )
        const results = await readFiles(request, withStoredComments, epoch)
        if (!results) return

        const nextHunks: Record<string, ReviewScopedHunk[]> = {}
        const nextComments: Record<string, string> = {}
        const nextStale: Record<string, number> = {}
        const nextErrors: Record<string, string> = {}
        for (const entry of results) {
          if (entry.file) {
            nextHunks[entry.key] = entry.file.hunks
            nextStale[entry.key] = entry.file.stale
            Object.assign(nextComments, entry.file.stored)
          } else if (entry.error !== undefined) nextErrors[entry.key] = entry.error
        }
        // Refs that already carried their hunks (Task Workspace patch sets) cost
        // nothing to keep, so keep them all rather than re-reading on expand.
        for (const ref of refs) {
          const key = reviewFileKey(ref)
          if (ref.hunks && !(key in nextErrors)) nextHunks[key] ??= ref.hunks
        }

        // Everything the review is made of changes here, together.
        editRevisionRef.current += 1
        publishedSnapshotRef.current = null
        setLoadFailed(false)
        setLoadedSnapshot(request)
        setFiles(refs)
        setUnavailableRoots(listing.unavailable)
        setSelectedFiles(new Set(refs.map(reviewFileKey)))
        setDelivery(null)
        setHunksByFile(nextHunks)
        setComments(nextComments)
        setStaleByFile(nextStale)
        setFileErrors(nextErrors)
        setUnreadKeys(new Set(Object.keys(nextErrors)))
      }),
    [run, scopeRequest, readFiles]
  )

  const setComment = useCallback(
    (ref: ReviewScopeFileRef, hunk: ReviewScopedHunk, value: string) => {
      editRevisionRef.current += 1
      setComments((current) => ({ ...current, [reviewHunkKey(ref, hunk)]: value }))
      setStoredComment(ref.repositoryRoot, ref.reviewKey, hunk.index, hunk.hunkHash, value)
    },
    [setStoredComment]
  )

  const buildBundle = useCallback(async (): Promise<ReviewFeedbackBundle> => {
    const effectiveScope = loadedSnapshot?.scope ?? scope
    const effectiveRoots = loadedSnapshot?.repositoryRoots ?? [...selectedRoots]
    const now = Date.now()
    const authored = await Promise.all(
      files.flatMap((ref) => {
        const key = reviewFileKey(ref)
        if (!selectedFiles.has(key)) return []
        const hunks = hunksByFile[key] ?? []
        return hunks.flatMap((hunk) => {
          const body = comments[reviewHunkKey(ref, hunk)]?.trim()
          if (!body || !isUniqueHunk(hunks, hunk)) return []
          // Bind commitSha from the loaded snapshot, never from un-reloaded UI edits.
          const commitSha = loadedSnapshot?.refsByRoot?.[ref.repositoryRoot]?.commitSha
          return [
            createReviewComment({
              anchor: {
                repositoryRoot: ref.repositoryRoot,
                path: ref.path,
                hunkHash: hunk.hunkHash,
                side: hunk.side,
                line: hunk.line,
                ...(effectiveScope === "commit" && commitSha ? { commitSha } : {}),
              },
              body,
              createdAt: now,
            }),
          ]
        })
      })
    )
    return {
      id: `review-feedback:${crypto.randomUUID()}`,
      sessionId: "source-control",
      scope: effectiveScope,
      repositoryRoots: effectiveRoots,
      comments: authored,
      summary,
      state: "draft",
      createdAt: now,
      updatedAt: now,
    }
  }, [loadedSnapshot, files, selectedFiles, hunksByFile, comments, scope, selectedRoots, summary])

  const lookupAll = useCallback(
    () =>
      run({ kind: "lookup" }, async () => {
        for (const repositoryRoot of selectedRoots) {
          if ((await provider.getAuthenticationState(repositoryRoot)) !== "authenticated") continue
          // Each repository has its own checked-out branch; the primary root's
          // branch is not a fact about any of the others.
          const status = await gitStatus(repositoryRoot)
          const branch = status.branch
          const pullRequest = branch ? await provider.findForBranch(repositoryRoot, branch) : null
          patchRoot(repositoryRoot, { branch, pullRequest })
        }
      }),
    [run, selectedRoots, provider, patchRoot]
  )

  const pushRoot = useCallback(
    (repositoryRoot: string) =>
      run({ kind: "push", repositoryRoot }, async () => {
        const branch = rootState(repositoryRoot).branch ?? (await gitStatus(repositoryRoot)).branch
        if (!branch) throw new Error(`The current branch is unavailable for ${repositoryRoot}`)
        await provider.push(repositoryRoot, branch)
        patchRoot(repositoryRoot, { branch })
      }),
    [run, provider, rootState, patchRoot]
  )

  const createFor = useCallback(
    (repositoryRoot: string, input: PullRequestDraft) =>
      run({ kind: "create", repositoryRoot, input }, async () => {
        const state = rootState(repositoryRoot)
        const branch = state.branch ?? (await gitStatus(repositoryRoot)).branch
        if (!branch) throw new Error(`The current branch is unavailable for ${repositoryRoot}`)
        await provider.push(repositoryRoot, branch)
        const pullRequest = await provider.create({
          repositoryRoot,
          headRef: branch,
          baseRef: state.refs.baseRef ?? "main",
          title: input.title,
          body: input.body,
          draft: input.draft,
        })
        patchRoot(repositoryRoot, { branch, pullRequest })
      }),
    [run, provider, rootState, patchRoot]
  )

  const targets = useCallback((): ReviewDeliveryTarget[] => {
    return [...selectedRoots].flatMap((repositoryRoot) => {
      const pullRequest = rootState(repositoryRoot).pullRequest
      return pullRequest ? [{ repositoryRoot, pullRequest }] : []
    })
  }, [selectedRoots, rootState])

  const publish = useCallback(
    async (options: { retry?: boolean } = {}) => {
      // The sheet says why next to the button it disables for the same reason.
      if (publishBlock) return
      await run({ kind: "publish", retry: Boolean(options.retry) }, async () => {
        const canReusePrevious =
          Boolean(options.retry) &&
          delivery !== null &&
          publishedSnapshotRef.current !== null &&
          publishedSnapshotRef.current.bundle.id === delivery.bundleId &&
          publishedSnapshotRef.current.revision === editRevisionRef.current
        const revision = editRevisionRef.current
        const bundle = canReusePrevious ? publishedSnapshotRef.current!.bundle : await buildBundle()
        const result = await publishReviewFeedback({
          provider,
          bundle,
          targets: targets(),
          ...(canReusePrevious && delivery ? { previous: delivery } : {}),
        })
        publishedSnapshotRef.current = { bundle, revision }
        setDelivery(result)
      })
    },
    [run, publishBlock, buildBundle, provider, targets, delivery]
  )

  /** Repeat the step that failed, with what is on screen now. */
  const retryFailedStep = useCallback(async () => {
    const step = failure?.step
    switch (step?.kind) {
      case "load":
        return loadScope()
      case "file":
        return loadFile(step.ref)
      case "unreadFiles":
        return loadUnreadFiles()
      case "lookup":
        return lookupAll()
      case "push":
        return pushRoot(step.repositoryRoot)
      case "create":
        return createFor(step.repositoryRoot, step.input)
      case "publish":
        return publish({ retry: step.retry })
    }
  }, [failure, loadScope, loadFile, loadUnreadFiles, lookupAll, pushRoot, createFor, publish])

  return {
    scope,
    selection,
    selectScope,
    availableRoots,
    selectedRoots,
    toggleRoot,
    rootState,
    setRootRefs,
    loadedSnapshot,
    files,
    hunksByFile,
    fileErrors,
    unreadFiles,
    loadFile,
    loadUnreadFiles,
    loadScope,
    selectedFiles,
    toggleFile,
    comments,
    setComment,
    staleCommentCount: Object.values(staleByFile).reduce((sum, count) => sum + count, 0),
    unavailableRoots,
    summary,
    setSummary: updateSummary,
    publishBlock,
    auth,
    authForRoot,
    busy,
    error: failure?.message ?? null,
    retryFailedStep,
    delivery,
    failedLegs: delivery ? retryableLegs(delivery) : [],
    uncertain: delivery ? uncertainLegs(delivery) : [],
    lookupAll,
    pushRoot,
    createFor,
    publish,
  }
}

export type ReviewWorkspace = ReturnType<typeof useReviewWorkspace>
