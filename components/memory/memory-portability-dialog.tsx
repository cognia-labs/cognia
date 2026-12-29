"use client"

/**
 * Scoped memory export + reviewed import preview dialog (`G7`).
 *
 * Bridges the gap between full-database backup (`BackupRestoreDialog`) and raw
 * external agent markdown discovery (`ExternalMemoryTab`): users can export a
 * scoped subset of their memory corpus (current filtered view, global, or one
 * workspace) as versioned JSON or Markdown, or import one
 * (`MemoryImportPanel`).
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { CopyIcon, DownloadIcon } from "lucide-react"
import { toast } from "sonner"
import { exportMemoriesBundle, type MemoryExportFormat } from "@cognia/memory/write"

import type { Memory, MemoryScope } from "@cognia/plugin-contract/types/memory/memory"
import type { UseMemoryCommandResult } from "@/hooks/memory/use-memory-command"
import { MemoryImportPanel } from "@/components/memory/memory-import-panel"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"

export type ExportScopeChoice = "filtered" | "all" | MemoryScope

export interface MemoryPortabilityDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  allMemories: readonly Memory[]
  filteredRows: readonly Memory[]
  projectNames: Readonly<Record<string, string>>
  onCommand: UseMemoryCommandResult["send"]
  onCopyText: (text: string) => void
}

export function MemoryPortabilityDialog({
  open,
  onOpenChange,
  allMemories,
  filteredRows,
  projectNames,
  onCommand,
  onCopyText,
}: MemoryPortabilityDialogProps) {
  const t = useTranslations("memory.portability")
  const tScopes = useTranslations("memory.scopes")

  const [mode, setMode] = useState<"export" | "import">("export")

  // Export state
  const [exportScope, setExportScope] = useState<ExportScopeChoice>("filtered")
  const [exportFormat, setExportFormat] = useState<MemoryExportFormat>("json")
  const [includeArchived, setIncludeArchived] = useState(false)

  const exportSource = useMemo(() => {
    if (exportScope === "filtered") return filteredRows
    if (exportScope === "all") return allMemories
    return allMemories.filter((row) => row.scope === exportScope)
  }, [exportScope, filteredRows, allMemories])

  const exportedText = useMemo(
    () =>
      exportMemoriesBundle(exportSource, {
        format: exportFormat,
        includeArchived: exportScope === "filtered" ? true : includeArchived,
      }),
    [exportSource, exportFormat, includeArchived, exportScope]
  )

  const exportedCount = useMemo(() => {
    return exportSource.filter((row) => {
      if (row.revisionOf !== undefined) return false
      if (exportScope !== "filtered" && !includeArchived && row.status !== "active") return false
      return Boolean(row.text.trim())
    }).length
  }, [exportSource, exportScope, includeArchived])

  const handleDownload = () => {
    if (typeof document === "undefined") return
    const ext = exportFormat === "json" ? "json" : "md"
    const mime = exportFormat === "json" ? "application/json" : "text/markdown"
    const blob = new Blob([exportedText], { type: `${mime};charset=utf-8` })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.href = url
    link.download = `cognia-memories-${exportScope}.${ext}`
    link.click()
    URL.revokeObjectURL(url)
    toast.success(t("export.downloadedToast", { count: exportedCount }))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-testid="memory-portability-dialog">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>

        <Tabs value={mode} onValueChange={(v) => setMode(v as "export" | "import")}>
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="export" data-testid="memory-portability-tab-export">
              {t("tabs.export")}
            </TabsTrigger>
            <TabsTrigger value="import" data-testid="memory-portability-tab-import">
              {t("tabs.import")}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="export" className="mt-3 space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="mem-export-scope" className="text-xs font-medium">
                  {t("export.scopeLabel")}
                </Label>
                <Select
                  value={exportScope}
                  onValueChange={(v) => setExportScope(v as ExportScopeChoice)}
                >
                  <SelectTrigger id="mem-export-scope" aria-label={t("export.scopeLabel")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="filtered">{t("export.scopes.filtered")}</SelectItem>
                    <SelectItem value="all">{t("export.scopes.all")}</SelectItem>
                    <SelectItem value="global">{tScopes("global")}</SelectItem>
                    <SelectItem value="workspace">{tScopes("workspace")}</SelectItem>
                    <SelectItem value="character">{tScopes("character")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="mem-export-format" className="text-xs font-medium">
                  {t("export.formatLabel")}
                </Label>
                <Select
                  value={exportFormat}
                  onValueChange={(v) => setExportFormat(v as MemoryExportFormat)}
                >
                  <SelectTrigger id="mem-export-format" aria-label={t("export.formatLabel")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="json">{t("export.formats.json")}</SelectItem>
                    <SelectItem value="markdown">{t("export.formats.markdown")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {exportScope !== "filtered" ? (
              <div className="flex items-center gap-2">
                <Checkbox
                  id="mem-export-archived"
                  checked={includeArchived}
                  onCheckedChange={(checked) => setIncludeArchived(checked === true)}
                />
                <Label htmlFor="mem-export-archived" className="text-xs font-normal">
                  {t("export.includeArchived")}
                </Label>
              </div>
            ) : null}

            <p className="text-xs text-muted-foreground" data-testid="memory-export-count">
              {t("export.summary", { count: exportedCount })}
            </p>

            <Textarea
              readOnly
              rows={7}
              value={exportedText}
              aria-label={t("export.previewAria")}
              className="font-mono text-xs"
              data-testid="memory-export-preview"
            />

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={exportedCount === 0}
                onClick={() => onCopyText(exportedText)}
                data-testid="memory-export-copy"
              >
                <CopyIcon className="size-4" />
                {t("export.copy")}
              </Button>
              <Button
                type="button"
                disabled={exportedCount === 0}
                onClick={handleDownload}
                data-testid="memory-export-download"
              >
                <DownloadIcon className="size-4" />
                {t("export.download")}
              </Button>
            </DialogFooter>
          </TabsContent>

          <TabsContent value="import" className="mt-3">
            <MemoryImportPanel
              allMemories={allMemories}
              projectNames={projectNames}
              onCommand={onCommand}
              onClose={() => onOpenChange(false)}
            />
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  )
}
