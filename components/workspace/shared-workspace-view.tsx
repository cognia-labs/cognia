"use client"

/**
 * `/workspace/shared?org=…&id=…`: a shared workspace this person can see but
 * has no folder for on this device.
 *
 * An invitee holds a seat on the collaboration plane and no local `projects`
 * row, so `/workspace` (the active local workspace) can never be about it.
 * This view is: who has access and why, the roster, recent activity, the
 * shared issues and the shared conversations, all read from the server's
 * answers and their local mirrors. Nothing here edits the workspace itself;
 * member management keeps the server's own gate (`WorkspaceMembers`), and
 * local tools (files, terminal, agents) need a folder this device does not
 * have.
 *
 * The org is part of the address because the server keys a workspace by
 * `(org_id, id)`: a link for another org's workspace says so instead of
 * showing whatever this org holds under the same id. A workspace a local row
 * stands for opens as itself.
 */

import type { ReactNode } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { ArchiveIcon, CloudIcon, InfoIcon, UsersRoundIcon } from "lucide-react"

import {
  FeaturePageHeader,
  type FeatureHeaderStatus,
} from "@/components/feature-shell/feature-page-header"
import { FeaturePageShell } from "@/components/feature-shell/feature-page-shell"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { useCollabFeature } from "@/hooks/collab/use-collab-feature"
import { useCurrentCollabOrgId } from "@/hooks/collab/use-current-collab-org"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { sharedWorkspaceStateOf, type SharedWorkspaceState } from "@/lib/collab/shared-workspaces"
import { getCollabWorkspace, removeCollabWorkspace } from "@/lib/db/collab-workspace-mirror"
import type { CollabWorkspaceMirrorRow } from "@/lib/db/collab-workspace-mirror-types"
import { getOrg } from "@/lib/db/identity"
import { filesLocationHref } from "@/lib/files-library/deep-link"
import { requestWorkspaceDialog } from "@/lib/workspace/workspace-dialog-request"
import { useProjectStore } from "@/stores/project/project-store"

import { MyAccessRequests } from "./my-access-requests"
import { RunGrants } from "./run-grants"
import { SharedWorkspaceConversations } from "./shared-workspace-conversations"
import { SharedWorkspaceIssues } from "./shared-workspace-issues"
import { WorkspaceAccessSummary } from "./workspace-access-summary"
import { WorkspaceActivity } from "./workspace-activity"
import { WorkspaceMembers } from "./workspace-members"

export interface SharedWorkspaceViewProps {
  /** From `?org=`. */
  orgId: string | null
  /** From `?id=`. */
  workspaceId: string | null
  renewal?: { userId: string; end: number }
  /** Open for somebody who came to decide a request for access. */
  reviewing?: boolean
  /** Without a workspace: the requests for access this person made. */
  ownRequests?: boolean
}

const STATE_STATUS_TONE: Record<
  Exclude<SharedWorkspaceState, "active">,
  FeatureHeaderStatus["tone"]
> = {
  archived: "neutral",
  retired: "warning",
}

export function SharedWorkspaceView({
  orgId,
  workspaceId,
  renewal,
  reviewing = false,
  ownRequests = false,
}: SharedWorkspaceViewProps) {
  const t = useTranslations("workspace.shared")
  const router = useRouter()
  const currentOrgId = useCurrentCollabOrgId()
  const local = useProjectStore((state) =>
    workspaceId ? state.projects.find((project) => project.id === workspaceId) : undefined
  )
  // Unknown (an older server, offline) keeps the entry: the server decides there.
  const teamFiles = useCollabFeature("team-files", workspaceId)
  const setActiveProject = useProjectStore((state) => state.setActiveProject)
  const row = useClientLiveQuery<CollabWorkspaceMirrorRow | null | undefined>(
    async () =>
      orgId && workspaceId ? ((await getCollabWorkspace(orgId, workspaceId)) ?? null) : null,
    [orgId, workspaceId],
    undefined
  )
  const orgName = useClientLiveQuery<string | null | undefined>(
    async () => (orgId ? ((await getOrg(orgId))?.displayName ?? null) : null),
    [orgId],
    undefined
  )

  const listsOwnRequests = ownRequests && !workspaceId
  if (!orgId || (!workspaceId && !listsOwnRequests)) {
    return (
      <SharedWorkspaceNotice
        testId="shared-workspace-invalid"
        title={t("invalidTitle")}
        description={t("invalidDescription")}
      />
    )
  }
  if (currentOrgId === undefined || row === undefined) {
    return (
      <div className="flex flex-col gap-3 p-4" data-testid="shared-workspace-loading">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-32 w-full" />
      </div>
    )
  }
  if (currentOrgId === null) {
    return (
      <SharedWorkspaceNotice
        testId="shared-workspace-no-org"
        title={t("noOrgTitle")}
        description={t("noOrgDescription")}
        action={
          <Button asChild variant="outline" size="sm">
            <Link href="/settings?section=companion">{t("configure")}</Link>
          </Button>
        }
      />
    )
  }
  if (currentOrgId !== orgId) {
    return (
      <SharedWorkspaceNotice
        testId="shared-workspace-other-org"
        title={t("otherOrgTitle")}
        description={t("otherOrgDescription", { org: orgName ?? orgId })}
      />
    )
  }
  if (!workspaceId) {
    return (
      <SharedWorkspaceNotice
        testId="shared-workspace-own-requests"
        title={t("ownRequestsTitle")}
        description={t("ownRequestsDescription")}
        action={<MyAccessRequests key={orgId} orgId={orgId} workspaceId={null} />}
      />
    )
  }
  if (local && !((renewal || reviewing) && row)) {
    // Already on this device: its own page is where it lives.
    return (
      <SharedWorkspaceNotice
        testId="shared-workspace-local"
        title={t("localTitle", { name: local.name })}
        description={t(local.isArchived ? "localArchived" : "localDescription")}
        action={
          <Button
            size="sm"
            onClick={() => {
              if (local.isArchived) {
                requestWorkspaceDialog("manage", { workspaceId: local.id })
                return
              }
              setActiveProject(local.id)
              if (useProjectStore.getState().activeProjectId === local.id) router.push("/workspace")
            }}
            data-testid="shared-workspace-open-local"
          >
            {t(local.isArchived ? "manageLocal" : "openLocal")}
          </Button>
        }
      />
    )
  }
  if (row === null) {
    return (
      <SharedWorkspaceNotice
        testId="shared-workspace-gone"
        title={t("goneTitle")}
        description={t("goneDescription")}
        action={
          <MyAccessRequests
            key={JSON.stringify([orgId, workspaceId])}
            orgId={orgId}
            workspaceId={workspaceId}
          />
        }
      />
    )
  }

  const state = sharedWorkspaceStateOf(row)
  const status: FeatureHeaderStatus | undefined =
    state === "active"
      ? undefined
      : {
          label: t(`state.${state}`),
          tone: STATE_STATUS_TONE[state],
          title: t(`stateNote.${state}`),
          testId: "shared-workspace-state",
        }

  return (
    <FeaturePageShell
      storageId="workspace-shared"
      header={
        <FeaturePageHeader
          variant="management"
          back={{ label: t("back"), href: "/workspace", testId: "shared-workspace-back" }}
          title={row.name}
          description={t("description")}
          context={orgName ?? undefined}
          status={status}
          testId="shared-workspace-header"
          secondaryActions={
            teamFiles.canRead
              ? [
                  {
                    id: "team-files",
                    label: t("teamFiles"),
                    icon: CloudIcon,
                    href: filesLocationHref({
                      section: { kind: "team", workspaceId, path: "" },
                    }),
                    testId: "shared-workspace-team-files",
                  },
                ]
              : []
          }
        />
      }
    >
      <div
        className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-6"
        data-testid="shared-workspace-view"
      >
        <div className="@container/workspace-pane flex flex-col gap-3.5">
          <Alert data-testid="shared-workspace-read-only">
            {state === "active" ? <InfoIcon aria-hidden /> : <ArchiveIcon aria-hidden />}
            <AlertTitle>{t("readOnlyTitle")}</AlertTitle>
            <AlertDescription>
              {state === "active" ? t("readOnlyDescription") : t(`stateNote.${state}`)}
            </AlertDescription>
          </Alert>
          <div className="grid items-start gap-3.5 @3xl/workspace-pane:grid-cols-2">
            <WorkspaceAccessSummary workspaceId={workspaceId} />
            <WorkspaceMembers
              key={JSON.stringify([orgId, workspaceId, renewal])}
              renewal={renewal}
              workspaceId={workspaceId}
              onLeft={() => {
                // Drop the local mirror immediately so the read-only shared view
                // transitions away from stale membership data without waiting for
                // the background collab refresh.
                void removeCollabWorkspace(orgId, workspaceId).catch(() => undefined)
              }}
            />
            <RunGrants key={workspaceId} orgId={orgId} workspaceId={workspaceId} />
            <WorkspaceActivity workspaceId={workspaceId} />
            <SharedWorkspaceIssues orgId={orgId} workspaceId={workspaceId} />
            <SharedWorkspaceConversations orgId={orgId} workspaceId={workspaceId} />
          </div>
        </div>
      </div>
    </FeaturePageShell>
  )
}

function SharedWorkspaceNotice({
  testId,
  title,
  description,
  action,
}: {
  testId: string
  title: string
  description: string
  action?: ReactNode
}) {
  const t = useTranslations("workspace.shared")
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-4">
      <Empty className="max-w-md" data-testid={testId}>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <UsersRoundIcon aria-hidden />
          </EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <div className="flex flex-wrap justify-center gap-2">
            {action}
            <Button asChild variant="ghost" size="sm">
              <Link href="/workspace">{t("back")}</Link>
            </Button>
          </div>
        </EmptyContent>
      </Empty>
    </div>
  )
}
