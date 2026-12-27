"use client"

// Controlled provider/model selector.
//
// This is the trigger and frame of the composer's model picker, with the
// persistence removed: it takes the active `provider`/`model` and reports a
// choice, and knows nothing about chat sessions, Dexie, or the live-switch IPC.
// `components/chat/composer/model-picker.tsx` is the session-bound binding (it
// persists to the `ChatSession` row and drives `setSessionModel`); every other
// surface that offers a model binds it to its own setting. One control, so they
// cannot drift on grouping, readiness, search or keyboard behaviour.
//
// The open list is `model-select-panel.tsx`; what it lists is
// `model-select-rows.ts`. The `chat.composer.modelPicker` namespace stays: the
// strings describe a model picker, not a chat.

import { useMemo, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { ChevronsUpDownIcon, CpuIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { PopoverContent } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { ResponsivePicker } from "@/components/shared/responsive-picker"
import { useModelLabel } from "@/hooks/ai/use-model-label"
import { useProviderCatalogRevision } from "@/hooks/ai/use-provider-availability"
import { compactModelLabel, resolveModelDisplayName } from "@/lib/ai/model-options"
import { cn } from "@/lib/utils"
import { useProviderModelSources } from "@/hooks/ai/use-model-settings"
import { useModelPickerPreferencesStore } from "@/stores/shared/model-picker-preferences-store"
import { ModelSelectPanel } from "./model-select-panel"
import type { ModelProviderGroup } from "./model-select-rows"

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
  /**
   * Takes the choice. A surface that saves it returns a promise of whether the
   * save was accepted, so a refused model does not enter Recents.
   */
  onSelect: (choice: ModelSelectChoice) => void | Promise<boolean>
  /**
   * Handler for the Auto routing row. Omit to hide the row entirely — a surface
   * with no router (the A2UI generation turn resolves one concrete model) must
   * not offer a choice it cannot honour.
   */
  onSelectAuto?: () => void
  /**
   * Also offer the user's model aliases. One belongs to no provider, so a pick
   * is reported with an empty `providerId`, and an active one is passed the same
   * way.
   */
  offersAliases?: boolean
  /**
   * Clear this session's explicit override and return to the inherited
   * character/app default. Omit when no override is active or on surfaces
   * without session-level inheritance.
   */
  onResetToInherited?: () => void
  /** Human-readable label of the inherited default shown beside reset. */
  inheritedModelLabel?: string
  /** The reset row's own text, for a field that says what an empty value means. */
  resetLabel?: string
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
  /**
   * Name the provider on the trigger too, for a field where it decides the
   * account and the bill. A chip has no room for it.
   */
  namesProvider?: boolean
  /** Replaces the trigger's chip icon, for a choice that is not a provider model. */
  triggerIcon?: ReactNode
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
  leadingNotice?: ReactNode
  /**
   * Opens provider settings: for a provider whose group needs a key or an
   * address, or with no id when no provider is set up or a search finds nothing.
   */
  onConfigureProvider?: (providerId?: string) => void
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
  /** Open as soon as it appears, for a field the user just asked for. */
  defaultOpen?: boolean
  /** Whether auto-routing is enabled app-wide; drives the Auto row's hint copy. */
  autoEnabled?: boolean
  /**
   * Trigger text when `model` names nothing, e.g. a settings field whose value
   * falls back to an app default that is itself unset. Without it the chip
   * would render an icon and an empty label.
   */
  placeholder?: string
  disabled?: boolean
  /**
   * What the model is for, when it is not the conversation's: names the picker.
   * For a field whose label is on screen, so it gets no tooltip repeating it.
   */
  label?: string
  /** Applied to the trigger button, as `className` is. */
  id?: string
  testId?: string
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

export function ModelSelect({
  model,
  provider,
  onSelect,
  onSelectAuto,
  offersAliases = false,
  onResetToInherited,
  inheritedModelLabel,
  resetLabel,
  leadingGroups,
  hideProviderGroups = false,
  adaptProviderGroup,
  triggerLabel,
  namesProvider = false,
  triggerIcon,
  triggerTitle,
  leadingNotice,
  onConfigureProvider,
  onOpen,
  defaultOpen = false,
  autoEnabled = false,
  placeholder,
  disabled,
  label,
  id,
  testId,
  className,
  compactLabel = false,
  align = "center",
  side = "top",
}: ModelSelectProps) {
  const t = useTranslations("chat.composer.modelPicker")
  const [open, setOpen] = useState(defaultOpen)
  const recordRecent = useModelPickerPreferencesStore((s) => s.recordRecent)
  const modelLabel = useModelLabel()
  const { providerSettings, customProviders } = useProviderModelSources()
  const revision = useProviderCatalogRevision()
  const catalogName = useMemo(
    () => resolveModelDisplayName(provider, model, providerSettings, customProviders),
    // The catalog is read inside, outside React's view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [provider, model, providerSettings, customProviders, revision]
  )

  const autoActive = model === "auto"
  const activeModelName = (() => {
    if (triggerLabel) return triggerLabel
    if (autoActive) return t("autoModel")
    if (!model) return ""
    // A leading group's model, or one an adapter adds, is not in the catalog.
    const own =
      leadingGroups?.find((group) => group.providerId === provider) ??
      adaptProviderGroup?.({ providerId: provider, providerName: provider, models: [] })
    const ownName = own?.models.find((candidate) => candidate.id === model)?.name
    return namesProvider
      ? modelLabel({ providerId: provider, model, name: ownName })
      : (ownName ?? catalogName)
  })()

  const visibleModelLabel = activeModelName
    ? compactLabel
      ? compactModelLabel(activeModelName)
      : activeModelName
    : placeholder
  const purpose = label ?? t("switchModelAria")
  const accessibleModelLabel = [
    purpose,
    autoActive && !triggerLabel ? t("autoBadge") : null,
    visibleModelLabel,
  ]
    .filter(Boolean)
    .join(": ")

  const handleOpenChange = (next: boolean) => {
    if (next) onOpen?.()
    setOpen(next)
  }
  /** Every row and action closes the picker the same way, then acts. */
  const closing =
    <Args extends unknown[]>(action: (...args: Args) => void) =>
    (...args: Args) => {
      setOpen(false)
      action(...args)
    }
  const pickModel = (group: ModelProviderGroup, modelId: string, rememberable: boolean) => {
    const saved = onSelect({ providerId: group.providerId, modelId })
    if (!rememberable) return
    const remember = () => recordRecent(group.providerId, modelId)
    if (saved) void saved.then((accepted) => accepted && remember())
    else remember()
  }

  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      id={id}
      data-testid={testId}
      disabled={disabled}
      className={cn(
        // Shrink-to-fit: long model ids must ellipsize inside narrow
        // composer containers instead of overflowing the row.
        composerChipTriggerClass,
        className
      )}
      aria-label={accessibleModelLabel}
      aria-description={triggerTitle}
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
  )
  const picker = (
    <ResponsivePicker
      open={open}
      onOpenChange={handleOpenChange}
      title={label ?? t("title")}
      align={align}
      side={side}
      testId="model-select-panel"
      variant="panel"
      commandClassName="overflow-hidden p-0"
      trigger={label ? trigger : <TooltipTrigger asChild>{trigger}</TooltipTrigger>}
    >
      <ModelSelectPanel
        model={model}
        provider={provider}
        offersAliases={offersAliases}
        leadingGroups={leadingGroups}
        hideProviderGroups={hideProviderGroups}
        adaptProviderGroup={adaptProviderGroup}
        leadingNotice={leadingNotice}
        inheritedModelLabel={inheritedModelLabel}
        resetLabel={resetLabel}
        autoEnabled={autoEnabled}
        onPickModel={closing((group, picked) =>
          // Recents list configured providers only, so remembering a leading
          // group's pick would push out one that can be shown.
          pickModel(group, picked.id, !picked.hideId && !leadingGroups?.includes(group))
        )}
        onPickAuto={onSelectAuto && closing(onSelectAuto)}
        onPickInherited={onResetToInherited && closing(onResetToInherited)}
        onConfigureProvider={onConfigureProvider && closing(onConfigureProvider)}
      />
    </ResponsivePicker>
  )

  // A labelled field already says on screen what its model is for.
  if (label) return picker
  return (
    // `TooltipTrigger` sits INSIDE the picker's trigger slot, so the picker's
    // own popover/drawer trigger keeps working while hover reports the
    // tooltip. `TooltipContent` is a sibling of the picker because Radix
    // requires it under the same `Tooltip` root as its trigger.
    <Tooltip>
      {picker}
      <TooltipContent side="top">{purpose}</TooltipContent>
    </Tooltip>
  )
}
