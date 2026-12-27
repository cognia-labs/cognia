"use client"

/**
 * ProviderImportExport - Import/Export provider configurations
 * Enhanced UI with drag-drop, provider selection, and format options
 */

import { useState, useRef, useCallback, useMemo } from "react"
import { Download, Upload, AlertCircle, Check, FileJson, File, X, ShieldAlert } from "lucide-react"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import { useSettingsStore } from "@/stores"
import {
  detectProviderImportConflicts,
  exportProviders,
  exportProvidersEnv,
  listExportableProviders,
  readProviderImport,
  type ImportConflict,
  type ImportResolution,
  type ProviderExportData,
} from "@/lib/settings/provider-transfer"

interface ProviderImportExportProps {
  onClose?: () => void
  compact?: boolean
}

type ExportFormat = "json" | "env"

function downloadText(content: string, type: string, extension: string) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const link = document.createElement("a")
  link.href = url
  link.download = `cognia-providers-${new Date().toISOString().split("T")[0]}.${extension}`
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

export function ProviderImportExport({ onClose, compact = false }: ProviderImportExportProps) {
  const t = useTranslations("providers")
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dropZoneRef = useRef<HTMLDivElement>(null)

  const providerSettings = useSettingsStore((state) => state.providerSettings)
  const customProviders = useSettingsStore((state) => state.customProviders)
  const importProviders = useSettingsStore((state) => state.importProviders)

  const [exportDialogOpen, setExportDialogOpen] = useState(false)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [includeApiKeys, setIncludeApiKeys] = useState(false)
  const [exportFormat, setExportFormat] = useState<ExportFormat>("json")
  const [selectedProviders, setSelectedProviders] = useState<string[]>([])
  const [importData, setImportData] = useState<ProviderExportData | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [importSuccess, setImportSuccess] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [importFileName, setImportFileName] = useState<string | null>(null)
  const [importConflicts, setImportConflicts] = useState<ImportConflict[]>([])
  const [importResolution, setImportResolution] = useState<ImportResolution>("overwrite")

  const availableProviders = useMemo(
    () => listExportableProviders({ providerSettings, customProviders }),
    [providerSettings, customProviders]
  )

  // Initialize selected providers when dialog opens
  const handleExportDialogOpen = useCallback(
    (open: boolean) => {
      if (open) {
        setSelectedProviders(availableProviders.map((p) => p.id))
        setIncludeApiKeys(false)
        setExportFormat("json")
      }
      setExportDialogOpen(open)
    },
    [availableProviders]
  )

  const handleExport = () => {
    const rows = { providerSettings, customProviders }
    const options = { includeKeys: includeApiKeys, exportedAt: new Date().toISOString() }
    if (exportFormat === "env") {
      downloadText(exportProvidersEnv(rows, selectedProviders, options), "text/plain", "env")
    } else {
      downloadText(
        JSON.stringify(exportProviders(rows, selectedProviders, options), null, 2),
        "application/json",
        "json"
      )
    }
    setExportDialogOpen(false)
    onClose?.()
  }

  const processImportFile = useCallback(
    (file: File) => {
      setImportError(null)
      setImportSuccess(false)
      setImportFileName(file.name)
      setImportConflicts([])
      setImportData(null)

      const reader = new FileReader()
      reader.onload = (e) => {
        setImportDialogOpen(true)
        let parsed: unknown
        try {
          parsed = JSON.parse(e.target?.result as string)
        } catch {
          setImportError(t("importErrors.invalidFileFormat"))
          return
        }
        const reading = readProviderImport(parsed)
        if ("errorKey" in reading) {
          setImportError(t(reading.errorKey as never, reading.errorValues as never))
          return
        }
        setImportConflicts(
          detectProviderImportConflicts(reading.data, { providerSettings, customProviders })
        )
        setImportData(reading.data)
      }
      reader.readAsText(file)
    },
    [providerSettings, customProviders, t]
  )

  const handleFileSelect = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    processImportFile(file)
    // Reset file input
    if (fileInputRef.current) {
      fileInputRef.current.value = ""
    }
  }

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(true)
  }, [])

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
  }, [])

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      setIsDragging(false)
      const file = e.dataTransfer.files[0]
      if (file && file.name.endsWith(".json")) {
        processImportFile(file)
      } else {
        setImportError(t("importErrors.dropValidJson"))
        setImportDialogOpen(true)
      }
    },
    [processImportFile, t]
  )

  const toggleProviderSelection = (id: string) => {
    setSelectedProviders((prev) =>
      prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]
    )
  }

  const toggleSelectAll = () => {
    if (selectedProviders.length === availableProviders.length) {
      setSelectedProviders([])
    } else {
      setSelectedProviders(availableProviders.map((p) => p.id))
    }
  }

  const handleImport = async () => {
    if (!importData) return
    setIsImporting(true)
    setImportError(null)
    try {
      await importProviders(importData, importResolution)
      setImportSuccess(true)
      setTimeout(() => {
        setImportDialogOpen(false)
        setImportData(null)
        setImportConflicts([])
        onClose?.()
      }, 1500)
    } catch {
      setImportError(t("importErrors.importFailedRetry"))
    } finally {
      setIsImporting(false)
    }
  }

  const selectedModelsCount = useMemo(() => {
    return selectedProviders.reduce((acc, id) => {
      const provider = availableProviders.find((p) => p.id === id)
      return acc + (provider?.modelsCount || 0)
    }, 0)
  }, [selectedProviders, availableProviders])

  return (
    <div className="flex items-center gap-2">
      {/* Export Button */}
      <Button
        variant="outline"
        size={compact ? "icon" : "sm"}
        aria-label={t("export")}
        title={t("export")}
        onClick={() => handleExportDialogOpen(true)}
      >
        <Download className={cn("h-4 w-4", !compact && "mr-2")} />
        <span className={cn(compact && "sr-only")}>{t("export")}</span>
      </Button>

      {/* Import Button with drag-drop zone */}
      <div
        ref={dropZoneRef}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <Button
          variant="outline"
          size={compact ? "icon" : "sm"}
          onClick={() => fileInputRef.current?.click()}
          className={cn(isDragging && "ring-2 ring-primary")}
          aria-label={t("import")}
          title={t("import")}
        >
          <Upload className={cn("h-4 w-4", !compact && "mr-2")} />
          <span className={cn(compact && "sr-only")}>{t("import")}</span>
        </Button>
      </div>
      <Input
        id="provider-import-file"
        ref={fileInputRef}
        type="file"
        accept=".json"
        className="hidden"
        onChange={handleFileSelect}
      />

      {/* Export Dialog - Enhanced */}
      <Dialog open={exportDialogOpen} onOpenChange={handleExportDialogOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <div className="flex items-center justify-between">
              <DialogTitle className="text-lg font-semibold">
                {t("exportTitle") || "Export Settings"}
              </DialogTitle>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                onClick={() => setExportDialogOpen(false)}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
            <DialogDescription>
              {t("exportDescription") ||
                "Select which providers to export. API keys can be optionally included."}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {/* Provider Selection */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <Label className="text-sm font-medium">
                  {t("selectProviders") || "Select Providers"}
                </Label>
                <Button
                  variant="link"
                  size="sm"
                  className="h-auto p-0 text-xs"
                  onClick={toggleSelectAll}
                >
                  {selectedProviders.length === availableProviders.length
                    ? t("deselectAll") || "Deselect All"
                    : t("selectAll") || "Select All"}
                </Button>
              </div>

              <ScrollArea className="h-[160px] rounded-md border p-2">
                <div className="space-y-2">
                  {availableProviders.map((provider) => (
                    <Label
                      key={provider.id}
                      htmlFor={`provider-export-${provider.id}`}
                      className={cn(
                        "flex cursor-pointer items-center justify-between rounded-md p-2 transition-colors",
                        selectedProviders.includes(provider.id)
                          ? "bg-primary/10"
                          : "hover:bg-muted/50"
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <Checkbox
                          id={`provider-export-${provider.id}`}
                          checked={selectedProviders.includes(provider.id)}
                          onCheckedChange={() => toggleProviderSelection(provider.id)}
                        />
                        <span className="text-sm font-medium">{provider.name}</span>
                      </div>
                      <Badge variant="secondary" className="text-[10px]">
                        {t("modelsCountBadge", { count: provider.modelsCount })}
                      </Badge>
                    </Label>
                  ))}
                </div>
              </ScrollArea>

              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>
                  {t("exportSelection", {
                    selected: selectedProviders.length,
                    total: availableProviders.length,
                  })}
                </span>
                <span>{t("modelsCountBadge", { count: selectedModelsCount })}</span>
              </div>
            </div>

            {/* Export Format */}
            <div className="space-y-2">
              <Label className="text-sm font-medium">{t("exportFormat") || "Export Format"}</Label>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant={exportFormat === "json" ? "default" : "outline"}
                  size="sm"
                  onClick={() => setExportFormat("json")}
                >
                  <FileJson className="h-4 w-4" />
                  {/* i18n-exempt: file format name, identical in every locale */}
                  JSON
                </Button>
                <Button
                  type="button"
                  variant={exportFormat === "env" ? "default" : "outline"}
                  size="sm"
                  onClick={() => setExportFormat("env")}
                >
                  <File className="h-4 w-4" />
                  {/* i18n-exempt: literal filename, identical in every locale */}
                  .env
                </Button>
              </div>
              {exportFormat === "env" && (
                <p className="text-xs text-muted-foreground">{t("exportEnvHint")}</p>
              )}
            </div>

            {/* Include API Keys */}
            <div
              className={cn(
                "flex items-start gap-3 p-3 rounded-lg border border-transparent bg-muted/50 transition-colors",
                includeApiKeys ? "border-amber-500/50 bg-amber-500/10" : "border-border"
              )}
            >
              <Checkbox
                id="include-keys"
                checked={includeApiKeys}
                onCheckedChange={(checked) => setIncludeApiKeys(checked === true)}
                className="mt-0.5"
              />
              <div className="space-y-1">
                <Label htmlFor="include-keys" className="text-sm font-medium cursor-pointer">
                  {t("includeApiKeys") || "Include API Keys"}
                </Label>
                <p className="text-xs text-amber-600 dark:text-amber-400 flex items-center gap-1">
                  <ShieldAlert className="h-3 w-3" />
                  {t("apiKeyWarning") || "Warning: Only enable if you trust the destination"}
                </p>
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setExportDialogOpen(false)}>
              {t("cancel") || "Cancel"}
            </Button>
            <Button onClick={handleExport} disabled={selectedProviders.length === 0}>
              <Download className="h-4 w-4 mr-2" />
              {t("exportNow") || "Export"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Import Dialog - Enhanced */}
      <Dialog open={importDialogOpen} onOpenChange={setImportDialogOpen}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <div className="flex items-center justify-between">
              <DialogTitle className="text-lg font-semibold">
                {t("importTitle") || "Import Settings"}
              </DialogTitle>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                onClick={() => setImportDialogOpen(false)}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {/* Drag & Drop Zone */}
            {!importData && !importError && (
              <Label
                htmlFor="provider-import-file"
                className={cn(
                  "flex cursor-pointer flex-col items-center justify-center rounded-lg border-2 border-dashed p-8 transition-colors",
                  isDragging
                    ? "border-primary bg-primary/5"
                    : "border-muted-foreground/30 hover:border-muted-foreground/50"
                )}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              >
                <Upload className="h-8 w-8 text-muted-foreground mb-3" />
                <p className="text-sm font-medium">
                  {t("dropFileHere") || "Drop JSON file here or click to browse"}
                </p>
                {/* i18n-exempt: literal filename glob, identical in every locale */}
                <p className="text-xs text-muted-foreground mt-1">cognia-providers-*.json</p>
              </Label>
            )}

            {/* Error State */}
            {importError && (
              <Alert variant="destructive">
                <AlertCircle className="h-4 w-4" />
                <AlertDescription>{importError}</AlertDescription>
              </Alert>
            )}

            {/* Success State */}
            {importSuccess && (
              <Alert className="border-green-500 bg-green-50 dark:bg-green-950">
                <Check className="h-4 w-4 text-green-600" />
                <AlertDescription className="text-green-600">
                  {t("importSuccess") || "Settings imported successfully!"}
                </AlertDescription>
              </Alert>
            )}

            {/* File Preview */}
            {importData && !importSuccess && (
              <div className="space-y-3">
                <Surface className="flex items-center justify-between p-3 rounded-lg bg-muted/50 border">
                  <div className="flex items-center gap-2">
                    <FileJson className="h-5 w-5 text-primary" />
                    <span className="text-sm font-medium truncate max-w-[200px]">
                      {importFileName || "settings.json"}
                    </span>
                  </div>
                  <Badge variant="success">
                    <Check className="h-3 w-3 mr-1" />
                    {t("valid") || "Valid"}
                  </Badge>
                </Surface>

                <div className="text-sm text-muted-foreground space-y-1">
                  <p>
                    {t("importProviderCount", {
                      count: Object.keys(importData.providerSettings || {}).length,
                    }) || `${Object.keys(importData.providerSettings || {}).length} providers`}
                  </p>
                  <p>
                    {t("importCustomCount", {
                      count: Object.keys(importData.customProviders || {}).length,
                    }) || `${Object.keys(importData.customProviders || {}).length} custom provider`}
                  </p>
                </div>

                {/* Conflict Warning */}
                {importConflicts.length > 0 && (
                  <div className="space-y-3">
                    <Alert className="border-amber-500/50 bg-amber-500/10">
                      <ShieldAlert className="h-4 w-4 text-amber-600" />
                      <AlertDescription className="text-amber-600 dark:text-amber-400">
                        {t("importConflictWarning", { count: importConflicts.length })}
                      </AlertDescription>
                    </Alert>

                    {/* Conflict List */}
                    <ScrollArea className="h-[100px] rounded-md border p-2">
                      <div className="space-y-2">
                        {importConflicts.map((conflict) => (
                          <div
                            key={`${conflict.type}:${conflict.id}`}
                            className="flex flex-col gap-1 text-xs p-1.5 rounded bg-muted/50"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div>
                                <span className="font-medium">{conflict.name}</span>
                                <span className="text-muted-foreground ml-1">
                                  (
                                  {conflict.type === "custom"
                                    ? t("custom") || "Custom"
                                    : t("builtin") || "Built-in"}
                                  )
                                </span>
                              </div>
                              <Badge variant="outline" className="text-[10px]">
                                {conflict.conflictType === "different_settings"
                                  ? t("differentSettings") || "Different"
                                  : t("exists") || "Exists"}
                              </Badge>
                            </div>
                            {conflict.change && (
                              <div className="text-[10px] text-muted-foreground break-all">
                                {conflict.change.kind === "key"
                                  ? t("importKeyChange", {
                                      from: conflict.change.from ?? "",
                                      to: conflict.change.to ?? "",
                                    })
                                  : `${conflict.change.from ?? t("importDefaultAddress")} → ${
                                      conflict.change.to ?? t("importDefaultAddress")
                                    }`}
                              </div>
                            )}
                            {conflict.destinationChanged && importResolution !== "skip" && (
                              <div className="text-[10px] text-amber-600 dark:text-amber-400">
                                {t("importAddressChanged")}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </ScrollArea>

                    {/* Resolution Options */}
                    <div className="space-y-2">
                      <Label className="text-xs font-medium">
                        {t("conflictResolution") || "Conflict Resolution"}
                      </Label>
                      <div className="grid grid-cols-3 gap-2">
                        <Button
                          type="button"
                          variant={importResolution === "overwrite" ? "default" : "outline"}
                          size="sm"
                          onClick={() => setImportResolution("overwrite")}
                          className="text-xs"
                        >
                          {t("overwrite") || "Overwrite"}
                        </Button>
                        <Button
                          type="button"
                          variant={importResolution === "skip" ? "default" : "outline"}
                          size="sm"
                          onClick={() => setImportResolution("skip")}
                          className="text-xs"
                        >
                          {t("skip") || "Skip"}
                        </Button>
                        <Button
                          type="button"
                          variant={importResolution === "merge" ? "default" : "outline"}
                          size="sm"
                          onClick={() => setImportResolution("merge")}
                          className="text-xs"
                        >
                          {t("merge") || "Merge"}
                        </Button>
                      </div>
                      <p className="text-[10px] text-muted-foreground">
                        {importResolution === "overwrite" &&
                          (t("overwriteDesc") || "Replace existing settings with imported values")}
                        {importResolution === "skip" &&
                          (t("skipDesc") || "Keep existing settings, skip conflicting imports")}
                        {importResolution === "merge" &&
                          (t("mergeDesc") || "Merge settings but keep existing API keys")}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => {
                setImportDialogOpen(false)
                setImportData(null)
                setImportError(null)
                setImportFileName(null)
              }}
            >
              {t("cancel") || "Cancel"}
            </Button>
            <Button
              onClick={() => void handleImport()}
              disabled={!importData || importSuccess || isImporting}
            >
              <Upload className="h-4 w-4 mr-2" />
              {isImporting ? t("importing") : t("importNow") || "Import"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
