/**
 * Pure structured metadata builders for GitHub / GitLab PR/MR status cards and
 * Stacked PR / multi-repo delivery cards delivered through Notification Center
 * (`NotificationRecord.meta`).
 *
 * Provider-neutral: the exact same shape drives both GitHub Pull Requests
 * (`forge: "github"`, `PR #N`, `CI 检查`) and GitLab Merge Requests
 * (`forge: "gitlab"`, `MR !N`, `Pipeline`).
 */

import type { PrDerivedStatus, PrObservation } from "@/lib/github/pr-observe/types"
import { hasNoLeakingPii, normalizeForRedaction, redactText } from "@cognia/redact"

export type ForgeKind = "github" | "gitlab"

export type PrCardStatus = Exclude<PrDerivedStatus, "none" | "pr_open"> | "review_pending"

export interface PrStatusCardMeta {
  cardKind: "pr_status"
  forge: ForgeKind
  derivedStatus: PrCardStatus
  repo: string
  prNumber: number
  title: string
  url?: string
  sourceBranch?: string
  targetBranch?: string
  headSha?: string
  additions?: number
  deletions?: number
  author?: string
  ciSummary: "unknown" | "pending" | "passing" | "failing"
  failedChecks: Array<{ name: string; conclusion?: string; url?: string; logTail?: string }>
  reviewDecision: "none" | "approved" | "changes_requested" | "review_required"
  unresolvedThreads: Array<{ path?: string; line?: number; author?: string; body: string }>
  mergeableState: "unknown" | "mergeable" | "conflicting" | "behind" | "blocked"
  nudge?: {
    actorName: string
    category: string
    generation?: number
  }
  linkedIssueIdentifier?: string
  mergeMethod?: string
  mergeCommitSha?: string
  runHref?: string
}

export interface BuildPrStatusCardMetaInput {
  forge?: ForgeKind
  observation: PrObservation
  derivedStatus: PrDerivedStatus
  nudge?: { actorName: string; category: string; generation?: number }
  linkedIssueIdentifier?: string
  mergeMethod?: string
  mergeCommitSha?: string
  runHref?: string
}

function normalizePrCardStatus(
  derivedStatus: PrDerivedStatus,
  observation: PrObservation,
  nudgeCategory?: string
): PrCardStatus {
  if (derivedStatus === "none" || derivedStatus === "pr_open") {
    if (observation.pr.merged) return "merged"
    if (observation.pr.closed) return "closed"
    if (observation.pr.draft) return "draft"
    if (observation.mergeability.conflict) return "merge_conflict"
    if (observation.ci.summary === "failing") return "ci_failed"
    if (
      observation.review.decision === "changes_requested" ||
      (nudgeCategory && /review|comment/i.test(nudgeCategory))
    ) {
      return "changes_requested"
    }
    if (observation.ci.summary === "pending") return "ci_pending"
    if (observation.review.decision === "approved") {
      return observation.mergeability.mergeable ? "mergeable" : "approved"
    }
    return "review_pending"
  }
  return derivedStatus
}

function truncateSafeSnippet(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim()
  const clipped = clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
  const redacted = redactText(normalizeForRedaction(clipped)).redacted
  return hasNoLeakingPii(redacted) ? redacted : "[redacted]"
}

/** Build structured `NotificationRecord.meta` from a live `PrObservation`. */
export function buildPrStatusCardMeta(input: BuildPrStatusCardMetaInput): PrStatusCardMeta {
  const { observation } = input
  const forge: ForgeKind =
    input.forge ?? (/gitlab/i.test(observation.pr.url || "") ? "gitlab" : "github")

  const failedChecks = (observation.ci.failedChecks ?? []).slice(0, 6).map((check) => ({
    name: check.name,
    ...(check.conclusion ? { conclusion: check.conclusion } : {}),
    ...(check.url ? { url: check.url } : {}),
    ...(check.logTail ? { logTail: truncateSafeSnippet(check.logTail, 220) } : {}),
  }))

  const unresolvedThreads = (observation.review.threads ?? [])
    .filter((thread) => !thread.resolved)
    .slice(0, 5)
    .map((thread) => {
      const first = thread.comments?.[0]
      return {
        ...(thread.path ? { path: thread.path } : {}),
        ...(typeof thread.line === "number" ? { line: thread.line } : {}),
        ...(first?.author ? { author: first.author } : {}),
        body: truncateSafeSnippet(first?.body ?? "", 180),
      }
    })
    .filter((thread) => thread.body.length > 0 || Boolean(thread.path))

  return {
    cardKind: "pr_status",
    forge,
    derivedStatus: normalizePrCardStatus(input.derivedStatus, observation, input.nudge?.category),
    repo: observation.repo,
    prNumber: observation.pr.number,
    title: observation.pr.title,
    ...(observation.pr.url ? { url: observation.pr.url } : {}),
    ...(observation.pr.sourceBranch ? { sourceBranch: observation.pr.sourceBranch } : {}),
    ...(observation.pr.targetBranch ? { targetBranch: observation.pr.targetBranch } : {}),
    ...(observation.pr.headSha ? { headSha: observation.pr.headSha.slice(0, 7) } : {}),
    additions: observation.pr.additions,
    deletions: observation.pr.deletions,
    ...(observation.pr.author ? { author: observation.pr.author } : {}),
    ciSummary: observation.ci.summary,
    failedChecks,
    reviewDecision: observation.review.decision,
    unresolvedThreads,
    mergeableState: observation.mergeability.state,
    ...(input.nudge ? { nudge: input.nudge } : {}),
    ...(input.linkedIssueIdentifier ? { linkedIssueIdentifier: input.linkedIssueIdentifier } : {}),
    ...(input.mergeMethod ? { mergeMethod: input.mergeMethod } : {}),
    ...(input.mergeCommitSha ? { mergeCommitSha: input.mergeCommitSha.slice(0, 7) } : {}),
    ...(input.runHref ? { runHref: input.runHref } : {}),
  }
}

export type StackDeliveryCardState =
  | "awaiting_approval"
  | "publishing"
  | "completed"
  | "partial_failed"
  | "revision_changed"
  | "refused"

export interface StackDeliveryLayerItem {
  index: number
  repo: string
  sourceBranch: string
  targetBranch: string
  additions?: number
  deletions?: number
  status: "pending" | "publishing" | "published" | "failed" | "paused"
  pullRequestNumber?: number
  error?: string
}

export interface StackDeliveryCardMeta {
  cardKind: "stack_delivery_approval"
  forge: ForgeKind
  state: StackDeliveryCardState
  teamName: string
  runId?: string
  layers: StackDeliveryLayerItem[]
  failureDetail?: string
  approvedSha?: string
  currentSha?: string
  compareUrl?: string
  workbenchHref?: string
}

export function buildStackDeliveryCardMeta(
  input: Omit<StackDeliveryCardMeta, "cardKind">
): StackDeliveryCardMeta {
  return {
    cardKind: "stack_delivery_approval",
    ...input,
    layers: input.layers.slice(0, 10),
  }
}
