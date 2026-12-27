import type { IntegrationActionJob } from "@cognia/plugin-contract/types/plugin/plugin-integration"

/**
 * How long GitHub Delivery's `createIssue` recognises the issue an earlier
 * attempt opened. It looks 15 minutes back from the retry; the difference is
 * clock skew between this host and GitHub.
 */
const CREATE_ISSUE_LOOKUP_MS = 10 * 60_000

/**
 * Whether running this job again begins by looking for what an earlier attempt
 * wrote, so that a write whose answer was lost is found instead of repeated.
 *
 * True only for the GitHub Delivery inputs whose handler does that lookup: a
 * comment carrying its output marker, an edit of a marked comment, a review
 * pinned to a commit, a pull request pinned to its base, an issue opened
 * minutes ago, and the Issue Loop with its checkpoints. For every other write
 * running it again means sending it again.
 */
export function looksUpEarlierWrite(
  job: Pick<
    IntegrationActionJob,
    "pluginId" | "integrationId" | "actionId" | "input" | "remoteWriteStartedAt"
  >,
  now = Date.now()
): boolean {
  if (job.pluginId !== "github-delivery" || job.integrationId !== "github") return false
  switch (job.actionId) {
    case "commentIssue":
    case "commentPr":
    case "replyToReviewComment":
    case "updateComment":
      return typeof job.input.marker === "string"
    case "reviewPr":
    case "reviewPrInline":
      return typeof job.input.commitId === "string"
    case "openPr":
      return typeof job.input.expectedBaseSha === "string"
    case "createIssue":
      return (
        typeof job.remoteWriteStartedAt === "string" &&
        now - Date.parse(job.remoteWriteStartedAt) < CREATE_ISSUE_LOOKUP_MS
      )
    case "runIssueLoop":
      return true
    default:
      return false
  }
}
