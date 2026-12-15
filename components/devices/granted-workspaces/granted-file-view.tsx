"use client"

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { ArrowLeftIcon, RefreshCwIcon, SaveIcon } from "lucide-react"
import { toast } from "sonner"

import { Surface } from "@/components/surface/surface"
import { languageFromPath } from "@/components/editor/editor-language"
import { LightCodeEditor } from "@/components/editor/light-code-editor"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { isWorkspaceFileConflict } from "@/lib/files/workspace-fs"
import type { WorkspaceEntry } from "@/lib/files/types"
import { formatBytes } from "@/lib/storage/usage"

import {
  baseName,
  IMAGE_PREVIEW_MAX_BYTES,
  imageMimeOf,
  TEXT_PREVIEW_MAX_BYTES,
  type GrantedWorkspaceFs,
} from "./granted-workspace-fs"

type Loaded =
  | { kind: "loading" }
  | { kind: "too-large" }
  | { kind: "error"; message: string }
  | { kind: "image"; src: string }
  | { kind: "text"; content: string; sha256: string }

export interface GrantedFileViewProps {
  root: string
  entry: WorkspaceEntry
  canWrite: boolean
  fs: GrantedWorkspaceFs
  onClose: () => void
  /** Told whenever the draft starts or stops differing from the Host's copy. */
  onDirtyChange: (dirty: boolean) => void
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * One file of a granted workspace: an image preview, or the text in an editor
 * that is read-only without `files.write`. A save names the version it was
 * read at, so a file changed on the Host in the meantime is reported as a
 * conflict instead of being overwritten.
 */
export function GrantedFileView({
  root,
  entry,
  canWrite,
  fs,
  onClose,
  onDirtyChange,
}: GrantedFileViewProps) {
  const t = useTranslations("devices.grantedWorkspaces.file")
  const name = baseName(entry.relPath)
  const imageMime = imageMimeOf(entry.relPath)
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" })
  const [draft, setDraft] = useState("")
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [generation, setGeneration] = useState(0)

  useEffect(() => {
    let cancelled = false
    const limit = imageMime ? IMAGE_PREVIEW_MAX_BYTES : TEXT_PREVIEW_MAX_BYTES
    void Promise.resolve()
      .then(async (): Promise<Loaded> => {
        if (!cancelled) setLoaded({ kind: "loading" })
        if (entry.size > limit) return { kind: "too-large" }
        if (imageMime) {
          const data = await fs.readBase64(root, entry.relPath, limit)
          return { kind: "image", src: `data:${imageMime};base64,${data}` }
        }
        const file = await fs.readText(root, entry.relPath, limit)
        return { kind: "text", content: file.content, sha256: file.sha256 }
      })
      .catch((error: unknown): Loaded => ({ kind: "error", message: errorText(error) }))
      .then((next) => {
        if (cancelled) return
        setLoaded(next)
        setConflict(false)
        if (next.kind === "text") setDraft(next.content)
      })
    return () => {
      cancelled = true
    }
  }, [entry.relPath, entry.size, fs, generation, imageMime, root])

  const dirty = loaded.kind === "text" && draft !== loaded.content
  useEffect(() => {
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])
  useEffect(() => () => onDirtyChange(false), [onDirtyChange])

  const save = useCallback(async () => {
    if (loaded.kind !== "text" || !canWrite || saving) return
    setSaving(true)
    try {
      const result = await fs.writeChecked(root, entry.relPath, draft, {
        expectedSha256: loaded.sha256,
      })
      setLoaded({ kind: "text", content: draft, sha256: result.sha256 })
      setConflict(false)
      toast.success(t("saved", { name }))
    } catch (error) {
      if (isWorkspaceFileConflict(error)) setConflict(true)
      else toast.error(t("saveError", { name, error: errorText(error) }))
    } finally {
      setSaving(false)
    }
  }, [canWrite, draft, entry.relPath, fs, loaded, name, root, saving, t])

  const requestClose = () => (dirty ? setConfirmClose(true) : onClose())

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="granted-file-view">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="ghost" onClick={requestClose} data-testid="granted-file-close">
          <ArrowLeftIcon className="mr-1 size-3.5" aria-hidden="true" />
          {t("close")}
        </Button>
        <span className="min-w-0 truncate font-mono text-xs font-medium">{entry.relPath}</span>
        {!canWrite ? (
          <Badge variant="secondary" data-testid="granted-file-read-only">
            {t("readOnly")}
          </Badge>
        ) : null}
        {dirty ? (
          <span className="text-xs text-muted-foreground" data-testid="granted-file-dirty">
            {t("unsaved")}
          </span>
        ) : null}
        {canWrite && loaded.kind === "text" ? (
          <Button
            size="sm"
            className="ml-auto"
            onClick={() => void save()}
            disabled={!dirty || saving}
            data-testid="granted-file-save"
          >
            <SaveIcon className="mr-1 size-3.5" aria-hidden="true" />
            {saving ? t("saving") : t("save")}
          </Button>
        ) : null}
      </div>

      {conflict ? (
        <Alert variant="destructive" data-testid="granted-file-conflict">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span>{t("conflict", { name })}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setGeneration((value) => value + 1)}
              data-testid="granted-file-reload"
            >
              <RefreshCwIcon className="mr-1 size-3.5" aria-hidden="true" />
              {t("reload")}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {loaded.kind === "loading" ? (
        <p className="text-xs text-muted-foreground">{t("loading")}</p>
      ) : loaded.kind === "too-large" ? (
        <p className="text-xs text-muted-foreground" data-testid="granted-file-too-large">
          {t("tooLarge", { name, size: formatBytes(entry.size) })}
        </p>
      ) : loaded.kind === "error" ? (
        <p className="text-xs text-destructive" data-testid="granted-file-error">
          {t("openError", { name, error: loaded.message })}
        </p>
      ) : loaded.kind === "image" ? (
        <Surface className="flex min-h-0 flex-1 items-start justify-center overflow-auto rounded-md border bg-muted/30 p-3">
          {/* A data URL the Host just returned; next/image cannot optimize it. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={loaded.src}
            alt={name}
            className="max-h-full max-w-full object-contain"
            data-testid="granted-file-image"
          />
        </Surface>
      ) : (
        <LightCodeEditor
          value={draft}
          onChange={setDraft}
          language={languageFromPath(entry.relPath)}
          readOnly={!canWrite}
          diagnostics={false}
          className="min-h-0 flex-1 overflow-hidden rounded-md border"
        />
      )}

      <AlertDialog open={confirmClose} onOpenChange={setConfirmClose}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("discardTitle", { name })}</AlertDialogTitle>
            <AlertDialogDescription>{t("discardBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("keepEditing")}</AlertDialogCancel>
            <AlertDialogAction onClick={onClose} data-testid="granted-file-discard">
              {t("discard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
