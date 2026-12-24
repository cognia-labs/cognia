"use client"

/**
 * People asking for a seat, for whoever may give one: a workspace's managers
 * see its requests, an organization's owners and admins see all of them.
 *
 * Approving seats the person at once, with the role and end chosen here. What
 * was asked for is where the choice starts. Silent when nobody is waiting.
 */

import { useId, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { useAccessRequests } from "@/hooks/collab/use-access-requests"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  type MembershipAdminState,
} from "@/hooks/workspace/use-membership-admin"
import { workspaceRoleChoices } from "@/lib/collab/capabilities"
import type { CollabAccessRequest, ReviewCollabAccessRequestInput } from "@/lib/collab/client"
import type { WorkspaceRole } from "@/types/identity"

import { seatEndAt, SeatTermSelect, type SeatTerm } from "./seat-term-select"
import { MorePages, StaleAnswer } from "./server-list-notes"

export interface WorkspaceAccessRequestsProps {
  admin: Pick<
    MembershipAdminState,
    "status" | "context" | "workspaceId" | "authority" | "canManageWorkspace" | "canManageOrg"
  >
  /** What a request's workspace is called, where the list covers several. */
  workspaceName?: (workspaceId: string) => string
  /** Somebody was seated or refused. */
  onReviewed?: () => void
}

export function WorkspaceAccessRequests({
  admin,
  workspaceName,
  onReviewed,
}: WorkspaceAccessRequestsProps) {
  const t = useTranslations("workspace.members")
  const headingId = useId()
  const [busy, setBusy] = useState(false)
  const allowed =
    admin.status === "ready" && (admin.workspaceId ? admin.canManageWorkspace : admin.canManageOrg)
  const context = allowed ? admin.context : null
  const list = useAccessRequests(context, { mine: false, workspaceId: admin.workspaceId })
  const { requests, total, error, reload } = list

  const describe = (cause: unknown) => {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
    return t(key, values)
  }
  const review = async (request: CollabAccessRequest, input: ReviewCollabAccessRequestInput) => {
    if (!context) return
    setBusy(true)
    try {
      await context.client.reviewAccessRequest(context.orgId, request.id, input)
      toast.success(
        t(input.decision === "approve" ? "accessRequests.approved" : "accessRequests.denied")
      )
      onReviewed?.()
    } catch (cause) {
      toast.error(t("toast.failed"), { description: describe(cause) })
    } finally {
      setBusy(false)
      // A refusal can mean somebody else decided it first.
      reload()
    }
  }

  if (!context) return null
  if (error && !requests?.length) {
    return (
      <p role="alert" className="text-xs text-destructive" data-testid="access-requests-error">
        {t("accessRequests.failed", { message: describe(error) })}{" "}
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={reload}>
          {t("serverList.retry")}
        </Button>
      </p>
    )
  }
  if (!requests?.length) return null

  return (
    <section
      id="workspace-access-requests"
      aria-labelledby={headingId}
      className="flex flex-col gap-2 rounded-md border p-3"
      data-testid="workspace-access-requests"
    >
      <h3 id={headingId} className="text-sm font-medium">
        {t("accessRequests.title", { count: total })}
      </h3>
      <StaleAnswer answer={list} data-testid="access-requests-stale" />
      <ul className="flex flex-col divide-y">
        {requests.map((request) => (
          <AccessRequestRow
            key={request.id}
            request={request}
            workspace={workspaceName?.(request.workspaceId)}
            roles={workspaceRoleChoices(admin.authority, null).roles}
            busy={busy}
            onReview={(input) => void review(request, input)}
          />
        ))}
      </ul>
      <MorePages list={list} hint={t("accessRequests.more", { shown: requests.length, total })} />
    </section>
  )
}

function AccessRequestRow({
  request,
  workspace,
  roles,
  busy,
  onReview,
}: {
  request: CollabAccessRequest
  workspace?: string
  roles: readonly WorkspaceRole[]
  busy: boolean
  onReview: (input: ReviewCollabAccessRequestInput) => void
}) {
  const t = useTranslations("workspace.members")
  const format = useFormatter()
  const [role, setRole] = useState<WorkspaceRole>(request.requestedRole)
  const [term, setTerm] = useState<SeatTerm>("none")
  const [reason, setReason] = useState("")
  const who = request.requesterName || request.requesterUserId
  // An organization manager reviews without a seat in the workspace, so the
  // role list read off this page's authority can be empty; the server decides.
  const choices: readonly WorkspaceRole[] = roles.length
    ? roles
    : ["viewer", "member", "maintainer"]

  const approve = () => {
    const expiresAt = seatEndAt(term, Date.now())
    onReview({
      decision: "approve",
      role,
      ...(expiresAt === null ? {} : { expiresAt }),
      reason: reason.trim() || t("accessRequests.reasonApproved"),
    })
  }

  return (
    <li
      className="flex flex-col gap-1.5 py-2 text-xs first:pt-0 last:pb-0"
      data-testid={`access-request-${request.id}`}
    >
      <p>
        <span className="font-medium" title={request.requesterUserId}>
          {who}
        </span>{" "}
        {workspace
          ? t("accessRequests.asksIn", { role: t(`role.${request.requestedRole}`), workspace })
          : t("accessRequests.asks", { role: t(`role.${request.requestedRole}`) })}{" "}
        <time
          className="text-muted-foreground"
          dateTime={new Date(request.createdAt).toISOString()}
        >
          {format.dateTime(new Date(request.createdAt), { dateStyle: "medium" })}
        </time>
      </p>
      {request.note ? (
        <p className="break-words whitespace-pre-wrap text-muted-foreground">{request.note}</p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <NativeSelect
          size="sm"
          aria-label={t("accessRequests.roleAria", { name: who })}
          value={role}
          disabled={busy}
          onChange={(event) => setRole(event.target.value as WorkspaceRole)}
        >
          {choices.map((choice) => (
            <NativeSelectOption key={choice} value={choice}>
              {t(`role.${choice}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <SeatTermSelect
          aria-label={t("accessRequests.termAria", { name: who })}
          value={term}
          onChange={setTerm}
          disabled={busy}
        />
        <Input
          className="h-8 min-w-40 flex-1 text-xs"
          value={reason}
          disabled={busy}
          onChange={(event) => setReason(event.target.value)}
          placeholder={t("accessRequests.reasonPlaceholder")}
          aria-label={t("accessRequests.reasonAria", { name: who })}
        />
        <Button size="sm" className="h-8 text-xs" disabled={busy} onClick={approve}>
          {t("accessRequests.approve")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-8 text-xs"
          disabled={busy}
          onClick={() =>
            onReview({
              decision: "deny",
              reason: reason.trim() || t("accessRequests.reasonDenied"),
            })
          }
        >
          {t("accessRequests.deny")}
        </Button>
      </div>
    </li>
  )
}
