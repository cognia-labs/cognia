"use client"

/**
 * The Files inspector: a live preview of the selected entry, its details, the
 * conversations it appears in, and its primary actions — or, for an item in
 * the Trash (ADR-0223), when it goes for good with Restore and Delete forever.
 *
 * Content comes through the page's backend (`useFilesOps`): on a paired device
 * it is the host's, read on demand, and the preview is where "Open" lands —
 * read-only, with the way to the conversation instead (§9). An item larger
 * than the device may move says so rather than loading. A team file (ADR-0262
 * S5) lists its versions, and what its first version holds back (tags,
 * favorites, use in chat) stays drawn and says why.
 */

import { useCallback, useEffect, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { loggers } from "@cognia/logging"
import { toast } from "sonner"
import {
  DownloadIcon,
  HistoryIcon,
  Link2Icon,
  MessageSquarePlusIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SquareArrowOutUpRightIcon,
  StarIcon,
  TagIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"

import { ArtifactPreview } from "@/components/artifacts/artifact-preview"
import { PanelVersionHistory } from "@/components/artifacts/panel-version-history"
import { VersionHistoryPanel } from "@/components/canvas/version-history-panel"
import { FilePartPreview } from "@/components/chat/message-parts/file-part-preview"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { useFilesOps } from "@/hooks/files-library/files-backend"
import { displayTitle, type FilesActions } from "@/hooks/files-library/use-files-actions"
import { FILES_TRASH_RETENTION_MS } from "@/lib/db/files-library-types"
import { getSessionsByIds } from "@/lib/db/sessions"
import {
  FILES_ACCESS_SOURCES,
  UNCHECKED_FILES_ENTRY_ACCESS,
  type FilesEntryAccess,
} from "@/lib/files-library/access"
import { goToSession } from "@/lib/files-library/open"
import { getProviderDisplayName } from "@/lib/ai/icons"
import { capabilitiesFor, heldBackOf, type FilesOps } from "@/lib/files-library/ops"
import { FilesRemoteError } from "@/lib/files-library/remote/client"
import { entryKindLabelKey, type FilesEntry, type FilesTeamFile } from "@/lib/files-library/types"
import { formatBytes } from "@/lib/storage/usage"
import { cn } from "@/lib/utils"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useFilesLibraryStore } from "@/stores/files-library"
import { useRouter } from "next/navigation"
import { thumbnailHash } from "@/lib/files-library/thumbnail"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"
import { useFilesHeldBackHint } from "./files-held-back"
import { FilesImageThumb } from "./files-image-thumb"
import { FilesVersionSection } from "./files-version-section"

export interface FilesPreviewPaneProps {
  entry: FilesEntry
  actions: FilesActions
  onClose: () => void
  /**
   * The phone layout's preview drawer: 44px buttons, and room for the home
   * indicator under the footer.
   */
  touch?: boolean
}

/** Footer buttons grow to 44px touch targets in the phone's drawer. */
const TOUCH_FOOTER = "[&_button]:h-11 pb-[max(0.75rem,env(safe-area-inset-bottom))]"

export function FilesPreviewPane({
  entry,
  actions,
  onClose,
  touch = false,
}: FilesPreviewPaneProps) {
  const t = useTranslations("files")
  const format = useFormatter()
  const router = useRouter()
  const title = displayTitle(entry, t)
  const ops = useFilesOps()
  const openTags = useFilesLibraryStore((s) => s.openTags)
  const hint = useFilesHeldBackHint()
  const organizeHeldBack = heldBackOf(ops.capabilities.organize)
  const useInChatHeldBack = heldBackOf(ops.capabilities.useInChat)
  // Open lands here where the item's own surface is another device's.
  const readOnly = ops.capabilities.open === "preview"
  const sessions = useClientLiveQuery(
    () => getSessionsByIds(entry.sessionIds),
    [entry.sessionIds.join("\n")],
    []
  )

  return (
    <aside
      className="flex h-full min-h-0 flex-col"
      aria-label={t("preview.label")}
      data-testid="files-preview"
    >
      <div className="flex items-start gap-2 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold" title={title}>
            {title}
          </h2>
          <p className="text-xs text-muted-foreground">{t(`kinds.${entryKindLabelKey(entry)}`)}</p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className={touch ? "size-11" : "size-7"}
          onClick={onClose}
          aria-label={t("preview.close")}
          data-testid="files-preview-close"
        >
          <XIcon className="size-4" aria-hidden />
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="p-4">
          <PreviewBody entry={entry} title={title} ops={ops} />
        </div>

        {readOnly && entry.trashedAt === undefined ? (
          <p
            className="mx-4 mb-4 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground"
            data-testid="files-preview-read-only"
          >
            {/* A team file changes by a new version, never in place (ADR-0262). */}
            {entry.team ? t("team.readOnlyPreview") : t("remote.readOnly")}
          </p>
        ) : null}

        {!entry.originAlive ? (
          <p
            className="mx-4 mb-4 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground"
            data-testid="files-preview-source-deleted"
          >
            {t("preview.sourceDeleted")}
          </p>
        ) : null}

        <dl className="mx-4 mb-4 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
          <dt className="text-muted-foreground">{t("preview.details.type")}</dt>
          <dd className="truncate">
            {entry.mediaType ?? entry.subtype ?? t(`kinds.${entryKindLabelKey(entry)}`)}
          </dd>
          {entry.language ? (
            <>
              <dt className="text-muted-foreground">{t("preview.details.language")}</dt>
              <dd className="[overflow-wrap:anywhere]">{entry.language}</dd>
            </>
          ) : null}
          {entry.workspace ? (
            <>
              <dt className="text-muted-foreground">{t("preview.details.path")}</dt>
              <dd
                className="[overflow-wrap:anywhere] font-mono"
                data-testid="files-preview-workspace-path"
              >
                {entry.workspace.relPath}
              </dd>
              {entry.workspace.change ? (
                <>
                  <dt className="text-muted-foreground">{t("preview.details.change")}</dt>
                  <dd data-testid="files-preview-workspace-change">
                    {t(`preview.workspaceChange.${entry.workspace.change}`)}
                  </dd>
                </>
              ) : null}
              {entry.workspace.adoption ? (
                <>
                  <dt className="text-muted-foreground">{t("preview.details.adoption")}</dt>
                  <dd data-testid="files-preview-workspace-adoption">
                    {t(`preview.workspaceAdoption.${entry.workspace.adoption}`)}
                  </dd>
                </>
              ) : null}
            </>
          ) : null}
          {entry.byteSize !== undefined ? (
            <>
              <dt className="text-muted-foreground">{t("preview.details.size")}</dt>
              <dd>{formatBytes(entry.byteSize)}</dd>
            </>
          ) : null}
          {entry.generated ? <GeneratedDetails generated={entry.generated} /> : null}
          <dt className="text-muted-foreground">{t("preview.details.added")}</dt>
          <dd>{format.dateTime(entry.createdAt, { dateStyle: "medium", timeStyle: "short" })}</dd>
          <dt className="text-muted-foreground">{t("preview.details.modified")}</dt>
          <dd>{format.dateTime(entry.updatedAt, { dateStyle: "medium", timeStyle: "short" })}</dd>
        </dl>

        {entry.trashedAt === undefined ? (
          <section className="mx-4 mb-4" data-testid="files-preview-tags-section">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <h3 className="text-xs font-medium text-muted-foreground">{t("preview.tags")}</h3>
              {organizeHeldBack ? null : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-xs"
                  onClick={() => openTags([entry.key])}
                  data-testid="files-preview-edit-tags"
                >
                  <TagIcon className="size-3" aria-hidden />
                  {t("actions.editTags")}
                </Button>
              )}
            </div>
            {organizeHeldBack ? (
              <p
                className="text-xs text-muted-foreground"
                data-testid="files-preview-tags-held-back"
              >
                {hint(organizeHeldBack)}
              </p>
            ) : entry.tags && entry.tags.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {entry.tags.map((tag) => (
                  <Badge key={tag} variant="secondary" className="text-[11px]">
                    {tag}
                  </Badge>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{t("preview.noTags")}</p>
            )}
          </section>
        ) : null}

        {entry.trashedAt === undefined && (entry.kind === "artifact" || entry.kind === "canvas") ? (
          <DocumentVersionSection entry={entry} readOnly={readOnly} />
        ) : null}

        {entry.team && ops.listVersions ? <FilesVersionSection entry={entry} ops={ops} /> : null}

        {entry.trashedAt === undefined && entry.team ? (
          <TeamAccessSection team={entry.team} />
        ) : entry.trashedAt === undefined ? (
          <AccessSection entry={entry} ops={ops} readOnly={readOnly} />
        ) : null}

        {sessions && sessions.length > 0 ? (
          <section className="mx-4 mb-4">
            <h3 className="mb-1 text-xs font-medium text-muted-foreground">
              {t("preview.conversations")}
            </h3>
            <ul className="flex flex-col gap-1">
              {sessions.map((session) => (
                <li key={session.id}>
                  <button
                    type="button"
                    className="w-full truncate rounded-md px-2 py-1 text-left text-sm hover:bg-accent/50"
                    onClick={() => void goToSession(session.id, router)}
                    title={t("preview.openConversation")}
                    data-testid={`files-preview-session-${session.id}`}
                  >
                    {session.title}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>

      {entry.trashedAt !== undefined ? (
        <TrashFooter entry={entry} actions={actions} touch={touch} />
      ) : (
        <div
          className={cn("flex flex-wrap gap-2 border-t p-3", touch && TOUCH_FOOTER)}
          data-testid="files-preview-footer"
        >
          {readOnly ? (
            // The preview is already what Open shows; its conversation is the way on.
            entry.originSessionId && entry.originAlive ? (
              <Button
                size="sm"
                onClick={() => void actions.goToConversation(entry.originSessionId!)}
                data-testid="files-preview-open-conversation"
              >
                <SquareArrowOutUpRightIcon aria-hidden />
                {t("preview.openConversation")}
              </Button>
            ) : null
          ) : (
            <Button
              size="sm"
              onClick={() => void actions.open(entry)}
              data-testid="files-preview-open"
            >
              <SquareArrowOutUpRightIcon aria-hidden />
              {t("actions.open")}
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => void actions.useInChat(entry)}
            disabled={useInChatHeldBack !== null}
            title={useInChatHeldBack ? hint(useInChatHeldBack) : undefined}
            data-testid="files-preview-use"
          >
            <MessageSquarePlusIcon aria-hidden />
            {t("actions.useInChat")}
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void actions.download(entry)}
            data-testid="files-preview-download"
          >
            <DownloadIcon aria-hidden />
            {t("actions.download")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void actions.toggleFavorite(entry)}
            aria-pressed={entry.favoritedAt !== undefined}
            disabled={organizeHeldBack !== null}
            title={organizeHeldBack ? hint(organizeHeldBack) : undefined}
            data-testid="files-preview-favorite"
          >
            <StarIcon
              className={
                entry.favoritedAt !== undefined ? "fill-amber-400 text-amber-400" : undefined
              }
              aria-hidden
            />
            {entry.favoritedAt !== undefined ? t("actions.unfavorite") : t("actions.favorite")}
          </Button>
        </div>
      )}
    </aside>
  )
}

/** In the Trash an item can only come back or go for good. */
function TrashFooter({
  entry,
  actions,
  touch,
}: {
  entry: FilesEntry
  actions: FilesActions
  touch: boolean
}) {
  const t = useTranslations("files")
  const format = useFormatter()
  const openDeleteForever = useFilesLibraryStore((s) => s.openDeleteForever)
  const capabilities = capabilitiesFor(useFilesOps(), { entries: [entry] })
  const hint = useFilesHeldBackHint()
  const writeHeldBack = heldBackOf(capabilities.write)
  const deleteHeldBack = heldBackOf(capabilities.deleteForever)
  return (
    <div
      className={cn("flex flex-col gap-2 border-t p-3", touch && TOUCH_FOOTER)}
      data-testid="files-preview-trash"
    >
      <p className="text-xs text-muted-foreground">
        {t("preview.trashedNotice", {
          date: format.dateTime(entry.trashedAt!, { dateStyle: "medium" }),
          purge: format.dateTime(entry.trashedAt! + FILES_TRASH_RETENTION_MS, {
            dateStyle: "medium",
          }),
        })}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          onClick={() => void actions.restore([entry])}
          disabled={writeHeldBack !== null}
          title={writeHeldBack ? hint(writeHeldBack) : undefined}
          data-testid="files-preview-restore"
        >
          <RotateCcwIcon aria-hidden />
          {t("actions.restore")}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="text-destructive hover:text-destructive"
          onClick={() => openDeleteForever([entry.key])}
          disabled={deleteHeldBack !== null}
          title={deleteHeldBack ? hint(deleteHeldBack) : undefined}
          data-testid="files-preview-delete-forever"
        >
          <Trash2Icon aria-hidden />
          {t("actions.deleteForever")}
        </Button>
      </div>
    </div>
  )
}

/** What the video's generation job recorded: prompt, provider and model, size. */
function GeneratedDetails({ generated }: { generated: NonNullable<FilesEntry["generated"]> }) {
  const t = useTranslations("files.preview.details")
  const format = useFormatter()
  return (
    <>
      <dt className="text-muted-foreground">{t("prompt")}</dt>
      <dd className="whitespace-pre-wrap break-words" data-testid="files-preview-prompt">
        {generated.prompt}
      </dd>
      <dt className="text-muted-foreground">{t("generatedWith")}</dt>
      <dd className="truncate">
        {t("generatedWithValue", {
          provider: getProviderDisplayName(generated.providerId),
          model: generated.modelId,
        })}
      </dd>
      {generated.durationSec !== undefined ? (
        <>
          <dt className="text-muted-foreground">{t("duration")}</dt>
          <dd>
            {t("durationValue", {
              seconds: format.number(Math.round(generated.durationSec * 10) / 10),
            })}
          </dd>
        </>
      ) : null}
      {generated.width !== undefined && generated.height !== undefined ? (
        <>
          <dt className="text-muted-foreground">{t("dimensions")}</dt>
          <dd>{t("dimensionsValue", { width: generated.width, height: generated.height })}</dd>
        </>
      ) : null}
    </>
  )
}

/** Bigger than the device may preview (a paired device's ceiling, a team file's preview ceiling). */
function overCeiling(entry: FilesEntry, ops: FilesOps): boolean {
  const max = ops.capabilities.maxPreviewBytes ?? ops.capabilities.maxTransferBytes
  return max !== undefined && (entry.byteSize ?? 0) > max
}

function PreviewBody({ entry, title, ops }: { entry: FilesEntry; title: string; ops: FilesOps }) {
  if (entry.kind === "image") {
    return (
      <FilesImageThumb
        hash={thumbnailHash(entry)}
        alt={title}
        full
        entry={entry}
        className="max-h-[60vh] w-full rounded-md object-contain"
      />
    )
  }
  if (overCeiling(entry, ops)) return <TooLarge team={ops.mode === "team"} />
  if (entry.kind === "artifact") {
    return ops.mode === "remote" ? (
      <RemoteArtifactPreview entry={entry} ops={ops} />
    ) : (
      <LocalArtifactPreview entry={entry} />
    )
  }
  return <BlobPreview entry={entry} ops={ops} />
}

function LocalArtifactPreview({ entry }: { entry: FilesEntry }) {
  const artifact = useArtifactStore((s) => s.artifacts[entry.sourceId])
  return artifact ? (
    <ArtifactPreview artifact={artifact} className="max-h-[60vh]" />
  ) : (
    <Unavailable />
  )
}

function classifyPreviewError(error: unknown): "too-large" | "truncated" | "missing" {
  if (error instanceof FilesRemoteError) {
    if (error.code === "files_remote_too_large") return "too-large"
    if (error.code === "files_remote_text_truncated") return "truncated"
  }
  return "missing"
}

/** The host's artifact, read once per version of the entry. */
function RemoteArtifactPreview({ entry, ops }: { entry: FilesEntry; ops: FilesOps }) {
  const t = useTranslations("files.preview")
  const sourceKey = `${entry.key}|${entry.updatedAt}`
  const [state, setState] = useState<
    | { key: string; artifact: Artifact }
    | { key: string; failed: "too-large" | "truncated" | "missing" }
    | null
  >(null)
  useEffect(() => {
    let cancelled = false
    void ops
      .artifactFor(entry)
      .then((artifact) => {
        if (cancelled) return
        setState(artifact ? { key: sourceKey, artifact } : { key: sourceKey, failed: "missing" })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        loggers.store.warn("files preview failed", { key: entry.key, error: String(error) })
        setState({ key: sourceKey, failed: classifyPreviewError(error) })
      })
    return () => {
      cancelled = true
    }
    // `sourceKey` captures every input that changes the artifact.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey, ops])
  if (!state || state.key !== sourceKey) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="files-preview-loading">
        {t("loading")}
      </p>
    )
  }
  if ("failed" in state) {
    if (state.failed === "too-large") return <TooLarge />
    if (state.failed === "truncated") return <PreviewTruncated />
    return <Unavailable />
  }
  return <ArtifactPreview artifact={state.artifact} className="max-h-[60vh]" />
}

/** Canvas documents and uploads: the bytes as an object URL, rendered by the chat file preview. */
function BlobPreview({ entry, ops }: { entry: FilesEntry; ops: FilesOps }) {
  const t = useTranslations("files.preview")
  const canvas = useArtifactStore((s) =>
    entry.kind === "canvas" ? s.canvasDocuments[entry.sourceId] : undefined
  )
  const [state, setState] = useState<
    | { key: string; url: string; filename: string; mediaType: string }
    | { key: string; failed: "too-large" | "truncated" | "missing" }
    | null
  >(null)
  const sourceKey = `${entry.key}|${entry.updatedAt}|${canvas?.content.length ?? ""}`

  useEffect(() => {
    let cancelled = false
    let url: string | null = null
    const controller = new AbortController()
    void ops
      .payloadFor(entry, { signal: controller.signal })
      .then((payload) => {
        if (cancelled) return
        if (!payload) {
          setState({ key: sourceKey, failed: "missing" })
          return
        }
        url = URL.createObjectURL(payload.blob)
        setState({
          key: sourceKey,
          url,
          filename: payload.filename,
          mediaType:
            entry.mediaType ??
            (canvas?.language === "markdown" ? "text/markdown" : payload.blob.type),
        })
      })
      .catch((error: unknown) => {
        if (cancelled || controller.signal.aborted) return
        loggers.store.warn("files preview failed", { key: entry.key, error: String(error) })
        setState({ key: sourceKey, failed: classifyPreviewError(error) })
      })
    return () => {
      cancelled = true
      controller.abort()
      if (url) URL.revokeObjectURL(url)
    }
    // `sourceKey` captures every input that changes the payload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey, ops])

  if (!state || state.key !== sourceKey) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="files-preview-loading">
        {t("loading")}
      </p>
    )
  }
  if ("failed" in state) {
    if (state.failed === "too-large") return <TooLarge />
    if (state.failed === "truncated") return <PreviewTruncated />
    return <Unavailable />
  }
  return <FilePartPreview url={state.url} mediaType={state.mediaType} filename={state.filename} />
}

/** A team file over the preview ceiling is still downloadable; a paired device's is not. */
function TooLarge({ team = false }: { team?: boolean }) {
  const t = useTranslations("files")
  return (
    <p className="text-sm text-muted-foreground" data-testid="files-preview-too-large">
      {team ? t("team.previewTooLarge") : t("remote.tooLarge")}
    </p>
  )
}

function PreviewTruncated() {
  const t = useTranslations("files.remote")
  return (
    <p className="text-sm text-muted-foreground" data-testid="files-preview-truncated">
      {t("previewTruncated")}
    </p>
  )
}

function Unavailable() {
  const t = useTranslations("files.preview")
  return (
    <p className="text-sm text-muted-foreground" data-testid="files-preview-unavailable">
      {t("unavailable")}
    </p>
  )
}

function DocumentVersionSection({ entry, readOnly }: { entry: FilesEntry; readOnly: boolean }) {
  const t = useTranslations("files.preview")
  const artifact = useArtifactStore((s) =>
    entry.kind === "artifact" ? s.artifacts[entry.sourceId] : undefined
  )
  const artifactVersionCount = useArtifactStore((s) =>
    entry.kind === "artifact" ? (s.artifactVersions[entry.sourceId]?.length ?? 0) : 0
  )
  const canvasVersionCount = useArtifactStore((s) =>
    entry.kind === "canvas" ? (s.canvasDocuments[entry.sourceId]?.versions?.length ?? 0) : 0
  )
  const [artifactSheetOpen, setArtifactSheetOpen] = useState(false)
  const count = entry.kind === "artifact" ? artifactVersionCount : canvasVersionCount

  return (
    <section className="mx-4 mb-4" data-testid="files-preview-versions-section">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">{t("versionHistory.title")}</h3>
        {count > 0 ? (
          <Badge variant="secondary" className="text-[10px]">
            {t("versionHistory.savedCount", { count })}
          </Badge>
        ) : null}
      </div>
      {readOnly ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid="files-preview-versions-desktop-hint"
        >
          {t("versionHistory.onDesktop")}
        </p>
      ) : entry.kind === "canvas" ? (
        <VersionHistoryPanel
          documentId={entry.sourceId}
          trigger={
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              data-testid="files-preview-version-trigger"
            >
              <HistoryIcon className="size-3.5" aria-hidden />
              {t("versionHistory.open")}
            </Button>
          }
        />
      ) : artifact ? (
        <Sheet open={artifactSheetOpen} onOpenChange={setArtifactSheetOpen}>
          <SheetTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              data-testid="files-preview-version-trigger"
            >
              <HistoryIcon className="size-3.5" aria-hidden />
              {t("versionHistory.open")}
            </Button>
          </SheetTrigger>
          <SheetContent className="flex w-full flex-col sm:max-w-md">
            <SheetHeader>
              <SheetTitle>{t("versionHistory.title")}</SheetTitle>
            </SheetHeader>
            <div className="mt-4 min-h-0 flex-1 overflow-y-auto">
              <PanelVersionHistory
                artifact={artifact}
                onVersionRestored={() => setArtifactSheetOpen(false)}
              />
            </div>
          </SheetContent>
        </Sheet>
      ) : (
        <p className="text-xs text-muted-foreground">{t("unavailable")}</p>
      )}
    </section>
  )
}

/**
 * Who sees a team file (ADR-0262), as far as this device knows. Only folders
 * can be restricted, so a file at the top of its workspace is open to all of
 * it. Inside a folder the listing does not say whether one above is
 * restricted, and someone holding a direct grant may not see the workspace.
 */
function TeamAccessSection({ team }: { team: FilesTeamFile }) {
  const t = useTranslations("files")
  const who = team.sharedGrant
    ? t(
        team.sharedGrant.permission === "write"
          ? "team.access.directWrite"
          : "team.access.directRead"
      )
    : team.path.includes("/")
      ? t("team.access.folder")
      : t("team.access.workspace")
  return (
    <section className="mx-4 mb-4" data-testid="files-preview-team-access">
      <div className="mb-1.5 flex items-center gap-1.5">
        <ShieldCheckIcon className="size-3.5 text-muted-foreground" aria-hidden />
        <h3 className="text-xs font-medium text-muted-foreground">{t("preview.access.title")}</h3>
      </div>
      <p className="text-xs text-muted-foreground">
        {who} {t("team.access.noLinks")}
      </p>
    </section>
  )
}

function AccessSection({
  entry,
  ops,
  readOnly,
}: {
  entry: FilesEntry
  ops: FilesOps
  readOnly: boolean
}) {
  const t = useTranslations("files.preview")
  const format = useFormatter()
  const [refreshSeq, setRefreshSeq] = useState(0)
  const [revokingCode, setRevokingCode] = useState<string | null>(null)
  const [accessState, setAccessState] = useState<{
    forKey: string
    data: FilesEntryAccess
  } | null>(null)

  const stateKey = `${entry.key}:${entry.sharedLinks ?? 0}:${refreshSeq}`

  useEffect(() => {
    if (!ops.accessFor) return
    let cancelled = false
    ops
      .accessFor(entry)
      .then((data) => {
        if (!cancelled) setAccessState({ forKey: stateKey, data })
      })
      .catch(() => {
        if (!cancelled) setAccessState({ forKey: stateKey, data: UNCHECKED_FILES_ENTRY_ACCESS })
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stateKey, ops])

  const handleRevoke = useCallback(
    async (code: string) => {
      if (!ops.revokeSharedLink) return
      setRevokingCode(code)
      try {
        await ops.revokeSharedLink(code)
        toast.success(t("access.revokedToast"))
        setRefreshSeq((n) => n + 1)
      } catch {
        toast.error(t("access.revokeFailedToast"))
      } finally {
        setRevokingCode(null)
      }
    },
    [ops, t]
  )

  const data = !ops.accessFor
    ? UNCHECKED_FILES_ENTRY_ACCESS
    : accessState?.forKey === stateKey
      ? accessState.data
      : null
  const hasShares = data !== null && (data.sharedLinks.length > 0 || data.liveGrants.length > 0)
  const unchecked = data?.unchecked ?? []
  // "Not shared" is said only when every place a share is recorded was read.
  const uncheckedNote =
    unchecked.length === 0
      ? null
      : !hasShares && unchecked.length === FILES_ACCESS_SOURCES.length
        ? t("access.unavailable")
        : t(hasShares ? "access.incomplete" : "access.unconfirmed", {
            sources: format.list(unchecked.map((source) => t(`access.source.${source}`))),
          })

  return (
    <section className="mx-4 mb-4" data-testid="files-preview-access-section">
      <div className="mb-1.5 flex items-center gap-1.5">
        <ShieldCheckIcon className="size-3.5 text-muted-foreground" aria-hidden />
        <h3 className="text-xs font-medium text-muted-foreground">{t("access.title")}</h3>
      </div>

      {data === null ? (
        <p className="text-xs text-muted-foreground">{t("access.loading")}</p>
      ) : !hasShares ? (
        uncheckedNote ? null : (
          <p className="text-xs text-muted-foreground" data-testid="files-preview-access-private">
            {t("access.private")}
          </p>
        )
      ) : (
        <div className="flex flex-col gap-2">
          {data.sharedLinks.map((link) => (
            <div
              key={link.code}
              className="flex items-start justify-between gap-2 rounded-md border px-2.5 py-2 text-xs"
              data-testid={`files-preview-share-link-${link.code}`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 font-medium">
                  <Link2Icon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="truncate">{link.title || link.code}</span>
                </div>
                {link.expiresAt !== undefined ? (
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {t("access.expiresAt", {
                      date: format.dateTime(link.expiresAt, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      }),
                    })}
                  </p>
                ) : null}
              </div>
              {ops.revokeSharedLink && !readOnly ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 shrink-0 px-2 text-xs text-destructive hover:text-destructive"
                  disabled={revokingCode === link.code}
                  onClick={() => void handleRevoke(link.code)}
                  data-testid={`files-preview-revoke-share-${link.code}`}
                >
                  {t("access.revoke")}
                </Button>
              ) : null}
            </div>
          ))}

          {data.liveGrants.map((grant) => (
            <div
              key={grant.id}
              className="rounded-md border px-2.5 py-2 text-xs"
              data-testid={`files-preview-live-grant-${grant.id}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-medium">
                  {grant.label || t("access.liveGrantDefault")}
                </span>
                <Badge variant="outline" className="text-[10px]">
                  {t(`access.grantStatus.${grant.status}`)}
                </Badge>
              </div>
              <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                {grant.matchedPaths.join(", ")}
              </p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {t("access.liveGrantMeta", {
                  protocols:
                    grant.protocols.length > 0
                      ? grant.protocols.map((p) => p.toUpperCase()).join("/")
                      : t("access.collabAudience"),
                  permissions: grant.permissions.join(", "),
                  date: format.dateTime(grant.expiresAt, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </p>
            </div>
          ))}

          {readOnly ? (
            <p className="text-[11px] text-muted-foreground">{t("access.manageOnDesktop")}</p>
          ) : null}
        </div>
      )}
      {uncheckedNote ? (
        <div
          role="status"
          className={cn("flex items-start justify-between gap-2", hasShares && "mt-2")}
          data-testid="files-preview-access-unchecked"
        >
          <p className="min-w-0 text-xs text-muted-foreground">{uncheckedNote}</p>
          {ops.accessFor ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-6 shrink-0 px-2 text-xs"
              onClick={() => setRefreshSeq((n) => n + 1)}
            >
              {t("access.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
