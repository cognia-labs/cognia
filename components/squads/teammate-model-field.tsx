"use client"

/**
 * The provider/model pair a Squad member (or the Squad default) runs on.
 *
 * One pair, never two halves: picking a catalog row writes both, Auto and a
 * typed routing alias clear the provider (routing picks it), and Reset clears
 * both so the level inherits. The hint under the field says what the turn
 * will actually run on, using the same resolver dispatch uses
 * (`resolveTeammateModelSelection`), and offers the fix when a typed model is
 * not served by the pinned provider but is by another.
 *
 * An external member runs its own CLI's models, so it gets a plain native
 * model id instead: Cognia's provider catalog and routing aliases do not
 * reach it.
 */

import { useMemo, type KeyboardEvent } from "react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ModelSelect } from "@/components/shared/model-select"
import { isRoutedChoice } from "@cognia/provider-routing/alias-resolver"
import { getProviderDisplayName } from "@/lib/ai/icons"
import { resolveModelForBuiltInProvider } from "@/lib/ai/model-options"
import type {
  TeammateModelCatalog,
  TeammateModelSelection,
} from "@/lib/squads/teammate/teammate-model-selection"
import { useSquadAppSettings } from "./use-squad-app-settings"

export interface TeammateModelPair {
  provider?: string
  model?: string
}

export interface TeammateModelFieldProps extends TeammateModelPair {
  onChange: (next: TeammateModelPair) => void
  /** What runs when this level names nothing, already labelled by the caller. */
  inheritedLabel: string
  /** The pair dispatch will resolve, for the hint. */
  effective: TeammateModelSelection
  catalog: TeammateModelCatalog
  /** An external member: the agent's own model id, no Cognia provider. */
  external?: { agentLabel: string }
  label?: string
  disabled?: boolean
  testIdPrefix?: string
}

/** A provider's display name, falling back to a custom provider's own name. */
export function useProviderLabel(): (providerId: string) => string {
  const customProviders = useSquadAppSettings()?.customProviders
  return useMemo(() => {
    const custom = new Map(
      (customProviders ?? []).map((p) => [p.id, p.name || p.customName || p.id])
    )
    return (providerId: string) => custom.get(providerId) ?? getProviderDisplayName(providerId)
  }, [customProviders])
}

/** Format a provider/model pair consistently across Squad editors. */
export function formatModelPair(
  pair: TeammateModelPair,
  providerLabel: (providerId: string) => string,
  unsetLabel: string
): string {
  const provider = pair.provider?.trim() || undefined
  const model = pair.model?.trim() || undefined
  if (provider && model) return `${providerLabel(provider)} · ${model}`
  return model ?? (provider ? providerLabel(provider) : unsetLabel)
}

function commitOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key === "Enter") {
    event.preventDefault()
    event.currentTarget.blur()
  }
}

export function TeammateModelField({
  provider,
  model,
  onChange,
  inheritedLabel,
  effective,
  catalog,
  external,
  label,
  disabled,
  testIdPrefix = "teammate-model",
}: TeammateModelFieldProps) {
  const t = useTranslations("agentTeamsWorkspace.teammateConfig.modelField")
  const tPicker = useTranslations("chat.composer.modelPicker")
  const settings = useSquadAppSettings()
  const providerLabel = useProviderLabel()
  const typed = model?.trim() || undefined
  const autoOn = settings?.autoRouting?.enabled === true

  if (external) {
    return (
      <div className="space-y-1" data-testid={`${testIdPrefix}-field`}>
        <Label className="text-xs" htmlFor={`${testIdPrefix}-native`}>
          {t("nativeLabel")}
        </Label>
        <Input
          key={model ?? ""}
          id={`${testIdPrefix}-native`}
          defaultValue={model ?? ""}
          disabled={disabled}
          onBlur={(e) => {
            const next = e.target.value.trim()
            if (next !== (model ?? "")) onChange({ ...(provider ? { provider } : {}), model: next })
          }}
          onKeyDown={commitOnEnter}
          placeholder={t("nativePlaceholder")}
          className="h-8 font-mono text-xs"
          data-testid={`${testIdPrefix}-native`}
        />
        <p className="text-[10px] text-muted-foreground" data-testid={`${testIdPrefix}-hint`}>
          {t("hint.external", { agent: external.agentLabel })}
        </p>
      </div>
    )
  }

  const alias = isRoutedChoice({ model: typed, providerId: provider }, settings ?? {})
  const serving = typed && !alias ? catalog.providersServing(typed) : []
  // A typed id the pinned provider does not list, while another provider does.
  const mismatch = Boolean(provider && typed && serving.length > 0 && !serving.includes(provider))
  // A provider alone runs that provider's own default model.
  const providerDefault =
    provider && !typed
      ? resolveModelForBuiltInProvider(
          provider,
          undefined,
          settings?.providerSettings,
          settings?.customProviders
        )
      : undefined

  const hint = (() => {
    if (!provider && !typed)
      return { tone: "muted", text: t("hint.inherit", { label: inheritedLabel }) }
    if (alias && typed === "auto" && !autoOn) return { tone: "muted", text: tPicker("autoIsOff") }
    if (alias) return { tone: "muted", text: t("hint.alias", { model: typed! }) }
    if (mismatch)
      return {
        tone: "warn",
        text: t("hint.mismatch", {
          model: typed!,
          provider: providerLabel(provider!),
          serving: serving.map(providerLabel).join(", "),
        }),
      }
    if (effective.unresolvedProvider)
      return { tone: "warn", text: t("hint.unresolved", { model: typed! }) }
    if (provider && !typed)
      return {
        tone: "muted",
        text: providerDefault
          ? t("hint.providerDefault", { provider: providerLabel(provider), model: providerDefault })
          : t("hint.providerDefaultUnknown", { provider: providerLabel(provider) }),
      }
    if (!provider && effective.provider)
      return {
        tone: "muted",
        text: t("hint.resolvedProvider", { provider: providerLabel(effective.provider) }),
      }
    return undefined
  })()

  return (
    <div className="space-y-1" data-testid={`${testIdPrefix}-field`}>
      <Label className="text-xs">{label ?? t("label")}</Label>
      <ModelSelect
        model={typed ?? providerDefault ?? ""}
        provider={provider ?? ""}
        onSelect={({ providerId, modelId }) => onChange({ provider: providerId, model: modelId })}
        onSelectAuto={autoOn ? () => onChange({ model: "auto" }) : undefined}
        autoEnabled={autoOn}
        {...(provider || typed ? { onResetToInherited: () => onChange({}) } : {})}
        inheritedModelLabel={inheritedLabel}
        placeholder={t("inheritPlaceholder", { label: inheritedLabel })}
        disabled={disabled}
        className="h-8 w-full min-w-0"
        side="bottom"
        align="start"
      />
      <Input
        // Committed on blur or Enter, so a host that saves each change (the
        // Squad settings) writes the finished id, not every keystroke. A pick
        // in the picker remounts it with the new value.
        key={model ?? ""}
        defaultValue={model ?? ""}
        disabled={disabled}
        onBlur={(e) => {
          const next = e.target.value.trim()
          if (next === (model ?? "")) return
          // A routing alias picks its own provider; anything else keeps the pin.
          const nextAlias = isRoutedChoice({ model: next, providerId: provider }, settings ?? {})
          onChange({ ...(provider && !nextAlias ? { provider } : {}), model: next })
        }}
        onKeyDown={commitOnEnter}
        placeholder={t("manualPlaceholder")}
        aria-label={t("manualLabel")}
        className="h-8 font-mono text-xs"
        data-testid={`${testIdPrefix}-manual`}
      />
      {hint ? (
        <div className="flex flex-wrap items-center gap-2">
          <p
            className={
              hint.tone === "warn"
                ? "text-[10px] text-warning-ink"
                : "text-[10px] text-muted-foreground"
            }
            data-testid={`${testIdPrefix}-hint`}
          >
            {hint.text}
          </p>
          {mismatch && serving.length === 1 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 px-2 text-[10px]"
              disabled={disabled}
              onClick={() => onChange({ provider: serving[0], model: typed })}
              data-testid={`${testIdPrefix}-use-serving`}
            >
              {t("useServing", { provider: providerLabel(serving[0]) })}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
