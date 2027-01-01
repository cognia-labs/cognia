"use client"

/**
 * The armed state of "Remove workspace" in the workspace manager.
 *
 * Removing a workspace and destroying what was in it are two decisions, so it
 * offers both, and says what each does before either can be picked: how much
 * there is and where it goes, which schedules change, which apps are
 * uninstalled, and which share links outlive it. Neither button works until
 * that is known, and what was shown goes back as the confirmation
 * (`RemovalConfirmation`): a removal that would do something else is refused.
 * The share links to revoke go with it, and the manager revokes them once the
 * workspace is gone, which may take a Retry.
 *
 * On a paired client the workspace is the Host's. Its schedules and most of its
 * contents are not on this device, so it says that instead of counting what
 * happens to be here. It may also refuse, long after this confirm is gone, so
 * the links made here are left working rather than revoked on a request.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"

import {
  InstalledAppsDeletionNotice,
  useInstalledAppsPreview,
} from "@/components/artifacts/installed-apps-deletion"
import { RevokeShareLinksOption } from "@/components/share/revoke-share-links-option"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import type { ProjectRemovalMode } from "@/lib/db/project-scope"
import { useIsPairedWorkspaceClient } from "@/lib/workspace/project-writes"
import type { ScheduleRebindStep } from "@/lib/workspace/rebind-workspace-schedules"
import {
  previewWorkspaceRemoval,
  type WorkspaceRemovalPreview,
} from "@/lib/workspace/removal-preview"
import type { RemovalConfirmation } from "@/lib/workspace/workspace-removal"
import { loggers } from "@cognia/logging"

export interface WorkspaceDeleteConfirmProps {
  workspace: { id: string; isArchived?: boolean }
  /** A removal is running: nothing can be picked. */
  busy: boolean
  onRemove: (mode: ProjectRemovalMode, confirmation: RemovalConfirmation) => void
  onCancel: () => void
}

export function WorkspaceDeleteConfirm({
  workspace,
  busy,
  onRemove,
  onCancel,
}: WorkspaceDeleteConfirmProps) {
  const t = useTranslations("workspace.manage")
  const pairedClient = useIsPairedWorkspaceClient()
  const { id, isArchived } = workspace
  const read = useClientLiveQuery<{ preview: WorkspaceRemovalPreview | null } | undefined>(
    async () => {
      try {
        return { preview: await previewWorkspaceRemoval({ id, isArchived }) }
      } catch (error) {
        loggers.shell.error("workspace.removalPreviewFailed", error)
        return { preview: null }
      }
    },
    [id, isArchived],
    undefined
  )
  // A live query hands out its last answer until the next one: never another workspace's.
  const preview = read?.preview?.projectId === id ? read.preview : undefined
  const apps = useInstalledAppsPreview(
    preview ? { projectId: id, sessionIds: preview.sessionIds } : null
  )
  const failed = read?.preview === null || apps === null
  const ready = preview && apps ? { preview, apps } : undefined

  const [revokeLinkIds, setRevokeLinkIds] = useState<string[]>([])

  const remove = (mode: ProjectRemovalMode) => {
    if (!ready) return
    onRemove(mode, {
      ...(mode === "delete-data" ? { installIds: ready.apps.map((app) => app.installId) } : {}),
      // What this device lists is not what the Host will change.
      ...(pairedClient
        ? {}
        : {
            schedules: ready.preview.schedules[mode],
            ...(revokeLinkIds.length > 0 ? { revokeShareLinks: revokeLinkIds } : {}),
          }),
    })
  }

  return (
    /*
      Armed, the two readings and the way out sit inside one tinted strip. They
      used to be two loose destructive buttons in the ordinary footer with no
      cancel at all, so the only exit from an accidental Delete was to pick one.
    */
    <Surface
      radius="control"
      className="flex animate-in flex-wrap items-center gap-1.5 border border-destructive/40 bg-destructive/5 px-2 py-1.5 fade-in-0 duration-150"
      data-testid="workspace-delete-confirm"
    >
      <span className="text-xs font-medium text-destructive">{t("deleteQuestion")}</span>
      <Button
        type="button"
        variant="destructive"
        size="sm"
        className="h-7"
        onClick={() => remove("detach")}
        disabled={busy || !ready}
        data-testid="workspace-delete-detach"
      >
        {t("confirmDetach")}
      </Button>
      <Button
        type="button"
        variant="destructive"
        size="sm"
        className="h-7"
        onClick={() => remove("delete-data")}
        disabled={busy || !ready}
        data-testid="workspace-delete-data"
      >
        {t("confirmDelete")}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7"
        onClick={onCancel}
        disabled={busy}
        data-testid="workspace-delete-cancel"
      >
        {t("cancelDelete")}
      </Button>
      {failed ? (
        <span role="alert" className="text-xs text-destructive">
          {t("previewFailed")}
        </span>
      ) : !ready ? (
        <span role="status" className="text-xs text-muted-foreground">
          {t("previewLoading")}
        </span>
      ) : null}
      {pairedClient ? (
        <span className="text-xs text-muted-foreground" data-testid="workspace-delete-host-apps">
          {t("deleteHostContents")} {t("deleteHostApps", { action: t("confirmDelete") })}{" "}
          {t("deleteHostLinks")}
        </span>
      ) : preview ? (
        <RemovalEffects preview={preview} />
      ) : null}
      <InstalledAppsDeletionNotice installs={apps ?? []} variant="inline" />
      {preview && !pairedClient ? (
        <RevokeShareLinksOption
          sessionIds={preview.sessionIds}
          selected={revokeLinkIds}
          onSelectedChange={setRevokeLinkIds}
        />
      ) : null}
    </Surface>
  )
}

/** What each mode does to the workspace's contents, schedules and automation. */
function RemovalEffects({ preview }: { preview: WorkspaceRemovalPreview }) {
  const t = useTranslations("workspace.manage.removalEffects")
  const { contents, schedules, bots, held } = preview
  const items = (["conversations", "artifacts", "canvases", "knowledgeFiles", "issues"] as const)
    .filter((kind) => contents[kind] > 0)
    .map((kind) => t(`contents.${kind}`, { count: contents[kind] }))
    .join(" · ")
  const local = (steps: ScheduleRebindStep[]) => steps.filter((step) => !step.remote)
  const moving = local(schedules.detach).filter((step) => step.action === "move")
  const pausing = local(schedules["delete-data"]).filter((step) => step.action === "pause")
  const unbinding = local(schedules["delete-data"]).filter((step) => step.action === "unbind")
  // Both modes hold the same schedules: what was stopped does not depend on the choice.
  const holding = local(schedules.detach).filter((step) => step.hold)
  const remote = schedules.detach.filter((step) => step.remote).length
  const names = (steps: ScheduleRebindStep[]) => steps.map((step) => step.name).join(", ")
  const heldItems = [
    holding.length > 0
      ? t("held.schedules", { count: holding.length, names: names(holding) })
      : null,
    held.bots > 0 ? t("held.bots", { count: held.bots }) : null,
    held.conversations > 0 ? t("held.conversations", { count: held.conversations }) : null,
  ].filter((item): item is string => item !== null)
  return (
    <div className="w-full space-y-1 text-xs text-muted-foreground">
      <ul className="list-disc space-y-0.5 pl-4" data-testid="workspace-delete-contents">
        {items ? (
          <>
            <li>{t("detachContents", { items })}</li>
            <li>{t("deleteContents", { items })}</li>
          </>
        ) : (
          <li>{t("noContents")}</li>
        )}
        {bots > 0 ? (
          <li data-testid="workspace-delete-bots">{t("bots", { count: bots })}</li>
        ) : null}
        {heldItems.length > 0 ? (
          <li data-testid="workspace-delete-held">
            {t("held.summary", { items: heldItems.join(" · ") })}
          </li>
        ) : null}
      </ul>
      {moving.length + pausing.length + unbinding.length + remote > 0 ? (
        <ul className="list-disc space-y-0.5 pl-4" data-testid="workspace-delete-schedules">
          {moving.length > 0 ? (
            <li>{t("detachMove", { count: moving.length, names: names(moving) })}</li>
          ) : null}
          {pausing.length > 0 ? (
            <li>{t("deletePause", { count: pausing.length, names: names(pausing) })}</li>
          ) : null}
          {unbinding.length > 0 ? (
            <li>{t("deleteUnbind", { count: unbinding.length, names: names(unbinding) })}</li>
          ) : null}
          {remote > 0 ? <li>{t("remote", { count: remote })}</li> : null}
        </ul>
      ) : null}
    </div>
  )
}
