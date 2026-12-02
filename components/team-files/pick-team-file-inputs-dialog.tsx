"use client"

/**
 * Pick team files for the next message (ADR-0262 S6): choose a workspace,
 * walk its folders and toggle files, across folders and workspaces, then add
 * them. Each pick is a file's current version; the Host that runs the turn
 * fetches exactly that version into the working folder before the agent
 * starts. Reading a workspace is enough, so a Viewer picks too.
 *
 * Without a collaboration session it says how to sign in.
 */

import { useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useTeamFilesSession } from "@/hooks/team-files/use-team-files-client"
import { useTeamWorkspaces } from "@/hooks/team-files/use-team-workspaces"
import { TEAM_FILE_INPUTS_MAX } from "@/lib/chat/team-file-inputs"
import type { TeamWorkspace } from "@/lib/team-files/session"
import type { PickTeamFileInputsDialogProps } from "@/types/modules/ports/team-files"
import type { TeamFileEntry, TeamFileRunInput } from "@/types/team-files"

import { TEAM_FILES_SIGN_IN_HREF } from "./team-files-places"
import { TeamFolderPicker } from "./team-folder-picker"

/** A file's current version as a message's team file. */
export function teamFileRunInputFor(
  workspace: Pick<TeamWorkspace, "id" | "name">,
  entry: TeamFileEntry
): TeamFileRunInput {
  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    entryId: entry.id,
    versionId: entry.currentVersion.id,
    path: entry.path,
    byteLength: entry.currentVersion.byteLength,
    sha256: entry.currentVersion.sha256,
    mediaType: entry.currentVersion.mediaType,
  }
}

interface Draft {
  workspaceId: string | null
  path: string
  /** Picked files by entry id, in pick order. */
  picked: Map<string, TeamFileRunInput>
}

const EMPTY_DRAFT: Draft = { workspaceId: null, path: "", picked: new Map() }

export function PickTeamFileInputsDialog({
  open,
  onOpenChange,
  onPick,
  limit = TEAM_FILE_INPUTS_MAX,
}: PickTeamFileInputsDialogProps) {
  const t = useTranslations("teamFiles")
  const router = useRouter()
  const session = useTeamFilesSession({ enabled: open })
  const { view, retry } = useTeamWorkspaces({ enabled: open })
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)

  const workspaces = view.status === "ready" ? view.workspaces : []
  const workspace =
    workspaces.find((candidate) => candidate.id === draft.workspaceId) ?? workspaces[0]

  const close = () => {
    onOpenChange(false)
    setDraft(EMPTY_DRAFT)
  }

  const toggle = (entry: TeamFileEntry) => {
    if (!workspace) return
    const picked = new Map(draft.picked)
    if (picked.has(entry.id)) picked.delete(entry.id)
    else if (picked.size >= limit) {
      toast.error(t("inputs.tooMany", { max: limit }))
      return
    } else picked.set(entry.id, teamFileRunInputFor(workspace, entry))
    setDraft({ ...draft, picked })
  }

  const confirm = () => {
    if (draft.picked.size === 0) return
    onPick([...draft.picked.values()])
    close()
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto"
        data-testid="team-files-inputs-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t("inputs.title")}</DialogTitle>
          <DialogDescription>{t("inputs.description")}</DialogDescription>
        </DialogHeader>

        {session === null || view.status === "signed-out" ? (
          <div className="flex flex-col gap-2" data-testid="team-files-inputs-signed-out">
            <p className="text-sm text-muted-foreground">{t("places.signedOut")}</p>
            <Button
              variant="outline"
              className="w-fit"
              onClick={() => {
                close()
                router.push(TEAM_FILES_SIGN_IN_HREF)
              }}
            >
              {t("places.signIn")}
            </Button>
          </div>
        ) : view.status === "error" ? (
          <div
            className="flex items-center justify-between gap-2"
            data-testid="team-files-inputs-error"
          >
            <p className="text-sm text-muted-foreground">{t("places.failed")}</p>
            <Button variant="outline" size="sm" onClick={retry}>
              {t("places.retry")}
            </Button>
          </div>
        ) : view.status === "loading" || session === undefined ? (
          <p className="text-sm text-muted-foreground" data-testid="team-files-inputs-loading">
            {t("places.loading")}
          </p>
        ) : workspaces.length === 0 || !workspace ? (
          <p className="text-sm text-muted-foreground" data-testid="team-files-inputs-no-workspace">
            {t("places.none")}
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2">
              <Label htmlFor="team-files-inputs-workspace">{t("save.workspace")}</Label>
              <Select
                value={workspace.id}
                onValueChange={(workspaceId) => setDraft({ ...draft, workspaceId, path: "" })}
              >
                <SelectTrigger
                  id="team-files-inputs-workspace"
                  data-testid="team-files-inputs-workspace"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {workspaces.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id}>
                      {candidate.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <TeamFolderPicker
              client={session.client}
              workspaceId={workspace.id}
              workspaceName={workspace.name}
              path={draft.path}
              onPathChange={(path) => setDraft({ ...draft, path })}
              files={{ selected: new Set(draft.picked.keys()), onToggle: toggle }}
            />
            <p className="text-xs text-muted-foreground" data-testid="team-files-inputs-count">
              {t("inputs.picked", { count: draft.picked.size })}
            </p>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                {t("save.cancel")}
              </Button>
              <Button
                type="button"
                onClick={confirm}
                disabled={draft.picked.size === 0}
                data-testid="team-files-inputs-confirm"
              >
                {t("inputs.confirm", { count: draft.picked.size })}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
