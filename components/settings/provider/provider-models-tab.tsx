"use client"

/**
 * The Models tab of a provider: which of its models are on, which ones Auto may
 * use, where the list comes from, and the way into the comparison.
 */

import { useDeferredValue, useId, useMemo, useState } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import {
  GitCompareArrows,
  Loader2,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { cn } from "@/lib/utils"
import type { UserProviderSettings } from "@cognia/provider-types/provider"

import {
  knownCapabilities,
  type ManagedModel,
  type ModelListSource,
  type ProviderSettingsRow,
} from "./managed-models"
import { MODEL_CAPABILITY_ORDER, useCapabilityLabel } from "./model-capability-icons"
import type { ModelCapabilityId } from "./model-capability-icons"
import { COMPARISON_MAX_MODELS } from "./model-format"
import {
  addModelPatch,
  autoUsePatch,
  modelSelectionMode,
  removeAddedModelPatch,
  selectionModePatch,
  switchedOnModels,
  switchModelsPatch,
  type ModelSelectionMode,
} from "./model-selection"
import {
  nextSort,
  ProviderModelsTable,
  sortModels,
  type ModelCompareSelection,
  type ModelSort,
} from "./provider-models-table"
import type { ProviderDiagnosticBadgeStatus } from "./provider-sidebar-item"
import type { ModelRefreshState } from "./use-provider-model-refresh"

export type { ModelCompareSelection } from "./provider-models-table"

export interface ProviderModelsTabProps {
  providerId: string
  providerName: string
  /** See `listManagedModels`. */
  models: readonly ManagedModel[]
  /** The provider's settings row, which holds what is on. */
  settings: ProviderSettingsRow | undefined
  /** Runs on the row as it is when the write happens. Null writes nothing. */
  onSettingsChange: (
    patch: (row: UserProviderSettings | undefined) => Partial<UserProviderSettings> | null
  ) => void
  /** Whose list the models are. */
  source: ModelListSource
  refresh: ModelRefreshState
  onRefresh: () => void
  /** Checks key and address, and changes no model. */
  onTestConnection?: () => void
  isTesting?: boolean
  /**
   * Opens the form where a custom provider's model ids are typed. Without it
   * the tab itself takes the id of a model the provider does not list.
   */
  onEditModels?: () => void
  /** Routing settings keep Auto from this provider. */
  autoBlocked?: boolean
  diagnosticStatusByModel?: Record<string, ProviderDiagnosticBadgeStatus>
  /** Omit to hide the compare column. */
  compare?: ModelCompareSelection
}

const MODES = ["all", "chosen", "none"] as const satisfies readonly ModelSelectionMode[]

export function ProviderModelsTab({
  providerId,
  providerName,
  models,
  settings,
  onSettingsChange,
  source,
  refresh,
  onRefresh,
  onTestConnection,
  isTesting = false,
  onEditModels,
  autoBlocked = false,
  diagnosticStatusByModel,
  compare,
}: ProviderModelsTabProps) {
  const t = useTranslations("providers.modelsTab")
  const tProviders = useTranslations("providers")
  const capabilityLabel = useCapabilityLabel()
  const [query, setQuery] = useState("")
  const [capabilities, setCapabilities] = useState<readonly ModelCapabilityId[]>([])
  const [onOnly, setOnOnly] = useState(false)
  const [publicShown, setPublicShown] = useState<boolean | null>(null)
  const [sort, setSort] = useState<ModelSort | null>(null)
  const [adding, setAdding] = useState(false)

  const mode = modelSelectionMode(settings)
  const listedIds = useMemo(
    () => models.filter((model) => model.origin === "listed").map((model) => model.id),
    [models]
  )
  const on = useMemo(() => switchedOnModels(settings, listedIds), [settings, listedIds])
  const autoExcluded = useMemo(
    () => new Set(settings?.autoExcludedModels),
    [settings?.autoExcludedModels]
  )

  // Models only the public catalog has stay out of the way while there is a
  // list to show. Without one they are all there is to choose from.
  const publicCount = models.filter((model) => model.origin === "public").length
  const showPublic = publicShown ?? listedIds.length === 0
  const shown = useMemo(
    () => (showPublic ? models : models.filter((model) => model.origin !== "public")),
    [models, showPublic]
  )
  const offeredCapabilities = useMemo(() => {
    const present = new Set(shown.flatMap(knownCapabilities))
    return MODEL_CAPABILITY_ORDER.filter((capability) => present.has(capability))
  }, [shown])

  const search = useDeferredValue(query).trim().toLowerCase()
  const visible = useMemo(() => {
    const matching = shown.filter((model) => {
      if (search && !`${model.name}\n${model.id}`.toLowerCase().includes(search)) return false
      if (onOnly && !on.has(model.id)) return false
      if (capabilities.length === 0) return true
      const known = knownCapabilities(model)
      return capabilities.every((capability) => known.includes(capability))
    })
    return sortModels(matching, sort)
  }, [shown, search, onOnly, on, capabilities, sort])
  const isFiltered = search !== "" || capabilities.length > 0 || onOnly

  const switchModels = (ids: readonly string[], next: boolean) =>
    onSettingsChange((row) => switchModelsPatch(row, ids, next, listedIds))
  const switchVisible = (next: boolean) =>
    switchModels(
      visible.map((model) => model.id),
      next
    )

  const pickMode = (next: ModelSelectionMode) => {
    onSettingsChange((row) => selectionModePatch(row, next, listedIds))
    const chosen = settings?.enabledModels
    if (next !== "all" || !chosen?.length) return
    const before = { enabledModels: chosen, allModelsDisabled: settings?.allModelsDisabled }
    toast(t("chosenCleared", { name: providerName, count: chosen.length }), {
      action: {
        label: t("undo"),
        // A choice made since then is newer than the list.
        onClick: () =>
          onSettingsChange((row) => (modelSelectionMode(row) === "all" ? before : null)),
      },
    })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="models-tab">
      <div className="flex shrink-0 flex-col gap-2.5 border-b px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <ToggleGroup
            type="single"
            size="sm"
            className="rounded-lg bg-muted p-0.5"
            value={mode}
            // Radix answers "" when the pressed item is pressed again.
            onValueChange={(next) => next && pickMode(next as ModelSelectionMode)}
            aria-label={t("selectionLabel")}
          >
            {MODES.map((value) => (
              <ToggleGroupItem
                key={value}
                value={value}
                className="h-7 rounded-md px-3 text-xs text-muted-foreground data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm dark:data-[state=on]:bg-foreground/10"
                data-testid={`models-mode-${value}`}
              >
                {t(`selection.${value}`)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <p
            className="min-w-[12rem] flex-1 text-xs text-muted-foreground"
            role="status"
            data-testid="models-selection-state"
          >
            {t(`selectionHint.${mode}`, { count: on.size })}
          </p>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="relative min-w-[9rem] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("searchPlaceholder")}
              aria-label={t("searchPlaceholder")}
              className="h-8 pl-8"
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-8"
            onClick={onRefresh}
            disabled={refresh.status === "running"}
            data-testid="models-refresh"
          >
            {refresh.status === "running" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <RefreshCw className="size-3.5" />
            )}
            {t("refreshModels")}
          </Button>
          {onEditModels ? (
            <Button variant="outline" size="sm" className="h-8" onClick={onEditModels}>
              <Pencil className="size-3.5" />
              {t("editModels")}
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              aria-expanded={adding}
              onClick={() => setAdding(!adding)}
              data-testid="models-add"
            >
              <Plus className="size-3.5" />
              {t("addModel")}
            </Button>
          )}
          {onTestConnection && (
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              onClick={onTestConnection}
              disabled={isTesting}
              data-testid="models-tab-test-connection"
            >
              {isTesting ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <PlugZap className="size-3.5" />
              )}
              {tProviders("testConnection")}
            </Button>
          )}
        </div>

        {adding && (
          <AddModelForm
            // A model only the public catalog names can still be this account's.
            taken={(id) => models.some((model) => model.id === id && model.origin !== "public")}
            onAdd={(id) => onSettingsChange((row) => addModelPatch(row, id, listedIds))}
          />
        )}

        <ListSource name={providerName} source={source} refresh={refresh} />

        {models.length > 0 && (
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <div
              className="flex min-w-0 flex-wrap items-center gap-1"
              role="group"
              aria-label={t("capabilities")}
            >
              {offeredCapabilities.map((capability) => (
                <FilterChip
                  key={capability}
                  pressed={capabilities.includes(capability)}
                  testId={`models-cap-filter-${capability}`}
                  onPress={() =>
                    setCapabilities((current) =>
                      current.includes(capability)
                        ? current.filter((entry) => entry !== capability)
                        : [...current, capability]
                    )
                  }
                >
                  {capabilityLabel(capability)}
                </FilterChip>
              ))}
              {mode === "chosen" && (
                <FilterChip pressed={onOnly} onPress={() => setOnOnly((current) => !current)}>
                  {t("enabledOnly")}
                </FilterChip>
              )}
              {publicCount > 0 && listedIds.length > 0 && (
                <FilterChip
                  pressed={showPublic}
                  testId="models-show-public"
                  onPress={() => setPublicShown(!showPublic)}
                >
                  {t("showPublic", { count: publicCount })}
                </FilterChip>
              )}
            </div>
            {isFiltered && (
              <>
                {visible.length > 0 && (
                  <>
                    <QuietButton onPress={() => switchVisible(true)}>
                      {t("switchShownOn")}
                    </QuietButton>
                    <QuietButton onPress={() => switchVisible(false)}>
                      {t("switchShownOff")}
                    </QuietButton>
                  </>
                )}
                <QuietButton
                  onPress={() => {
                    setQuery("")
                    setCapabilities([])
                    setOnOnly(false)
                  }}
                >
                  <X className="size-3.5" />
                  {t("clearFilters")}
                </QuietButton>
              </>
            )}
            <span className="ml-auto shrink-0 text-xs text-muted-foreground" role="status">
              {t("countSummary", { shown: visible.length, total: shown.length })}
            </span>
          </div>
        )}
        {autoBlocked && (
          <p className="text-xs text-muted-foreground" data-testid="models-auto-blocked">
            {t("autoBlocked")}
          </p>
        )}
      </div>

      {visible.length > 0 ? (
        <ProviderModelsTable
          providerId={providerId}
          models={visible}
          on={on}
          defaultModel={settings?.defaultModel}
          autoExcluded={autoExcluded}
          autoBlocked={autoBlocked}
          sort={sort}
          onSort={(key) => setSort((current) => nextSort(current, key))}
          onSwitch={(id, next) => switchModels([id], next)}
          onAutoUse={(id, allowed) => onSettingsChange((row) => autoUsePatch(row, id, allowed))}
          onRemove={(id) => onSettingsChange((row) => removeAddedModelPatch(row, id))}
          diagnosticStatusByModel={diagnosticStatusByModel}
          compare={compare}
        />
      ) : (
        <div className="flex flex-1 items-center justify-center px-4 py-12 text-sm text-muted-foreground">
          {t("noModels")}
        </div>
      )}

      {compare && compare.keys.length > 0 && <CompareBar compare={compare} />}
    </div>
  )
}

/** Longer than any model id in use, and what a conversation can store. */
const MODEL_ID_MAX_LENGTH = 200

function AddModelForm({
  taken,
  onAdd,
}: {
  taken: (id: string) => boolean
  onAdd: (id: string) => void
}) {
  const t = useTranslations("providers.modelsTab")
  const noteId = useId()
  const [value, setValue] = useState("")
  const [added, setAdded] = useState<string | null>(null)
  const id = value.trim()
  const problem = /\s/.test(id) ? "addModelSpaces" : id && taken(id) ? "addModelTaken" : null
  return (
    <form
      className="space-y-1"
      onSubmit={(event) => {
        event.preventDefault()
        if (!id || problem) return
        onAdd(id)
        setAdded(id)
        setValue("")
      }}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Input
          autoFocus
          value={value}
          maxLength={MODEL_ID_MAX_LENGTH}
          onChange={(event) => {
            setValue(event.target.value)
            setAdded(null)
          }}
          placeholder={t("addModelPlaceholder")}
          aria-label={t("addModelLabel")}
          aria-invalid={problem !== null}
          aria-describedby={noteId}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="h-8 min-w-0 flex-1 font-mono text-xs"
          data-testid="models-add-id"
        />
        <Button
          type="submit"
          size="sm"
          className="h-8"
          disabled={!id || problem !== null}
          data-testid="models-add-submit"
        >
          {t("addModelConfirm")}
        </Button>
      </div>
      <p
        id={noteId}
        role="status"
        className={cn("text-xs", problem ? "text-destructive" : "text-muted-foreground")}
      >
        {problem ? t(problem) : added ? t("addModelDone", { id: added }) : t("addModelHint")}
      </p>
    </form>
  )
}

/** Whose list this is and how old, and what the last refresh came to. */
function ListSource({
  name,
  source,
  refresh,
}: {
  name: string
  source: ModelListSource
  refresh: ModelRefreshState
}) {
  const t = useTranslations("providers.modelsTab")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  const checkedAt = "checkedAt" in source ? source.checkedAt : undefined
  const outcome = (() => {
    if (refresh.status !== "done") return null
    const { result } = refresh
    if (result.kind === "listed") return t("refreshListed", { count: result.added })
    const reason = t(result.reason === "no-list" ? "refreshNoList" : "refreshNoSignIn", { name })
    return result.catalogUpdated ? `${reason} ${t("refreshCatalogUpdated")}` : reason
  })()
  return (
    <div className="space-y-1 text-xs text-muted-foreground" data-testid="models-source">
      <p data-source={source.kind}>
        {t(`source.${source.kind}`, { name })}
        {checkedAt !== undefined && (
          <>
            {" "}
            {t("sourceChecked", {
              // A clock that ran ahead would read "in 3 seconds".
              when: format.relativeTime(new Date(Math.min(checkedAt, now.getTime())), now),
            })}
          </>
        )}
      </p>
      <div role="status">
        {outcome && (
          <p className="text-foreground" data-testid="models-refresh-outcome">
            {outcome}
          </p>
        )}
        {refresh.status === "failed" && (
          <p className="break-words text-destructive" data-testid="models-refresh-failed">
            {t("refreshFailed", { name, message: refresh.message })}
          </p>
        )}
      </div>
    </div>
  )
}

function FilterChip({
  pressed,
  onPress,
  testId,
  children,
}: {
  pressed: boolean
  onPress: () => void
  testId?: string
  children: React.ReactNode
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={pressed ? "secondary" : "outline"}
      aria-pressed={pressed}
      data-testid={testId}
      className={cn("h-6 max-w-full px-2 text-xs font-normal", pressed && "border-primary/40")}
      onClick={onPress}
    >
      <span className="truncate">{children}</span>
    </Button>
  )
}

function QuietButton({ onPress, children }: { onPress: () => void; children: React.ReactNode }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-6 gap-1 px-2 text-xs"
      onClick={onPress}
    >
      {children}
    </Button>
  )
}

function CompareBar({ compare }: { compare: ModelCompareSelection }) {
  const t = useTranslations("providers.modelsTab")
  const count = compare.keys.length
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-2 border-t bg-muted/40 px-4 py-2"
      data-testid="models-compare-bar"
      role="region"
      aria-label={t("compareBarLabel")}
    >
      <GitCompareArrows className="size-4 text-muted-foreground" aria-hidden />
      <span className="text-xs text-muted-foreground" role="status">
        {t("compareSelected", { count, max: COMPARISON_MAX_MODELS })}
      </span>
      <div className="ml-auto flex items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs"
          onClick={compare.onClear}
          data-testid="models-compare-clear"
        >
          {t("compareClear")}
        </Button>
        <Button
          type="button"
          size="sm"
          className="h-7 px-3 text-xs"
          onClick={compare.onOpen}
          disabled={count < 2}
          title={count < 2 ? t("compareNeedsTwo") : undefined}
          data-testid="models-compare-open"
        >
          {t("compareOpen")}
        </Button>
      </div>
    </div>
  )
}
