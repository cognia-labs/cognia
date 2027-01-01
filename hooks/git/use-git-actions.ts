/**
 * useGitActions — the mutations of one repository, kept out of the components.
 *
 * The returned functions belong to the repository that was on screen when they
 * were handed out. A chain that stages, commits and pushes therefore stays in
 * one repository whatever the panel is switched to while it runs.
 *
 * Each action marks itself as running there (drives spinners + disabled state),
 * calls the backend, reads the repository again whether that worked or not (a
 * command that failed half way has still changed something), and on failure
 * records the error in the store and surfaces a localized toast.
 */

"use client"

import { useCallback, useMemo } from "react"
import { nanoid } from "nanoid"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  gitCheckoutBranch,
  gitCherryPick,
  gitCommit,
  gitCreateBranch,
  gitCreateTag,
  gitDeleteBranch,
  gitDeleteTag,
  gitPushTag,
  gitDiscard,
  gitDiscardPreview,
  gitFetch,
  gitIgnoreAdd,
  gitInit,
  gitLfsInstall,
  gitLfsPull,
  gitMerge,
  gitMergeAbort,
  gitOperationCancel,
  gitPull,
  gitPushTarget,
  gitRebase,
  gitInteractiveRebase,
  gitRecoveryDrop,
  gitRecoveryRestore,
  gitRemoteAdd,
  gitRemoteRemove,
  gitRenameBranch,
  gitReset,
  gitResolveConflict,
  gitRestore,
  gitRevert,
  gitSequencerAbort,
  gitSequencerContinue,
  gitStage,
  gitStashApply,
  gitStashDrop,
  gitStashPop,
  gitStashPush,
  gitSync,
  gitUnstage,
  runGitUserAction,
  type GitRestoreTarget,
  gitSubmoduleUpdate,
} from "@/lib/git/commands"
import { pushCommit } from "@/lib/git/push-commit"
import { repoFolderName } from "@/lib/git/repo-label"
import { useGitCan } from "@/hooks/git/use-git-can"
import {
  asGitError,
  type ConflictSide,
  type GitConflictStages,
  type GitDiscardOutcome,
  type GitDiscardPreview,
  type GitErrorKind,
  type GitErrorPayload,
  type GitHeadExpectation,
  type GitPushResult,
  type GitPushTarget,
  type GitRecoveryRestoreOutcome,
  type GitResetMode,
  type RebaseTodoEntry,
  type GitSubmoduleUpdateTo,
} from "@cognia/plugin-contract/types/git/index"
import { useGitStore, type GitOp } from "@/stores/git/git-store"

const OP_ERROR_KEY: Partial<Record<GitOp, string>> = {
  commit: "commitFailed",
  push: "pushFailed",
  pull: "pullFailed",
  checkout: "checkoutFailed",
}

/** What went wrong, or `null` when it worked. */
export type GitActionResult = GitErrorPayload | null

/** The same for an action whose answer the next step needs. */
export type GitActionOutcome<T> =
  { error: GitErrorPayload; value?: undefined } | { error: null; value: T }

export interface GitPushOptions {
  setUpstream?: boolean
  forceWithLease?: boolean
  /** Push this branch, whatever is checked out by then. */
  branch?: string
  /**
   * Push only while the branch is still at this commit: the one just made,
   * and not what somebody else added to it since.
   */
  source?: string
  /** What {@link UseGitActionsResult.pushTarget} answered and was confirmed. */
  target?: GitPushTarget
  expectedRootDir?: string
}

export interface UseGitActionsResult {
  can: (command: string) => boolean
  /**
   * `git init` in the bound folder, which is not a repository yet. Through the
   * same runner as every other action, so a failure toasts instead of being
   * dropped and a success refreshes the panel onto the new repository.
   */
  init: () => Promise<GitActionResult>
  stage: (paths: string[], hunkPatch?: string) => Promise<GitActionResult>
  unstage: (paths: string[], hunkPatch?: string) => Promise<GitActionResult>
  /** What discarding these paths, or everything, would throw away right now. */
  previewDiscard: (paths?: string[]) => Promise<GitActionOutcome<GitDiscardPreview>>
  /** Discard what `confirmed` showed, or one hunk. Offers to put files back. */
  discard: (
    paths: string[],
    options?: { hunkPatch?: string; confirmed?: GitDiscardPreview; expectedRootDir?: string }
  ) => Promise<GitActionResult>
  /**
   * Put back what a discard took away, or a dropped stash. Leaves a path alone
   * that is in use again.
   */
  restoreDiscarded: (id: string, paths?: string[]) => Promise<GitActionResult>
  dropRecovery: (id: string) => Promise<GitActionResult>
  /** Answers the new commit. With `paths` it takes these files and nothing else. */
  commit: (
    message: string,
    options?: {
      amend?: boolean
      signoff?: boolean
      expected?: GitHeadExpectation
      paths?: string[]
    }
  ) => Promise<GitActionOutcome<string>>
  checkout: (
    name: string,
    options?: { detach?: boolean; expectedRootDir?: string }
  ) => Promise<GitActionResult>
  createBranch: (name: string, checkout: boolean, from?: string) => Promise<GitActionResult>
  deleteBranch: (
    name: string,
    force: boolean,
    options?: { expectedOid?: string; expectedRootDir?: string }
  ) => Promise<GitActionResult>
  renameBranch: (newName: string, old?: string) => Promise<GitActionResult>
  fetch: (options?: { prune?: boolean }) => Promise<GitActionResult>
  pull: (options?: { rebase?: boolean }) => Promise<GitActionResult>
  /** Where a push would go, to be shown before it is confirmed. */
  pushTarget: (options?: {
    branch?: string
    setUpstream?: boolean
  }) => Promise<GitActionOutcome<GitPushTarget>>
  push: (options?: GitPushOptions) => Promise<GitActionOutcome<GitPushResult>>
  sync: () => Promise<GitActionResult>
  /** Ask a running fetch, pull, push or sync to stop. */
  stopOperation: (id: string) => Promise<void>
  stashPush: (options?: {
    message?: string
    includeUntracked?: boolean
    keepIndex?: boolean
  }) => Promise<GitActionResult>
  stashPop: (index: number, expectedOid?: string) => Promise<GitActionResult>
  stashApply: (index: number, expectedOid?: string) => Promise<GitActionResult>
  stashDrop: (index: number, expectedOid?: string) => Promise<GitActionResult>
  resolveConflict: (
    path: string,
    resolution: {
      mergedContent?: string
      side?: ConflictSide
      expectedStages?: GitConflictStages
    }
  ) => Promise<GitActionResult>
  /** `git merge <branch>` into the current branch. */
  merge: (branch: string) => Promise<GitActionResult>
  /** Ignore one path, by adding it to the repo-root `.gitignore`. */
  ignorePath: (path: string) => Promise<GitActionResult>
  mergeAbort: () => Promise<GitActionResult>
  remoteAdd: (name: string, url: string) => Promise<GitActionResult>
  remoteRemove: (name: string) => Promise<GitActionResult>
  createTag: (name: string, message?: string, target?: string) => Promise<GitActionResult>
  deleteTag: (name: string) => Promise<GitActionResult>
  pushTag: (name: string, remote: string) => Promise<GitActionResult>
  reset: (
    mode: GitResetMode,
    target: string,
    options?: { expected?: GitHeadExpectation; expectedRootDir?: string }
  ) => Promise<GitActionResult>
  restore: (
    paths: string[],
    target?: GitRestoreTarget,
    expectedRootDir?: string
  ) => Promise<GitActionResult>
  rebase: (onto: string) => Promise<GitActionResult>
  cherryPick: (sha: string) => Promise<GitActionResult>
  revert: (sha: string) => Promise<GitActionResult>
  sequencerContinue: () => Promise<GitActionResult>
  sequencerAbort: () => Promise<GitActionResult>
  interactiveRebase: (
    base: string,
    entries: RebaseTodoEntry[],
    options?: { expected?: GitHeadExpectation; expectedBase?: string; expectedRootDir?: string }
  ) => Promise<GitActionResult>
  /** Check out another commit in submodules; `syncUrl` takes over the url `.gitmodules` names. */
  updateSubmodules: (
    paths: string[],
    to: GitSubmoduleUpdateTo,
    options?: { syncUrl?: boolean }
  ) => Promise<GitActionResult>
  lfsInstall: () => Promise<GitActionResult>
  /** Download the content of these files, or of all without `paths`. */
  lfsPull: (paths?: string[]) => Promise<GitActionResult>
}

/**
 * Failures the caller turns into a next step, so this hook must not also toast
 * them. A toast beside an open dialog says the same thing twice and reads as
 * two separate failures.
 *
 *  - `identityRequired` opens the identity dialog (`commit-box` / workbench).
 *  - `branchCheckedOutElsewhere` becomes "open that worktree": the branch is
 *    fine, it just lives elsewhere.
 *  - `branchNotFullyMerged` becomes the force-delete confirmation.
 *
 * Companion RPC preserves `kind` over both HTTP (`details.gitError` +
 * `git:<kind>`) and WebRTC (`code: "git:<kind>"`), so `asGitError` restores
 * these typed branches identically on desktop and paired clients.
 */
const CALLER_HANDLED_ERRORS: ReadonlySet<GitErrorKind> = new Set<GitErrorKind>([
  "identityRequired",
  "branchCheckedOutElsewhere",
  "branchNotFullyMerged",
])

export function useGitActions(refresh: () => Promise<void>): UseGitActionsResult {
  const t = useTranslations("sourceControl")
  const rootDir = useGitStore((s) => s.rootDir)
  const can = useGitCan()

  const fail = useCallback(
    (
      op: GitOp,
      payload: GitErrorPayload,
      handledByCaller?: GitErrorKind
    ): { error: GitErrorPayload } => {
      const onScreen = useGitStore.getState().rootDir === rootDir
      const message = payload.detail ?? payload.kind
      // Elsewhere the message has to say which repository it is about.
      const where =
        onScreen || !rootDir
          ? {}
          : { description: t("errors.inRepository", { name: repoFolderName(rootDir) }) }
      if (onScreen) useGitStore.getState().setError(op, message)
      if (payload.kind === handledByCaller) return { error: payload }
      if (payload.kind === "cancelled") toast.info(t("errors.stopped"), where)
      else if (payload.kind === "targetChanged") toast.error(t("errors.targetChanged"), where)
      else if (!CALLER_HANDLED_ERRORS.has(payload.kind)) {
        toast.error(t(`errors.${OP_ERROR_KEY[op] ?? "generic"}`, { message }), where)
      }
      return { error: payload }
    },
    [rootDir, t]
  )

  /** The bound repository, or why there is nothing to act on. */
  const bind = useCallback(
    (op: GitOp, expectedRootDir?: string): { root: string } | { error: GitErrorPayload } => {
      if (!rootDir) {
        // A click must never be silent: surface why nothing will happen.
        const detail = t("errors.noRepo")
        toast.error(detail)
        return { error: { kind: "notARepo", detail } }
      }
      if (expectedRootDir && rootDir !== expectedRootDir) {
        const detail = t("errors.repoChanged")
        useGitStore.getState().setError(op, detail)
        toast.error(detail)
        return { error: { kind: "commandFailed", detail } }
      }
      return { root: rootDir }
    },
    [rootDir, t]
  )

  const runWithValue = useCallback(
    async <T>(
      op: GitOp,
      command: string,
      fn: (root: string, operationId: string) => Promise<T>,
      expectedRootDir?: string,
      handledByCaller?: GitErrorKind
    ): Promise<GitActionOutcome<T>> => {
      const bound = bind(op, expectedRootDir)
      if ("error" in bound) return bound
      const { root } = bound
      const operationId = nanoid()
      const finish = useGitStore.getState().beginOp(op, root, operationId)
      if (useGitStore.getState().rootDir === root) useGitStore.getState().clearError()
      try {
        let value: T
        try {
          value = await runGitUserAction(command, () => fn(root, operationId))
        } catch (err) {
          const failed = fail(
            op,
            asGitError(err) ?? {
              kind: "commandFailed",
              detail: err instanceof Error ? err.message : String(err),
            },
            handledByCaller
          )
          // The mutation's own error is the one to read; the loader shows its
          // own when this fails as well.
          await refresh().catch(() => undefined)
          return failed
        }

        try {
          await refresh()
        } catch {
          // The mutation itself succeeded. Treating a follow-up read failure as
          // a failed mutation invites destructive retries (for example, a
          // duplicate commit). The loader owns the inline retry state.
          toast.error(t("errors.refreshFailed"))
        }
        return { value, error: null }
      } finally {
        finish()
      }
    },
    [bind, fail, refresh, t]
  )

  const run = useCallback(
    async (
      op: GitOp,
      command: string,
      fn: (root: string, operationId: string) => Promise<unknown>,
      expectedRootDir?: string
    ): Promise<GitActionResult> => (await runWithValue(op, command, fn, expectedRootDir)).error,
    [runWithValue]
  )

  /** A read that an action is about to be confirmed against. */
  const ask = useCallback(
    async <T>(op: GitOp, fn: (root: string) => Promise<T>): Promise<GitActionOutcome<T>> => {
      const bound = bind(op)
      if ("error" in bound) return bound
      try {
        return { value: await fn(bound.root), error: null }
      } catch (err) {
        return fail(
          op,
          asGitError(err) ?? {
            kind: "commandFailed",
            detail: err instanceof Error ? err.message : String(err),
          }
        )
      }
    },
    [bind, fail]
  )

  return useMemo<UseGitActionsResult>(() => {
    const restoreDiscarded: UseGitActionsResult["restoreDiscarded"] = async (id, paths) => {
      const { value, error } = await runWithValue<GitRecoveryRestoreOutcome>(
        "discard",
        "git_recovery_restore",
        (root) => gitRecoveryRestore(root, id, paths)
      )
      if (error) return error
      if (value.skipped.length > 0) {
        toast.warning(t("recovery.skipped", { count: value.skipped.length }), {
          description: value.skipped.join("\n"),
        })
      } else {
        toast.success(
          value.restored.length > 0
            ? t("recovery.restored", { count: value.restored.length })
            : t("recovery.stashRestored")
        )
      }
      return null
    }

    const reportDiscard = (outcome: GitDiscardOutcome): GitActionResult => {
      const { recoveryId } = outcome
      const undo = recoveryId
        ? {
            action: {
              label: t("discard.undo"),
              onClick: () => void restoreDiscarded(recoveryId),
            },
          }
        : {}
      if (outcome.failed.length > 0) {
        const detail = outcome.failed.map(({ path, error }) => `${path}: ${error}`).join("\n")
        toast.error(
          t("discard.partial", {
            done: outcome.discarded.length,
            failed: outcome.failed.length,
          }),
          { description: detail, ...undo }
        )
        return { kind: "commandFailed", detail }
      }
      if (recoveryId) {
        toast.success(t("discard.done", { count: outcome.discarded.length }), undo)
      }
      return null
    }

    return {
      can,
      init: () => run("init", "git_init", (root) => gitInit(root)),
      stage: (paths, hunkPatch) =>
        run("stage", "git_stage", (root) => gitStage(root, paths, hunkPatch)),
      unstage: (paths, hunkPatch) =>
        run("unstage", "git_unstage", (root) => gitUnstage(root, paths, hunkPatch)),
      previewDiscard: (paths) => ask("discard", (root) => gitDiscardPreview(root, paths)),
      discard: async (paths, options) => {
        const { value, error } = await runWithValue(
          "discard",
          "git_discard",
          (root) =>
            gitDiscard(root, paths, {
              hunkPatch: options?.hunkPatch,
              confirmed: options?.confirmed,
            }),
          options?.expectedRootDir,
          // Whoever showed the list shows the new one.
          options?.confirmed ? "targetChanged" : undefined
        )
        return error ?? reportDiscard(value)
      },
      restoreDiscarded,
      dropRecovery: (id) =>
        run("discard", "git_recovery_drop", (root) => gitRecoveryDrop(root, id)),
      commit: (message, options) =>
        runWithValue(
          "commit",
          "git_commit",
          (root) =>
            gitCommit(
              root,
              message,
              options?.amend ?? false,
              options?.signoff ?? false,
              options?.expected,
              options?.paths
            ),
          undefined,
          // Opens what can be done about it, with what git said on it.
          "signingFailed"
        ),
      checkout: (name, options) =>
        run(
          "checkout",
          "git_checkout_branch",
          (root) => gitCheckoutBranch(root, name, { detach: options?.detach }),
          options?.expectedRootDir
        ),
      createBranch: (name, checkout, from) =>
        run("branch", "git_create_branch", (root) => gitCreateBranch(root, name, checkout, from)),
      deleteBranch: (name, force, options) =>
        run(
          "branch",
          "git_delete_branch",
          (root) => gitDeleteBranch(root, name, force, options?.expectedOid),
          options?.expectedRootDir
        ),
      renameBranch: (newName, old) =>
        run("branch", "git_rename_branch", (root) => gitRenameBranch(root, newName, old)),
      fetch: (options) =>
        run("fetch", "git_fetch", (root, operationId) =>
          gitFetch(root, undefined, options?.prune ?? false, undefined, { operationId })
        ),
      pull: (options) =>
        run("pull", "git_pull", (root, operationId) =>
          gitPull(root, { rebase: options?.rebase ?? false, operationId })
        ),
      pushTarget: (options) => ask("push", (root) => gitPushTarget(root, options)),
      push: (options = {}) =>
        runWithValue(
          "push",
          "git_push",
          (root, operationId) => {
            const { branch, setUpstream, forceWithLease, source, target } = options
            return pushCommit(root, {
              branch,
              setUpstream,
              forceWithLease,
              source,
              target,
              operationId,
            })
          },
          options.expectedRootDir
        ),
      sync: async () => {
        const { value, error } = await runWithValue("sync", "git_sync", (root, operationId) =>
          gitSync(root, { operationId })
        )
        if (error) return error
        if (value.pushed === false) {
          const detail = value.pushError?.trim() || t("errors.syncPushFailedFallback")
          if (useGitStore.getState().rootDir === rootDir) {
            useGitStore.getState().setError("sync", detail)
          }
          toast.error(t("errors.syncPushFailed", { message: detail }))
          return { kind: "commandFailed", detail }
        }
        return null
      },
      stopOperation: async (id) => {
        const entry = useGitStore.getState().running.find((running) => running.id === id)
        if (!entry) return
        try {
          // What became of it is reported by the action that is being stopped.
          await gitOperationCancel(entry.rootDir, id)
        } catch (err) {
          toast.error(
            t("errors.generic", {
              message:
                asGitError(err)?.detail ?? (err instanceof Error ? err.message : String(err)),
            })
          )
        }
      },
      stashPush: (options) => run("stash", "git_stash_push", (root) => gitStashPush(root, options)),
      stashPop: (index, expectedOid) =>
        run("stash", "git_stash_pop", (root) => gitStashPop(root, index, expectedOid)),
      stashApply: (index, expectedOid) =>
        run("stash", "git_stash_apply", (root) => gitStashApply(root, index, expectedOid)),
      stashDrop: (index, expectedOid) =>
        run("stash", "git_stash_drop", (root) => gitStashDrop(root, index, expectedOid)),
      resolveConflict: (path, resolution) =>
        run("resolve", "git_resolve_conflict", (root) =>
          gitResolveConflict(root, path, resolution)
        ),
      merge: (branch) => run("sequence", "git_merge", (root) => gitMerge(root, branch)),
      ignorePath: (path) =>
        run("ignore", "git_ignore_add", (root) => gitIgnoreAdd(root, path, { isPath: true })),
      mergeAbort: () => run("resolve", "git_merge_abort", (root) => gitMergeAbort(root)),
      remoteAdd: (name, url) =>
        run("remote", "git_remote_add", (root) => gitRemoteAdd(root, name, url)),
      remoteRemove: (name) =>
        run("remote", "git_remote_remove", (root) => gitRemoteRemove(root, name)),
      createTag: (name, message, target) =>
        run("tag", "git_create_tag", (root) => gitCreateTag(root, name, message, target)),
      deleteTag: (name) => run("tag", "git_delete_tag", (root) => gitDeleteTag(root, name)),
      pushTag: (name, remote) =>
        run("tag", "git_push_tag", (root) => gitPushTag(root, name, remote)),
      reset: (mode, target, options) =>
        run(
          "reset",
          "git_reset",
          (root) => gitReset(root, mode, target, { expected: options?.expected }),
          options?.expectedRootDir
        ),
      restore: (paths, target, expectedRootDir) =>
        run("restore", "git_restore", (root) => gitRestore(root, paths, target), expectedRootDir),
      rebase: (onto) => run("sequence", "git_rebase", (root) => gitRebase(root, onto)),
      cherryPick: (sha) => run("sequence", "git_cherry_pick", (root) => gitCherryPick(root, sha)),
      revert: (sha) => run("sequence", "git_revert", (root) => gitRevert(root, sha)),
      sequencerContinue: () =>
        run("sequence", "git_sequencer_continue", (root) => gitSequencerContinue(root)),
      sequencerAbort: () =>
        run("sequence", "git_sequencer_abort", (root) => gitSequencerAbort(root)),
      interactiveRebase: (base, entries, options) =>
        run(
          "sequence",
          "git_interactive_rebase",
          (root) =>
            gitInteractiveRebase(root, base, entries, {
              expected: options?.expected,
              expectedBase: options?.expectedBase,
            }),
          options?.expectedRootDir
        ),
      updateSubmodules: (paths, to, options) =>
        run("submodule", "git_submodule_update", (root, operationId) =>
          gitSubmoduleUpdate(root, paths, to, { ...options, operationId })
        ),
      lfsInstall: () => run("lfs", "git_lfs_install", (root) => gitLfsInstall(root)),
      lfsPull: (paths) =>
        run("lfs", "git_lfs_pull", (root, operationId) =>
          gitLfsPull(root, { ...(paths ? { paths } : {}), operationId })
        ),
    }
  }, [ask, run, runWithValue, can, rootDir, t])
}
