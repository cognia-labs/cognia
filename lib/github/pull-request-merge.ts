/**
 * Merge a pull request only at the head and base a person approved.
 *
 * An approval is about one revision against one target. Between the approval
 * and the merge, anyone can push to the branch or retarget the pull request;
 * merging then would land something nobody approved. So the pull request is
 * read again first, and the merge is refused when its head or base moved.
 * The merge itself names the approved head (`sha`), so GitHub refuses a push
 * that lands between the read and the merge.
 *
 * GitHub takes no condition on the base, so the pull request is read once more
 * after a merge. One that was retargeted in between landed somewhere nobody
 * approved, and that is reported instead of recorded as the approved delivery.
 *
 * `PUT …/merge` is not idempotent either: a merge whose response was lost
 * looks like a failure, and repeating it fails because the pull request is
 * already merged. The pull request is read again after a failed merge, and a
 * merge found then, at the approved head, is returned as done.
 *
 * One implementation for every caller that merges an approved pull request:
 * the Agent Team stacked delivery and the changeset merge (ADR-0264 §6).
 */

import { parseRepoFullName, type OctokitLike } from "@/lib/github/pr-observe/types"

export type PullRequestMergeMethod = "squash" | "merge" | "rebase"

export interface MergePullRequestInput {
  /** `owner/name`. */
  repoFullName: string
  number: number
  /** The head that was approved; any other is refused. */
  headSha: string
  /** The base branch the approval was for; any other is refused. */
  baseBranch: string
  /** Default `squash`. */
  mergeMethod?: PullRequestMergeMethod
}

export interface MergedPullRequest {
  /** The commit the merge produced on the base branch. */
  mergeSha: string
  /** True when the pull request was already merged at the approved head. */
  alreadyMerged: boolean
}

export type PullRequestMergeRefusal =
  | "head_moved"
  | "base_moved"
  | "closed"
  | "not_mergeable"
  | "checks_required"
  | "merge_queue_required"
  /** It did merge, into another base than the approved one. */
  | "merged_elsewhere"

/** The pull request is no longer what was approved; a renewed approval is needed. */
export class PullRequestMergeRefusedError extends Error {
  constructor(
    readonly reason: PullRequestMergeRefusal,
    message: string
  ) {
    super(message)
    this.name = "PullRequestMergeRefusedError"
  }
}

interface PullState {
  state?: string
  merged?: boolean
  merge_commit_sha?: string | null
  head?: { sha?: string }
  base?: { ref?: string }
}

function ensureSuccess(status: number, operation: string): void {
  if (status < 200 || status >= 300) throw new Error(`GitHub ${operation} failed with ${status}`)
}

async function readPull(octokit: OctokitLike, input: MergePullRequestInput): Promise<PullState> {
  const repo = parseRepoFullName(input.repoFullName)
  const response = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
    owner: repo.owner,
    repo: repo.name,
    pull_number: input.number,
  })
  ensureSuccess(response.status, "verify pull request target")
  return (response.data ?? {}) as PullState
}

/** A merge already done at the approved head AND base, else undefined. */
function mergedAtApprovedHead(
  pull: PullState,
  input: MergePullRequestInput
): MergedPullRequest | undefined {
  if (
    pull.merged !== true ||
    pull.head?.sha !== input.headSha ||
    pull.base?.ref !== input.baseBranch
  ) {
    return undefined
  }
  if (!pull.merge_commit_sha) return undefined
  return { mergeSha: pull.merge_commit_sha, alreadyMerged: true }
}

function classifyMergeRefusal(
  status: number | undefined,
  message: string
): PullRequestMergeRefusal | null {
  const lower = message.toLowerCase()
  if (lower.includes("merge queue")) return "merge_queue_required"
  if (
    lower.includes("required status check") ||
    lower.includes("status check") ||
    lower.includes("branch protection") ||
    lower.includes("protected branch") ||
    lower.includes("review is required") ||
    lower.includes("reviews are required")
  ) {
    return "checks_required"
  }
  if (status === 409 && lower.includes("head branch was modified")) return "head_moved"
  if (status === 405 || status === 409 || status === 422) return "not_mergeable"
  return null
}

function errorStatusAndMessage(error: unknown): { status?: number; message: string } {
  const candidate = error as {
    status?: number
    response?: { status?: number; data?: { message?: string } }
    message?: string
  }
  const status = candidate?.status ?? candidate?.response?.status
  const message =
    candidate?.response?.data?.message ?? (error instanceof Error ? error.message : String(error))
  return { status: typeof status === "number" ? status : undefined, message }
}

function refuseMoved(pull: PullState, input: MergePullRequestInput): void {
  if (pull.base?.ref !== input.baseBranch) {
    if (pull.merged === true) throw mergedElsewhere(pull, input)
    throw new PullRequestMergeRefusedError(
      "base_moved",
      "Delivery target or revision changed; renewed approval required"
    )
  }
  if (pull.head?.sha !== input.headSha) {
    throw new PullRequestMergeRefusedError(
      "head_moved",
      "Delivery target or revision changed; renewed approval required"
    )
  }
}

function mergedElsewhere(
  pull: PullState,
  input: MergePullRequestInput,
  mergeSha = pull.merge_commit_sha
): PullRequestMergeRefusedError {
  return new PullRequestMergeRefusedError(
    "merged_elsewhere",
    `Pull request #${input.number} was merged into ${pull.base?.ref ?? "another branch"}` +
      `${mergeSha ? ` as ${mergeSha}` : ""}, not into ${input.baseBranch}: ` +
      "it was retargeted while it was being merged"
  )
}

/**
 * Re-read the pull request, refuse it when its head or base moved or it was
 * closed unmerged, and merge it at the approved head.
 */
export async function mergePullRequestAtHead(
  octokit: OctokitLike,
  input: MergePullRequestInput
): Promise<MergedPullRequest> {
  if (!input.headSha.trim() || !input.baseBranch.trim()) {
    throw new Error("A merge needs the approved head and base")
  }
  const repo = parseRepoFullName(input.repoFullName)
  const current = await readPull(octokit, input)
  refuseMoved(current, input)
  const done = mergedAtApprovedHead(current, input)
  if (done) return done
  if (current.state === "closed") {
    throw new PullRequestMergeRefusedError("closed", "The pull request was closed without merging")
  }
  try {
    const response = await octokit.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge", {
      owner: repo.owner,
      repo: repo.name,
      pull_number: input.number,
      merge_method: input.mergeMethod ?? "squash",
      sha: input.headSha,
    })
    const data = (response.data ?? {}) as { merged?: boolean; message?: string; sha?: string }
    if (response.status < 200 || response.status >= 300) {
      const msg = data.message || `GitHub merge pull request failed with ${response.status}`
      const reason = classifyMergeRefusal(response.status, msg)
      if (reason) throw new PullRequestMergeRefusedError(reason, msg)
      ensureSuccess(response.status, "merge pull request")
    }
    if (data.merged !== true) {
      const msg = data.message || "GitHub refused to merge pull request"
      const reason = classifyMergeRefusal(response.status, msg) ?? "not_mergeable"
      throw new PullRequestMergeRefusedError(reason, msg)
    }
    // It landed. Where is what the read-back is for; when that fails, the
    // answer above still is the merge commit.
    const after = await readPull(octokit, input).catch((error: unknown) => {
      if (data.sha) return undefined
      throw error
    })
    if (after && after.base?.ref !== input.baseBranch) {
      throw mergedElsewhere(after, input, data.sha ?? after.merge_commit_sha)
    }
    const mergeSha = data.sha ?? after?.merge_commit_sha
    if (!mergeSha) throw new Error("GitHub merged the pull request without naming the merge commit")
    return { mergeSha, alreadyMerged: false }
  } catch (error) {
    if (error instanceof PullRequestMergeRefusedError && error.reason === "merged_elsewhere") {
      throw error
    }
    const after = await readPull(octokit, input).catch(() => undefined)
    const recovered = after ? mergedAtApprovedHead(after, input) : undefined
    if (recovered) return recovered
    if (error instanceof PullRequestMergeRefusedError) throw error
    if (after) {
      refuseMoved(after, input)
      if (after.state === "closed" && after.merged !== true) {
        throw new PullRequestMergeRefusedError(
          "closed",
          "The pull request was closed without merging"
        )
      }
    }
    const { status, message } = errorStatusAndMessage(error)
    const reason = classifyMergeRefusal(status, message)
    if (reason) throw new PullRequestMergeRefusedError(reason, message)
    throw error
  }
}
