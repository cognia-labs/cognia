"use client"

/**
 * Inline restricted-folder banner (F11b): shown when opening a restricted team
 * folder returns 403 `restricted_folder`, allowing the person to submit an
 * access request directly to workspace maintainers.
 */

import { useState } from "react"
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
import type { TeamFileGrantPermission } from "@/types/team-files"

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
  const [submitted, setSubmitted] = useState(false)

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
      setSubmitted(true)
      toast.success(t("access.requestSubmitted"))
    } catch (error) {
      if (isTeamFilesError(error) && error.reason === "access_request_exists") {
        setSubmitted(true)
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

      {submitted ? (
        <div
          className="flex items-center gap-2 text-sm text-emerald-600 dark:text-emerald-400"
          data-testid="team-restricted-request-sent"
        >
          <CheckCircle2Icon className="size-4" aria-hidden />
          <span>{t("access.requestPendingNotice")}</span>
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
    </Surface>
  )
}
