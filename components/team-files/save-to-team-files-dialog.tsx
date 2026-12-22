"use client"

/**
 * "Save to team files" (ADR-0262): choose a workspace you may write to and
 * a folder in it, name the file, and save. When the path already holds a file
 * the dialog asks first: save as a new version of it, or keep both under a
 * numbered name. The save then runs as a transfer (`runTeamSave`).
 *
 * Without a collaboration session it says how to sign in; on a phone, which
 * reads team files only, it says to save from the desktop.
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
import { Input } from "@/components/ui/input"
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
import type { TeamWorkspace } from "@/lib/team-files/session"
import { filesLocationHref } from "@/lib/files-library/deep-link"
import { teamParentPath } from "@/lib/files-library/team-section"
import { isCapacitor } from "@/lib/platform/detect"
import {
  inFilesTerms,
  teamCreateHeldBack,
  teamFilesErrorCode,
  teamWriteHeldBack,
} from "@/lib/team-files/files-entries"
import {
  freeTeamPath,
  TEAM_FILES_SAVE_MAX_BYTES,
  teamSavePath,
  type TeamSaveChoice,
} from "@/lib/team-files/save"
import type { SaveToTeamFilesDialogProps } from "@/types/modules/ports/team-files"

import { runTeamSave } from "./run-team-save"
import { TEAM_FILES_SIGN_IN_HREF } from "./team-files-places"
import { TeamFolderPicker } from "./team-folder-picker"

/** Workspaces this person may save into (not read-only, not a Viewer). */
export function writableTeamWorkspaces(workspaces: readonly TeamWorkspace[]): TeamWorkspace[] {
  return workspaces.filter(
    (workspace) =>
      teamWriteHeldBack({
        phone: false,
        role: workspace.role,
        featureState: workspace.featureState,
        archived: workspace.archived,
      }) === null
  )
}

interface Draft {
  /** The source this draft is for; a new source starts over. */
  for: object
  workspaceId: string | null
  path: string
  created: string[]
  name: string
  /** The path holds a file: ask how to save, preserving the observed version id. */
  conflict: { path: string; baseVersionId: string } | null
}

export function SaveToTeamFilesDialog({ open, onOpenChange, source }: SaveToTeamFilesDialogProps) {
  const t = useTranslations("teamFiles")
  const tFiles = useTranslations("files")
  const router = useRouter()
  const session = useTeamFilesSession({ enabled: open })
  const { view, retry } = useTeamWorkspaces({ enabled: open })
  const [draftState, setDraft] = useState<Draft | null>(null)
  const [busy, setBusy] = useState(false)

  const writable = view.status === "ready" ? writableTeamWorkspaces(view.workspaces) : []
  const draft: Draft | null =
    source && draftState?.for === source
      ? draftState
      : source
        ? {
            for: source,
            workspaceId: writable[0]?.id ?? null,
            path: "",
            created: [],
            name: source.name,
            conflict: null,
          }
        : null
  const update = (patch: Partial<Draft>) => {
    if (draft) setDraft({ ...draft, ...patch })
  }
  const workspace = writable.find((candidate) => candidate.id === draft?.workspaceId)
  // A new path is refused here though a version of a file already there is not.
  const existingOnly =
    workspace !== undefined &&
    teamCreateHeldBack({
      phone: false,
      role: workspace.role,
      featureState: workspace.featureState,
      archived: workspace.archived,
    }) !== null
  const errorMessage = (code: string) =>
    tFiles.has(`errors.${code}`) ? tFiles(`errors.${code}`) : tFiles("errors.unknown")
  const tooLarge = (source?.byteSize ?? 0) > TEAM_FILES_SAVE_MAX_BYTES
  const phone = isCapacitor()

  const start = async (choice: TeamSaveChoice, path: string, expectedBaseVersionId?: string) => {
    if (!session || !workspace || !source) return
    onOpenChange(false)
    setDraft(null)
    await runTeamSave({
      client: session.client,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      path,
      source,
      choice,
      ...(expectedBaseVersionId ? { expectedBaseVersionId } : {}),
      t,
      errorMessage,
      open: () =>
        router.push(
          filesLocationHref({
            section: { kind: "team", workspaceId: workspace.id, path: teamParentPath(path) },
          })
        ),
    })
  }

  const save = async () => {
    if (!session || !workspace || !draft) return
    let path: string
    try {
      path = teamSavePath(draft.path, draft.name)
    } catch {
      toast.error(errorMessage("team_files_bad_name"))
      return
    }
    setBusy(true)
    try {
      const existing = await inFilesTerms(() => session.client.lookup(workspace.id, path))
      if (existing) {
        update({ conflict: { path, baseVersionId: existing.currentVersion.id } })
        return
      }
      if (existingOnly) {
        toast.error(errorMessage("team_files_existing_only"))
        return
      }
      await start("new-file", path)
    } catch (error) {
      toast.error(errorMessage(teamFilesErrorCode(error)))
    } finally {
      setBusy(false)
    }
  }

  const keepBoth = async (path: string) => {
    if (!session || !workspace) return
    setBusy(true)
    try {
      await start("new-file", await freeTeamPath(session.client, workspace.id, path))
    } catch (error) {
      toast.error(errorMessage(teamFilesErrorCode(error)))
    } finally {
      setBusy(false)
    }
  }

  const close = () => {
    onOpenChange(false)
    setDraft(null)
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="max-h-[85vh] overflow-y-auto" data-testid="team-files-save-dialog">
        <DialogHeader>
          <DialogTitle>{t("save.title")}</DialogTitle>
          <DialogDescription>
            {source ? t("save.description", { name: source.name }) : null}
          </DialogDescription>
        </DialogHeader>

        {phone ? (
          <p className="text-sm text-muted-foreground" data-testid="team-files-save-phone">
            {t("save.heldBackPhone")}
          </p>
        ) : session === null || view.status === "signed-out" ? (
          <div className="flex flex-col gap-2" data-testid="team-files-save-signed-out">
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
            data-testid="team-files-save-error"
          >
            <p className="text-sm text-muted-foreground">{t("places.failed")}</p>
            <Button variant="outline" size="sm" onClick={retry}>
              {t("places.retry")}
            </Button>
          </div>
        ) : view.status === "loading" || session === undefined || !draft ? (
          <p className="text-sm text-muted-foreground" data-testid="team-files-save-loading">
            {t("places.loading")}
          </p>
        ) : writable.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="team-files-save-no-workspace">
            {t("save.noWorkspace")}
          </p>
        ) : draft.conflict ? (
          <div className="flex flex-col gap-3" data-testid="team-files-save-conflict">
            <p className="text-sm font-medium">
              {t("save.conflictTitle", { name: draft.conflict.path.split("/").at(-1) ?? "" })}
            </p>
            <p className="text-sm text-muted-foreground">{t("save.conflictDescription")}</p>
            <DialogFooter>
              <Button variant="outline" onClick={() => update({ conflict: null })} disabled={busy}>
                {t("save.back")}
              </Button>
              {existingOnly ? null : (
                <Button
                  variant="outline"
                  onClick={() => void keepBoth(draft.conflict!.path)}
                  disabled={busy}
                  data-testid="team-files-save-keep-both"
                >
                  {t("save.keepBoth")}
                </Button>
              )}
              <Button
                onClick={() =>
                  void start("new-version", draft.conflict!.path, draft.conflict!.baseVersionId)
                }
                disabled={busy}
                data-testid="team-files-save-new-version"
              >
                {t("save.newVersion")}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
          >
            <div className="flex flex-col gap-2">
              <Label htmlFor="team-files-save-workspace">{t("save.workspace")}</Label>
              <Select
                value={draft.workspaceId ?? undefined}
                onValueChange={(workspaceId) => update({ workspaceId, path: "", created: [] })}
              >
                <SelectTrigger
                  id="team-files-save-workspace"
                  data-testid="team-files-save-workspace"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {writable.map((candidate) => (
                    <SelectItem key={candidate.id} value={candidate.id}>
                      {candidate.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {existingOnly ? (
                <p
                  className="text-sm text-muted-foreground"
                  data-testid="team-files-save-existing-only"
                >
                  {t("save.existingOnly")}
                </p>
              ) : null}
            </div>
            {workspace ? (
              <div className="flex flex-col gap-2">
                <Label>{t("save.folder")}</Label>
                <TeamFolderPicker
                  client={session.client}
                  workspaceId={workspace.id}
                  workspaceName={workspace.name}
                  path={draft.path}
                  onPathChange={(path) => update({ path })}
                  created={draft.created}
                  onCreate={
                    existingOnly
                      ? undefined
                      : (path) => update({ created: [...draft.created, path], path })
                  }
                />
              </div>
            ) : null}
            <div className="flex flex-col gap-2">
              <Label htmlFor="team-files-save-name">{t("save.name")}</Label>
              <Input
                id="team-files-save-name"
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
                maxLength={255}
                data-testid="team-files-save-name"
              />
            </div>
            {tooLarge ? (
              <p className="text-sm text-destructive" data-testid="team-files-save-too-large">
                {tFiles("errors.team_files_page_too_large")}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                {t("save.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={busy || !workspace || !draft.name.trim() || tooLarge}
                data-testid="team-files-save-confirm"
              >
                {t("save.confirm")}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
