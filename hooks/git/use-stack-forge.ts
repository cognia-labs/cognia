"use client"

/**
 * The half of a stack that lives on GitHub: opening the pull requests, landing
 * them, and telling their reviewers when a restack moved the commits.
 *
 * Kept apart from {@link useStacks} because the two have different costs. The
 * local half is a handful of `git config` reads and runs every time the panel
 * opens; this half shells out for a credential and then makes one API call per
 * branch. So nothing here happens until the user asks for it, and a repository
 * nobody publishes from never pays for any of it.
 *
 * The forge is resolved again for each publish and merge. Remotes and accounts
 * change while the panel is open, and a remembered answer would write to the
 * repository a remote used to name, or keep saying "no credential" after one
 * was connected.
 *
 * # What is pushed is what was checked
 *
 * `publishStack` pushes the layers once nothing can refuse any more, and only
 * then opens pull requests. The layers are read right before, and the push is
 * bound to the tips that were read, so a branch that moved since the list was
 * drawn stops the publish instead of going out unchecked.
 *
 * # The note is best effort
 *
 * A restack rewrites every layer above the one that moved, which means every
 * reviewer's comments are now attached to commits that no longer exist.
 * {@link restackNoteBody} says so on each pull request. It is never the reason
 * a restack fails: the branches have already moved by the time it runs, and a
 * failed comment must not present itself as a failed restack.
 *
 * # A person's write
 *
 * Publish and land are a person's buttons, so the outbound policy never holds
 * them (ADR-0239); each records a human receipt for the repository
 * before it writes (`recordHumanGithubWrite`). The Git half goes through
 * `personStackGit` for the same reason.
 */

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { useCallback, useRef, useState } from "react"

import { gitStackValidate } from "@/lib/git/commands"
import { openStackForge, type StackForge } from "@/lib/stack/forge-session"
import type { ForgePullRequest } from "@/lib/stack/forge/types"
import type { Stack } from "@/lib/stack/model"
import { mergeStack, type MergeStackResult } from "@/lib/stack/merge"
import { lookUpPullRequests } from "@/lib/stack/discover"
import { personStackGit } from "@/lib/stack/person-git"
import { publishStack, type PublishStackResult } from "@/lib/stack/publish"
import { restackNoteBody, restackStack, type RestackAnnouncement } from "@/lib/stack/restack"
import { validateStack, type StackVerdict } from "@/lib/stack/validate"
import { recordHumanGithubWrite } from "@/lib/policy/action-review/human-github-write"
import { repositoryOnHost } from "@/lib/policy/action-review/outbound-targets"
import type { GitStackLayerState } from "@cognia/plugin-contract/types/git/index"

/** A forge that is anything other than usable. */
export type StackForgeUnavailable = Exclude<StackForge, { status: "ready" }>

export type StackForgeOutcome =
  | { kind: "unavailable"; forge: StackForgeUnavailable }
  /** A layer moved since the list was read. Nothing was written. */
  | { kind: "notReady"; verdict: StackVerdict }
  | { kind: "published"; result: PublishStackResult }
  | { kind: "merged"; result: MergeStackResult }

export interface UseStackForgeDeps {
  open(repositoryRoot: string): Promise<StackForge>
  validate(repositoryRoot: string, branches: string[]): Promise<GitStackLayerState[]>
  git: Pick<typeof personStackGit, "push" | "restack" | "setParent" | "fetch">
  publish: typeof publishStack
  merge: typeof mergeStack
  lookUp: typeof lookUpPullRequests
  record: typeof recordHumanGithubWrite
}

const DEFAULT_DEPS: UseStackForgeDeps = {
  open: (repositoryRoot) =>
    openStackForge(repositoryRoot, undefined, { localAuthorization: LOCAL_PERSON_RUN }),
  validate: gitStackValidate,
  git: personStackGit,
  publish: publishStack,
  merge: mergeStack,
  lookUp: lookUpPullRequests,
  record: recordHumanGithubWrite,
}

export interface UseStackForgeResult {
  /** Null until the first publish or merge asks for one. */
  forge: StackForge | null
  /** Id of the stack currently being published or merged. */
  busy: string | null
  /** Pull request per branch, for every layer anything has looked up. */
  pullRequests: Record<string, ForgePullRequest>
  publish: (stack: Stack) => Promise<StackForgeOutcome>
  merge: (stack: Stack) => Promise<StackForgeOutcome>
  /**
   * Leave the restack note on each moved layer's pull request.
   *
   * A no-op when the forge has not been resolved yet, on purpose: a local-only
   * restack must not start authenticating against GitHub behind the user's
   * back. Once anything in this session has published, the notes follow.
   */
  announce: (updates: readonly RestackAnnouncement[]) => Promise<void>
}

/** Stable empty map, so a repository with nothing attached does not re-render. */
const EMPTY_PULL_REQUESTS: Record<string, ForgePullRequest> = {}

function branchesOf(stack: Stack): string[] {
  return [...stack.layers]
    .sort((left, right) => left.order - right.order)
    .map((layer) => layer.branch)
}

export function useStackForge(
  repositoryRoot: string | null | undefined,
  deps?: Partial<UseStackForgeDeps>
): UseStackForgeResult {
  const root = repositoryRoot?.trim() ?? ""
  const [busy, setBusy] = useState<string | null>(null)
  // Both pieces of state are stamped with the repository they belong to and
  // read only when it still matches. A different repository is a different
  // forge, a different remote and a different set of pull requests; keeping
  // any of it would publish one repository's stack against another's — and
  // clearing it from an effect costs a cascading render on every open.
  const [session, setSession] = useState<{ root: string; forge: StackForge } | null>(null)
  const [attached, setAttached] = useState<{
    root: string
    pullRequests: Record<string, ForgePullRequest>
  }>({ root: "", pullRequests: {} })

  // Also read from a callback that must not re-create itself when it changes:
  // `announce` is handed to a restack already in flight.
  const forgeRef = useRef<{ root: string; forge: StackForge } | null>(null)
  const pendingRef = useRef<{ root: string; promise: Promise<StackForge> } | null>(null)

  const forge = session?.root === root ? session.forge : null
  const pullRequests = attached.root === root ? attached.pullRequests : EMPTY_PULL_REQUESTS

  const ensure = useCallback(async (): Promise<StackForge | null> => {
    if (!root) return null
    const resolved: UseStackForgeDeps = { ...DEFAULT_DEPS, ...deps }
    // One resolution at a time: two buttons pressed together would otherwise
    // each shell out for a credential.
    if (pendingRef.current?.root !== root) {
      pendingRef.current = { root, promise: resolved.open(root) }
    }
    const inflight = pendingRef.current
    let opened: StackForge
    try {
      opened = await inflight.promise
    } finally {
      if (pendingRef.current === inflight) pendingRef.current = null
    }
    forgeRef.current = { root, forge: opened }
    setSession({ root, forge: opened })
    return opened
  }, [root, deps])

  const remember = useCallback(
    (found: Record<string, ForgePullRequest>) => {
      setAttached((previous) =>
        previous.root === root
          ? { root, pullRequests: { ...previous.pullRequests, ...found } }
          : { root, pullRequests: found }
      )
    },
    [root]
  )

  const publish = useCallback(
    async (stack: Stack): Promise<StackForgeOutcome> => {
      const resolved: UseStackForgeDeps = { ...DEFAULT_DEPS, ...deps }
      setBusy(stack.id)
      try {
        const opened = await ensure()
        if (!opened) return { kind: "unavailable", forge: { status: "noRemote" } }
        if (opened.status !== "ready") return { kind: "unavailable", forge: opened }
        const branches = branchesOf(stack)
        const states = await resolved.validate(root, branches)
        const verdict = validateStack({ stack, states })
        if (!verdict.ok) return { kind: "notReady", verdict }
        const heads = new Map(states.map((state) => [state.branch, state.head ?? ""]))
        const result = await resolved.publish({
          stack,
          repository: opened.repository,
          adapter: opened.adapter,
          heads,
          push: async () => {
            await resolved.record({
              targets: [repositoryOnHost(opened.repository, opened.host)],
              operation: "github.publishStack",
              surface: "stack-panel",
            })
            return resolved.git.push(root, opened.remote, branches, Object.fromEntries(heads))
          },
        })
        if (result.status === "published" || result.status === "interrupted") {
          remember(
            Object.fromEntries(
              result.layers.map((entry) => [entry.layer.branch, entry.pullRequest])
            )
          )
        }
        return { kind: "published", result }
      } finally {
        setBusy(null)
      }
    },
    [ensure, root, deps, remember]
  )

  const merge = useCallback(
    async (stack: Stack): Promise<StackForgeOutcome> => {
      const resolved: UseStackForgeDeps = { ...DEFAULT_DEPS, ...deps }
      setBusy(stack.id)
      try {
        const opened = await ensure()
        if (!opened) return { kind: "unavailable", forge: { status: "noRemote" } }
        if (opened.status !== "ready") return { kind: "unavailable", forge: opened }
        // For the links in the list only. Landing looks each layer up itself,
        // at the moment it is that layer's turn.
        const found = await resolved.lookUp(stack, opened.repository, opened.adapter)
        remember(
          Object.fromEntries(
            [...found].flatMap(([branch, match]) =>
              match.kind === "found" ? [[branch, match.pullRequest] as const] : []
            )
          )
        )
        await resolved.record({
          targets: [repositoryOnHost(opened.repository, opened.host)],
          operation: "github.mergeStack",
          surface: "stack-panel",
        })
        const result = await resolved.merge(
          {
            stack,
            repository: opened.repository,
            adapter: opened.adapter,
            remote: opened.remote,
          },
          {
            validate: resolved.validate,
            fetch: resolved.git.fetch,
            setParent: resolved.git.setParent,
            restack: (input) =>
              restackStack(input, { ...resolved.git, validate: resolved.validate }),
          }
        )
        return { kind: "merged", result }
      } finally {
        setBusy(null)
      }
    },
    [ensure, deps, remember]
  )

  const announce = useCallback(
    async (updates: readonly RestackAnnouncement[]) => {
      const current = forgeRef.current
      if (current?.root !== root) return
      const opened = current.forge
      if (opened.status !== "ready") return
      const notes = updates.filter((update) => pullRequests[update.branch])
      if (notes.length === 0) return
      // The person's restack is what leaves these notes.
      await { ...DEFAULT_DEPS, ...deps }.record({
        targets: [repositoryOnHost(opened.repository, opened.host)],
        operation: "github.restackNote",
        surface: "stack-panel",
      })
      for (const update of notes) {
        const pullRequest = pullRequests[update.branch]
        if (!pullRequest) continue
        // Per pull request, and only its own move: the note opens with "this
        // branch", and pasting every layer's line onto every layer turns one
        // useful sentence into four.
        await opened.adapter
          .comment(opened.repository, pullRequest.number, restackNoteBody([update]))
          .catch(() => {})
      }
    },
    [root, pullRequests, deps]
  )

  return { forge, busy, pullRequests, publish, merge, announce }
}
