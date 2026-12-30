"use client"

/**
 * Names for what plugins declare: event types, inbox views and actions. The
 * bundled GitHub integration is named in the user's language; any other keeps
 * the words of its own manifest.
 */

import { useMemo, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

import {
  getIntegrationRegistryRevision,
  listRegisteredIntegrationEntries,
  subscribeIntegrationRegistry,
} from "@/lib/integrations/registry"
import { GITHUB_PLUGIN_ID } from "@/lib/integrations/github-account"
import type { IntegrationActionDef } from "@cognia/plugin-contract/types/plugin/plugin-integration"

export type IntegrationEntry = ReturnType<typeof listRegisteredIntegrationEntries>[number]
type Owned = { pluginId: string; integrationId: string }

const GITHUB_EVENTS = {
  "check_run.completed": "checkRunCompleted",
  "github_app_authorization.revoked": "githubAppAuthorizationRevoked",
  "installation.created": "installationCreated",
  "installation.deleted": "installationDeleted",
  "installation.new_permissions_accepted": "installationPermissionsAccepted",
  "installation.suspend": "installationSuspended",
  "installation.unsuspend": "installationUnsuspended",
  "installation_repositories.added": "repositoriesAdded",
  "installation_repositories.removed": "repositoriesRemoved",
  "issue_comment.created": "issueCommentCreated",
  "issue_comment.edited": "issueCommentEdited",
  "issue_comment.deleted": "issueCommentDeleted",
  "issues.unassigned": "issueUnassigned",
  "issues.milestoned": "issueMilestoned",
  "issues.demilestoned": "issueDemilestoned",
  "issues.transferred": "issueTransferred",
  "issues.deleted": "issueDeleted",
  "pull_request.assigned": "pullRequestAssigned",
  "pull_request.unassigned": "pullRequestUnassigned",
  "pull_request.review_request_removed": "pullRequestReviewRequestRemoved",
  "pull_request_review_comment.created": "reviewCommentCreated",
  "pull_request_review_comment.edited": "reviewCommentEdited",
  "pull_request_review_comment.deleted": "reviewCommentDeleted",
  "status.received": "statusReceived",
  "create.received": "refCreated",
  "delete.received": "refDeleted",
  "release.created": "releaseCreated",
  "issues.assigned": "issueAssigned",
  "issues.closed": "issueClosed",
  "issues.labeled": "issueLabeled",
  "issues.opened": "issueOpened",
  "pull_request.closed": "pullRequestClosed",
  "pull_request.opened": "pullRequestOpened",
  "pull_request.review_requested": "pullRequestReviewRequested",
  "pull_request.synchronize": "pullRequestSynchronized",
  "pull_request_review.submitted": "pullRequestReviewSubmitted",
  "push.received": "pushReceived",
  "release.published": "releasePublished",
} as const

const GITHUB_VIEWS = {
  "issue-comment-thread": "issueCommentThread",
  "issue-thread": "issueThread",
  "pull-request-thread": "pullRequestThread",
} as const

const GITHUB_ACTIONS = [
  "openPr",
  "closePr",
  "mergePr",
  "reviewPr",
  "reviewPrInline",
  "commentPr",
  "commentIssue",
  "replyToReviewComment",
  "updateComment",
  "labelIssue",
  "closeIssue",
  "updateIssue",
  "createIssue",
  "getIssue",
  "getPullRequest",
  "getCommitStatus",
  "listIssueComments",
  "searchIssues",
  "createRelease",
  "generateChangelog",
  "pushTag",
  "runIssueLoop",
] as const

/** The integrations that run now, and again whenever a plugin starts or stops. */
export function useIntegrationEntries(): IntegrationEntry[] {
  const revision = useSyncExternalStore(
    subscribeIntegrationRegistry,
    getIntegrationRegistryRevision,
    () => 0
  )
  return useMemo(() => {
    void revision
    return listRegisteredIntegrationEntries()
  }, [revision])
}

export function integrationEntryOf(
  entries: readonly IntegrationEntry[],
  row: Owned
): IntegrationEntry | undefined {
  return entries.find(
    (entry) => entry.pluginId === row.pluginId && entry.definition.id === row.integrationId
  )
}

export function useIntegrationLabels() {
  const t = useTranslations("integrations")
  return useMemo(
    () => ({
      /** What the service is used for, in the words of the page or of its manifest. */
      service({ pluginId, definition }: IntegrationEntry): string | undefined {
        return pluginId === GITHUB_PLUGIN_ID ? t("githubSummary") : definition.description
      },
      event(entry: IntegrationEntry | undefined, eventType: string): string {
        const known =
          entry?.pluginId === GITHUB_PLUGIN_ID &&
          GITHUB_EVENTS[eventType as keyof typeof GITHUB_EVENTS]
        if (known) return t(`subscriptions.eventLabels.${known}`)
        return entry?.definition.eventTypes.find(({ id }) => id === eventType)?.label ?? eventType
      },
      inboxView(entry: IntegrationEntry | undefined, viewId: string): string {
        const known =
          entry?.pluginId === GITHUB_PLUGIN_ID && GITHUB_VIEWS[viewId as keyof typeof GITHUB_VIEWS]
        if (known) return t(`subscriptions.projectionLabels.${known}`)
        return entry?.definition.inboxProjections?.find(({ id }) => id === viewId)?.label ?? viewId
      },
      action(
        action: Pick<IntegrationActionDef, "label" | "operationId"> | undefined,
        id: string
      ): string {
        const known = GITHUB_ACTIONS.find((name) => action?.operationId === `github.${name}`)
        return known ? t(`approvals.actions.${known}`) : (action?.label ?? id)
      },
    }),
    [t]
  )
}

export type IntegrationLabels = ReturnType<typeof useIntegrationLabels>
