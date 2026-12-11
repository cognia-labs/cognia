"use client"

/**
 * Every resource the ledger recorded for the runs in view, in the
 * Conversation changes tab's Files view (ADR-0267): source files and generated
 * outputs alike, filtered by who made the change, what kind of change it was
 * and whether it is source or generated.
 *
 * The Changes view shows what a run changed as a diff; this one answers the
 * questions a diff cannot: what a generated output or binary looks like, what
 * a file's captured text is, and getting the bytes out. A sensitive path is
 * read only after a one-time authorization, and a generated output's content
 * is not retained at all, which the view says rather than showing an error.
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { DownloadIcon, Loader2Icon, LockKeyholeIcon } from "lucide-react"

import { FilePreviewSurface } from "@/components/file-viewer/file-preview-surface"
import { useConfirmDialog } from "@/components/shared/confirm-dialog"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  downloadTaskResource,
  listTaskResources,
  readTaskResource,
} from "@/lib/task-workspace/client"
import type { ResourceChange, TaskWorkspaceOrigin } from "@/lib/task-workspace/types"
import { cn } from "@/lib/utils"

import { blobPreview, LedgerResourcePreview, runnablePreview } from "./ledger-resource-preview"

/** Text read for the Source view, at most. */
const SOURCE_BYTES = 1024 * 1024

export interface LedgerFilesScope {
  /** Tasks whose resources are listed. */
  taskIds: string[]
  /** Only these runs' resources; absent lists every run of the tasks. */
  runIds?: string[]
  /** Originating Host for historical runs (F07). */
  origin?: TaskWorkspaceOrigin
}

export interface LedgerResourceFilters {
  origin: "all" | ResourceChange["origin"]
  kind: "all" | ResourceChange["kind"]
  captureClass: "all" | ResourceChange["captureClass"]
}

export const ALL_LEDGER_FILTERS: LedgerResourceFilters = {
  origin: "all",
  kind: "all",
  captureClass: "all",
}

/** The resources a scope and its filters show, newest revision of each path. */
export function visibleLedgerResources(
  resources: readonly ResourceChange[],
  scope: Pick<LedgerFilesScope, "runIds">,
  filters: LedgerResourceFilters
): ResourceChange[] {
  const runs = scope.runIds ? new Set(scope.runIds) : null
  const latest = new Map<string, ResourceChange>()
  for (const resource of resources) {
    if (runs && !runs.has(resource.runId)) continue
    if (filters.origin !== "all" && resource.origin !== filters.origin) continue
    if (filters.kind !== "all" && resource.kind !== filters.kind) continue
    if (filters.captureClass !== "all" && resource.captureClass !== filters.captureClass) continue
    const key = `${resource.runId}\u0000${resource.path}`
    const seen = latest.get(key)
    if (!seen || seen.revision < resource.revision) latest.set(key, resource)
  }
  return [...latest.values()].sort((a, b) => a.path.localeCompare(b.path))
}

type Pane = "source" | "preview"

export function LedgerFilesView({
  scope,
  layout,
  revision = 0,
}: {
  scope: LedgerFilesScope
  layout: "desktop" | "mobile"
  /** Bump to read the ledger again. */
  revision?: number
}) {
  const t = useTranslations("artifacts.workspace.taskResources")
  const tChanges = useTranslations("artifacts.workspace.changes")
  const { confirm, dialog } = useConfirmDialog()
  const [resources, setResources] = useState<{
    key: string
    items: ResourceChange[]
    error: string | null
  } | null>(null)
  const [actionError, setActionError] = useState<{ key: string; message: string } | null>(null)
  const [filters, setFilters] = useState<LedgerResourceFilters>(ALL_LEDGER_FILTERS)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [pane, setPane] = useState<Pane>("source")
  // Scope script execution opt-in to the exact selected resource key so switching
  // to another HTML/SVG file never inherits script permissions automatically.
  const [sandboxedKey, setSandboxedKey] = useState<string | null>(null)
  const [read, setRead] = useState<{
    key: string
    content: string | null
    blobUrl: string | null
    error: string | null
  } | null>(null)
  const [authorized, setAuthorized] = useState<string | null>(null)
  const [downloading, setDownloading] = useState(false)
  const reading = useRef<AbortController | null>(null)
  const mobile = layout === "mobile"
  const scopeKey = JSON.stringify([
    scope.taskIds,
    scope.runIds ?? null,
    scope.origin ?? null,
    revision,
  ])

  useEffect(() => {
    let cancelled = false
    void Promise.all(
      scope.taskIds.map((taskId) =>
        scope.origin ? listTaskResources(taskId, scope.origin) : listTaskResources(taskId)
      )
    )
      .then((lists) => {
        if (!cancelled) setResources({ key: scopeKey, items: lists.flat(), error: null })
      })
      .catch((reason: unknown) => {
        // Key the failure to `scopeKey` so the loading spinner stops and switching
        // to a succeeding scope clears the stale error banner.
        if (!cancelled) {
          setResources({
            key: scopeKey,
            items: [],
            error: reason instanceof Error ? reason.message : String(reason),
          })
        }
      })
    return () => {
      cancelled = true
    }
    // `scopeKey` is the value identity of the scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey])

  const loaded = resources?.key === scopeKey
  const listError = loaded ? resources.error : null
  const error =
    listError ?? (actionError && actionError.key === scopeKey ? actionError.message : null)

  const visible = useMemo(
    () => (loaded && !listError ? visibleLedgerResources(resources.items, scope, filters) : []),
    // `scopeKey` covers `scope`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loaded, listError, resources, scopeKey, filters]
  )
  const keyOf = (resource: ResourceChange) => `${resource.runId}:${resource.path}`
  const selected = visible.find((resource) => keyOf(resource) === selectedKey) ?? null
  const runSandboxed = selected !== null && sandboxedKey === keyOf(selected)
  const selectedId = selected
    ? `${keyOf(selected)}:${selected.hash}:${pane}:${JSON.stringify(scope.origin ?? null)}`
    : null
  const contentRetained = Boolean(
    selected && selected.captureClass !== "generated" && selected.contentCaptured !== false
  )
  const needsAuthorization = Boolean(
    selected?.sensitive && authorized !== (selected ? keyOf(selected) : null)
  )

  useEffect(() => {
    reading.current?.abort()
    if (!selected || !selectedId || !contentRetained || needsAuthorization) return
    const controller = new AbortController()
    reading.current = controller
    const allowSensitive = selected.sensitive
    const load = async () => {
      if (selected.kind === "deleted") return { content: null, blobUrl: null }
      if (pane === "preview" && blobPreview(selected.mediaType)) {
        const blob = scope.origin
          ? await downloadTaskResource(
              selected.runId,
              selected.path,
              allowSensitive,
              controller.signal,
              scope.origin
            )
          : await downloadTaskResource(
              selected.runId,
              selected.path,
              allowSensitive,
              controller.signal
            )
        return { content: null, blobUrl: URL.createObjectURL(blob) }
      }
      if (selected.binary) return { content: null, blobUrl: null }
      const text = await readTaskResource(selected.runId, selected.path, {
        maxBytes: SOURCE_BYTES,
        allowSensitive,
        ...(scope.origin ? { origin: scope.origin } : {}),
      })
      return { content: text.content, blobUrl: null }
    }
    void load()
      .then((next) => {
        if (controller.signal.aborted) {
          if (next.blobUrl) URL.revokeObjectURL(next.blobUrl)
          return
        }
        setRead({ key: selectedId, ...next, error: null })
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setRead({
          key: selectedId,
          content: null,
          blobUrl: null,
          error: reason instanceof Error ? reason.message : String(reason),
        })
      })
    return () => controller.abort()
  }, [selected, selectedId, contentRetained, needsAuthorization, pane, scope.origin])

  useEffect(
    () => () => {
      if (read?.blobUrl) URL.revokeObjectURL(read.blobUrl)
    },
    [read]
  )

  const current = read && read.key === selectedId ? read : null

  const authorize = async () => {
    if (!selected) return
    const accepted = await confirm({
      title: t("sensitiveConfirmTitle"),
      description: t("sensitiveConfirm"),
      details: <p className="truncate font-mono text-xs text-muted-foreground">{selected.path}</p>,
      confirmLabel: t("authorizeOnce"),
      testid: "ledger-files-sensitive-confirm",
    })
    if (accepted) setAuthorized(keyOf(selected))
  }

  const download = async () => {
    if (!selected) return
    if (selected.sensitive && needsAuthorization) {
      await authorize()
      return
    }
    setDownloading(true)
    setActionError(null)
    try {
      const blob = scope.origin
        ? await downloadTaskResource(
            selected.runId,
            selected.path,
            selected.sensitive,
            undefined,
            scope.origin
          )
        : await downloadTaskResource(selected.runId, selected.path, selected.sensitive)
      const url = URL.createObjectURL(blob)
      try {
        const anchor = document.createElement("a")
        anchor.href = url
        anchor.download = selected.path.split("/").pop() ?? "resource"
        anchor.click()
      } finally {
        URL.revokeObjectURL(url)
      }
    } catch (reason) {
      setActionError({
        key: scopeKey,
        message: reason instanceof Error ? reason.message : String(reason),
      })
    } finally {
      setDownloading(false)
    }
  }

  const select = cn(
    "rounded-md border bg-background px-2",
    mobile ? "h-9 w-full min-w-0 truncate text-sm" : "h-8 text-xs"
  )
  const wrapper = mobile ? "min-w-0 w-full" : undefined
  const hasRichPreview = Boolean(
    selected &&
    (selected.mediaType === "text/markdown" ||
      selected.mediaType === "application/json" ||
      runnablePreview(selected.mediaType) ||
      blobPreview(selected.mediaType))
  )
  const shownPane: Pane = hasRichPreview ? pane : "source"

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="ledger-files-view">
      <div
        className={cn(
          "flex shrink-0 items-center gap-2 border-b p-2",
          mobile ? "grid grid-cols-2" : "flex-wrap"
        )}
        data-testid="ledger-files-filters"
      >
        <NativeSelect
          aria-label={t("originFilter")}
          value={filters.origin}
          onChange={(event) =>
            setFilters({
              ...filters,
              origin: event.target.value as LedgerResourceFilters["origin"],
            })
          }
          className={select}
          wrapperClassName={wrapper}
        >
          <option value="all">{t("allOrigins")}</option>
          <option value="agent">{t("agent")}</option>
          <option value="user">{t("user")}</option>
          <option value="unknown">{t("unknown")}</option>
        </NativeSelect>
        <NativeSelect
          aria-label={t("statusFilter")}
          value={filters.kind}
          onChange={(event) =>
            setFilters({ ...filters, kind: event.target.value as LedgerResourceFilters["kind"] })
          }
          className={select}
          wrapperClassName={wrapper}
        >
          <option value="all">{t("allStatuses")}</option>
          <option value="created">{t("created")}</option>
          <option value="modified">{t("modified")}</option>
          <option value="deleted">{t("deleted")}</option>
          <option value="renamed">{t("renamed")}</option>
        </NativeSelect>
        <NativeSelect
          aria-label={t("captureFilter")}
          value={filters.captureClass}
          onChange={(event) =>
            setFilters({
              ...filters,
              captureClass: event.target.value as LedgerResourceFilters["captureClass"],
            })
          }
          className={select}
          wrapperClassName={wrapper}
        >
          <option value="all">{t("allCaptureClasses")}</option>
          <option value="source">{t("sourceFiles")}</option>
          <option value="generated">{t("generatedFiles")}</option>
        </NativeSelect>
      </div>
      {error ? (
        <p role="alert" className="border-b px-3 py-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <div
        className={cn(
          "grid min-h-0 flex-1",
          mobile ? "grid-rows-[minmax(8rem,35%)_1fr]" : "grid-cols-[minmax(12rem,32%)_1fr]"
        )}
      >
        <ul
          className={cn("min-h-0 overflow-auto", mobile ? "border-b" : "border-r")}
          data-testid="ledger-files-list"
        >
          {!loaded ? (
            <li className="flex justify-center p-4">
              <Loader2Icon className="size-4 animate-spin" aria-label={t("loading")} />
            </li>
          ) : listError ? null : visible.length === 0 ? (
            <li className="p-4 text-center text-sm text-muted-foreground">{t("empty")}</li>
          ) : (
            visible.map((resource) => (
              <li key={keyOf(resource)}>
                <button
                  type="button"
                  onClick={() => setSelectedKey(keyOf(resource))}
                  aria-current={keyOf(resource) === selectedKey ? "true" : undefined}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-2 border-b px-3 text-left",
                    mobile ? "min-h-11 py-2 text-sm" : "py-2 text-xs",
                    keyOf(resource) === selectedKey && "bg-accent"
                  )}
                  data-testid={`ledger-file-${resource.path}`}
                >
                  {resource.sensitive ? (
                    <LockKeyholeIcon className="size-3.5 shrink-0" aria-label={t("sensitive")} />
                  ) : null}
                  <span className="min-w-0 flex-1 truncate">{resource.path}</span>
                  <span className="shrink-0 text-muted-foreground">{t(resource.kind)}</span>
                </button>
              </li>
            ))
          )}
        </ul>
        <div className="flex min-h-0 min-w-0 flex-col">
          {!selected ? (
            <div className="flex h-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
              {t("selectResource")}
            </div>
          ) : (
            <>
              <div className="flex min-w-0 flex-wrap items-center gap-2 border-b p-2">
                {hasRichPreview ? (
                  <Tabs value={shownPane} onValueChange={(value) => setPane(value as Pane)}>
                    <TabsList>
                      <TabsTrigger value="source">{t("source")}</TabsTrigger>
                      <TabsTrigger value="preview">{t("preview")}</TabsTrigger>
                    </TabsList>
                  </Tabs>
                ) : (
                  <span className="text-xs font-medium">{t("source")}</span>
                )}
                {shownPane === "preview" && runnablePreview(selected.mediaType) ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-pressed={runSandboxed}
                    onClick={() =>
                      setSandboxedKey((current) =>
                        current === keyOf(selected) ? null : keyOf(selected)
                      )
                    }
                    data-testid="ledger-files-run-sandboxed"
                  >
                    {runSandboxed ? t("staticPreview") : t("runSandboxed")}
                  </Button>
                ) : null}
              </div>
              <div className="min-h-0 flex-1 overflow-auto">
                {!contentRetained ? (
                  <div className="flex h-full items-center justify-center p-4 text-center text-sm text-muted-foreground">
                    {t("generatedMetadataOnly")}
                  </div>
                ) : needsAuthorization ? (
                  <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-sm text-muted-foreground">
                    <LockKeyholeIcon className="size-6" />
                    <p>{t("sensitiveDescription")}</p>
                    <Button type="button" onClick={() => void authorize()}>
                      {t("authorizeOnce")}
                    </Button>
                  </div>
                ) : !current ? (
                  <Loader2Icon
                    className="mx-auto mt-8 size-5 animate-spin"
                    aria-label={t("loading")}
                  />
                ) : current.error ? (
                  <pre className="whitespace-pre-wrap p-3 text-sm text-destructive">
                    {current.error}
                  </pre>
                ) : shownPane === "preview" ? (
                  <div className="h-full p-3">
                    <LedgerResourcePreview
                      resource={selected}
                      content={current.content}
                      blobUrl={current.blobUrl}
                      runSandboxed={runSandboxed}
                    />
                  </div>
                ) : current.content === null ? (
                  <p className="p-3 text-sm text-muted-foreground">
                    {selected.kind === "deleted" ? tChanges("deletedNoSource") : t("binarySource")}
                  </p>
                ) : (
                  <FilePreviewSurface
                    request={{
                      requestId: selectedId ?? keyOf(selected),
                      source: "attachment",
                      relPath: selected.path,
                      displayName: selected.path.split("/").pop() ?? selected.path,
                      mimeType: selected.mediaType,
                      providedText: current.content,
                    }}
                  />
                )}
              </div>
              <div className="flex min-w-0 items-center gap-3 border-t px-3 py-1.5 text-xs text-muted-foreground">
                <span className="min-w-0 truncate">{selected.mediaType}</span>
                <span>{t("bytes", { count: selected.size })}</span>
                {selected.insertions !== null ? (
                  <span>
                    +{selected.insertions} / -{selected.deletions}
                  </span>
                ) : null}
                <Button
                  type="button"
                  className="ml-auto"
                  size="sm"
                  variant="ghost"
                  disabled={downloading || !contentRetained || selected.kind === "deleted"}
                  onClick={() => void download()}
                  data-testid="ledger-files-download"
                >
                  <DownloadIcon className="size-3.5" />
                  {t("download")}
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
      {dialog}
    </div>
  )
}
