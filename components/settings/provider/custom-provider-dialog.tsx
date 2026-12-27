"use client"

/**
 * CustomProviderDialog - Add/Edit custom providers with multi-protocol support
 * Supports OpenAI, Anthropic, and Gemini API protocols
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import { TransportHeadersEditor } from "./transport-headers-editor"
import { Plus, AlertCircle, Eye, EyeOff, RefreshCw, Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import type { ApiFlavor, ApiProtocol, ProviderModelDiscoveryEntry } from "@cognia/provider-types"
import { sameSettingsValue } from "@/lib/db/settings-merge"
import type { CustomModelMetadata, CustomProviderSettings } from "@/stores/settings/settings-store"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useSettingsStore } from "@/stores/settings"
import { useConnectionTest } from "@/hooks/settings/use-connection-test"
import { customProviderAllowsKeyless } from "@cognia/provider-core/providers/completeness"
import { ProtocolSelectContent } from "./protocol-select-content"
import {
  buildCustomProviderModelDiscoverySnapshot,
  discoverOpenAICompatibleModels,
  isChatModelId,
} from "@cognia/provider-core/providers/model-discovery"
import { ConnectionStatusCard, toConnectionCardResult } from "./connection-status-card"
import { CustomProviderModelList } from "./custom-provider-model-list"
import { modelSelectionMode, removeModelsPatch, switchModelsPatch } from "./model-selection"
import { useSecretReveal } from "@/hooks/use-secret-reveal"
import { beginTelemetryAttempt, type TelemetryAttemptHandle } from "@/lib/telemetry/events/attempt"
import { classifyProviderTestOutcome } from "@/lib/telemetry/settings-metrics"

const nowMs = (): number => Date.now()

const PROTOCOL_DEFAULT_BASE_URLS: Record<string, string> = {
  openai: "",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
}

/** Default base URL for a protocol; plugin protocols have none. */
function defaultBaseUrlFor(protocol: ApiProtocol): string {
  return PROTOCOL_DEFAULT_BASE_URLS[protocol] ?? ""
}

function isValidProviderUrl(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

/** The fields this dialog edits, as a stored row has them. */
function editableFields(row: Partial<CustomProviderSettings>) {
  return {
    customName: row.customName ?? "",
    baseURL: row.baseURL ?? "",
    apiKey: row.apiKey ?? "",
    apiProtocol: row.apiProtocol || ("openai" as const),
    apiFlavor: row.apiFlavor || ("auto" as const),
    customHeaders: row.customHeaders,
    customModels: row.customModels ?? [],
    customModelMetadata: row.customModelMetadata ?? {},
    defaultModel: row.defaultModel ?? "",
  }
}

type EditableFields = ReturnType<typeof editableFields>

/** Fields that decide which endpoint and account a model list belongs to. */
const CONNECTION_FIELDS = [
  "baseURL",
  "apiKey",
  "apiProtocol",
  "apiFlavor",
  "customHeaders",
] as const satisfies readonly (keyof EditableFields)[]

interface CustomProviderDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  editingProviderId: string | null
  /** What a new provider starts from. Has to stay the same object while open. */
  prefill?: Pick<CustomProviderSettings, "customName" | "baseURL" | "customModels">
}

export function CustomProviderDialog({
  open,
  onOpenChange,
  editingProviderId,
  prefill,
}: CustomProviderDialogProps) {
  const t = useTranslations("providers")
  const tc = useTranslations("common")

  const addCustomProvider = useSettingsStore((state) => state.addCustomProvider)
  const updateCustomProvider = useSettingsStore((state) => state.updateCustomProvider)
  const removeCustomProvider = useSettingsStore((state) => state.removeCustomProvider)

  const [name, setName] = useState("")
  const [baseURL, setBaseURL] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [showKey, setShowKey] = useState(false)
  // Settings → Security → "Require biometrics to reveal secrets".
  const revealSecret = useSecretReveal()
  const [models, setModels] = useState<string[]>([])
  const [newModel, setNewModel] = useState("")
  const [defaultModel, setDefaultModel] = useState("")
  const [apiProtocol, setApiProtocol] = useState<ApiProtocol>("openai")
  // OpenAI endpoint family override. "auto" keeps the host heuristic; "responses"
  // forces the Responses API (unlocks it on Azure / gateways / custom URLs).
  const [apiFlavor, setApiFlavor] = useState<ApiFlavor>("auto")
  const {
    testing,
    result: testResult,
    test: runConnectionTest,
    reset: resetTestResult,
  } = useConnectionTest(editingProviderId ?? undefined)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const [modelMetadata, setModelMetadata] = useState<Record<string, CustomModelMetadata>>({})
  /** The row the draft started from. Null while adding a provider. */
  const [stored, setStored] = useState<CustomProviderSettings | null>(null)
  const [discoveredModels, setDiscoveredModels] = useState<ProviderModelDiscoveryEntry[]>([])
  /** When this dialog fetched the list above. Undefined: it is the stored one. */
  const [fetchedAt, setFetchedAt] = useState<number | undefined>()
  const [removedModels, setRemovedModels] = useState<string[]>([])
  const [discoveringModels, setDiscoveringModels] = useState(false)
  const [discoveryError, setDiscoveryError] = useState<string | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [mutationError, setMutationError] = useState<string | null>(null)
  const setupAttemptRef = useRef<TelemetryAttemptHandle | null>(null)
  const setupTestStateRef = useRef<"passed" | "failed" | "skipped">("skipped")

  // Start one task-sampled funnel attempt per add-provider dialog open (audit F09).
  useEffect(() => {
    if (open && !editingProviderId) {
      if (!setupAttemptRef.current) {
        const attempt = beginTelemetryAttempt("app")
        setupAttemptRef.current = attempt
        setupTestStateRef.current = "skipped"
        void attempt.track("settings.provider.setup.started", {
          entry: "custom_dialog",
          presetCategory: "custom",
        })
      }
      return
    }
    if (!open && setupAttemptRef.current) {
      const attempt = setupAttemptRef.current
      setupAttemptRef.current = null
      void attempt.track("settings.provider.setup.completed", {
        entry: "custom_dialog",
        outcome: "abandoned",
        testState: setupTestStateRef.current,
        durationMs: Math.max(0, nowMs() - attempt.startedAt),
      })
      setupTestStateRef.current = "skipped"
    }
  }, [open, editingProviderId])
  // ADR-0090 — static transport headers, validated by the shared
  // header policy inside the editor (blocked names never reach the store).
  const [customHeaders, setCustomHeaders] = useState<Record<string, string> | undefined>(undefined)
  // ADR-0090 — explicit experimental Agent-SDK-via-Gateway opt-in.

  // The default stays what it is, listed or not, until it is removed here or
  // belongs to another endpoint.
  const sameEndpoint =
    stored !== null &&
    baseURL.trim() === (stored.baseURL ?? "") &&
    apiProtocol === (stored.apiProtocol || "openai")
  const unlistedDefault =
    sameEndpoint &&
    !models.includes(defaultModel) &&
    !discoveredModels.some(({ id }) => id === defaultModel)
      ? defaultModel
      : ""

  const availableModels = useMemo(
    () =>
      buildCustomProviderModelDiscoverySnapshot({
        providerId: editingProviderId || "custom-provider-draft",
        provider: {
          customModels: unlistedDefault ? [...models, unlistedDefault] : models,
          customModelMetadata: modelMetadata,
          discoveredModels,
          discoveredModelsLastFetched: fetchedAt ?? stored?.discoveredModelsLastFetched,
        },
      }).models,
    [
      discoveredModels,
      editingProviderId,
      fetchedAt,
      modelMetadata,
      models,
      stored?.discoveredModelsLastFetched,
      unlistedDefault,
    ]
  )

  // The default this draft would be saved with. For one that is gone, a model
  // that is still switched on stands in.
  const standIn =
    availableModels.find(({ id }) => stored?.enabledModels?.includes(id)) ?? availableModels[0]
  const effectiveDefaultModel = availableModels.some(({ id }) => id === defaultModel)
    ? defaultModel
    : (standIn?.id ?? "")

  // Counts the connections the draft has described. A model list asked of one
  // of them is not an answer about the next.
  const connectionRef = useRef(0)
  /** Another address, protocol, key or header: the listed models go with the old one. */
  const connectionChanged = useCallback(() => {
    connectionRef.current += 1
    resetTestResult()
    setDiscoveringModels(false)
    setDiscoveryError(null)
    setDiscoveredModels([])
    setFetchedAt(undefined)
  }, [resetTestResult])

  // Start the draft from the stored row, once per opening. The row can be
  // written while the dialog is open (a verification, a key rotation), and
  // loading it again would wipe what the user has typed.
  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => {
      const provider =
        useSettingsStore.getState().customProviders.find(({ id }) => id === editingProviderId) ??
        null
      const fields = editableFields(provider ?? prefill ?? {})
      setStored(provider)
      setName(fields.customName)
      setBaseURL(fields.baseURL)
      setApiKey(fields.apiKey)
      setApiProtocol(fields.apiProtocol)
      setApiFlavor(fields.apiFlavor)
      setCustomHeaders(fields.customHeaders)
      setModels(fields.customModels)
      setModelMetadata(fields.customModelMetadata)
      setDefaultModel(fields.defaultModel)
      setNewModel("")
      setRemovedModels([])
      connectionChanged()
      setDiscoveredModels(provider?.discoveredModels ?? [])
      setShowDeleteConfirm(false)
      setShowKey(false)
    }, 0)
    return () => clearTimeout(timer)
  }, [open, editingProviderId, prefill, connectionChanged])

  const handleAddModel = () => {
    const trimmedModel = newModel.trim()
    if (trimmedModel && !models.includes(trimmedModel)) {
      setModels([...models, trimmedModel])
      setDefaultModel(effectiveDefaultModel || trimmedModel)
      // Initialize metadata for new model
      setModelMetadata((prev) => ({
        ...prev,
        [trimmedModel]: { id: trimmedModel },
      }))
      setNewModel("")
    }
  }

  const handleRemoveModel = (model: string) => {
    const { [model]: _removedModel, ...remainingMetadata } = modelMetadata
    setModels(models.filter((m) => m !== model))
    setDiscoveredModels(discoveredModels.filter((candidate) => candidate.id !== model))
    setRemovedModels([...removedModels, model])
    if (effectiveDefaultModel === model) {
      setDefaultModel("")
      resetTestResult()
    }
    setModelMetadata(remainingMetadata)
  }

  const updateModelMetadata = (modelId: string, updates: Partial<CustomModelMetadata>) => {
    setModelMetadata((prev) => ({
      ...prev,
      [modelId]: { ...prev[modelId], id: modelId, ...updates },
    }))
  }

  const validBaseURL = isValidProviderUrl(baseURL)
  const canTest = validBaseURL && !!effectiveDefaultModel
  const canSave = !!name.trim() && canTest

  const handleTestConnection = async () => {
    if (!canTest) return
    const startedAt = nowMs()
    const result = await runConnectionTest(
      baseURL.trim(),
      apiKey.trim(),
      apiProtocol,
      effectiveDefaultModel,
      customHeaders
    )
    if (!result) return
    if (!editingProviderId) {
      const attempt = setupAttemptRef.current ?? beginTelemetryAttempt("app")
      setupAttemptRef.current = attempt
      const outcome = classifyProviderTestOutcome(result, needsKeyForPublicEndpoint)
      setupTestStateRef.current = outcome === "succeeded" ? "passed" : "failed"
      void attempt.track("settings.provider.setup.tested", {
        entry: "custom_dialog",
        outcome,
        durationMs: Math.max(0, nowMs() - startedAt),
      })
    }
  }

  const handleDiscoverModels = async () => {
    if (apiProtocol !== "openai" || !baseURL.trim()) return

    const asked = connectionRef.current
    setDiscoveringModels(true)
    setDiscoveryError(null)

    try {
      const remoteModels = await discoverOpenAICompatibleModels({
        baseURL: baseURL.trim(),
        apiKey: apiKey.trim() || undefined,
        customHeaders,
      })
      if (connectionRef.current !== asked) return
      setDiscoveredModels(remoteModels.filter((model) => isChatModelId(model.id)))
      setFetchedAt(Date.now())
    } catch (error) {
      if (connectionRef.current !== asked) return
      setDiscoveryError(error instanceof Error ? error.message : t("modelDiscoveryFailed"))
    }
    setDiscoveringModels(false)
  }

  /**
   * What the draft changes, over the row as it is when it is saved. A field left
   * alone is not named: the store settles the app default and the discovered list
   * from the fields a write names.
   */
  const draftEdit = (draft: EditableFields) => {
    const before = editableFields(stored ?? {})
    const changes = Object.fromEntries(
      Object.entries(draft).filter(
        ([field, value]) => !sameSettingsValue(value, before[field as keyof EditableFields])
      )
    ) as Partial<EditableFields>
    const reconnected = CONNECTION_FIELDS.some((field) => field in changes)
    if (reconnected) {
      // A key goes with the address it was typed beside, also when another
      // window has written one of them since.
      Object.assign(
        changes,
        Object.fromEntries(CONNECTION_FIELDS.map((field) => [field, draft[field]]))
      )
    }
    const gone = removedModels.filter((model) => !availableModels.some(({ id }) => id === model))
    const added = draft.customModels.filter((model) => !before.customModels.includes(model))
    const selection = (row: CustomProviderSettings | undefined) => {
      const current = { ...row, defaultModel: draft.defaultModel }
      const without = gone.length > 0 ? removeModelsPatch(current, gone) : {}
      const left = { ...current, ...without }
      return added.length > 0 && modelSelectionMode(left) !== "all"
        ? { ...without, ...switchModelsPatch(left, added, true, []) }
        : without
    }
    return (row: CustomProviderSettings | undefined): Partial<CustomProviderSettings> => ({
      ...changes,
      ...(fetchedAt !== undefined
        ? { discoveredModels, discoveredModelsLastFetched: fetchedAt }
        : gone.length > 0 &&
          row?.discoveredModels &&
          !reconnected && {
            discoveredModels: row.discoveredModels.filter(({ id }) => !gone.includes(id)),
          }),
      ...selection(row),
    })
  }

  const handleSave = async () => {
    if (!canSave || isSaving) return

    const draft: EditableFields = {
      customName: name.trim(),
      baseURL: baseURL.trim(),
      apiKey: apiKey.trim(),
      apiProtocol,
      // Only the OpenAI family has a Responses/Chat split; force "auto" for the
      // others so a stale override can't ride along after a protocol switch.
      apiFlavor: apiProtocol === "openai" ? apiFlavor : ("auto" as const),
      customModels: models,
      customModelMetadata: modelMetadata,
      customHeaders,
      defaultModel: effectiveDefaultModel,
    }

    setIsSaving(true)
    setMutationError(null)
    try {
      if (editingProviderId) {
        await updateCustomProvider(editingProviderId, draftEdit(draft))
      } else {
        await addCustomProvider({
          ...draft,
          discoveredModels,
          discoveredModelsLastFetched: fetchedAt,
        })
        const attempt = setupAttemptRef.current
        setupAttemptRef.current = null
        if (attempt) {
          void attempt.track("settings.provider.setup.completed", {
            entry: "custom_dialog",
            outcome: "saved",
            testState: setupTestStateRef.current,
            durationMs: Math.max(0, nowMs() - attempt.startedAt),
          })
        }
        setupTestStateRef.current = "skipped"
      }
      onOpenChange(false)
    } catch (error) {
      if (!editingProviderId && setupAttemptRef.current) {
        const attempt = setupAttemptRef.current
        setupAttemptRef.current = null
        void attempt.track("settings.provider.setup.completed", {
          entry: "custom_dialog",
          outcome: "failed",
          testState: setupTestStateRef.current,
          durationMs: Math.max(0, nowMs() - attempt.startedAt),
        })
      }
      setMutationError(error instanceof Error ? error.message : String(error))
    } finally {
      setIsSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!editingProviderId || isSaving) return

    setIsSaving(true)
    setMutationError(null)
    try {
      await removeCustomProvider(editingProviderId)
      onOpenChange(false)
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : String(error))
    } finally {
      setIsSaving(false)
    }
  }

  const isEditing = !!editingProviderId
  // The key is optional for an endpoint on this machine / the LAN or one that
  // authenticates through a header; a public endpoint without either is saved
  // but cannot be enabled, so say so before the user wonders why.
  const needsKeyForPublicEndpoint =
    validBaseURL &&
    !apiKey.trim() &&
    !customProviderAllowsKeyless({ baseURL: baseURL.trim(), customHeaders })

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!isSaving || nextOpen) onOpenChange(nextOpen)
      }}
    >
      <DialogContent className="sm:max-w-[500px] max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isEditing ? t("editCustomProvider") : t("addCustomProvider")}</DialogTitle>
          <DialogDescription>{t("customProviderDescription")}</DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4 py-4">
          {/* Provider Name */}
          <div className="space-y-2">
            <Label htmlFor="provider-name">{t("providerName")}</Label>
            <Input
              id="provider-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("providerNamePlaceholder")}
            />
          </div>

          {/* API Protocol */}
          <div className="space-y-2">
            <Label htmlFor="api-protocol">{t("apiProtocol")}</Label>
            <Select
              value={apiProtocol}
              onValueChange={(v) => {
                const nextProtocol = v as ApiProtocol
                const prevDefault = defaultBaseUrlFor(apiProtocol)
                setApiProtocol(nextProtocol)
                connectionChanged()
                // Auto-fill base URL when switching protocols if it's empty or matched the previous protocol's default
                if (!baseURL.trim() || baseURL.trim() === prevDefault) {
                  setBaseURL(defaultBaseUrlFor(nextProtocol))
                }
              }}
            >
              <SelectTrigger id="api-protocol">
                <SelectValue placeholder={t("selectProtocol")} />
              </SelectTrigger>
              <ProtocolSelectContent />
            </Select>
            <p className="text-xs text-muted-foreground">{t("apiProtocolHint")}</p>
          </div>

          {/* API Flavor (OpenAI family only): Responses vs Chat Completions */}
          {apiProtocol === "openai" && (
            <div className="space-y-2">
              <Label htmlFor="api-flavor">{t("apiFlavor")}</Label>
              <Select
                value={apiFlavor}
                onValueChange={(v) => {
                  setApiFlavor(v as ApiFlavor)
                  resetTestResult()
                }}
              >
                <SelectTrigger
                  id="api-flavor"
                  className="max-w-full text-left whitespace-normal data-[size=default]:h-auto"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">
                    <div className="flex flex-col">
                      <span>{t("apiFlavorAuto")}</span>
                      <span className="text-xs text-muted-foreground">
                        {t("apiFlavorAutoDesc")}
                      </span>
                    </div>
                  </SelectItem>
                  <SelectItem value="responses">
                    <div className="flex flex-col">
                      <span>{t("apiFlavorResponses")}</span>
                      <span className="text-xs text-muted-foreground">
                        {t("apiFlavorResponsesDesc")}
                      </span>
                    </div>
                  </SelectItem>
                  <SelectItem value="chat">
                    <div className="flex flex-col">
                      <span>{t("apiFlavorChat")}</span>
                      <span className="text-xs text-muted-foreground">
                        {t("apiFlavorChatDesc")}
                      </span>
                    </div>
                  </SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">{t("apiFlavorHint")}</p>
            </div>
          )}

          {/* Base URL */}
          <div className="space-y-2">
            <Label htmlFor="base-url">{t("baseURL")}</Label>
            <Input
              id="base-url"
              value={baseURL}
              onChange={(e) => {
                setBaseURL(e.target.value)
                connectionChanged()
              }}
              placeholder={
                apiProtocol === "anthropic"
                  ? t("baseURLPlaceholderAnthropic")
                  : apiProtocol === "gemini"
                    ? t("baseURLPlaceholderGemini")
                    : t("baseURLPlaceholderOpenAI")
              }
            />
            <p className="text-xs text-muted-foreground">{t("baseURLHint")}</p>
            {baseURL.trim() && !validBaseURL && (
              <p role="alert" className="text-xs text-destructive">
                {t("invalidBaseURL")}
              </p>
            )}
          </div>

          {/* Custom transport headers (ADR-0090) */}
          <TransportHeadersEditor
            value={customHeaders}
            onChange={(headers) => {
              setCustomHeaders(headers)
              connectionChanged()
            }}
          />

          {/* API Key */}
          <div className="space-y-2">
            <Label htmlFor="api-key">{t("apiKeyOptional")}</Label>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Input
                  id="api-key"
                  type={showKey ? "text" : "password"}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value)
                    connectionChanged()
                  }}
                  placeholder={t("apiKeyPlaceholder")}
                  className="pr-10"
                  autoComplete="new-password"
                  data-lpignore="true"
                  data-form-type="other"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="absolute right-0 top-0 h-full"
                  onClick={() =>
                    showKey ? setShowKey(false) : void revealSecret(() => setShowKey(true))
                  }
                  aria-label={showKey ? t("hideApiKey") : t("showApiKey")}
                >
                  {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </Button>
              </div>
              <Button
                variant="outline"
                onClick={handleTestConnection}
                disabled={!canTest || testing}
              >
                {testing ? tc("loading") : t("test")}
              </Button>
            </div>
            {needsKeyForPublicEndpoint && (
              <p className="text-xs text-muted-foreground" data-testid="custom-provider-key-hint">
                {t("customProviderKeyRequiredForPublicEndpoint")}
              </p>
            )}
            {testResult && <ConnectionStatusCard result={toConnectionCardResult(testResult)} />}
          </div>

          {/* Models */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <Label>{t("models")}</Label>
              {apiProtocol === "openai" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleDiscoverModels}
                  disabled={!baseURL.trim() || discoveringModels}
                  aria-label={t("clickRefreshToLoad")}
                >
                  {discoveringModels ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <RefreshCw className="h-4 w-4" />
                  )}
                </Button>
              )}
            </div>
            <div className="flex gap-2">
              <Input
                value={newModel}
                onChange={(e) => setNewModel(e.target.value)}
                placeholder={t("modelPlaceholder")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault()
                    handleAddModel()
                  }
                }}
              />
              <Button variant="outline" size="icon" onClick={handleAddModel}>
                <Plus className="h-4 w-4" />
                <span className="sr-only">{t("addModel")}</span>
              </Button>
            </div>

            {discoveryError && (
              <p className="flex items-center gap-1 text-sm text-destructive">
                <AlertCircle className="h-4 w-4" /> {discoveryError}
              </p>
            )}

            {availableModels.length > 0 && (
              <CustomProviderModelList
                models={availableModels}
                defaultModel={effectiveDefaultModel}
                metadata={modelMetadata}
                onSetDefault={(model) => {
                  setDefaultModel(model)
                  resetTestResult()
                }}
                onRemove={handleRemoveModel}
                onMetadataChange={updateModelMetadata}
              />
            )}
            <p className="text-xs text-muted-foreground">{t("modelsHint")}</p>
          </div>
        </div>

        <DialogFooter className="flex-col gap-2 sm:flex-row">
          {isEditing && (
            <>
              {showDeleteConfirm ? (
                <div className="flex items-center gap-2 mr-auto">
                  <span className="text-sm text-destructive">{t("confirmDeleteProvider")}</span>
                  <Button
                    variant="destructive"
                    size="sm"
                    onClick={() => void handleDelete()}
                    disabled={isSaving}
                  >
                    {tc("confirm")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setShowDeleteConfirm(false)}
                    disabled={isSaving}
                  >
                    {tc("cancel")}
                  </Button>
                </div>
              ) : (
                <Button
                  variant="ghost"
                  className="mr-auto text-destructive hover:text-destructive"
                  onClick={() => setShowDeleteConfirm(true)}
                  disabled={isSaving}
                >
                  {tc("delete")}
                </Button>
              )}
            </>
          )}
          {mutationError && (
            <p role="alert" className="mr-auto text-sm text-destructive">
              {t("customProviderMutationFailed", { error: mutationError })}
            </p>
          )}
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isSaving}>
            {tc("cancel")}
          </Button>
          <Button onClick={() => void handleSave()} disabled={!canSave || isSaving}>
            {isSaving ? tc("saving") : tc("save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default CustomProviderDialog
