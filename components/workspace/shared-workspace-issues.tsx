"use client"

/**
 * The shared issues of a workspace this person has no folder for.
 *
 * Read off the collaboration issue mirror for that org and workspace, newest
 * first, a page at a time. Read-only on purpose: the board (`/issues`) is
 * scoped to a local workspace, so an issue opens beside this list, in the
 * board's own detail panel with nothing to edit, rather than on a board that
 * could not show the row it was opened for.
 */

import { useState } from "react"
import dynamic from "next/dynamic"
import { useTranslations } from "next-intl"
import { ChevronRightIcon, CircleDotIcon } from "lucide-react"

import { IssueStatusIcon } from "@/components/issues/issue-glyphs"
import { ConsoleSection } from "@/components/surface/console-section"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import {
  getCollabIssue,
  readCollabIssuePreview,
  type CollabIssuePreview,
} from "@/lib/db/collab-issue-mirror"
import type { CollabIssueMirrorRow } from "@/lib/db/collab-issue-mirror-types"
import { collabIssueIdentifier, toUnifiedCollabIssue } from "@/lib/issues/sources/collab-source"
import { READ_ONLY_ISSUE_CAPABILITIES } from "@/types/issues/unified"

/** The board's detail panel is large, and most visits never open an issue. */
const IssueDetailPanel = dynamic(
  () => import("@/components/issues/issue-detail-panel").then((module) => module.IssueDetailPanel),
  { ssr: false }
)

/** Enough to say what is moving. */
export const SHARED_ISSUES_SHOWN = 20
/** How many more each "show more" adds. */
export const SHARED_ISSUES_PAGE = 50

export interface SharedWorkspaceIssuesProps {
  orgId: string
  workspaceId: string
}

export function SharedWorkspaceIssues(props: SharedWorkspaceIssuesProps) {
  // Another workspace starts from its first page, with nothing open.
  return <SharedIssueList key={JSON.stringify([props.orgId, props.workspaceId])} {...props} />
}

function SharedIssueList({ orgId, workspaceId }: SharedWorkspaceIssuesProps) {
  const t = useTranslations("workspace.shared")
  const tIssues = useTranslations("issues")
  const [limit, setLimit] = useState(SHARED_ISSUES_SHOWN)
  const preview = useClientLiveQuery<CollabIssuePreview | undefined>(
    () => readCollabIssuePreview({ orgId, workspaceId }, limit),
    [orgId, workspaceId, limit],
    undefined
  )
  // A longer page is a new query, which reads as `undefined` until it answers:
  // the rows already on screen stay, or the list would jump to its skeleton.
  const [lastPreview, setLastPreview] = useState(preview)
  if (preview !== undefined && preview !== lastPreview) setLastPreview(preview)
  const current = preview ?? lastPreview
  const shown = current?.rows ?? []
  const hidden = (current?.total ?? 0) - shown.length

  // Read from the mirror, not from the page: a pull that reorders the list
  // does not close what is being read, and one that removes the issue does.
  const [openId, setOpenId] = useState<string | null>(null)
  const opened = useClientLiveQuery<CollabIssueMirrorRow | undefined>(
    () => (openId ? getCollabIssue(openId) : Promise.resolve(undefined)),
    [openId],
    undefined
  )
  const openIssue =
    opened && opened.id === openId && opened.orgId === orgId && opened.workspaceId === workspaceId
      ? opened
      : undefined

  return (
    <ConsoleSection
      id="shared-issues"
      pane="workspace-pane"
      idPrefix="workspace-section"
      icon={CircleDotIcon}
      title={t("issuesTitle")}
      meta={current?.total}
      description={t("issuesDescription")}
    >
      {current === undefined ? (
        <Skeleton className="h-9 w-full" data-testid="shared-workspace-issues-loading" />
      ) : shown.length === 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="shared-workspace-issues-empty">
          {t("issuesEmpty")}
        </p>
      ) : (
        <div className="flex flex-col gap-1">
          <ul className="flex flex-col gap-1" data-testid="shared-workspace-issues">
            {shown.map((issue) => (
              <li key={issue.id} data-testid={`shared-workspace-issue-${issue.id}`}>
                <button
                  type="button"
                  onClick={() => setOpenId(issue.id)}
                  className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-control border px-3 py-2 text-left text-sm outline-none transition-colors hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-11"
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
                  <ChevronRightIcon
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                </button>
              </li>
            ))}
          </ul>
          {hidden > 0 ? (
            <Button
              variant="ghost"
              size="sm"
              className="w-fit pointer-coarse:h-11"
              disabled={preview === undefined}
              onClick={() => setLimit((value) => value + SHARED_ISSUES_PAGE)}
              data-testid="shared-workspace-issues-more"
            >
              {t("issuesMore", { count: hidden })}
            </Button>
          ) : null}
        </div>
      )}
      <Sheet open={openIssue !== undefined} onOpenChange={(open) => !open && setOpenId(null)}>
        <SheetContent
          showCloseButton={false}
          className="w-full gap-0 p-0 sm:max-w-md"
          data-testid="shared-workspace-issue-detail"
        >
          <SheetTitle className="sr-only">{openIssue?.title}</SheetTitle>
          <SheetDescription className="sr-only">{t("issueReadOnly")}</SheetDescription>
          {openIssue ? (
            <IssueDetailPanel
              item={{
                ...toUnifiedCollabIssue(openIssue),
                capabilities: READ_ONLY_ISSUE_CAPABILITIES,
              }}
              onClose={() => setOpenId(null)}
            />
          ) : null}
        </SheetContent>
      </Sheet>
    </ConsoleSection>
  )
}
