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
import type { CustomProviderSettings } from "@cognia/provider-types/provider"
import { PROVIDERS } from "@cognia/provider-types"
import {
  joinProviderSecrets,
  splitProviderSecrets,
  stripProviderSecrets,
} from "@cognia/provider-types/provider-secrets"

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readImportedHeaders(value: unknown): Record<string, string> | undefined {
  if (!isPlainRecord(value)) return undefined
  const headers = Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string")
  )
  return Object.keys(headers).length > 0 ? headers : undefined
}

function readImportedApiFlavor(
  value: unknown,
  apiProtocol: string
): CustomProviderSettings["apiFlavor"] {
  // Only the OpenAI family has a Chat/Responses split (same rule as the dialog).
  if (apiProtocol !== "openai") return "auto"
  return value === "chat" || value === "responses" || value === "auto" ? value : "auto"
}

interface ProviderImportExportProps {
  onClose?: () => void
  compact?: boolean
}

interface ExportData {
  version: number
  exportedAt: string
  providerSettings?: Record<string, unknown>
  customProviders?: Record<string, unknown>
}

interface ImportValidationResult {
  valid: boolean
  error?: string
  errorKey?: string
  errorValues?: Record<string, string | number>
  data?: ExportData
}

type ExportFormat = "json" | "env"

// Import conflict types
interface ImportConflict {
  id: string
  name: string
  type: "builtin" | "custom"
  conflictType: "exists" | "different_settings"
  currentValue?: string
  importValue?: string
  /** True when the imported row points credentials at a different baseURL origin (D02). */
  destinationChanged?: boolean
}

type ImportResolution = "skip" | "overwrite" | "merge"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validateImportData(raw: unknown): ImportValidationResult {
  if (!isRecord(raw)) {
    return { valid: false, errorKey: "importErrors.invalidPayloadObject" }
  }

  const version = raw.version
  if (typeof version !== "number" || !Number.isFinite(version)) {
    return { valid: false, errorKey: "importErrors.missingVersion" }
  }

  const exportedAt = raw.exportedAt
  if (typeof exportedAt !== "string" || exportedAt.trim().length === 0) {
    return { valid: false, errorKey: "importErrors.missingExportedAt" }
  }

  const providerSettingsRaw = raw.providerSettings
  const customProvidersRaw = raw.customProviders

  if (!isRecord(providerSettingsRaw) && !isRecord(customProvidersRaw)) {
    return {
      valid: false,
      errorKey: "importErrors.missingProviders",
    }
  }

  const providerSettings: Record<string, unknown> = {}
  const customProviders: Record<string, unknown> = {}

  if (isRecord(providerSettingsRaw)) {
    for (const [providerId, value] of Object.entries(providerSettingsRaw)) {
      if (!isRecord(value)) {
        return {
          valid: false,
          errorKey: "importErrors.invalidProviderSettings",
          errorValues: { providerId },
        }
      }
      if (typeof value.baseURL === "string" && value.baseURL.trim().length > 0) {
        try {
          const parsed = new URL(value.baseURL)
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return {
              valid: false,
              errorKey: "importErrors.invalidProviderBaseUrlProtocol",
              errorValues: { providerId },
            }
          }
        } catch {
          return {
            valid: false,
            errorKey: "importErrors.invalidProviderBaseUrl",
            errorValues: { providerId },
          }
        }
      }
      providerSettings[providerId] = value
    }
  }

  if (isRecord(customProvidersRaw)) {
    for (const [providerId, value] of Object.entries(customProvidersRaw)) {
      if (!isRecord(value)) {
        return {
          valid: false,
          errorKey: "importErrors.invalidCustomProviderPayload",
          errorValues: { providerId },
        }
      }
      if (typeof value.customName !== "string" || value.customName.trim().length === 0) {
        return {
          valid: false,
          errorKey: "importErrors.customProviderMissingName",
          errorValues: { providerId },
        }
      }
      if (typeof value.baseURL !== "string" || value.baseURL.trim().length === 0) {
        return {
          valid: false,
          errorKey: "importErrors.customProviderMissingBaseUrl",
          errorValues: { providerId },
        }
      }
      try {
        const parsed = new URL(value.baseURL)
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return {
            valid: false,
            errorKey: "importErrors.invalidCustomProviderBaseUrlProtocol",
            errorValues: { providerId },
          }
        }
      } catch {
        return {
          valid: false,
          errorKey: "importErrors.invalidCustomProviderBaseUrl",
          errorValues: { providerId },
        }
      }
      customProviders[providerId] = value
    }
  }

  return {
    valid: true,
    data: {
      version,
      exportedAt,
      providerSettings,
      customProviders,
    },
  }
}

function canonicalStableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalStableJson).join(",")}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStableJson(v)}`).join(",")}}`
}

function hasExistingBuiltinConfig(current: Record<string, unknown> | undefined): boolean {
  if (!current) return false
  for (const [key, value] of Object.entries(current)) {
    if (key === "providerId" || value === undefined || value === null || value === "") continue
    if (value === false) continue
    if (Array.isArray(value) && value.length === 0) continue
    if (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) {
      continue
    }
    return true
  }
  return false
}

function listChangedBuiltinFields(
  current: Record<string, unknown>,
  incoming: Record<string, unknown>
): string[] {
  const changed: string[] = []
  for (const [key, nextVal] of Object.entries(incoming)) {
    if (key === "providerId" || nextVal === undefined) continue
    if (canonicalStableJson(current[key]) !== canonicalStableJson(nextVal)) {
      changed.push(key)
    }
  }
  return changed
}

function urlOriginOf(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null
  try {
    return new URL(raw.trim()).origin.toLowerCase()
  } catch {
    return raw.trim().toLowerCase()
  }
}

function isDestinationOriginChanged(
  currentBaseUrl: unknown,
  incomingBaseUrl: unknown,
  defaultBaseUrl?: string
): boolean {
  if (typeof incomingBaseUrl !== "string" || !incomingBaseUrl.trim()) return false
  const nextOrigin = urlOriginOf(incomingBaseUrl)
  const prevOrigin = urlOriginOf(currentBaseUrl) ?? urlOriginOf(defaultBaseUrl)
  if (!nextOrigin) return false
  return prevOrigin !== nextOrigin
}

/**
 * Pure conflict detector shared by preview and apply time so every built-in
 * field difference (baseURL, defaultModel, enabledModels, key pool, disabled
 * rows with config, etc.) is surfaced consistently and respected by Skip (D02).
 */
export function detectProviderImportConflicts(
  data: ExportData,
  providerSettings: Record<string, Record<string, unknown> | undefined>,
  customProviders: Record<string, { customName?: string; baseURL?: string } | undefined>
): ImportConflict[] {
  const conflicts: ImportConflict[] = []

  if (data.providerSettings) {
    Object.entries(data.providerSettings).forEach(([id, importSettings]) => {
      const currentSettings = providerSettings[id]
      if (!currentSettings || !hasExistingBuiltinConfig(currentSettings)) return
      const incoming = (importSettings ?? {}) as Record<string, unknown>
      const changedFields = listChangedBuiltinFields(currentSettings, incoming)
      if (changedFields.length === 0) return

      const currentApiKey = typeof currentSettings.apiKey === "string" ? currentSettings.apiKey : ""
      const importApiKey = typeof incoming.apiKey === "string" ? incoming.apiKey : ""
      const defaultBaseUrl = (PROVIDERS[id] as { defaultBaseURL?: string } | undefined)
        ?.defaultBaseURL
      const destinationChanged = isDestinationOriginChanged(
        currentSettings.baseURL,
        incoming.baseURL,
        defaultBaseUrl
      )
      if (changedFields.includes("baseURL")) {
        conflicts.push({
          id,
          name: PROVIDERS[id]?.name || id,
          type: "builtin",
          conflictType: "different_settings",
          currentValue: String(currentSettings.baseURL || defaultBaseUrl || "(default)"),
          importValue: String(incoming.baseURL || "(default)"),
          ...(destinationChanged ? { destinationChanged: true } : {}),
        })
      } else if (changedFields.includes("apiKey") && currentApiKey && importApiKey) {
        conflicts.push({
          id,
          name: PROVIDERS[id]?.name || id,
          type: "builtin",
          conflictType: "different_settings",
          currentValue: `API Key: ***${currentApiKey.slice(-4)}`,
          importValue: `API Key: ***${importApiKey.slice(-4)}`,
        })
      } else {
        conflicts.push({
          id,
          name: PROVIDERS[id]?.name || id,
          type: "builtin",
          conflictType: "different_settings",
        })
      }
    })
  }

  if (data.customProviders) {
    Object.entries(data.customProviders).forEach(([id, importProvider]) => {
      const currentProvider = customProviders[id]
      if (currentProvider) {
        const incoming = (importProvider ?? {}) as Record<string, unknown>
        const importName = incoming.customName as string
        const destinationChanged = isDestinationOriginChanged(
          currentProvider.baseURL,
          incoming.baseURL
        )
        conflicts.push({
          id,
          name: currentProvider.customName || importName || id,
          type: "custom",
          conflictType: "exists",
          currentValue: currentProvider.baseURL,
          importValue: incoming.baseURL as string,
          ...(destinationChanged ? { destinationChanged: true } : {}),
        })
      }
    })
  }

  return conflicts
}

export function ProviderImportExport({ onClose, compact = false }: ProviderImportExportProps) {
  const t = useTranslations("providers")
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dropZoneRef = useRef<HTMLDivElement>(null)

  const providerSettings = useSettingsStore((state) => state.providerSettings)
  const customProvidersList = useSettingsStore((state) => state.customProviders)
  // cognia-next stores customs as an array; re-key for the export logic.
  const customProviders = useMemo<Record<string, CustomProviderSettings>>(() => {
    const out: Record<string, CustomProviderSettings> = {}
    for (const cp of customProvidersList) {
      out[cp.id] = cp
    }
    return out
  }, [customProvidersList])
  const setProviderSettings = useSettingsStore((state) => state.setProviderSettings)
  const addCustomProvider = useSettingsStore((state) => state.addCustomProvider)
  const updateCustomProvider = useSettingsStore((state) => state.updateCustomProvider)

  const [exportDialogOpen, setExportDialogOpen] = useState(false)
  const [importDialogOpen, setImportDialogOpen] = useState(false)
  const [includeApiKeys, setIncludeApiKeys] = useState(false)
  const [exportFormat, setExportFormat] = useState<ExportFormat>("json")
  const [selectedProviders, setSelectedProviders] = useState<string[]>([])
  const [importData, setImportData] = useState<ExportData | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [importSuccess, setImportSuccess] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [importFileName, setImportFileName] = useState<string | null>(null)
  const [importConflicts, setImportConflicts] = useState<ImportConflict[]>([])
  const [importResolution, setImportResolution] = useState<ImportResolution>("overwrite")
  const [showConflictWarning, setShowConflictWarning] = useState(false)

  const translateImportError = useCallback(
    (errorKey?: string, errorValues?: Record<string, string | number>) => {
      if (!errorKey) {
        return t("importErrors.invalidFileFormat")
      }

      return t(errorKey as never, errorValues as never)
    },
    [t]
  )

  // Get list of providers with settings
  const availableProviders = useMemo(() => {
    const providers: { id: string; name: string; modelsCount: number }[] = []

    Object.entries(providerSettings).forEach(([id, settings]) => {
      if (settings?.apiKey || id === "ollama") {
        const providerData = PROVIDERS[id]
        providers.push({
          id,
          name: providerData?.name || id,
          modelsCount: providerData?.models?.length || 0,
        })
      }
    })

    Object.entries(customProviders).forEach(([id, provider]) => {
      providers.push({
        id,
        name: provider.customName || id,
        modelsCount: provider.customModels?.length || 0,
      })
    })

    return providers
  }, [providerSettings, customProviders])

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
    if (exportFormat === "env") {
      // Export as .env format
      let envContent = `# Cognia Provider Settings\n# Exported: ${new Date().toISOString()}\n\n`

      selectedProviders.forEach((id) => {
        const settings = providerSettings[id]
        const custom = customProviders[id]

        if (settings?.apiKey && includeApiKeys) {
          const key = `${id.toUpperCase()}_API_KEY`
          envContent += `${key}=${settings.apiKey}\n`
        }
        if (custom?.apiKey && includeApiKeys) {
          const key = `${id.toUpperCase()}_API_KEY`
          envContent += `${key}=${custom.apiKey}\n`
        }
        if (settings?.baseURL) {
          const key = `${id.toUpperCase()}_BASE_URL`
          envContent += `${key}=${settings.baseURL}\n`
        }
      })

      const blob = new Blob([envContent], { type: "text/plain" })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `cognia-providers-${new Date().toISOString().split("T")[0]}.env`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    } else {
      // Export as JSON
      const exportData: ExportData = {
        version: 1,
        exportedAt: new Date().toISOString(),
        providerSettings: {},
        customProviders: {},
      }

      // Export only selected providers
      selectedProviders.forEach((id) => {
        const settings = providerSettings[id]
        const custom = customProviders[id]

        // Without keys, project through the schema-aware stripper: a row
        // carries credentials well beyond `apiKey` (key pool and its stats,
        // OAuth refresh token, Bedrock IAM secrets, OpenRouter BYOK, the
        // CLIProxyAPI management key, auth headers).
        if (settings) {
          exportData.providerSettings![id] = includeApiKeys
            ? { ...settings }
            : stripProviderSecrets(settings)
        }
        if (custom) {
          exportData.customProviders![id] = includeApiKeys
            ? { ...custom }
            : stripProviderSecrets(custom)
        }
      })

      const blob = new Blob([JSON.stringify(exportData, null, 2)], {
        type: "application/json",
      })
      const url = URL.createObjectURL(blob)
      const a = document.createElement("a")
      a.href = url
      a.download = `cognia-providers-${new Date().toISOString().split("T")[0]}.json`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
    }

    setExportDialogOpen(false)
    onClose?.()
  }

  // Detect conflicts between import data and existing settings (D02)
  const detectImportConflicts = useCallback(
    (data: ExportData): ImportConflict[] =>
      detectProviderImportConflicts(
        data,
        providerSettings as unknown as Record<string, Record<string, unknown> | undefined>,
        customProviders as unknown as Record<
          string,
          { customName?: string; baseURL?: string } | undefined
        >
      ),
    [providerSettings, customProviders]
  )

  const processImportFile = useCallback(
    (file: File) => {
      setImportError(null)
      setImportSuccess(false)
      setImportFileName(file.name)
      setImportConflicts([])
      setShowConflictWarning(false)

      const reader = new FileReader()
      reader.onload = (e) => {
        try {
          const parsed = JSON.parse(e.target?.result as string) as unknown
          const validation = validateImportData(parsed)
          if (!validation.valid || !validation.data) {
            throw new Error(translateImportError(validation.errorKey, validation.errorValues))
          }
          const data = validation.data

          // Detect conflicts
          const conflicts = detectImportConflicts(data)
          setImportConflicts(conflicts)
          if (conflicts.length > 0) {
            setShowConflictWarning(true)
          }

          setImportData(data)
          setImportDialogOpen(true)
        } catch (error) {
          setImportError(
            error instanceof Error ? error.message : t("importErrors.invalidFileFormat")
          )
          setImportDialogOpen(true)
        }
      }
      reader.readAsText(file)
    },
    [detectImportConflicts, t, translateImportError]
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

    try {
      setIsImporting(true)
      setImportError(null)
      const validation = validateImportData(importData)
      if (!validation.valid || !validation.data) {
        setImportError(translateImportError(validation.errorKey, validation.errorValues))
        return
      }

      const safeData = validation.data
      // Recompute live conflicts at apply time, namespaced by bucket (`builtin:` /
      // `custom:`) so built-in and custom providers cannot cross-collide and
      // concurrent settings edits cannot bypass Skip (D02).
      const liveConflicts = detectImportConflicts(safeData)
      const conflictKeys = new Set([
        ...importConflicts.map((c) => `${c.type}:${c.id}`),
        ...liveConflicts.map((c) => `${c.type}:${c.id}`),
      ])
      const mutations: Promise<unknown>[] = []

      // Import provider settings based on resolution strategy
      if (safeData.providerSettings) {
        Object.entries(safeData.providerSettings).forEach(([id, settings]) => {
          const hasConflict = conflictKeys.has(`builtin:${id}`)

          // Skip if conflict and resolution is 'skip'
          if (hasConflict && importResolution === "skip") {
            return
          }

          const currentSettings = providerSettings[id]
          const importSettings = settings as Record<string, unknown>
          const defaultBaseUrl = (PROVIDERS[id] as { defaultBaseURL?: string } | undefined)
            ?.defaultBaseURL
          const destinationChanged = Boolean(
            currentSettings &&
            isDestinationOriginChanged(
              currentSettings.baseURL,
              importSettings.baseURL,
              defaultBaseUrl
            )
          )

          // Merge: schema-aware secret preservation via `splitProviderSecrets` +
          // `joinProviderSecrets`, NEVER carrying local secrets onto a changed
          // baseURL origin (D02).
          if (hasConflict && importResolution === "merge" && currentSettings) {
            const { secrets: localSecrets } = splitProviderSecrets(currentSettings)
            const publicIncoming = stripProviderSecrets(importSettings)
            const merged = destinationChanged
              ? {
                  ...publicIncoming,
                  apiKey: typeof importSettings.apiKey === "string" ? importSettings.apiKey : "",
                  apiKeys: Array.isArray(importSettings.apiKeys) ? importSettings.apiKeys : [],
                }
              : joinProviderSecrets(publicIncoming, localSecrets)
            mutations.push(Promise.resolve(setProviderSettings(id, merged)))
          } else if (destinationChanged && !importSettings.apiKey && !importSettings.apiKeys) {
            // Key-less overwrite targeting a different baseURL origin must clear
            // inherited local credentials rather than forwarding them there (D02).
            mutations.push(
              Promise.resolve(
                setProviderSettings(id, {
                  ...importSettings,
                  apiKey: "",
                  apiKeys: [],
                })
              )
            )
          } else {
            // Overwrite or no conflict
            mutations.push(Promise.resolve(setProviderSettings(id, importSettings)))
          }
        })
      }

      // Import custom providers based on resolution strategy
      if (safeData.customProviders) {
        Object.entries(safeData.customProviders).forEach(([id, provider]) => {
          const hasConflict = conflictKeys.has(`custom:${id}`)

          // Skip if conflict and resolution is 'skip'
          if (hasConflict && importResolution === "skip") {
            return
          }

          const providerData = provider as Record<string, unknown>
          const importedKey = typeof providerData.apiKey === "string" ? providerData.apiKey : ""
          const apiProtocol =
            (providerData.apiProtocol as "openai" | "anthropic" | "gemini") || "openai"
          const normalized = {
            customName: String(providerData.customName || providerData.name || id),
            baseURL: String(providerData.baseURL || ""),
            customModels: Array.isArray(providerData.customModels)
              ? providerData.customModels.filter((m): m is string => typeof m === "string")
              : Array.isArray(providerData.models)
                ? providerData.models.filter((m): m is string => typeof m === "string")
                : [],
            defaultModel: String(providerData.defaultModel || ""),
            apiProtocol,
            enabled: providerData.enabled !== false,
            // Transport and parameter fields travel with the row: the
            // destination must not keep its own stale values for them.
            apiFlavor: readImportedApiFlavor(providerData.apiFlavor, apiProtocol),
            customHeaders: readImportedHeaders(providerData.customHeaders),
            inferenceDefaults: isPlainRecord(providerData.inferenceDefaults)
              ? (providerData.inferenceDefaults as CustomProviderSettings["inferenceDefaults"])
              : undefined,
            customModelMetadata: isPlainRecord(providerData.customModelMetadata)
              ? (providerData.customModelMetadata as CustomProviderSettings["customModelMetadata"])
              : undefined,
          }

          if (hasConflict) {
            const currentProvider = customProviders[id]
            const destinationChanged = Boolean(
              currentProvider &&
              isDestinationOriginChanged(currentProvider.baseURL, normalized.baseURL)
            )
            // A key-less export keeps the local key only when the baseURL origin
            // did not change; never forward a local key to a different origin (D02).
            const apiKey = destinationChanged
              ? importedKey
              : importResolution === "merge"
                ? currentProvider?.apiKey || importedKey
                : importedKey || currentProvider?.apiKey || ""
            mutations.push(
              Promise.resolve(
                updateCustomProvider(id, {
                  ...normalized,
                  apiKey,
                })
              )
            )
          } else {
            // New custom provider path
            mutations.push(
              Promise.resolve(
                addCustomProvider({
                  id,
                  ...normalized,
                  apiKey: importedKey,
                })
              )
            )
          }
        })
      }

      await Promise.all(mutations)
      setImportSuccess(true)
      setTimeout(() => {
        setImportDialogOpen(false)
        setImportData(null)
        setImportConflicts([])
        setShowConflictWarning(false)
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
                  {selectedProviders.length} of {availableProviders.length}{" "}
                  {t("providersSelected") || "providers selected"}
                </span>
                <span>
                  {selectedModelsCount} {t("modelsTotal") || "models total"}
                </span>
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
                {showConflictWarning && importConflicts.length > 0 && (
                  <div className="space-y-3">
                    <Alert className="border-amber-500/50 bg-amber-500/10">
                      <ShieldAlert className="h-4 w-4 text-amber-600" />
                      <AlertDescription className="text-amber-600 dark:text-amber-400">
                        {t("importConflictWarning") ||
                          `${importConflicts.length} conflict(s) detected with existing settings`}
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
                            {conflict.currentValue && conflict.importValue && (
                              <div className="text-[10px] text-muted-foreground break-all">
                                {conflict.currentValue} → {conflict.importValue}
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
