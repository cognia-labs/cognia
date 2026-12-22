"use client"

/**
 * The team files request centre (ADR-0262): the access requests this person
 * can decide, across every workspace, and what became of the ones they made.
 * Reads the same requests the share dialog shows for one file; nothing here is
 * kept on this device.
 */

import { useMemo, useState } from "react"
import Link from "next/link"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"
import { FileIcon, FolderIcon, InboxIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { usePersonNames } from "@/hooks/team-files/use-person-names"
import { useServerRead } from "@/hooks/team-files/use-server-read"
import { useTeamFilesSession } from "@/hooks/team-files/use-team-files-client"
import { useTeamWorkspaces } from "@/hooks/team-files/use-team-workspaces"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import {
  accessRequestHref,
  loadAccessRequests,
  type WorkspaceAccessRequest,
} from "@/lib/team-files/access-requests"
import { teamFilesErrorCode } from "@/lib/team-files/files-entries"
import type { TeamFileAccessRequestStatus } from "@/types/team-files"

import { AccessRequestReview, type AccessRequestDecision } from "./access-request-review"
import { ServerList } from "./server-list"

export type AccessRequestsTab = "review" | "mine"

export interface TeamAccessRequestsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The list to start on. */
  initialTab?: AccessRequestsTab
  /** Override collaboration context resolution (tests). */
  resolveContext?: () => Promise<CurrentCollabContext | null>
}

const STATUS_VARIANT: Record<TeamFileAccessRequestStatus, "secondary" | "default" | "outline"> = {
  pending: "secondary",
  approved: "default",
  denied: "outline",
}

export function TeamAccessRequestsDialog(props: TeamAccessRequestsDialogProps) {
  const t = useTranslations("teamFiles")
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent
        className="max-h-[85vh] max-w-lg overflow-y-auto"
        data-testid="team-access-requests-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <InboxIcon className="size-4" aria-hidden />
            {t("requests.title")}
          </DialogTitle>
          <DialogDescription>{t("requests.description")}</DialogDescription>
        </DialogHeader>
        {/* Mounted per opening, so each one starts from what the server says now. */}
        <AccessRequests {...props} />
      </DialogContent>
    </Dialog>
  )
}

function AccessRequests({
  onOpenChange,
  initialTab = "review",
  resolveContext,
}: TeamAccessRequestsDialogProps) {
  const t = useTranslations("teamFiles")
  const tFiles = useTranslations("files")
  const deps = resolveContext ? { resolveContext } : {}
  const session = useTeamFilesSession(deps)
  const { view, retry } = useTeamWorkspaces(deps)
  const [tab, setTab] = useState<AccessRequestsTab>(initialTab)
  const [reviewingId, setReviewingId] = useState<string | null>(null)

  const workspaces = view.status === "ready" ? view.workspaces : null
  const read = useServerRead(
    useMemo(
      () =>
        session && workspaces
          ? () => loadAccessRequests(session.client, session.userId, workspaces)
          : null,
      [session, workspaces]
    )
  )
  // The workspaces are read first; failing there is failing to read this list.
  const listed =
    view.status === "error"
      ? { ...read, error: "team_files_unavailable", pending: false, reload: retry }
      : read
  const signedOut = session === null || view.status === "signed-out"
  const names = usePersonNames(read.value?.toReview.map((request) => request.requesterUserId) ?? [])
  const codeText = (code: string) =>
    tFiles.has(`errors.${code}`) ? tFiles(`errors.${code}`) : tFiles("errors.unknown")

  const review = async (request: WorkspaceAccessRequest, decision: AccessRequestDecision) => {
    if (!session) return
    setReviewingId(request.id)
    try {
      await session.client.reviewAccessRequest(request.workspaceId, request.id, decision)
      toast.success(
        decision.decision === "approve" ? t("access.requestApproved") : t("access.requestDenied")
      )
    } catch (error) {
      toast.error(codeText(teamFilesErrorCode(error)))
    } finally {
      setReviewingId(null)
      // Also after a refusal: somebody else may have decided it meanwhile.
      read.reload()
    }
  }

  const close = () => onOpenChange(false)
  const count = read.value?.toReview.length ?? 0

  return (
    <Tabs value={tab} onValueChange={(value) => setTab(value as AccessRequestsTab)}>
      <TabsList>
        <TabsTrigger value="review" data-testid="team-requests-tab-review">
          {t("requests.tabs.review")}
          {count > 0 ? (
            <Badge variant="secondary" className="ml-1.5 h-4 px-1 text-[10px]">
              {count}
            </Badge>
          ) : null}
        </TabsTrigger>
        <TabsTrigger value="mine" data-testid="team-requests-tab-mine">
          {t("requests.tabs.mine")}
        </TabsTrigger>
      </TabsList>

      {read.value && read.value.unread.length > 0 ? (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="team-requests-unread">
          {t("requests.unread", { workspaces: read.value.unread.join(", ") })}
        </p>
      ) : null}

      <TabsContent value="review" className="mt-3 flex flex-col gap-2">
        <ServerList
          read={{ ...listed, value: read.value?.toReview }}
          testId="team-requests-review"
          emptyText={t("requests.noneToReview")}
          signedOut={signedOut}
          codeText={codeText}
        >
          {(items) => (
            <ul className="flex flex-col gap-2" data-testid="team-requests-review-list">
              {items.map((request) => (
                <li key={request.id} data-testid={`team-requests-review-${request.id}`}>
                  <AccessRequestReview
                    request={request}
                    requesterName={names.get(request.requesterUserId)}
                    resource={<RequestedResource request={request} onOpen={close} />}
                    busy={reviewingId !== null}
                    onDecide={(decision) => void review(request, decision)}
                  />
                </li>
              ))}
            </ul>
          )}
        </ServerList>
      </TabsContent>

      <TabsContent value="mine" className="mt-3 flex flex-col gap-2">
        <ServerList
          read={{ ...listed, value: read.value?.mine }}
          testId="team-requests-mine"
          emptyText={t("requests.noneMine")}
          signedOut={signedOut}
          codeText={codeText}
        >
          {(items) => (
            <ul className="flex flex-col gap-2" data-testid="team-requests-mine-list">
              {items.map((request) => (
                <li
                  key={request.id}
                  className="flex flex-col gap-1 rounded-md border p-3 text-sm"
                  data-testid={`team-requests-mine-${request.id}`}
                >
                  <MyRequest request={request} onOpen={close} />
                </li>
              ))}
            </ul>
          )}
        </ServerList>
      </TabsContent>
    </Tabs>
  )
}

/** What was asked for, opening it where it still has a place. */
function RequestedResource({
  request,
  onOpen,
}: {
  request: WorkspaceAccessRequest
  onOpen: () => void
}) {
  const t = useTranslations("teamFiles")
  const href = accessRequestHref(request)
  const Icon = request.resourceKind === "folder" ? FolderIcon : FileIcon
  const label = `${request.workspaceName} / ${request.resourcePath ?? t("requests.gone")}`
  return (
    <span className="mt-1 flex min-w-0 items-center gap-1.5 text-xs">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      {href ? (
        <Link
          href={href}
          onClick={onOpen}
          title={label}
          className="truncate rounded-sm underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60"
          data-testid={`team-requests-open-${request.id}`}
        >
          {label}
        </Link>
      ) : (
        <span className="truncate text-muted-foreground" title={label}>
          {label}
        </span>
      )}
    </span>
  )
}

function MyRequest({ request, onOpen }: { request: WorkspaceAccessRequest; onOpen: () => void }) {
  const t = useTranslations("teamFiles")
  const format = useFormatter()
  const date = (at: number) => format.dateTime(at, { dateStyle: "medium" })
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={STATUS_VARIANT[request.status]}>
          {t(`requests.status.${request.status}`)}
        </Badge>
        <Badge variant="outline">{t(`access.permissions.${request.requestedPermission}`)}</Badge>
        <span className="text-xs text-muted-foreground">
          {request.reviewedAt !== undefined
            ? t("requests.decidedOn", { date: date(request.reviewedAt) })
            : t("requests.askedOn", { date: date(request.createdAt) })}
        </span>
      </div>
      <RequestedResource request={request} onOpen={onOpen} />
      {request.reviewNote ? (
        <p className="text-xs break-words" data-testid={`team-requests-note-${request.id}`}>
          {t("requests.note", { note: request.reviewNote })}
        </p>
      ) : null}
    </>
  )
}
