"use client"

/**
 * Asking for a seat in a shared workspace this person was pointed at but
 * cannot open, and what became of it.
 *
 * With a workspace this is the form and the latest request about it. Without
 * one it is every request they made: a refusal names no workspace, because
 * whoever was refused still may not know one is there, so its notification
 * opens this list.
 */

import { useEffect, useId, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import { useAccessRequests } from "@/hooks/collab/use-access-requests"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
} from "@/hooks/workspace/use-membership-admin"
import type { CollabAccessRequest } from "@/lib/collab/client"
import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"

/** The server's limit on a note, in characters. */
export const ACCESS_REQUEST_NOTE_MAX = 500

export interface MyAccessRequestsProps {
  orgId: string
  /** The workspace to ask for; absent lists every request made. */
  workspaceId: string | null
  /** Test seam. */
  resolveContext?: () => Promise<CurrentCollabContext | null>
}

export function MyAccessRequests({
  orgId,
  workspaceId,
  resolveContext = resolveCurrentCollabContext,
}: MyAccessRequestsProps) {
  const t = useTranslations("workspace.accessRequest")
  const tMembers = useTranslations("workspace.members")
  const [context, setContext] = useState<CurrentCollabContext | null>(null)
  useEffect(() => {
    let cancelled = false
    void resolveContext().then((resolved) => {
      if (!cancelled) setContext(resolved?.orgId === orgId ? resolved : null)
    })
    return () => {
      cancelled = true
    }
  }, [orgId, resolveContext])
  const { requests, error, reload } = useAccessRequests(context, { mine: true, workspaceId })
  const [busy, setBusy] = useState(false)

  const run = async (write: () => Promise<unknown>, done: string) => {
    setBusy(true)
    try {
      await write()
      toast.success(done)
    } catch (cause) {
      const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
      toast.error(tMembers("toast.failed"), { description: tMembers(key, values) })
    } finally {
      setBusy(false)
      reload()
    }
  }

  if (!context) return null
  if (error && !requests) {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(error))
    return (
      <p role="alert" className="text-sm text-destructive">
        {t("failed", { message: tMembers(key, values) })}
      </p>
    )
  }
  if (!requests) return null

  // Newest first, so the first one about this workspace is where things stand.
  const shown = workspaceId ? requests.slice(0, 1) : requests
  const asking = workspaceId !== null && shown[0]?.status !== "pending"
  return (
    <div className="flex w-full flex-col gap-3 text-left" data-testid="my-access-requests">
      {shown.length ? (
        <ul className="flex flex-col gap-2">
          {shown.map((request) => (
            <OwnRequest
              key={request.id}
              request={request}
              showWorkspace={workspaceId === null}
              busy={busy}
              onWithdraw={() =>
                void run(
                  () => context.client.withdrawAccessRequest(orgId, request.id),
                  t("withdrawn")
                )
              }
            />
          ))}
        </ul>
      ) : workspaceId ? null : (
        <p className="text-sm text-muted-foreground">{t("none")}</p>
      )}
      {asking ? (
        <AskForm
          busy={busy}
          onAsk={(input) =>
            void run(
              () => context.client.requestWorkspaceAccess(orgId, workspaceId, input),
              t("sent")
            )
          }
        />
      ) : null}
    </div>
  )
}

function OwnRequest({
  request,
  showWorkspace,
  busy,
  onWithdraw,
}: {
  request: CollabAccessRequest
  showWorkspace: boolean
  busy: boolean
  onWithdraw: () => void
}) {
  const t = useTranslations("workspace.accessRequest")
  const tRole = useTranslations("workspace.members.role")
  const format = useFormatter()
  const date = (at: number) => format.dateTime(new Date(at), { dateStyle: "medium" })
  return (
    <li
      className="flex flex-col gap-1 rounded-md border p-3 text-sm"
      data-testid={`my-access-request-${request.id}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={request.status === "pending" ? "secondary" : "outline"}>
          {t(`status.${request.status}`)}
        </Badge>
        <span>
          {t("asked", { role: tRole(request.requestedRole), date: date(request.createdAt) })}
        </span>
        {request.status === "pending" ? (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            disabled={busy}
            onClick={onWithdraw}
          >
            {t("withdraw")}
          </Button>
        ) : null}
      </div>
      {showWorkspace ? (
        <p className="truncate font-mono text-xs text-muted-foreground">{request.workspaceId}</p>
      ) : null}
      {request.status === "approved" && request.grantedRole ? (
        <p>
          {request.grantedExpiresAt
            ? t("grantedUntil", {
                role: tRole(request.grantedRole),
                date: date(request.grantedExpiresAt),
              })
            : t("granted", { role: tRole(request.grantedRole) })}
        </p>
      ) : null}
      {request.decisionReason && request.status !== "withdrawn" ? (
        <p className="break-words text-muted-foreground">
          {t("decisionReason", { reason: request.decisionReason })}
        </p>
      ) : null}
    </li>
  )
}

function AskForm({
  busy,
  onAsk,
}: {
  busy: boolean
  onAsk: (input: { role: "viewer" | "member"; note?: string }) => void
}) {
  const t = useTranslations("workspace.accessRequest")
  const tRole = useTranslations("workspace.members.role")
  const [role, setRole] = useState<"viewer" | "member">("viewer")
  const [note, setNote] = useState("")
  const roleId = useId()
  const noteId = useId()
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        onAsk({ role, ...(note.trim() ? { note: note.trim() } : {}) })
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={roleId}>{t("roleLabel")}</Label>
        <NativeSelect
          id={roleId}
          value={role}
          disabled={busy}
          onChange={(event) => setRole(event.target.value as "viewer" | "member")}
        >
          {(["viewer", "member"] as const).map((option) => (
            <NativeSelectOption key={option} value={option}>
              {tRole(option)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={noteId}>{t("noteLabel")}</Label>
        <Textarea
          id={noteId}
          value={note}
          disabled={busy}
          maxLength={ACCESS_REQUEST_NOTE_MAX}
          placeholder={t("notePlaceholder")}
          onChange={(event) => setNote(event.target.value)}
        />
      </div>
      <Button type="submit" size="sm" className="self-start" disabled={busy}>
        {t("send")}
      </Button>
    </form>
  )
}
