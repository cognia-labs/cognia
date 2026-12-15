"use client"

import { FileUpIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { useEffect, useState } from "react"
import { open as openDialog } from "@tauri-apps/plugin-dialog"

import { Surface } from "@/components/surface/surface"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import {
  commitPasswordImport,
  importPasswordsFromBrowser,
  importPasswordsFromCsv,
  listPasswordSources,
  PASSWORD_CSV_FORMATS,
  previewPasswordsFromBrowser,
  previewPasswordsFromCsv,
  undoPasswordImport,
  userPresenceErrorCode,
  type PasswordCsvFormat,
  type PasswordImportConflictPolicy,
  type PasswordImportPreview,
  type PasswordImportResult,
  type PasswordSource,
} from "@/lib/browser/passwords"

const PRIMARY_PASSWORD_SET = "primary_password_set"

function ImportPreviewPanel({
  preview,
  overwriteIndices,
  onToggleOverwrite,
  onConfirm,
  onCancel,
  busy,
}: {
  preview: PasswordImportPreview
  overwriteIndices: ReadonlySet<number>
  onToggleOverwrite: (index: number) => void
  onConfirm: () => void
  onCancel: () => void
  busy: boolean
}) {
  const t = useTranslations("browserVault.passwords.import")
  const counts = preview.entries.reduce(
    (acc, entry) => {
      acc[entry.status] += 1
      return acc
    },
    { new: 0, conflict: 0, identical: 0, invalid: 0 }
  )
  const conflicts = preview.entries.filter((entry) => entry.status === "conflict")
  const primaryPasswordSet = preview.errors.some((error) => error.includes(PRIMARY_PASSWORD_SET))
  const otherErrors = preview.errors.filter((error) => !error.includes(PRIMARY_PASSWORD_SET))
  return (
    <Surface
      className="grid gap-2 rounded-md border bg-muted/40 p-3 text-xs"
      data-testid="password-import-preview"
    >
      <p className="font-medium">
        {t("preview.summary", {
          newCount: counts.new,
          conflictCount: counts.conflict,
          identicalCount: counts.identical,
          invalidCount: counts.invalid,
        })}
      </p>
      {preview.skippedAppBound > 0 && (
        <Alert>
          <AlertDescription>{t("appBound", { count: preview.skippedAppBound })}</AlertDescription>
        </Alert>
      )}
      {primaryPasswordSet && (
        <Alert variant="destructive">
          <AlertDescription>{t("primaryPasswordSet")}</AlertDescription>
        </Alert>
      )}
      {otherErrors.length > 0 && (
        <p className="text-destructive">{t("errors", { count: otherErrors.length })}</p>
      )}
      {conflicts.length > 0 && (
        <div className="grid gap-1.5">
          <p className="text-muted-foreground">
            {t("preview.conflictsHeading", { count: conflicts.length })}
          </p>
          <ul className="max-h-36 space-y-1 overflow-y-auto rounded border bg-background p-2">
            {conflicts.map((entry) => (
              <li key={entry.index} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate">
                  {entry.origin} · {entry.username}
                </span>
                <label className="flex shrink-0 items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={overwriteIndices.has(entry.index)}
                    onChange={() => onToggleOverwrite(entry.index)}
                    data-testid={`password-preview-overwrite-${entry.index}`}
                  />
                  <span>{t("preview.conflictToggle")}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={onCancel}>
          {t("preview.cancel")}
        </Button>
        <Button
          size="sm"
          disabled={busy || !preview.previewId}
          onClick={onConfirm}
          data-testid="password-import-commit"
        >
          {busy ? t("importing") : t("preview.commit")}
        </Button>
      </div>
    </Surface>
  )
}

function ImportResultView({
  result,
  onUndone,
}: {
  result: PasswordImportResult
  onUndone?: () => void
}) {
  const t = useTranslations("browserVault.passwords.import")
  const [undoing, setUndoing] = useState(false)
  const [undoneCount, setUndoneCount] = useState<number | null>(null)
  const [undoFailed, setUndoFailed] = useState(false)
  const primaryPasswordSet = result.errors.some((error) => error.includes(PRIMARY_PASSWORD_SET))
  const otherErrors = result.errors.filter((error) => !error.includes(PRIMARY_PASSWORD_SET))

  const handleUndo = async () => {
    if (!result.batchId || undoing) return
    setUndoing(true)
    setUndoFailed(false)
    try {
      const { removed } = await undoPasswordImport(result.batchId)
      setUndoneCount(removed)
      onUndone?.()
    } catch {
      setUndoFailed(true)
    } finally {
      setUndoing(false)
    }
  }

  return (
    <div role="status" className="grid gap-2 text-sm" data-testid="password-import-result">
      <p>
        {t("result", {
          imported: result.imported,
          updated: result.updated,
          skipped: result.skipped,
        })}
      </p>
      {result.skippedAppBound > 0 && (
        <Alert>
          <AlertDescription>{t("appBound", { count: result.skippedAppBound })}</AlertDescription>
        </Alert>
      )}
      {primaryPasswordSet && (
        <Alert variant="destructive">
          <AlertDescription>{t("primaryPasswordSet")}</AlertDescription>
        </Alert>
      )}
      {(result.conflictsSkipped ?? 0) > 0 && (
        <p className="text-muted-foreground">
          {t("conflictsKept", { count: result.conflictsSkipped ?? 0 })}
        </p>
      )}
      {(result.failed ?? 0) > 0 && (
        <p className="text-destructive">{t("writeFailed", { count: result.failed ?? 0 })}</p>
      )}
      {otherErrors.length > 0 && (
        <p className="text-destructive">{t("errors", { count: otherErrors.length })}</p>
      )}
      {result.batchId && result.imported > 0 && undoneCount === null && (
        <Button
          size="sm"
          variant="outline"
          className="justify-self-start"
          disabled={undoing}
          onClick={() => void handleUndo()}
          data-testid="password-import-undo"
        >
          {undoing ? t("undo.undoing") : t("undo.button", { count: result.imported })}
        </Button>
      )}
      {undoneCount !== null && (
        <p className="text-muted-foreground" data-testid="password-import-undone">
          {t("undo.done", { count: undoneCount })}
        </p>
      )}
      {undoFailed && <p className="text-destructive">{t("undo.failed")}</p>}
    </div>
  )
}

function presenceOrGenericErrorKey(error: unknown): string {
  const code = userPresenceErrorCode(error)
  if (code === "user_presence_cancelled") return "presence.cancelled"
  if (code === "user_presence_denied") return "presence.denied"
  if (code === "user_presence_unavailable") return "presence.unavailable"
  return "passwords.import.failed"
}

function initialOverwriteIndices(
  preview: PasswordImportPreview,
  policy: PasswordImportConflictPolicy
): Set<number> {
  if (policy !== "overwrite") return new Set()
  return new Set(
    preview.entries.filter((entry) => entry.status === "conflict").map((entry) => entry.index)
  )
}

function BrowserImportTab({ onImported }: { onImported: () => void }) {
  const t = useTranslations("browserVault")
  const [sources, setSources] = useState<PasswordSource[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [browser, setBrowser] = useState("")
  const [profile, setProfile] = useState("")
  const [conflictPolicy, setConflictPolicy] =
    useState<PasswordImportConflictPolicy>("keep_existing")
  const [running, setRunning] = useState(false)
  const [preview, setPreview] = useState<PasswordImportPreview | null>(null)
  const [overwriteIndices, setOverwriteIndices] = useState<Set<number>>(() => new Set())
  const [result, setResult] = useState<PasswordImportResult | null>(null)
  const [resultSeq, setResultSeq] = useState(0)
  const [errorKey, setErrorKey] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    listPasswordSources()
      .then((next) => {
        if (cancelled) return
        setSources(next)
        const first = next.find((source) => source.supported && source.profiles.length > 0)
        if (first) {
          setBrowser(first.browser)
          setProfile(first.profiles[0]?.id ?? "")
        }
      })
      .catch(() => {
        if (!cancelled) setLoadFailed(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  if (loadFailed) {
    return <p className="text-sm text-destructive">{t("common.failed")}</p>
  }
  if (!sources) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        {t("common.loading")}
      </p>
    )
  }
  const usable = sources.filter((source) => source.supported && source.profiles.length > 0)
  if (usable.length === 0) {
    return <p className="text-sm text-muted-foreground">{t("passwords.import.noSources")}</p>
  }
  const selected = sources.find((source) => source.browser === browser)
  const reasonLabel = (reason: string | null | undefined) => {
    const key = `passwords.import.reason.${reason}`
    return reason && t.has(key) ? t(key) : null
  }

  const mapError = (error: unknown) => {
    setErrorKey(presenceOrGenericErrorKey(error))
  }

  const runPreview = async () => {
    if (!browser || !profile || running) return
    setRunning(true)
    setErrorKey(null)
    setResult(null)
    try {
      const next = await previewPasswordsFromBrowser(browser, profile)
      setPreview(next)
      setOverwriteIndices(initialOverwriteIndices(next, conflictPolicy))
    } catch (error) {
      mapError(error)
    } finally {
      setRunning(false)
    }
  }

  const runCommit = async () => {
    if (!preview?.previewId || running) return
    setRunning(true)
    setErrorKey(null)
    try {
      const next = await commitPasswordImport({
        previewId: preview.previewId,
        conflictPolicy: "keep_existing",
        overwriteIndices: [...overwriteIndices],
      })
      setPreview(null)
      setOverwriteIndices(new Set())
      setResult(next)
      setResultSeq((seq) => seq + 1)
      onImported()
    } catch (error) {
      mapError(error)
    } finally {
      setRunning(false)
    }
  }

  const run = async () => {
    if (!browser || !profile || running) return
    setRunning(true)
    setErrorKey(null)
    setPreview(null)
    setOverwriteIndices(new Set())
    setResult(null)
    try {
      const next = await importPasswordsFromBrowser(browser, profile, conflictPolicy)
      setResult(next)
      setResultSeq((seq) => seq + 1)
      onImported()
    } catch (error) {
      mapError(error)
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="grid gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid min-w-0 gap-1.5 text-sm">
          <span>{t("passwords.import.source")}</span>
          <NativeSelect
            value={browser}
            wrapperClassName="w-full"
            onChange={(event) => {
              const next = sources.find((source) => source.browser === event.target.value)
              setBrowser(event.target.value)
              setProfile(next?.profiles[0]?.id ?? "")
              setPreview(null)
              setOverwriteIndices(new Set())
              setErrorKey(null)
              setResult(null)
            }}
          >
            {sources.map((source) => {
              const reason = source.supported ? null : reasonLabel(source.reason)
              return (
                <NativeSelectOption
                  key={source.browser}
                  value={source.browser}
                  disabled={!source.supported || source.profiles.length === 0}
                >
                  {reason
                    ? t("passwords.import.sourceWithReason", { label: source.label, reason })
                    : source.label}
                </NativeSelectOption>
              )
            })}
          </NativeSelect>
        </label>
        <label className="grid min-w-0 gap-1.5 text-sm">
          <span>{t("passwords.import.profile")}</span>
          <NativeSelect
            value={profile}
            wrapperClassName="w-full"
            onChange={(event) => {
              setProfile(event.target.value)
              setPreview(null)
              setOverwriteIndices(new Set())
              setErrorKey(null)
              setResult(null)
            }}
          >
            {(selected?.profiles ?? []).map((candidate) => (
              <NativeSelectOption key={candidate.id} value={candidate.id}>
                {candidate.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </label>
      </div>
      <label className="grid min-w-0 gap-1.5 text-sm">
        <span>{t("passwords.import.conflictPolicy")}</span>
        <NativeSelect
          value={conflictPolicy}
          wrapperClassName="w-full"
          onChange={(event) => {
            const next = event.target.value as PasswordImportConflictPolicy
            setConflictPolicy(next)
            if (preview) {
              setOverwriteIndices(initialOverwriteIndices(preview, next))
            }
          }}
        >
          <NativeSelectOption value="keep_existing">
            {t("passwords.import.conflictPolicies.keepExisting")}
          </NativeSelectOption>
          <NativeSelectOption value="overwrite">
            {t("passwords.import.conflictPolicies.overwrite")}
          </NativeSelectOption>
        </NativeSelect>
      </label>
      <div className="flex justify-end gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={!profile || running}
          onClick={() => void runPreview()}
          data-testid="password-import-preview-browser"
        >
          {t("passwords.import.preview.button")}
        </Button>
        <Button size="sm" disabled={!profile || running} onClick={() => void run()}>
          {running ? t("passwords.import.importing") : t("passwords.import.run")}
        </Button>
      </div>
      {preview && (
        <ImportPreviewPanel
          preview={preview}
          overwriteIndices={overwriteIndices}
          onToggleOverwrite={(index) =>
            setOverwriteIndices((current) => {
              const next = new Set(current)
              if (next.has(index)) next.delete(index)
              else next.add(index)
              return next
            })
          }
          onConfirm={() => void runCommit()}
          onCancel={() => {
            setPreview(null)
            setOverwriteIndices(new Set())
          }}
          busy={running}
        />
      )}
      {errorKey && (
        <p role="alert" className="text-sm text-destructive">
          {t(errorKey)}
        </p>
      )}
      {result && (
        <ImportResultView
          key={`${result.batchId ?? "no-batch"}-${resultSeq}`}
          result={result}
          onUndone={onImported}
        />
      )}
    </div>
  )
}

function CsvImportTab({ onImported }: { onImported: () => void }) {
  const t = useTranslations("browserVault")
  const [format, setFormat] = useState<PasswordCsvFormat | "auto">("auto")
  const [conflictPolicy, setConflictPolicy] =
    useState<PasswordImportConflictPolicy>("keep_existing")
  const [running, setRunning] = useState(false)
  const [preview, setPreview] = useState<PasswordImportPreview | null>(null)
  const [overwriteIndices, setOverwriteIndices] = useState<Set<number>>(() => new Set())
  const [result, setResult] = useState<PasswordImportResult | null>(null)
  const [resultSeq, setResultSeq] = useState(0)
  const [errorKey, setErrorKey] = useState<string | null>(null)

  const pickCsvPath = async (): Promise<string | null> => {
    const picked = await openDialog({
      multiple: false,
      directory: false,
      filters: [{ name: t("passwords.import.fileFilter"), extensions: ["csv"] }],
    })
    return (Array.isArray(picked) ? picked[0] : picked) ?? null
  }

  const runPreview = async () => {
    if (running) return
    setErrorKey(null)
    try {
      const path = await pickCsvPath()
      if (!path) return
      setRunning(true)
      setResult(null)
      const next = await previewPasswordsFromCsv(path, format === "auto" ? undefined : format)
      setPreview(next)
      setOverwriteIndices(initialOverwriteIndices(next, conflictPolicy))
    } catch (error) {
      setErrorKey(presenceOrGenericErrorKey(error))
    } finally {
      setRunning(false)
    }
  }

  const runCommit = async () => {
    if (!preview?.previewId || running) return
    setRunning(true)
    setErrorKey(null)
    try {
      const next = await commitPasswordImport({
        previewId: preview.previewId,
        conflictPolicy: "keep_existing",
        overwriteIndices: [...overwriteIndices],
      })
      setPreview(null)
      setOverwriteIndices(new Set())
      setResult(next)
      setResultSeq((seq) => seq + 1)
      onImported()
    } catch (error) {
      setErrorKey(presenceOrGenericErrorKey(error))
    } finally {
      setRunning(false)
    }
  }

  const run = async () => {
    if (running) return
    setErrorKey(null)
    try {
      const path = await pickCsvPath()
      if (!path) return
      setRunning(true)
      setPreview(null)
      setOverwriteIndices(new Set())
      setResult(null)
      const next = await importPasswordsFromCsv(
        path,
        format === "auto" ? undefined : format,
        conflictPolicy
      )
      setResult(next)
      setResultSeq((seq) => seq + 1)
      onImported()
    } catch (error) {
      setErrorKey(presenceOrGenericErrorKey(error))
    } finally {
      setRunning(false)
    }
  }

  return (
    <div className="grid gap-3">
      <label className="grid min-w-0 gap-1.5 text-sm">
        <span>{t("passwords.import.format")}</span>
        <NativeSelect
          value={format}
          wrapperClassName="w-full"
          onChange={(event) => {
            setFormat(event.target.value as PasswordCsvFormat | "auto")
            setPreview(null)
            setOverwriteIndices(new Set())
            setErrorKey(null)
            setResult(null)
          }}
        >
          <NativeSelectOption value="auto">{t("passwords.import.formats.auto")}</NativeSelectOption>
          {PASSWORD_CSV_FORMATS.map((candidate) => (
            <NativeSelectOption key={candidate} value={candidate}>
              {t(`passwords.import.formats.${candidate}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </label>
      <label className="grid min-w-0 gap-1.5 text-sm">
        <span>{t("passwords.import.conflictPolicy")}</span>
        <NativeSelect
          value={conflictPolicy}
          wrapperClassName="w-full"
          onChange={(event) => {
            const next = event.target.value as PasswordImportConflictPolicy
            setConflictPolicy(next)
            if (preview) {
              setOverwriteIndices(initialOverwriteIndices(preview, next))
            }
          }}
        >
          <NativeSelectOption value="keep_existing">
            {t("passwords.import.conflictPolicies.keepExisting")}
          </NativeSelectOption>
          <NativeSelectOption value="overwrite">
            {t("passwords.import.conflictPolicies.overwrite")}
          </NativeSelectOption>
        </NativeSelect>
      </label>
      <Alert role="note">
        <AlertDescription>{t("passwords.import.csvPlaintextNotice")}</AlertDescription>
      </Alert>
      <div className="flex justify-end gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={running}
          onClick={() => void runPreview()}
          data-testid="password-import-preview-csv"
        >
          {t("passwords.import.preview.button")}
        </Button>
        <Button size="sm" disabled={running} onClick={() => void run()}>
          {running ? <Spinner /> : <FileUpIcon />}
          {running ? t("passwords.import.importing") : t("passwords.import.chooseFile")}
        </Button>
      </div>
      {preview && (
        <ImportPreviewPanel
          preview={preview}
          overwriteIndices={overwriteIndices}
          onToggleOverwrite={(index) =>
            setOverwriteIndices((current) => {
              const next = new Set(current)
              if (next.has(index)) next.delete(index)
              else next.add(index)
              return next
            })
          }
          onConfirm={() => void runCommit()}
          onCancel={() => {
            setPreview(null)
            setOverwriteIndices(new Set())
          }}
          busy={running}
        />
      )}
      {errorKey && (
        <p role="alert" className="text-sm text-destructive">
          {t(errorKey)}
        </p>
      )}
      {result && (
        <>
          <ImportResultView
            key={`${result.batchId ?? "no-batch"}-${resultSeq}`}
            result={result}
            onUndone={onImported}
          />
          <p className="text-xs text-muted-foreground">{t("passwords.import.csvCleanupHint")}</p>
        </>
      )}
    </div>
  )
}

/**
 * Import saved passwords from another browser profile on this device or from a
 * CSV export (ADR-0201). Rust reads and stores the values; this dialog only
 * sees counts and error codes, including the App-Bound skip count and the
 * Firefox `primary_password_set` refusal, both explained in place.
 */
export function BrowserPasswordImportDialog({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImported: () => void
}) {
  const t = useTranslations("browserVault.passwords.import")
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="browser">
          <TabsList>
            <TabsTrigger value="browser">{t("browserTab")}</TabsTrigger>
            <TabsTrigger value="csv">{t("csvTab")}</TabsTrigger>
          </TabsList>
          <TabsContent value="browser" className="pt-3">
            <BrowserImportTab onImported={onImported} />
          </TabsContent>
          <TabsContent value="csv" className="pt-3">
            <CsvImportTab onImported={onImported} />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
