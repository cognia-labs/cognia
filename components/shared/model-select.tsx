"use client"

// Controlled provider/model selector.
//
// This is the whole presentation and interaction of the composer's model
// picker, with the persistence removed: it takes the active `provider`/`model`
// and reports a choice, and knows nothing about chat sessions, Dexie, or the
// live-switch IPC. `components/chat/composer/model-picker.tsx` is the
// session-bound binding (it persists to the `ChatSession` row and drives
// `setSessionModel`); the A2UI hub composer is the ephemeral binding (it keeps
// the choice in an A2UI-local preference and folds it into the throwaway
// session handed to `resolveSendOptions`).
//
// Extracted rather than copied so the two surfaces can never drift on model
// grouping, capability glyphs, the Auto row, or the "scroll the active row into
// view once per open" behaviour.
//
// The row is a two-column read, not a left-indented list: identity (name over
// the raw id) on the left, and everything that describes the model — context
// window, capability glyphs, and the active tick — right-aligned against the
// opposite edge. The tick used to lead every row through a 32px gutter that
// 99% of rows spent empty, which pushed every name away from the left edge
// while the right half of a 360px popover stayed blank. Reserving the tick's
// box (opacity, not conditional mounting) keeps the meta column from stepping
// sideways on the one row that owns it.
//
// The `chat.composer.modelPicker` namespace stays as-is: the strings describe a
// model picker, not a chat, and re-keying them would fork the catalog for no
// gain.
//
// The frame around all of that is `ResponsivePicker`, not a hand-rolled Popover.
// Two things follow. On a phone this is a bottom sheet rather than an anchored
// panel opening into the keyboard, and the panel now carries the overlay
// surface tier, so a style pack's elevation ceiling reaches it like it reaches
// every other container. The list below is untouched cmdk either way.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { useShallow } from "zustand/react/shallow"
import {
  BrainIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  CpuIcon,
  EyeIcon,
  StarIcon,
  WrenchIcon,
} from "lucide-react"

import {
  listSubscriptionProviders,
  subscribeSubscriptionProviders,
} from "@/lib/subscription/core/provider-registry"
import { getActiveAccount } from "@/lib/subscription/core/transport"
import { subscribeSubscriptionChanged } from "@/lib/subscription/core/subscription-events"
import { hasApiKey, hasOauthBearer } from "@/lib/ai/providers/sidecar-credentials"
import { isTauri } from "@/lib/tauri"
import { useSettingsStore } from "@/stores/settings"
import {
  modelChoiceKey,
  useModelPickerPreferencesStore,
} from "@/stores/shared/model-picker-preferences-store"
import {
  collectModelOptions,
  compactModelLabel,
  resolveProviderAvailability,
  type ModelOption,
  type ProviderAvailability,
} from "@/lib/ai/model-options"
import {
  getCachedModelsDevCatalog,
  subscribeModelsDevCatalog,
} from "@/lib/ai/providers/models-dev-sync"
import { useRemoteHostKeyedProviders } from "@/hooks/remote-host/use-remote-host-keyed-providers"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import type { PopoverContent } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { ResponsivePicker } from "@/components/shared/responsive-picker"
import {
  ModelSelectorEmpty,
  ModelSelectorGroup,
  ModelSelectorInput,
  ModelSelectorItem,
  ModelSelectorList,
  ModelSelectorSeparator,
} from "@/components/ai-elements/model-selector"

/** A model within a provider group: stable id + human-readable name + the
 * synchronously-known display metadata (context window + capability flags). */
export interface GroupedModel {
  id: string
  name: string
  contextLength?: number
  supportsTools?: boolean
  supportsVision?: boolean
  supportsReasoning?: boolean
  /**
   * Listed but not selectable, with `disabledReason` saying why on the row.
   * For a model a caller knows cannot serve the surface (an external agent's
   * Cognia model without tool calling), which hiding would leave unexplained.
   */
  disabled?: boolean
  disabledReason?: string
  /**
   * The id is a placeholder, not a model name worth printing: the row for an
   * external agent's own default model, offered before it has listed any.
   */
  hideId?: boolean
}

/**
 * A run of groups introduced once, under one label: "Cognia models" over the
 * providers an external agent can reach through the gateway. `notice` is one
 * line under the label, for why the section is disabled or what a pick does.
 */
export interface ModelGroupSection {
  id: string
  label: string
  icon?: React.ReactNode
  notice?: React.ReactNode
}

export interface ModelProviderGroup {
  providerId: string
  providerName: string
  models: GroupedModel[]
  headingAction?: React.ReactNode
  /**
   * Availability & credential readiness for this provider group. Populated for
   * configured Cognia providers; omitted on caller-owned external/member groups.
   */
  availability?: ProviderAvailability
  /**
   * The section this group belongs to. Consecutive groups sharing a section id
   * are introduced by one header. A group with no models still draws its
   * section header, so a section can be shown disabled with its reason.
   */
  section?: ModelGroupSection
}

export interface ModelSelectChoice {
  providerId: string
  modelId: string
}

/**
 * Marks the picker's trigger. A host that offers to open the picker (the
 * welcome's quota notice, through the composer) activates the trigger inside
 * its own subtree, so it opens exactly as a click would, popover or drawer.
 */
export const MODEL_SELECT_TRIGGER_ATTRIBUTE = "data-model-select-trigger"

export interface ModelSelectProps {
  /** Active model id. `"auto"` selects the routing row. */
  model: string
  /** Active provider id. */
  provider: string
  onSelect: (choice: ModelSelectChoice) => void
  /**
   * Handler for the Auto routing row. Omit to hide the row entirely — a surface
   * with no router (the A2UI generation turn resolves one concrete model) must
   * not offer a choice it cannot honour.
   */
  onSelectAuto?: () => void
  /**
   * Clear this session's explicit override and return to the inherited
   * character/app default. Omit when no override is active or on surfaces
   * without session-level inheritance.
   */
  onResetToInherited?: () => void
  /** Human-readable label of the inherited default shown beside reset. */
  inheritedModelLabel?: string
  /**
   * Groups rendered ABOVE the configured providers, in the order given.
   *
   * The one caller today is an external agent: when a conversation runs on
   * Codex, Pi or Kimi Code, that agent's own models are the ones the turn will
   * actually use, so they lead. Selection reports the group's own
   * `providerId`, which is how the caller tells them apart from a provider's.
   */
  leadingGroups?: ModelProviderGroup[]
  /**
   * Render ONLY the leading groups: no configured providers, and no "no
   * providers configured" empty state when the leading groups are empty.
   *
   * For a surface whose turn is not run by a Cognia provider at all. An
   * external agent runs its own models, and listing Claude under Kimi Code
   * offered a choice the agent cannot take, with the provider default ticked
   * as if it were the one running. `leadingNotice` explains an empty list.
   */
  hideProviderGroups?: boolean
  /**
   * Rewrite each configured provider's group, or drop it with `null`. For a
   * surface that runs one operation rather than a chat turn: attachment
   * transcription offers a provider's transcription models, which the chat
   * catalog does not list, and drops a provider that cannot transcribe at
   * all. Leading groups are the caller's own and are not adapted. Pass a
   * stable function: a new one each render rebuilds the list.
   */
  adaptProviderGroup?: (group: ModelProviderGroup) => ModelProviderGroup | null
  /**
   * Trigger text that replaces the resolved model name, for a caller that
   * knows better than the provider catalog what is running (an external
   * agent's own display name, or "Kimi Code · default" before it has said).
   * `model` still drives the active row and the trigger's title.
   */
  triggerLabel?: string
  /** Replaces the trigger's chip icon, for a choice that is not a provider model. */
  triggerIcon?: React.ReactNode
  /** Replaces the trigger label's hover title (by default the raw model id). */
  triggerTitle?: string
  /**
   * One line above the groups, for a caller that has something to explain
   * about why its leading group is missing or empty.
   *
   * An external agent contributes its own models, and when it contributes none
   * there are several different reasons: not connected, connected with nothing
   * open, or asked and unable to say. Rendering only the provider list in every
   * one of those cases tells the user their choice of agent did nothing.
   */
  leadingNotice?: React.ReactNode
  /**
   * Optional callback to jump straight to provider settings when a provider
   * group needs credentials or an endpoint configured.
   */
  onConfigureProvider?: (providerId: string) => void
  /**
   * Fired as the popover opens, before the list is drawn.
   *
   * For a caller whose leading group is fetched rather than configured. An
   * external agent's models cannot be read until the agent has a session open,
   * and it opens one on the first turn, with nothing in any store to say so.
   * Re-asking here is what stops a picker opened before that turn from
   * reporting "nothing open" for the rest of the conversation.
   */
  onOpen?: () => void
  /** Whether auto-routing is enabled app-wide; drives the Auto row's hint copy. */
  autoEnabled?: boolean
  /**
   * Trigger text when `model` names nothing, e.g. a settings field whose value
   * falls back to an app default that is itself unset. Without it the chip
   * would render an icon and an empty label.
   */
  placeholder?: string
  disabled?: boolean
  /** Applied to the trigger button. */
  className?: string
  /**
   * Label the trigger with {@link compactModelLabel} and drop the chevron, for
   * a chip squeezed to a few characters (the composer row on a phone), where
   * the full name ellipsized to the vendor word every model shares. The raw id
   * stays the label's title, and the open picker lists the full names.
   */
  compactLabel?: boolean
  align?: React.ComponentProps<typeof PopoverContent>["align"]
  side?: React.ComponentProps<typeof PopoverContent>["side"]
}

/**
 * The composer chip look shared by every control on a composer option row —
 * exported so sibling controls (the A2UI agent chip) sit on exactly the same
 * height, radius and hover treatment instead of re-deriving them.
 */
export const composerChipTriggerClass =
  "h-7 min-w-0 max-w-full gap-1.5 rounded-lg border border-transparent bg-muted/35 px-2 text-[11px] font-normal text-muted-foreground shadow-none hover:border-border/70 hover:bg-muted/70 hover:text-foreground"

/** Compact "128K" / "1M" context-window label. */
/** One capability glyph, labelled for hover and for assistive tech. */
function CapabilityGlyph({
  label,
  icon: Icon,
}: {
  label: string
  icon: React.ComponentType<{ className?: string }>
}) {
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex">
      <Icon className="size-3" />
    </span>
  )
}

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const v = tokens / 1_000_000
    return `${Number.isInteger(v) ? v : v.toFixed(1)}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

/**
 * Group flat options by provider id; preserves insertion order of providers
 * (built-ins lead, custom trail) and models within each group. Each model
 * carries both its id (the value persisted on the session) and its display
 * name (what the user reads).
 */
export function groupByProvider(
  options: ModelOption[],
  disabledReason?: (option: ModelOption) => string | undefined
): ModelProviderGroup[] {
  const groups = new Map<string, { providerName: string; models: GroupedModel[] }>()
  const toGrouped = (opt: ModelOption): GroupedModel => ({
    id: opt.modelId,
    name: opt.modelName,
    contextLength: opt.contextLength,
    supportsTools: opt.supportsTools,
    supportsVision: opt.supportsVision,
    supportsReasoning: opt.supportsReasoning,
    disabled: opt.disabled,
    disabledReason: opt.disabled ? disabledReason?.(opt) : undefined,
  })
  for (const opt of options) {
    const existing = groups.get(opt.providerId)
    if (existing) {
      if (!existing.models.some((m) => m.id === opt.modelId)) {
        existing.models.push(toGrouped(opt))
      }
    } else {
      groups.set(opt.providerId, {
        providerName: opt.providerName,
        models: [toGrouped(opt)],
      })
    }
  }
  return Array.from(groups.entries()).map(([providerId, v]) => ({
    providerId,
    providerName: v.providerName,
    models: v.models,
  }))
}

const EMPTY_PROVIDER_SET: ReadonlySet<string> = new Set()
const MAX_VISIBLE_RECENT = 5
const RECENT_MIN_MODELS_THRESHOLD = 4

interface ModelFilterState {
  favoritesOnly: boolean
  readyOnly: boolean
  visionOnly: boolean
  toolsOnly: boolean
  reasoningOnly: boolean
}

const EMPTY_FILTERS: ModelFilterState = {
  favoritesOnly: false,
  readyOnly: false,
  visionOnly: false,
  toolsOnly: false,
  reasoningOnly: false,
}

/**
 * Every model the user has configured, grouped by provider. Shared by the
 * selector and by callers that need the same list to resolve a display name.
 */
export function useModelOptions(probeAvailability = false): {
  options: ModelOption[]
  groups: ModelProviderGroup[]
} {
  const tCatalog = useTranslations("modelCatalog")
  const settings = useSettingsStore((s) => s.settings)
  const providerSettings = settings?.providerSettings
  const customProviders = settings?.customProviders
  // Providers the driven Host keys for this device (ADR-0224 A6).
  const hostKeyed = useRemoteHostKeyedProviders()
  const catalogSnapshot = useSyncExternalStore(
    subscribeModelsDevCatalog,
    getCachedModelsDevCatalog,
    getCachedModelsDevCatalog
  )
  const [registryRevision, setRegistryRevision] = useState(0)
  useEffect(
    () => subscribeSubscriptionProviders(() => setRegistryRevision((value) => value + 1)),
    []
  )
  const tauriRuntime = isTauri()
  const [desktopAnthropicReady, setDesktopAnthropicReady] = useState<boolean | null>(() =>
    tauriRuntime ? null : false
  )
  const [subscriptionActiveProviders, setSubscriptionActiveProviders] = useState<
    ReadonlySet<string> | undefined
  >(() => (tauriRuntime ? undefined : EMPTY_PROVIDER_SET))

  useEffect(() => {
    if (!probeAvailability || !tauriRuntime) return
    let cancelled = false
    const runProbe = async () => {
      const definitions = listSubscriptionProviders(customProviders)
      const [key, bearer, ...activeSnapshots] = await Promise.all([
        hasApiKey().catch(() => null),
        hasOauthBearer().catch(() => null),
        ...definitions.map((def) =>
          getActiveAccount(def.id)
            .then((snap) => (snap.activeAccountId ? def.id : null))
            .catch(() => null)
        ),
      ])
      if (cancelled) return
      const activeSet = new Set<string>()
      for (const id of activeSnapshots) {
        if (id) activeSet.add(id)
      }
      setSubscriptionActiveProviders(activeSet)
      setDesktopAnthropicReady(
        key === true || bearer === true ? true : key === false && bearer === false ? false : null
      )
    }
    void runProbe()
    const unsubscribe = subscribeSubscriptionChanged(() => {
      void runProbe()
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [probeAvailability, tauriRuntime, customProviders, registryRevision])

  const options = useMemo(
    () => collectModelOptions(providerSettings, customProviders, hostKeyed),
    // Registry and catalog changes are external to the settings store.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [providerSettings, customProviders, hostKeyed, registryRevision, catalogSnapshot]
  )
  const groups = useMemo(
    () =>
      groupByProvider(options, (option) => {
        if (!option.lifecycle) return undefined
        const lifecycle = tCatalog(`lifecycles.${option.lifecycle}`)
        return option.replacementModelId
          ? `${lifecycle} · ${tCatalog("replacement")}: ${option.replacementModelId}`
          : lifecycle
      }).map((group) => ({
        ...group,
        availability: resolveProviderAvailability(group.providerId, {
          providerSettings,
          customProviders,
          hostKeyed,
          subscriptionActiveProviders,
          desktopAnthropicReady,
          settings,
        }),
      })),
    [
      options,
      tCatalog,
      providerSettings,
      customProviders,
      hostKeyed,
      subscriptionActiveProviders,
      desktopAnthropicReady,
      settings,
    ]
  )
  return { options, groups }
}

/**
 * Friendly label for a model id: prefer the option matching BOTH provider and
 * model, then any option with that id (a provider switch leaves the id valid
 * but re-homed), then the raw id.
 */
export function resolveOptionModelName(
  options: ModelOption[],
  model: string,
  provider: string
): string {
  const exact = options.find((o) => o.modelId === model && o.providerId === provider)
  return exact?.modelName ?? options.find((o) => o.modelId === model)?.modelName ?? model
}

export function ModelSelect({
  model,
  provider,
  onSelect,
  onSelectAuto,
  onResetToInherited,
  inheritedModelLabel,
  leadingGroups,
  hideProviderGroups = false,
  adaptProviderGroup,
  triggerLabel,
  triggerIcon,
  triggerTitle,
  leadingNotice,
  onConfigureProvider,
  onOpen,
  autoEnabled = false,
  placeholder,
  disabled,
  className,
  compactLabel = false,
  align = "center",
  side = "top",
}: ModelSelectProps) {
  const t = useTranslations("chat.composer.modelPicker")
  const [open, setOpen] = useState(false)
  const [filters, setFilters] = useState<ModelFilterState>(EMPTY_FILTERS)
  const positionedActiveModelRef = useRef(false)

  const { favoriteModels, recentModels, toggleFavorite, recordRecent } =
    useModelPickerPreferencesStore(
      useShallow((s) => ({
        favoriteModels: s.favoriteModels,
        recentModels: s.recentModels,
        toggleFavorite: s.toggleFavorite,
        recordRecent: s.recordRecent,
      }))
    )

  /** The capability words a row answers to in search, in this locale. */
  const capabilityKeywords = (gm: GroupedModel): string[] => [
    ...(gm.supportsTools ? [t("capTools")] : []),
    ...(gm.supportsVision ? [t("capVision")] : []),
    ...(gm.supportsReasoning ? [t("capReasoning")] : []),
  ]
  const { options, groups: providerGroups } = useModelOptions(open)
  const groups = useMemo(() => {
    if (hideProviderGroups) return leadingGroups ?? []
    const eligible = adaptProviderGroup
      ? providerGroups.flatMap((group) => adaptProviderGroup(group) ?? [])
      : providerGroups
    return leadingGroups?.length ? [...leadingGroups, ...eligible] : eligible
  }, [hideProviderGroups, leadingGroups, providerGroups, adaptProviderGroup])

  const favoriteSet = useMemo(() => new Set(favoriteModels), [favoriteModels])

  const discoveryMeta = useMemo(() => {
    let totalModels = 0
    let hasAnyFavorites = false
    let hasAnyUnavailable = false
    let hasAnyVision = false
    let hasAnyTools = false
    let hasAnyReasoning = false
    for (const group of groups) {
      if (group.availability?.status === "needs_setup") hasAnyUnavailable = true
      for (const gm of group.models) {
        totalModels += 1
        if (!gm.hideId && favoriteSet.has(modelChoiceKey(group.providerId, gm.id))) {
          hasAnyFavorites = true
        }
        if (gm.disabled) hasAnyUnavailable = true
        if (gm.supportsVision) hasAnyVision = true
        if (gm.supportsTools) hasAnyTools = true
        if (gm.supportsReasoning) hasAnyReasoning = true
      }
    }
    return {
      totalModels,
      hasAnyFavorites,
      hasAnyUnavailable,
      hasAnyVision,
      hasAnyTools,
      hasAnyReasoning,
    }
  }, [groups, favoriteSet])

  const hasActiveFilters =
    filters.favoritesOnly ||
    filters.readyOnly ||
    filters.visionOnly ||
    filters.toolsOnly ||
    filters.reasoningOnly

  const showFilterToolbar =
    discoveryMeta.hasAnyFavorites ||
    discoveryMeta.hasAnyUnavailable ||
    discoveryMeta.hasAnyVision ||
    discoveryMeta.hasAnyTools ||
    discoveryMeta.hasAnyReasoning ||
    hasActiveFilters

  const leadingProviderIds = useMemo(
    () => new Set((leadingGroups ?? []).map((group) => group.providerId)),
    [leadingGroups]
  )

  const { favoriteEntries, recentEntries, remainingGroups, filteredModelCount } = useMemo(() => {
    interface ResolvedEntry {
      key: string
      group: ModelProviderGroup
      model: GroupedModel
    }
    const matchesFilters = (group: ModelProviderGroup, gm: GroupedModel): boolean => {
      if (filters.favoritesOnly && !favoriteSet.has(modelChoiceKey(group.providerId, gm.id))) {
        return false
      }
      if (filters.readyOnly && (gm.disabled || group.availability?.status === "needs_setup")) {
        return false
      }
      if (filters.visionOnly && !gm.supportsVision) return false
      if (filters.toolsOnly && !gm.supportsTools) return false
      if (filters.reasoningOnly && !gm.supportsReasoning) return false
      return true
    }

    const filteredByGroup = groups.map((group) => ({
      group,
      models: group.models.filter((gm) => matchesFilters(group, gm)),
      originallyEmpty: group.models.length === 0,
    }))

    const entryByKey = new Map<string, ResolvedEntry>()
    let count = 0
    for (const item of filteredByGroup) {
      for (const gm of item.models) {
        count += 1
        const key = modelChoiceKey(item.group.providerId, gm.id)
        if (!gm.hideId && !entryByKey.has(key)) {
          entryByKey.set(key, { key, group: item.group, model: gm })
        }
      }
    }

    const favorites: ResolvedEntry[] = []
    const promotedKeys = new Set<string>()
    for (const key of favoriteModels) {
      const entry = entryByKey.get(key)
      if (!entry) continue
      favorites.push(entry)
      promotedKeys.add(key)
    }

    const recents: ResolvedEntry[] = []
    if (
      !hideProviderGroups &&
      !filters.favoritesOnly &&
      discoveryMeta.totalModels >= RECENT_MIN_MODELS_THRESHOLD
    ) {
      for (const key of recentModels) {
        if (recents.length >= MAX_VISIBLE_RECENT) break
        if (promotedKeys.has(key)) continue
        const entry = entryByKey.get(key)
        // Keep caller-owned leading sections (external agents, Cognia gateway,
        // org member models) in their explicit section order.
        if (!entry || leadingProviderIds.has(entry.group.providerId)) continue
        recents.push(entry)
        promotedKeys.add(key)
      }
    }

    const remaining: ModelProviderGroup[] = []
    for (const item of filteredByGroup) {
      const models = item.models.filter(
        (gm) => !promotedKeys.has(modelChoiceKey(item.group.providerId, gm.id))
      )
      if (models.length > 0 || (item.originallyEmpty && item.group.section && !hasActiveFilters)) {
        remaining.push({ ...item.group, models })
      }
    }

    return {
      favoriteEntries: favorites,
      recentEntries: recents,
      remainingGroups: remaining,
      filteredModelCount: count,
    }
  }, [
    groups,
    filters,
    favoriteSet,
    favoriteModels,
    recentModels,
    discoveryMeta.totalModels,
    hasActiveFilters,
    hideProviderGroups,
    leadingProviderIds,
  ])

  const autoActive = model === "auto"

  // The popover content is mounted in a portal after the open state changes, so
  // position from the active item's ref callback instead of an opening effect.
  // The callback stays stable while open and the guard prevents remounts or
  // user interaction from pulling the list back after the initial alignment.
  const positionActiveModelItem = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node || !open || positionedActiveModelRef.current) return
      positionedActiveModelRef.current = true
      node.scrollIntoView?.({ behavior: "auto", block: "center" })
    },
    [open]
  )

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      positionedActiveModelRef.current = false
      onOpen?.()
    } else {
      setFilters(EMPTY_FILTERS)
    }
    setOpen(nextOpen)
  }

  const toggleFilter = (key: keyof ModelFilterState) => {
    setFilters((prev) => ({ ...prev, [key]: !prev[key] }))
  }

  const renderAvailabilityBadge = (group: ModelProviderGroup): React.ReactNode => {
    const availability = group.availability
    if (!availability) return null
    if (availability.status === "needs_setup") {
      const badgeLabel =
        availability.reason === "missing_base_url"
          ? t("availability.missingBaseUrl")
          : availability.reason === "invalid_base_url"
            ? t("availability.invalidBaseUrl")
            : availability.catalogFallback
              ? t("availability.catalogOnly")
              : t("availability.missingCredential")
      return (
        <span className="flex shrink-0 items-center gap-1.5">
          <span
            className="rounded-sm bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-normal text-amber-700 dark:text-amber-300"
            title={t("availability.needsSetupHint")}
            data-testid="provider-availability-badge"
          >
            {badgeLabel}
          </span>
          {onConfigureProvider ? (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onConfigureProvider(group.providerId)
              }}
              className="rounded px-1 py-0.5 text-[10px] font-medium text-primary hover:underline"
            >
              {t("availability.configure")}
            </button>
          ) : null}
        </span>
      )
    }
    if (availability.status === "ready") {
      const label =
        availability.reason === "host_keyed"
          ? t("availability.hostKeyed")
          : availability.reason === "local_provider"
            ? t("availability.localProvider")
            : availability.reason === "subscription_account"
              ? t("availability.subscriptionAccount")
              : null
      if (!label) return null
      return (
        <span
          className="rounded-sm bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground"
          data-testid="provider-availability-badge"
        >
          {label}
        </span>
      )
    }
    return null
  }

  const renderModelItem = (
    group: ModelProviderGroup,
    gm: GroupedModel,
    showProviderInSubtitle = false
  ) => {
    const { id: modelId, name: modelName } = gm
    const isActive = modelId === model && group.providerId === provider
    const isFav = !gm.hideId && favoriteSet.has(modelChoiceKey(group.providerId, modelId))
    const canFavorite = !gm.hideId
    const hasMeta =
      gm.contextLength !== undefined ||
      gm.supportsTools ||
      gm.supportsVision ||
      gm.supportsReasoning ||
      canFavorite
    const showRawId = modelName !== modelId && !gm.hideId
    return (
      <ModelSelectorItem
        key={`${group.providerId}:${modelId}`}
        ref={isActive ? positionActiveModelItem : undefined}
        // Include both name and id so the command filter matches
        // either the friendly name or the raw id the user types.
        value={`${group.providerId} ${group.providerName} ${modelName} ${modelId}`}
        // Searching a capability ("vision", "推理") narrows
        // the list to the rows that wear its glyph.
        keywords={capabilityKeywords(gm)}
        disabled={gm.disabled}
        onSelect={() => {
          if (gm.disabled) return
          if (!gm.hideId) recordRecent(group.providerId, modelId)
          setOpen(false)
          onSelect({ providerId: group.providerId, modelId })
        }}
        className="mx-1 gap-2.5 rounded-lg px-2.5 py-2"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className={cn(
              "truncate text-xs leading-none",
              isActive && "font-medium text-foreground"
            )}
          >
            {modelName}
          </span>
          {showProviderInSubtitle ? (
            <span className="flex min-w-0 items-center gap-1 truncate text-[10px] leading-tight text-muted-foreground">
              <span className="shrink-0">{group.providerName}</span>
              {showRawId ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="min-w-0 truncate font-mono">{modelId}</span>
                </>
              ) : null}
            </span>
          ) : showRawId ? (
            <span className="truncate font-mono text-[10px] leading-tight text-muted-foreground">
              {modelId}
            </span>
          ) : null}
          {gm.disabled && gm.disabledReason ? (
            <span className="truncate text-[10px] leading-tight text-muted-foreground">
              {gm.disabledReason}
            </span>
          ) : null}
        </span>
        {/* Metadata reads as one right-aligned cluster: the
              context window, capability glyphs, and favorite star in a
              fixed order so the active tick stays the final child. */}
        {hasMeta ? (
          <span className="flex shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground">
            {gm.contextLength !== undefined ? (
              <span
                title={t("contextWindowLabel")}
                className="font-mono tabular-nums"
                data-testid="model-context-window"
              >
                {formatContextWindow(gm.contextLength)}
              </span>
            ) : null}
            {/* A labelled span per glyph rather than an
                `aria-label` on the svg: lucide marks its
                icons `aria-hidden`, which swallowed the
                label, and an svg shows no hover text. */}
            {gm.supportsTools ? <CapabilityGlyph label={t("capTools")} icon={WrenchIcon} /> : null}
            {gm.supportsVision ? <CapabilityGlyph label={t("capVision")} icon={EyeIcon} /> : null}
            {gm.supportsReasoning ? (
              <CapabilityGlyph label={t("capReasoning")} icon={BrainIcon} />
            ) : null}
            {canFavorite ? (
              <button
                type="button"
                aria-label={
                  isFav
                    ? t("unfavoriteModel", { model: modelName })
                    : t("favoriteModel", { model: modelName })
                }
                aria-pressed={isFav}
                onPointerDown={(event) => {
                  event.stopPropagation()
                }}
                onMouseDown={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                }}
                onClick={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  toggleFavorite(group.providerId, modelId)
                }}
                className={cn(
                  "inline-flex size-4 items-center justify-center rounded-sm transition-colors hover:text-amber-500",
                  isFav ? "text-amber-500" : "opacity-40 hover:opacity-100"
                )}
              >
                <StarIcon className={cn("size-3", isFav && "fill-current")} />
              </button>
            ) : null}
          </span>
        ) : null}
        <CheckIcon
          className={cn("size-3.5 shrink-0 text-primary", isActive ? "opacity-100" : "opacity-0")}
        />
      </ModelSelectorItem>
    )
  }

  const activeModelName = useMemo(() => {
    if (triggerLabel) return triggerLabel
    if (autoActive) return t("autoModel")
    // The drawn groups first: a leading group's model, or one an adapter
    // added, is not among the configured options.
    const drawn = groups
      .find((group) => group.providerId === provider)
      ?.models.find((candidate) => candidate.id === model)
    if (drawn) return drawn.name
    return resolveOptionModelName(options, model, provider)
  }, [options, groups, model, provider, autoActive, triggerLabel, t])

  const visibleModelLabel = activeModelName
    ? compactLabel
      ? compactModelLabel(activeModelName)
      : activeModelName
    : placeholder
  const accessibleModelLabel = [
    t("switchModelAria"),
    autoActive && !triggerLabel ? t("autoBadge") : null,
    visibleModelLabel,
  ]
    .filter(Boolean)
    .join(": ")

  return (
    // `TooltipTrigger` sits INSIDE the picker's trigger slot, so the picker's
    // own popover/drawer trigger keeps working while hover reports the
    // tooltip. `TooltipContent` is a sibling of the picker because Radix
    // requires it under the same `Tooltip` root as its trigger.
    <Tooltip>
      <ResponsivePicker
        open={open}
        onOpenChange={handleOpenChange}
        title={t("title")}
        align={align}
        side={side}
        testId="model-select-panel"
        trigger={
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled}
              className={cn(
                // Shrink-to-fit: long model ids must ellipsize inside narrow
                // composer containers instead of overflowing the row.
                composerChipTriggerClass,
                className
              )}
              aria-label={accessibleModelLabel}
              // The hook a host uses to open this picker on the user's behalf
              // (the composer's `openModelPicker`, ADR-0270 amendment A1).
              {...{ [MODEL_SELECT_TRIGGER_ATTRIBUTE]: "" }}
            >
              {triggerIcon ?? <CpuIcon className="size-3.5 shrink-0" />}
              {autoActive && !triggerLabel ? (
                <span
                  className="shrink-0 rounded-sm bg-primary/10 px-1 text-[10px] font-medium text-primary"
                  title={t("autoBadgeHint")}
                >
                  {t("autoBadge")}
                </span>
              ) : null}
              <span
                className={cn("min-w-0 truncate", !model && placeholder && "text-muted-foreground")}
                title={triggerTitle || model || triggerLabel || placeholder}
              >
                {visibleModelLabel}
              </span>
              {compactLabel ? null : <ChevronsUpDownIcon className="size-3 opacity-50" />}
            </Button>
          </TooltipTrigger>
        }
      >
        <ModelSelectorInput placeholder={t("searchPlaceholder")} />
        {showFilterToolbar ? (
          <div
            role="toolbar"
            aria-label={t("filterToolbarAria")}
            className="flex flex-wrap items-center gap-1 border-b px-2.5 py-1.5"
          >
            {discoveryMeta.hasAnyFavorites || filters.favoritesOnly ? (
              <button
                type="button"
                aria-pressed={filters.favoritesOnly}
                onClick={() => toggleFilter("favoritesOnly")}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] transition-colors",
                  filters.favoritesOnly
                    ? "border-primary/40 bg-primary/10 font-medium text-primary"
                    : "border-border/60 bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                )}
              >
                <StarIcon className={cn("size-2.5", filters.favoritesOnly && "fill-current")} />
                {t("filterFavorites")}
              </button>
            ) : null}
            {discoveryMeta.hasAnyUnavailable || filters.readyOnly ? (
              <button
                type="button"
                aria-pressed={filters.readyOnly}
                onClick={() => toggleFilter("readyOnly")}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] transition-colors",
                  filters.readyOnly
                    ? "border-primary/40 bg-primary/10 font-medium text-primary"
                    : "border-border/60 bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                )}
              >
                {t("filterReadyOnly")}
              </button>
            ) : null}
            {discoveryMeta.hasAnyVision || filters.visionOnly ? (
              <button
                type="button"
                aria-pressed={filters.visionOnly}
                onClick={() => toggleFilter("visionOnly")}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] transition-colors",
                  filters.visionOnly
                    ? "border-primary/40 bg-primary/10 font-medium text-primary"
                    : "border-border/60 bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                )}
              >
                <EyeIcon className="size-2.5" />
                {t("capVision")}
              </button>
            ) : null}
            {discoveryMeta.hasAnyTools || filters.toolsOnly ? (
              <button
                type="button"
                aria-pressed={filters.toolsOnly}
                onClick={() => toggleFilter("toolsOnly")}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] transition-colors",
                  filters.toolsOnly
                    ? "border-primary/40 bg-primary/10 font-medium text-primary"
                    : "border-border/60 bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                )}
              >
                <WrenchIcon className="size-2.5" />
                {t("capTools")}
              </button>
            ) : null}
            {discoveryMeta.hasAnyReasoning || filters.reasoningOnly ? (
              <button
                type="button"
                aria-pressed={filters.reasoningOnly}
                onClick={() => toggleFilter("reasoningOnly")}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] transition-colors",
                  filters.reasoningOnly
                    ? "border-primary/40 bg-primary/10 font-medium text-primary"
                    : "border-border/60 bg-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                )}
              >
                <BrainIcon className="size-2.5" />
                {t("capReasoning")}
              </button>
            ) : null}
          </div>
        ) : null}
        <ModelSelectorList>
          {onSelectAuto || onResetToInherited ? (
            <>
              <ModelSelectorGroup heading={t("routingGroup")}>
                {onSelectAuto ? (
                  <ModelSelectorItem
                    ref={autoActive ? positionActiveModelItem : undefined}
                    value={`auto ${t("autoModel")} ${t("autoToggleHint")}`}
                    onSelect={() => {
                      setOpen(false)
                      onSelectAuto()
                    }}
                    className="mx-1 gap-2.5 rounded-lg px-2.5 py-2"
                  >
                    <BrainIcon className="size-4 shrink-0 text-primary" />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className={cn("text-xs leading-none", autoActive && "font-medium")}>
                        {t("autoModel")}
                      </span>
                      <span className="truncate text-[10px] leading-tight text-muted-foreground">
                        {autoEnabled ? t("autoToggleHint") : t("autoEnableHint")}
                      </span>
                    </span>
                    <CheckIcon
                      className={cn(
                        "size-3.5 shrink-0 text-primary",
                        autoActive ? "opacity-100" : "opacity-0"
                      )}
                    />
                  </ModelSelectorItem>
                ) : null}
                {onResetToInherited ? (
                  <ModelSelectorItem
                    value={`inherit reset default ${t("resetToInherited")}`}
                    onSelect={() => {
                      setOpen(false)
                      onResetToInherited()
                    }}
                    className="mx-1 gap-2.5 rounded-lg px-2.5 py-2"
                  >
                    <CpuIcon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="text-xs leading-none">{t("resetToInherited")}</span>
                      {inheritedModelLabel ? (
                        <span className="truncate text-[10px] leading-tight text-muted-foreground">
                          {t("resetToInheritedHint", { target: inheritedModelLabel })}
                        </span>
                      ) : null}
                    </span>
                  </ModelSelectorItem>
                ) : null}
              </ModelSelectorGroup>
              <ModelSelectorSeparator />
            </>
          ) : null}
          {leadingNotice ? (
            <p className="px-3 py-2 text-[11px] leading-snug text-muted-foreground">
              {leadingNotice}
            </p>
          ) : null}
          {groups.length === 0 ? (
            hideProviderGroups ? null : (
              <ModelSelectorEmpty>{t("noProviders")}</ModelSelectorEmpty>
            )
          ) : hasActiveFilters && filteredModelCount === 0 ? (
            <div className="flex flex-col items-center gap-2 px-3 py-6 text-center">
              <p className="text-xs text-muted-foreground">{t("noMatchingModels")}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => setFilters(EMPTY_FILTERS)}
              >
                {t("clearFilters")}
              </Button>
            </div>
          ) : (
            <>
              {favoriteEntries.length > 0 ? (
                <>
                  <ModelSelectorGroup heading={t("favoritesGroup")}>
                    {favoriteEntries.map((entry) =>
                      renderModelItem(entry.group, entry.model, true)
                    )}
                  </ModelSelectorGroup>
                  {recentEntries.length > 0 || remainingGroups.length > 0 ? (
                    <ModelSelectorSeparator />
                  ) : null}
                </>
              ) : null}
              {recentEntries.length > 0 ? (
                <>
                  <ModelSelectorGroup heading={t("recentGroup")}>
                    {recentEntries.map((entry) => renderModelItem(entry.group, entry.model, true))}
                  </ModelSelectorGroup>
                  {remainingGroups.length > 0 ? <ModelSelectorSeparator /> : null}
                </>
              ) : null}
              {remainingGroups.map((group, idx) => {
                const availabilityBadge = renderAvailabilityBadge(group)
                const hasCustomHeading = Boolean(group.headingAction || availabilityBadge)
                return (
                  <div key={group.providerId}>
                    {idx > 0 ? <ModelSelectorSeparator /> : null}
                    {group.section && group.section.id !== remainingGroups[idx - 1]?.section?.id ? (
                      <div className="flex flex-col gap-0.5 px-3 pt-2 pb-1">
                        <span className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                          {group.section.icon}
                          {group.section.label}
                        </span>
                        {group.section.notice ? (
                          <span className="text-[11px] leading-snug text-muted-foreground">
                            {group.section.notice}
                          </span>
                        ) : null}
                      </div>
                    ) : null}
                    {group.models.length > 0 && hasCustomHeading ? (
                      // Drawn outside cmdk's heading slot because that slot is
                      // `aria-hidden`, which would hide actions and availability
                      // badges from assistive tech. Its geometry copies the
                      // slot's instead: the group below drops its top padding.
                      <div
                        className="flex min-h-8 items-center justify-between gap-2 px-3 pt-1 text-xs font-medium text-muted-foreground"
                        data-testid="model-group-heading"
                      >
                        <span className="min-w-0 truncate">{group.providerName}</span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {availabilityBadge}
                          {group.headingAction ? (
                            <span className="-mr-1.5 flex shrink-0 items-center">
                              {group.headingAction}
                            </span>
                          ) : null}
                        </span>
                      </div>
                    ) : null}
                    {group.models.length === 0 ? null : (
                      <ModelSelectorGroup
                        heading={hasCustomHeading ? undefined : group.providerName}
                        aria-label={hasCustomHeading ? group.providerName : undefined}
                        className={hasCustomHeading ? "pt-0" : undefined}
                      >
                        {group.models.map((gm) => renderModelItem(group, gm, false))}
                      </ModelSelectorGroup>
                    )}
                  </div>
                )
              })}
            </>
          )}
        </ModelSelectorList>
      </ResponsivePicker>
      <TooltipContent side="top">{t("switchModelAria")}</TooltipContent>
    </Tooltip>
  )
}
