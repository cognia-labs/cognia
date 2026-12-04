"use client"

/**
 * The shared issues of a workspace this person has no folder for (F30).
 *
 * Read off the collaboration issue mirror for that org and workspace, newest
 * first. Read-only on purpose: the board (`/issues`) is scoped to a local
 * workspace, so the shared view lists what is happening rather than opening a
 * board that could not show the rows it was opened for.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import { CircleDotIcon } from "lucide-react"

import { IssueStatusIcon } from "@/components/issues/issue-glyphs"
import { ConsoleSection } from "@/components/surface/console-section"
import { Skeleton } from "@/components/ui/skeleton"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { listCollabIssues } from "@/lib/db/collab-issue-mirror"
import type { CollabIssueMirrorRow } from "@/lib/db/collab-issue-mirror-types"
import { collabIssueIdentifier } from "@/lib/issues/sources/collab-source"

/** Enough to say what is moving; the rest is a count. */
export const SHARED_ISSUES_SHOWN = 20

export interface SharedWorkspaceIssuesProps {
  orgId: string
  workspaceId: string
}

export function SharedWorkspaceIssues({ orgId, workspaceId }: SharedWorkspaceIssuesProps) {
  const t = useTranslations("workspace.shared")
  const tIssues = useTranslations("issues")
  const rows = useClientLiveQuery<CollabIssueMirrorRow[] | undefined>(
    () => listCollabIssues({ orgId, workspaceId }),
    [orgId, workspaceId],
    undefined
  )
  const newest = useMemo(
    () =>
      [...(rows ?? [])].sort(
        (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id)
      ),
    [rows]
  )
  const shown = newest.slice(0, SHARED_ISSUES_SHOWN)
  const hidden = newest.length - shown.length

  return (
    <ConsoleSection
      id="shared-issues"
      pane="workspace-pane"
      idPrefix="workspace-section"
      icon={CircleDotIcon}
      title={t("issuesTitle")}
      meta={rows?.length}
      description={t("issuesDescription")}
    >
      {rows === undefined ? (
        <Skeleton className="h-9 w-full" data-testid="shared-workspace-issues-loading" />
      ) : rows.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="shared-workspace-issues-empty">
          {t("issuesEmpty")}
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          <ul className="flex flex-col gap-1" data-testid="shared-workspace-issues">
            {shown.map((issue) => (
              <li
                key={issue.id}
                className="flex min-w-0 items-center gap-2 rounded-control border px-3 py-2 text-sm"
                data-testid={`shared-workspace-issue-${issue.id}`}
              >
                <IssueStatusIcon status={issue.status} />
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                  {collabIssueIdentifier(issue.id)}
                </span>
                <span className="min-w-0 flex-1 truncate" title={issue.title}>
                  {issue.title}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {tIssues(`status.${issue.status}`)}
                </span>
              </li>
            ))}
          </ul>
          {hidden > 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="shared-workspace-issues-more">
              {t("issuesMore", { count: hidden })}
            </p>
          ) : null}
        </div>
      )}
    </ConsoleSection>
  )
}
