"use client"

/**
 * The team files request centre (ADR-0262): the access requests this person
 * can decide, across every workspace, and what became of the ones they made:
 * what was given can be less than was asked for, end earlier, and be changed or
 * taken back since. Reads the same requests the share dialog shows for one
 * file; nothing here is kept on this device.
 */

import { useState } from "react"
import Link from "next/link"
import { useFormatter, useNow, useTranslations } from "next-intl"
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
import { useAccessRequests } from "@/hooks/team-files/use-access-requests"
import { usePersonNames } from "@/hooks/team-files/use-person-names"
import { useTeamFilesContext } from "@/hooks/team-files/use-team-files-client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import {
  accessRequestHref,
  type AccessRequestList,
  type WorkspaceAccessRequest,
} from "@/lib/team-files/access-requests"
import { teamFilesErrorCode } from "@/lib/team-files/files-entries"
import { teamFilesSessionFor } from "@/lib/team-files/session"
import type { TeamFileAccessRequestStatus, TeamFileGrantPermission } from "@/types/team-files"

import { AccessRequestReview, type AccessRequestDecision } from "./access-request-review"
import { ServerList, ServerListMore } from "./server-list"

export interface TeamAccessRequestsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The list to start on. */
  initialTab?: AccessRequestList
  /** Override collaboration context resolution (tests). */
  resolveContext?: () => Promise<CurrentCollabContext | null>
}

const STATUS_VARIANT: Record<TeamFileAccessRequestStatus, "secondary" | "default" | "outline"> = {
  pending: "secondary",
  approved: "default",
  denied: "outline",
  closed: "outline",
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
  const context = useTeamFilesContext(resolveContext ? { resolveContext } : {})
  const [tab, setTab] = useState<AccessRequestList>(initialTab)
  const [reviewingId, setReviewingId] = useState<string | null>(null)

  const toReview = useAccessRequests(context, "review")
  const mine = useAccessRequests(tab === "mine" ? context : null, "mine")
  const unread = (tab === "mine" ? mine : toReview).unread
  const signedOut = context === null
  const names = usePersonNames(toReview.value?.map((request) => request.requesterUserId) ?? [])
  const codeText = (code: string) =>
    tFiles.has(`errors.${code}`) ? tFiles(`errors.${code}`) : tFiles("errors.unknown")

  const review = async (request: WorkspaceAccessRequest, decision: AccessRequestDecision) => {
    if (!context) return
    setReviewingId(request.id)
    try {
      await teamFilesSessionFor(context).client.reviewAccessRequest(
        request.workspaceId,
        request.id,
        decision
      )
      toast.success(
        decision.decision === "approve" ? t("access.requestApproved") : t("access.requestDenied")
      )
    } catch (error) {
      toast.error(codeText(teamFilesErrorCode(error)))
    } finally {
      setReviewingId(null)
      // Also after a refusal: somebody else may have decided it meanwhile.
      toReview.reload()
    }
  }

  const close = () => onOpenChange(false)

  return (
    <Tabs value={tab} onValueChange={(value) => setTab(value as AccessRequestList)}>
      <TabsList>
        <TabsTrigger value="review" data-testid="team-requests-tab-review">
          {t("requests.tabs.review")}
          {toReview.total > 0 ? (
            <Badge variant="secondary" className="ml-1.5 h-4 px-1 text-[10px]">
              {toReview.total}
            </Badge>
          ) : null}
        </TabsTrigger>
        <TabsTrigger value="mine" data-testid="team-requests-tab-mine">
          {t("requests.tabs.mine")}
        </TabsTrigger>
      </TabsList>

      {unread.length > 0 ? (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="team-requests-unread">
          {t("requests.unread", { workspaces: unread.join(", ") })}
        </p>
      ) : null}

      <TabsContent value="review" className="mt-3 flex flex-col gap-2">
        <ServerList
          read={toReview}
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
        <ServerListMore list={toReview} testId="team-requests-review" codeText={codeText} />
      </TabsContent>

      <TabsContent value="mine" className="mt-3 flex flex-col gap-2">
        <ServerList
          read={mine}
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
        <ServerListMore list={mine} testId="team-requests-mine" codeText={codeText} />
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
  const place = `${request.workspaceName} / ${request.resourcePath ?? t("requests.gone")}`
  const label = request.resourceTrashed ? t("requests.inTrash", { place }) : place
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
        <Badge variant="outline">
          {t("requests.asked", {
            permission: t(`access.permissions.${request.requestedPermission}`),
          })}
        </Badge>
        <span className="text-xs text-muted-foreground">
          {request.reviewedAt !== undefined
            ? t("requests.decidedOn", { date: date(request.reviewedAt) })
            : t("requests.askedOn", { date: date(request.createdAt) })}
        </span>
      </div>
      <RequestedResource request={request} onOpen={onOpen} />
      <GivenAccess request={request} />
      {request.status === "closed" ? (
        <p className="text-xs text-muted-foreground">{t("requests.closed")}</p>
      ) : null}
      {request.reviewNote ? (
        <p className="text-xs break-words" data-testid={`team-requests-note-${request.id}`}>
          {t("requests.note", { note: request.reviewNote })}
        </p>
      ) : null}
    </>
  )
}

/** What an approval gave, and what is left of it now. */
function GivenAccess({ request }: { request: WorkspaceAccessRequest }) {
  const t = useTranslations("teamFiles")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 }).getTime()
  if (request.status !== "approved" || !request.grantedPermission) return null
  const date = (at: number) => format.dateTime(at, { dateStyle: "medium" })
  const terms = (permission: TeamFileGrantPermission, expiresAt: number | undefined) =>
    expiresAt === undefined
      ? t("requests.terms.open", { permission: t(`access.permissions.${permission}`) })
      : t("requests.terms.until", {
          permission: t(`access.permissions.${permission}`),
          date: date(expiresAt),
        })
  const { grant, grantedPermission, grantedExpiresAt } = request
  const end = grant ? grant.expiresAt : grantedExpiresAt
  const since =
    grant?.revokedAt !== undefined
      ? t("requests.since.revoked", { date: date(grant.revokedAt) })
      : end !== undefined && end <= now
        ? t("requests.since.ended", { date: date(end) })
        : grant && (grant.permission !== grantedPermission || grant.expiresAt !== grantedExpiresAt)
          ? t("requests.since.changed", { terms: terms(grant.permission, grant.expiresAt) })
          : null
  return (
    <p className="text-xs" data-testid={`team-requests-given-${request.id}`}>
      {t("requests.given", { terms: terms(grantedPermission, grantedExpiresAt) })}
      {since ? <span className="block text-muted-foreground">{since}</span> : null}
    </p>
  )
}
