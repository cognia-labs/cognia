"use client"

/**
 * Import/Export Dialogs for scheduler tasks
 */

import { useState, useEffect, useCallback } from "react"
import { isUnsupportedSchedulerAction } from "@/lib/scheduler/scheduler-host-target"
import { SchedulerApprovalCancelledError } from "@/lib/scheduler/errors"
import { taskImportIssues } from "@/lib/scheduler/task-import"
import { useTranslations } from "next-intl"
import { Download, Upload, AlertTriangle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { toast } from "sonner"
import { downloadFile } from "@/lib/files/download"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { useSchedulerStore, type TaskImportPreview } from "@/stores/scheduler/scheduler-store"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

interface ExportTasksDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  selectedTaskIds?: Set<string>
}

export function ExportTasksDialog({ open, onOpenChange, selectedTaskIds }: ExportTasksDialogProps) {
  const t = useTranslations("scheduler")
  const exportTasks = useSchedulerStore((state) => state.exportTasks)
  const [scope, setScope] = useState<"all" | "selected">("all")
  const [isExporting, setIsExporting] = useState(false)

  const hasSelection = Boolean(selectedTaskIds?.size)

  const handleExport = useCallback(async () => {
    setIsExporting(true)
    try {
      const taskIds = scope === "selected" ? Array.from(selectedTaskIds!) : undefined
      const json = await exportTasks(taskIds)
      const outcome = await downloadFile(
        `cognia-scheduler-export-${new Date().toISOString().slice(0, 10)}.json`,
        json,
        "application/json"
      )
      if (outcome.kind === "cancelled") return
      if (outcome.kind === "error") throw new Error(outcome.message)
      log.info("Tasks exported", { scope, selectedCount: taskIds?.length ?? "all" })
      toast.success(t("exportSuccess"))
      onOpenChange(false)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error("Task export failed", { error: message })
      toast.error(t("exportError", { message }))
    } finally {
      setIsExporting(false)
    }
  }, [scope, selectedTaskIds, exportTasks, onOpenChange, t])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Download className="h-4 w-4" />
            {t("importExport.exportTitle")}
          </DialogTitle>
          <DialogDescription>{t("importExport.exportDescription")}</DialogDescription>
        </DialogHeader>

        <RadioGroup value={scope} onValueChange={(v) => setScope(v as "all" | "selected")}>
          <div className="flex items-center space-x-2">
            <RadioGroupItem value="all" id="export-all" />
            <Label htmlFor="export-all" className="text-sm">
              {t("importExport.exportAll")}
            </Label>
          </div>
          {hasSelection && (
            <div className="flex items-center space-x-2">
              <RadioGroupItem value="selected" id="export-selected" />
              <Label htmlFor="export-selected" className="text-sm">
                {t("importExport.exportSelected", { count: selectedTaskIds!.size })}
              </Label>
            </div>
          )}
        </RadioGroup>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t("cancel")}
          </Button>
          <Button
            size="sm"
            onClick={handleExport}
            disabled={isExporting || (scope === "selected" && !hasSelection)}
          >
            <Download className="h-3.5 w-3.5 mr-1.5" />
            {isExporting ? t("processing") : t("importExport.exportTitle")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface ImportTasksDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function ImportTasksDialog({ open, onOpenChange }: ImportTasksDialogProps) {
  const hostRevision = useSchedulerStore((state) => state.hostRevision)
  return open ? <ImportForm key={hostRevision} onOpenChange={onOpenChange} /> : null
}

function ImportForm({ onOpenChange }: Pick<ImportTasksDialogProps, "onOpenChange">) {
  const t = useTranslations("scheduler")
  const previewTaskImport = useSchedulerStore((state) => state.previewTaskImport)
  const importTasks = useSchedulerStore((state) => state.importTasks)
  const [mode, setMode] = useState<"merge" | "replace">("merge")
  const [file, setFile] = useState<File>()
  const [preview, setPreview] = useState<TaskImportPreview>()
  const [errors, setErrors] = useState<string[]>([])
  const [isImporting, setIsImporting] = useState(false)
  const importMessages = useCallback(
    (error: unknown) => {
      if (isUnsupportedSchedulerAction(error)) return [t("hostSupport.unsupportedOperation")]
      return taskImportIssues(error).map(({ code, detail, row, name }) => {
        const reason = t(
          `importExport.issue.${code}`,
          detail === undefined ? undefined : { detail }
        )
        if (row !== undefined) return t("importExport.issue.row", { row, reason })
        if (name) return t("importExport.issue.task", { name, reason })
        return reason
      })
    },
    [t]
  )

  useEffect(() => {
    if (!file) return
    let current = true
    const reader = new FileReader()
    reader.onload = async () => {
      try {
        const next = await previewTaskImport(String(reader.result), mode)
        if (!current) return
        if (!next.data.tasks.length) {
          setErrors([t("importExport.empty")])
          return
        }
        setPreview(next)
      } catch (error) {
        if (current) setErrors(importMessages(error))
      }
    }
    reader.onerror = () => setErrors([t("importExport.readError")])
    reader.readAsText(file)
    return () => {
      current = false
      reader.abort()
    }
  }, [file, mode, previewTaskImport, t, importMessages])

  function resetPreview() {
    setPreview(undefined)
    setErrors([])
  }

  async function handleImport() {
    if (!preview) return
    setErrors([])
    setIsImporting(true)
    try {
      const { imported, skipped, errors } = await importTasks(preview)
      const summary = t("importExport.importResult", { imported, skipped, errors: errors.length })
      if (!imported || errors.length) {
        setErrors([summary, ...errors.flatMap(importMessages)])
        toast.error(summary)
        return
      }
      toast.success(summary)
      onOpenChange(false)
    } catch (error) {
      if (error instanceof SchedulerApprovalCancelledError) return
      const messages = importMessages(error)
      setErrors(messages)
      toast.error(messages[0])
    } finally {
      setIsImporting(false)
    }
  }

  return (
    <Dialog open onOpenChange={isImporting ? undefined : onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Upload className="h-4 w-4" />
            {t("importExport.importTitle")}
          </DialogTitle>
          <DialogDescription>{t("importExport.importDescription")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div>
            <Input
              aria-label={t("importExport.selectFile")}
              type="file"
              accept=".json"
              disabled={isImporting}
              onChange={(e) => {
                resetPreview()
                setFile(e.target.files?.[0])
              }}
              className="h-auto py-1.5 text-sm"
            />
            {preview && (
              <Badge variant="secondary" className="mt-2 text-xs">
                {t("importExport.preview", { count: preview.data.tasks.length })}
              </Badge>
            )}
          </div>
          <RadioGroup
            value={mode}
            disabled={isImporting}
            onValueChange={(v) => {
              resetPreview()
              setMode(v as "merge" | "replace")
            }}
          >
            <div className="flex items-center space-x-2">
              <RadioGroupItem value="merge" id="import-merge" />
              <Label htmlFor="import-merge" className="text-sm">
                {t("importExport.mergeMode")}
              </Label>
            </div>
            <div className="flex items-center space-x-2">
              <RadioGroupItem value="replace" id="import-replace" />
              <Label htmlFor="import-replace" className="text-sm">
                {t("importExport.replaceMode")}
              </Label>
            </div>
          </RadioGroup>
          {mode === "replace" && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div>
                {t("importExport.replaceWarning")}
                {preview?.replacements && (
                  <details open>
                    <summary>
                      {t("importExport.affected", {
                        count: preview.replacements.length,
                        host: t(`host.${preview.host}`),
                      })}
                    </summary>
                    <ul className="max-h-32 overflow-y-auto">
                      {preview.replacements.map(({ id, name }) => (
                        <li key={id} className="break-all">
                          {name}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            </div>
          )}
          {errors.length > 0 && (
            <Alert variant="destructive">
              <AlertDescription className="max-h-36 overflow-y-auto break-all">
                {errors.map((message, index) => (
                  <p key={index}>{message}</p>
                ))}
              </AlertDescription>
            </Alert>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="outline"
            size="sm"
            disabled={isImporting}
            onClick={() => onOpenChange(false)}
          >
            {t("cancel")}
          </Button>
          <Button size="sm" onClick={handleImport} disabled={isImporting || !preview}>
            <Upload className="h-3.5 w-3.5 mr-1.5" />
            {isImporting ? t("processing") : t("importExport.importTitle")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
