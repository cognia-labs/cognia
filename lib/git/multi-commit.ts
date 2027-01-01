/**
 * Commit, and push if wanted, in several repositories from one dialog.
 *
 * Git has no commit across repositories, so each one is a flow of its own with
 * its own result. What is done in a repository stays done: after a failure only
 * that repository runs again, from the step that failed, and never commits a
 * second time.
 */

import { nanoid } from "nanoid"
import { gitCommit, runGitUserAction } from "@/lib/git/commands"
import { expectedHead } from "@/lib/git/expectation"
import { gitErrorDetail } from "@/lib/git/load"
import { groupChangesByList, type GitChangeList } from "@/lib/git/change-lists"
import { collectPaths } from "@/lib/git/change-paths"
import { pushCommit } from "@/lib/git/push-commit"
import { useGitStore } from "@/stores/git/git-store"
import {
  asGitError,
  type GitErrorPayload,
  type GitFileChange,
  type GitHeadExpectation,
  type GitPushTarget,
  type GitStatus,
} from "@cognia/plugin-contract/types/git/index"

/** Which of a repository's changes its commit takes. */
export type CommitScope = "staged" | "all" | "unlisted" | `list:${string}`

export interface CommitScopeOption {
  scope: CommitScope
  /** Set for a named list. */
  name?: string
  changes: GitFileChange[]
}

/**
 * What there is to choose from, the likeliest first. Empty when there is
 * nothing to commit, or when conflicts have to be settled before anything is.
 */
export function commitScopes(
  status: GitStatus,
  lists: readonly GitChangeList[] = []
): CommitScopeOption[] {
  if (status.merge.length > 0) return []
  const staged: CommitScopeOption[] =
    status.staged.length > 0 ? [{ scope: "staged", changes: status.staged }] : []
  // Git commits a merge as a whole.
  if (status.isMerging || status.changes.length === 0) return staged
  const { listed, rest } = groupChangesByList(status.changes, lists)
  const all: CommitScopeOption = {
    scope: "all",
    changes: [
      ...status.staged,
      ...status.changes.filter(
        (change) => !status.staged.some((other) => other.path === change.path)
      ),
    ],
  }
  const named = listed
    .filter(({ changes }) => changes.length > 0)
    .map(({ list, changes }): CommitScopeOption => ({
      scope: `list:${list.id}`,
      name: list.name,
      changes,
    }))
  const unlisted: CommitScopeOption[] =
    named.length > 0 && rest.length > 0 ? [{ scope: "unlisted", changes: rest }] : []
  return [...staged, ...unlisted, all, ...named]
}

export interface RepositoryCommitPlan {
  root: string
  message: string
  signoff: boolean
  /** The files to take as they are on disk; `null` takes what is staged. */
  paths: string[] | null
  expected: GitHeadExpectation | undefined
  branch: string | null
  setUpstream: boolean
  push: boolean
}

export function planCommit(
  root: string,
  status: GitStatus,
  { scope, changes }: CommitScopeOption,
  options: { message: string; signoff: boolean; push: boolean }
): RepositoryCommitPlan {
  return {
    root,
    ...options,
    paths: scope === "staged" ? null : collectPaths(changes),
    expected: expectedHead(status),
    branch: status.branch,
    setUpstream: status.upstream === null,
    // Without a branch there is nothing to push to.
    push: options.push && status.branch !== null,
  }
}

export interface RepositoryCommitProgress {
  step: "commit" | "push"
  state: "running" | "failed" | "done"
  /** The commit, once it exists. */
  sha?: string
  pushed?: GitPushTarget
  error?: GitErrorPayload
}

function failure(error: unknown): GitErrorPayload {
  return asGitError(error) ?? { kind: "commandFailed", detail: gitErrorDetail(error) }
}

/**
 * Run one repository's plan. `from` is how far it got before: a commit that
 * exists is pushed, not made again.
 */
export async function runRepositoryCommit(
  plan: RepositoryCommitPlan,
  onProgress: (progress: RepositoryCommitProgress) => void,
  from?: RepositoryCommitProgress
): Promise<RepositoryCommitProgress> {
  const report = (progress: RepositoryCommitProgress) => {
    onProgress(progress)
    return progress
  }
  const store = useGitStore.getState()
  const { root } = plan
  let sha = from?.sha
  if (!sha) {
    if (store.running.some((entry) => entry.op === "commit" && entry.rootDir === root)) {
      return report({ step: "commit", state: "failed", error: { kind: "lockHeld" } })
    }
    const finish = store.beginOp("commit", root)
    report({ step: "commit", state: "running" })
    try {
      sha = await runGitUserAction("git_commit", () =>
        gitCommit(root, plan.message, false, plan.signoff, plan.expected, plan.paths ?? undefined)
      )
    } catch (error) {
      return report({ step: "commit", state: "failed", error: failure(error) })
    } finally {
      finish()
    }
  }
  if (!plan.push || plan.branch === null) return report({ step: "commit", state: "done", sha })

  const { branch, setUpstream } = plan
  const source = sha
  const operationId = nanoid()
  const finish = store.beginOp("push", root, operationId)
  report({ step: "push", state: "running", sha })
  try {
    const { target } = await runGitUserAction("git_push", () =>
      pushCommit(root, {
        branch,
        source,
        operationId,
        ...(setUpstream ? { setUpstream: true } : {}),
      })
    )
    return report({ step: "push", state: "done", sha, pushed: target })
  } catch (error) {
    return report({ step: "push", state: "failed", sha, error: failure(error) })
  } finally {
    finish()
  }
}
