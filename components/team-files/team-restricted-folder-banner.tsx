"use client"

/**
 * Inline restricted-folder banner: shown when opening a restricted team
 * folder returns 403 `restricted_folder`, allowing the person to submit an
 * access request directly to workspace maintainers. A request already made for
 * it shows where it stands instead of the empty form.
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { CheckCircle2Icon, LockIcon, SendIcon } from "lucide-react"

import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useTeamFilesSession } from "@/hooks/team-files/use-team-files-client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { isTeamFilesError } from "@/lib/team-files/errors"
import { teamFilesErrorCode } from "@/lib/team-files/files-entries"
import type { TeamRestrictedFolderBannerProps } from "@/types/modules/ports/team-files"
import type { TeamFileAccessRequest, TeamFileGrantPermission } from "@/types/team-files"

import { TeamAccessRequestsDialog } from "./team-access-requests-dialog"

export interface TeamRestrictedFolderBannerInternalProps extends TeamRestrictedFolderBannerProps {
  resolveContext?: () => Promise<CurrentCollabContext | null>
}

export function TeamRestrictedFolderBanner({
  workspaceId,
  folderId,
  path,
  resolveContext,
}: TeamRestrictedFolderBannerInternalProps) {
  const t = useTranslations("teamFiles")
  const tFiles = useTranslations("files")
  const session = useTeamFilesSession(resolveContext ? { resolveContext } : {})
  const [permission, setPermission] = useState<TeamFileGrantPermission>("read")
  const [reason, setReason] = useState("")
  const [busy, setBusy] = useState(false)
  /** The folder a request was just sent for: the banner outlives a change of folder. */
  const [submittedFor, setSubmittedFor] = useState<string | null>(null)
  const [requestsOpen, setRequestsOpen] = useState(false)
  const [earlier, setEarlier] = useState<{
    folderId: string
    request: TeamFileAccessRequest | undefined
  } | null>(null)

  /** This person's newest request for this folder. Not knowing it leaves the form as it is. */
  const readEarlier = useCallback(async () => {
    if (!session) return undefined
    const requests = await session.client.listAccessRequests(workspaceId)
    return requests
      .filter(
        (request) =>
          request.requesterUserId === session.userId &&
          request.resourceKind === "folder" &&
          request.resourceId === folderId
      )
      .sort((a, b) => b.createdAt - a.createdAt)[0]
  }, [session, workspaceId, folderId])
  useEffect(() => {
    let cancelled = false
    readEarlier().then(
      (request) => {
        if (!cancelled) setEarlier({ folderId, request })
      },
      () => undefined
    )
    return () => {
      cancelled = true
    }
  }, [readEarlier, folderId])
  const last = earlier?.folderId === folderId ? earlier.request : undefined
  const waiting = submittedFor === folderId || last?.status === "pending"

  const submit = async () => {
    if (!session) return
    setBusy(true)
    try {
      await session.client.createAccessRequest(workspaceId, {
        resourceKind: "folder",
        resourceId: folderId,
        requestedPermission: permission,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      })
      setSubmittedFor(folderId)
      toast.success(t("access.requestSubmitted"))
    } catch (error) {
      if (isTeamFilesError(error) && error.reason === "access_request_exists") {
        setSubmittedFor(folderId)
        toast.info(tFiles("errors.team_files_access_request_exists"))
        return
      }
      const code = teamFilesErrorCode(error)
      toast.error(
        tFiles.has(`errors.${code}`) ? tFiles(`errors.${code}`) : tFiles("errors.unknown")
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Surface
      className="mx-4 mt-4 flex flex-col gap-3 rounded-xl border p-5"
      data-testid="team-restricted-folder-banner"
    >
      <div className="flex items-start gap-3">
        <LockIcon className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
        <div>
          <h3 className="text-sm font-semibold">{t("access.restrictedBannerTitle")}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t("access.restrictedBannerDescription", { path })}
          </p>
        </div>
      </div>

      {!waiting && last?.status === "denied" ? (
        <p className="text-xs text-muted-foreground" data-testid="team-restricted-request-denied">
          {last.reviewNote
            ? t("requests.deniedWithNote", { note: last.reviewNote })
            : t("requests.denied")}
        </p>
      ) : null}

      {waiting ? (
        <div
          className="flex flex-wrap items-center gap-2 text-sm text-emerald-600 dark:text-emerald-400"
          data-testid="team-restricted-request-sent"
        >
          <CheckCircle2Icon className="size-4" aria-hidden />
          <span>{t("access.requestPendingNotice")}</span>
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0"
            onClick={() => setRequestsOpen(true)}
            data-testid="team-restricted-view-requests"
          >
            {t("requests.viewMine")}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={permission}
            onValueChange={(value) => setPermission(value as TeamFileGrantPermission)}
          >
            <SelectTrigger className="w-32" data-testid="team-restricted-permission">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="read">{t("access.permissions.read")}</SelectItem>
              <SelectItem value="write">{t("access.permissions.write")}</SelectItem>
            </SelectContent>
          </Select>

          <Input
            className="min-w-52 flex-1"
            value={reason}
            placeholder={t("access.requestReasonPlaceholder")}
            onChange={(e) => setReason(e.target.value)}
            data-testid="team-restricted-reason"
          />

          <Button
            size="sm"
            disabled={busy || !session}
            onClick={() => void submit()}
            data-testid="team-restricted-submit"
          >
            <SendIcon className="mr-1.5 size-3.5" aria-hidden />
            {t("access.requestAccessButton")}
          </Button>
        </div>
      )}
      <TeamAccessRequestsDialog
        open={requestsOpen}
        onOpenChange={setRequestsOpen}
        initialTab="mine"
        {...(resolveContext ? { resolveContext } : {})}
      />
    </Surface>
  )
}
