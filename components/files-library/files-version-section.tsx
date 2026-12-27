"use client"

/**
 * A team file's versions in the preview (ADR-0262): every immutable version,
 * newest first, the current one marked, with who uploaded it and how, and the
 * runs that pin it. Any version downloads (checked against its digest);
 * an older one can be made current again as a new version by whoever may
 * change the file.
 */

import { useCallback, useEffect, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"
import { DownloadIcon, HistoryIcon, LockIcon, RotateCcwIcon } from "lucide-react"
import { loggers } from "@cognia/logging"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { downloadBlob } from "@/lib/files/download"
import {
  capabilitiesFor,
  FilesBackendError,
  heldBackOf,
  type FilesOps,
  type FilesVersion,
} from "@/lib/files-library/ops"
import type { FilesEntry } from "@/lib/files-library/types"
import { formatBytes } from "@/lib/storage/usage"
import { isAbortError, useFilesTransferStore } from "@/stores/files-library/files-transfer-store"

import { useFilesHeldBackHint } from "./files-held-back"

const log = loggers.store

type VersionsState =
  | { for: string; status: "loading" }
  | { for: string; status: "ready"; versions: FilesVersion[] }
  | { for: string; status: "failed"; code: string }

function codeOf(error: unknown): string {
  return error instanceof FilesBackendError ? error.code : "unknown"
}

export function FilesVersionSection({
  entry,
  ops,
}: {
  entry: FilesEntry
  ops: Pick<
    FilesOps,
    | "listVersions"
    | "downloadVersion"
    | "downloadToDevice"
    | "promoteVersion"
    | "capabilities"
    | "capabilitiesOf"
  >
}) {
  const t = useTranslations("files")
  const format = useFormatter()
  const hint = useFilesHeldBackHint()
  const writeHeldBack = heldBackOf(capabilitiesFor(ops, { entries: [entry] }).write)
  // A new current version re-reads the list.
  const listKey = `${entry.key}|${entry.team?.version.id ?? ""}`
  const [state, setState] = useState<VersionsState>({ for: listKey, status: "loading" })
  const [reload, setReload] = useState(0)
  const [promoting, setPromoting] = useState<string | null>(null)
  const { listVersions } = ops

  useEffect(() => {
    if (!listVersions) return
    let cancelled = false
    listVersions(entry)
      .then((versions) => {
        if (!cancelled) setState({ for: listKey, status: "ready", versions })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        log.warn("team file versions failed", { key: entry.key, error: String(error) })
        setState({ for: listKey, status: "failed", code: codeOf(error) })
      })
    return () => {
      cancelled = true
    }
    // `listKey` captures the entry and its current version.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listKey, listVersions, reload])

  const message = useCallback(
    (code: string) => {
      const key = `errors.${code}`
      return t.has(key) ? t(key) : t("errors.unknown")
    },
    [t]
  )

  const download = useCallback(
    async (version: FilesVersion) => {
      if (!ops.downloadToDevice && !ops.downloadVersion) return
      // Enforce the same page transfer size cap on historical versions as current versions
      // when streaming to disk is unavailable.
      const maxBytes = ops.capabilities.maxTransferBytes
      if (maxBytes !== undefined && version.byteLength > maxBytes) {
        toast.error(message("team_files_page_too_large"))
        return
      }
      const name = t("versions.downloadName", { title: entry.title, id: version.id.slice(0, 8) })
      const run = async (existing?: string): Promise<void> => {
        const controller = new AbortController()
        const store = useFilesTransferStore.getState()
        const taskId: string =
          existing ??
          store.enqueueTask({
            kind: "team-download",
            name,
            totalBytes: version.byteLength,
            status: "running",
            abortController: controller,
            retryFn: () => run(taskId),
          })
        if (existing) store.markRunning(existing, controller)
        try {
          const transferOptions = {
            signal: controller.signal,
            onProgress: ({
              loadedBytes,
              totalBytes,
            }: {
              loadedBytes: number
              totalBytes: number
            }) => useFilesTransferStore.getState().updateProgress(taskId, loadedBytes, totalBytes),
          }
          if (ops.downloadToDevice) {
            const saved = await ops.downloadToDevice(entry, { ...transferOptions, version })
            if (saved.kind === "cancelled") {
              useFilesTransferStore.getState().cancelTask(taskId)
              return
            }
            if (saved.kind === "saved") {
              useFilesTransferStore.getState().markCompleted(taskId)
              const reveal = saved.reveal
              toast.success(
                t("toasts.downloaded", { title: saved.filename }),
                reveal
                  ? {
                      action: {
                        label: t("toasts.showInFolder"),
                        onClick: () => void reveal(),
                      },
                    }
                  : undefined
              )
              return
            }
            downloadBlob(saved.blob, saved.filename)
            useFilesTransferStore.getState().markCompleted(taskId)
            return
          }
          const payload = await ops.downloadVersion!(entry, version, transferOptions)
          downloadBlob(payload.blob, payload.filename)
          useFilesTransferStore.getState().markCompleted(taskId)
        } catch (error) {
          if (isAbortError(error) || controller.signal.aborted) {
            useFilesTransferStore.getState().cancelTask(taskId)
            return
          }
          useFilesTransferStore.getState().markFailed(taskId, message(codeOf(error)))
          toast.error(message(codeOf(error)))
        }
      }
      await run()
    },
    [ops, entry, t, message]
  )

  const promote = useCallback(
    async (version: FilesVersion) => {
      if (!ops.promoteVersion) return
      setPromoting(version.id)
      try {
        await ops.promoteVersion(entry, version)
        toast.success(t("versions.promoted"))
        setReload((value) => value + 1)
      } catch (error) {
        toast.error(message(codeOf(error)))
      } finally {
        setPromoting(null)
      }
    },
    [ops, entry, t, message]
  )

  const current = state.for === listKey ? state : { for: listKey, status: "loading" as const }

  return (
    <section className="mx-4 mb-4" data-testid="files-preview-team-versions">
      <h3 className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <HistoryIcon className="size-3.5" aria-hidden />
        {t("versions.title")}
      </h3>
      {current.status === "loading" ? (
        <p className="text-xs text-muted-foreground" data-testid="files-versions-loading">
          {t("loading")}
        </p>
      ) : current.status === "failed" ? (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span data-testid="files-versions-failed">{message(current.code)}</span>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 px-2 text-xs"
            onClick={() => setReload((value) => value + 1)}
            data-testid="files-versions-retry"
          >
            {t("versions.retry")}
          </Button>
        </div>
      ) : (
        <ol className="flex flex-col gap-1.5">
          {current.versions.map((version) => (
            <li
              key={version.id}
              className="flex items-start gap-2 rounded-md border px-2 py-1.5 text-xs"
              data-testid={`files-version-${version.id}`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">
                    {format.dateTime(version.createdAt, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </span>
                  {version.current ? (
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                      {t("versions.current")}
                    </Badge>
                  ) : null}
                  {version.pinnedBy > 0 ? (
                    <Badge
                      variant="outline"
                      className="h-4 gap-0.5 px-1.5 text-[10px]"
                      title={t("versions.pinnedHint")}
                    >
                      <LockIcon className="size-2.5" aria-hidden />
                      {t("versions.pinned", { count: version.pinnedBy })}
                    </Badge>
                  ) : null}
                </div>
                <p className="text-muted-foreground">
                  {t(`versions.method.${version.method}`)} · {formatBytes(version.byteLength)}
                  {version.promotedFrom ? ` · ${t("versions.promotedFrom")}` : ""}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-6"
                  aria-label={t("versions.download")}
                  title={t("versions.download")}
                  onClick={() => void download(version)}
                  data-testid={`files-version-download-${version.id}`}
                >
                  <DownloadIcon className="size-3.5" aria-hidden />
                </Button>
                {version.current ? null : (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-6"
                    aria-label={t("versions.promote")}
                    title={writeHeldBack ? hint(writeHeldBack) : t("versions.promote")}
                    disabled={writeHeldBack !== null || promoting !== null}
                    onClick={() => void promote(version)}
                    data-testid={`files-version-promote-${version.id}`}
                  >
                    <RotateCcwIcon className="size-3.5" aria-hidden />
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
