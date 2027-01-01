/**
 * The plugin contract's share of `lib/plugin/api/changesets-api.ts`, which
 * re-exports these: `ctx.changesets` (ADR-0264 §6, §7).
 *
 * A changeset is the Host's record of one captured head of a workspace:
 * reviewed, checked and approved at that head, published as a pull request
 * at it, and merged only at a head a person accepted. A plugin works with
 * the changesets of its own execution roots' workspaces; review, checks,
 * eligibility and the merge's authority stay the Host's.
 */

export type PluginChangesetState =
  | "draft"
  | "ready"
  | "approved"
  | "changesRequested"
  | "queued"
  | "integrating"
  | "merged"
  | "conflicted"
  | "failed"
  | "rolledBack"
  | "abandoned"

export interface PluginChangesetFile {
  path: string
  oldPath: string | null
  status: string
  insertions: number | null
  deletions: number | null
  binary: boolean
  sensitive: boolean
  /** Withheld from the changeset's tree. */
  excluded: boolean
}

export interface PluginChangesetReview {
  /** The head this review read. */
  headSha: string
  verdict: "approve" | "requestChanges" | "comment" | "unavailable"
  reviewer: "agent" | "user" | "deterministic"
  riskTier: "low" | "medium" | "high"
  reasons: string[]
  findings: { path: string; severity: "info" | "warning" | "critical"; note: string }[]
  /** A person must approve this head before it can be published. */
  requiresHumanApproval: boolean
  recordedAt: number
}

export interface PluginChangesetCheck {
  /** The commit whose tree was tested. */
  headSha: string
  profileId: string
  outcome: "passed" | "failed" | "inconclusive"
  tier: string | null
  reportDigest: string | null
  ranAt: number
}

export interface PluginChangesetPullRequest {
  forge: string
  host: string
  /** `owner/name`. */
  repository: string
  number: number
  url: string
  branch: string
  baseBranch: string
  /** The head it was published at; an older head than the changeset's is stale. */
  headSha: string
  publishedAt: number
  merge: {
    receiptId: string
    headSha: string
    mergeSha: string
    mergedBy: string
    mergedAt: number
  } | null
}

/** A changeset as a plugin sees it: no local paths. */
export interface PluginChangeset {
  id: string
  /** The execution root whose workspace it captured. */
  rootId: string
  workspaceId: string
  targetRef: string
  baseSha: string
  headSha: string
  title: string
  state: PluginChangesetState
  files: PluginChangesetFile[]
  review: PluginChangesetReview | null
  checks: PluginChangesetCheck[]
  requiredChecks: string[]
  approval: { headSha: string; approver: string; approvedAt: number } | null
  pullRequest: PluginChangesetPullRequest | null
  version: number
  createdAt: number
  updatedAt: number
}

export type PluginChangesetEligibilityGap =
  | { kind: "missingReview" }
  | { kind: "reviewNotApproved" }
  | { kind: "missingCheck"; profile: string }
  | { kind: "checkNotPassed"; profile: string; outcome: "passed" | "failed" | "inconclusive" }
  | { kind: "missingHumanApproval" }
  | { kind: "staleHead" }

export interface PluginChangesetEligibility {
  eligible: boolean
  gaps: PluginChangesetEligibilityGap[]
}

export interface PluginChangesetCaptureInput {
  /** One of this plugin's execution roots; its workspace is captured. */
  rootId: string
  title: string
  /** The branch it lands on. Default: the branch the workspace started from. */
  targetRef?: string
  /** Check profiles the head must pass, on top of the target's policy. */
  requiredChecks?: string[]
  /** Re-capture this changeset of the same root at the workspace's new head. */
  changesetId?: string
}

export type PluginChangesetApproveResult =
  | { outcome: "approved"; changeset: PluginChangeset }
  | {
      outcome: "refused"
      /** `not_accepted`: no person accepted this changeset at its head on the root. */
      reason: "not_found" | "terminal" | "not_accepted" | "stale_head"
      state?: PluginChangesetState
    }

export type PluginChangesetPublishResult =
  | { outcome: "published"; changeset: PluginChangeset; pullRequest: PluginChangesetPullRequest }
  /** The outbound policy holds the publish for a person; nothing was pushed. Publish again later. */
  | { outcome: "held" }
  | {
      outcome: "refused"
      reason:
        | "not_found"
        | "terminal"
        | "not_approved"
        | "not_eligible"
        | "stale_head"
        | "no_repository"
        | "push_repository_mismatch"
        | "no_credentials"
        | "denied"
        /** GitHub reports another head for now; publish again. */
        | "head_mismatch"
        /** Somebody else's commit is on the published branch, and is not overwritten. */
        | "head_moved"
        /** Somebody gave the published pull request another base. */
        | "base_moved"
      state?: PluginChangesetState
      gaps?: PluginChangesetEligibilityGap[]
    }

export type PluginChangesetMergeRefusal =
  | "not_found"
  | "not_published"
  /** The pull request was published at an older head: publish the current one first. */
  | "stale_publication"
  /** No person accepted this changeset at its head on the root. */
  | "not_accepted"
  | "not_approved"
  | "not_eligible"
  | "no_credentials"
  /** GitHub's pull request moved on from what was accepted, or was closed. */
  | "head_moved"
  | "base_moved"
  | "closed"
  | "not_mergeable"
  | "checks_required"
  | "merge_queue_required"
  /** It was retargeted at the last moment and landed on another branch. */
  | "merged_elsewhere"

export type PluginChangesetMergeResult =
  | {
      outcome: "merged"
      changeset: PluginChangeset
      /** Pass to `ctx.executionRoots.closeObligation` to discharge a `merged` obligation. */
      receipt: { kind: string; ref: string }
    }
  | {
      /** GitHub merged the pull request, but recording the local receipt failed; retry to reconcile. */
      outcome: "merged_receipt_pending"
      changeset: PluginChangeset
      number: number
      headSha: string
      mergeSha: string
      error: string
    }
  | { outcome: "refused"; reason: PluginChangesetMergeRefusal; state?: PluginChangesetState }

export type PluginChangesetVerifyPullRequestResult =
  | { outcome: "valid"; state: "open" | "merged"; mergeSha?: string }
  | {
      outcome: "invalid"
      reason: "closed" | "head_moved" | "base_moved"
    }
  | {
      outcome: "refused"
      reason: "not_found" | "not_published" | "stale_publication" | "no_credentials"
    }

export interface PluginChangesetsAPI {
  /** Capture the root's workspace at its current head. */
  capture(input: PluginChangesetCaptureInput): Promise<PluginChangeset>
  /** `null` for an id that is not a changeset of this plugin's roots. */
  get(changesetId: string): Promise<PluginChangeset | null>
  /** The root's changesets, newest first. */
  list(rootId: string): Promise<PluginChangeset[]>
  /**
   * Review the head and run its required checks, as the Host does for every
   * changeset: a draft is marked ready first. Answers the changeset with its
   * review and checks recorded; `approved` once the review approves.
   */
  review(changesetId: string, options?: { signal?: AbortSignal }): Promise<PluginChangeset>
  /** What still stands between the head and a publish. */
  eligibility(changesetId: string): Promise<PluginChangesetEligibility>
  /**
   * Record the human approval the review asked for, as the person whose
   * acceptance decision on the root approved this changeset at its head.
   */
  approve(input: {
    changesetId: string
    rootId: string
    /** A specific acceptance decision's id; default: the newest that matches. */
    decisionId?: string
  }): Promise<PluginChangesetApproveResult>
  /** Push the approved head and open (or find) its pull request. */
  publish(input: {
    changesetId: string
    /** Default: the changeset's title. */
    title?: string
    body?: string
    draft?: boolean
  }): Promise<PluginChangesetPublishResult>
  /** Merge the pull request at the head a person accepted on the root. */
  merge(input: {
    changesetId: string
    rootId: string
    decisionId?: string
    mergeMethod?: "merge" | "squash" | "rebase"
  }): Promise<PluginChangesetMergeResult>
  /** Verify that the published pull request on GitHub is still open or merged at the expected head and base. */
  verifyPullRequest?: (changesetId: string) => Promise<PluginChangesetVerifyPullRequestResult>
  /** Give the changeset up; nothing further happens to it. */
  abandon(changesetId: string): Promise<PluginChangeset>
}
