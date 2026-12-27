"use client"

// Opt-in automatic tier routing. When enabled, the send path scores each
// non-alias prompt's difficulty (0–1, lexical heuristic) and rewrites the
// model to a tier alias (fast/balanced/powerful), which the existing routing
// engine then resolves. Persisted on AppSettings.autoRouting. Default OFF — a
// strict no-op until enabled AND matching aliases exist in the mapping list
// above. See `@cognia/provider-routing/difficulty-router`.
//
// The judge/provider-policy/category-alias groups below reach the routing
// engine through `routingPolicy()` (ADR-0043 Phase 12).

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"

import { useSettingsStore } from "@/stores/settings"
import { cn } from "@/lib/utils"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { ModelField } from "@/components/shared/model-field"
import { ClampedNumberInput } from "@/components/settings/common/clamped-number-input"
import {
  nonNegativeOrUndefined,
  OptionalNumberInput,
} from "@/components/settings/common/optional-number-input"
import {
  listEnabledProviderIds,
  providerDisplayName,
} from "@cognia/provider-routing/provider-model-catalog"
import { TASK_CATEGORIES, type TaskCategory } from "@cognia/provider-types/auto-router"
import type { ModelTier } from "@cognia/provider-types/auto-router"
import type { ProviderName } from "@cognia/provider-types/provider"
import {
  DEFAULT_AUTO_ROUTING,
  type AutoRoutingSettings,
} from "@cognia/plugin-contract/types/routing/tool-route"

// Radix Select items cannot carry an empty-string value, so the two
// "unset" choices use sentinel values that never collide with an alias
// or provider id.
const FOLLOW_LADDER_VALUE = "__follow_ladder__"
const NONE_VALUE = "__none__"

function ProviderChip({
  label,
  pressed,
  disabled,
  onToggle,
  testId,
}: {
  label: string
  pressed: boolean
  disabled?: boolean
  onToggle: () => void
  testId: string
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onToggle}
      data-testid={testId}
      className={cn(
        "h-auto rounded-pill px-2 py-0.5 text-[10px] font-normal",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        pressed
          ? "border-transparent bg-primary text-primary-foreground"
          : "text-muted-foreground hover:bg-accent/50"
      )}
    >
      {label}
    </Button>
  )
}

const THRESHOLDS = [
  { key: "balanced", label: "thresholdBalanced" },
  { key: "powerful", label: "thresholdPowerful" },
] as const

/**
 * The two cut points between the tiers. They are one setting: a pair out of
 * order leaves a tier no request can reach, so it is never saved.
 */
function ThresholdFields({
  thresholds,
  disabled,
  onSave,
}: {
  thresholds: AutoRoutingSettings["thresholds"]
  disabled: boolean
  onSave: (thresholds: AutoRoutingSettings["thresholds"]) => void
}) {
  const t = useTranslations("providers.routingView.auto")
  const [draft, setDraft] = useState<Record<"balanced" | "powerful", string> | null>(null)
  const shown = draft ?? {
    balanced: String(thresholds.balanced),
    powerful: String(thresholds.powerful),
  }
  const parse = (values: typeof shown) => {
    const [balanced, powerful] = THRESHOLDS.map(({ key }) =>
      values[key].trim() === "" ? NaN : Number(values[key])
    )
    return balanced >= 0 && balanced < powerful && powerful <= 1 ? { balanced, powerful } : null
  }
  const invalid = parse(shown) === null

  return (
    <div className="space-y-1.5">
      <div className="grid grid-cols-2 gap-2">
        {THRESHOLDS.map(({ key, label }) => (
          <div key={key} className="space-y-1.5">
            <Label className="text-xs" htmlFor={`auto-threshold-${key}`}>
              {t(label)}
            </Label>
            <Input
              id={`auto-threshold-${key}`}
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={shown[key]}
              onChange={(e) => {
                const next = { ...shown, [key]: e.target.value }
                setDraft(next)
                const valid = parse(next)
                if (valid) onSave(valid)
              }}
              onBlur={() => {
                if (!invalid) setDraft(null)
              }}
              aria-invalid={invalid}
              aria-describedby={invalid ? "auto-threshold-error" : undefined}
              className="h-8 text-xs"
              disabled={disabled}
            />
          </div>
        ))}
      </div>
      {invalid ? (
        <p id="auto-threshold-error" role="alert" className="text-[11px] text-destructive">
          {t("thresholdsInvalid")}
        </p>
      ) : null}
    </div>
  )
}

function withDefaults(stored: AutoRoutingSettings | undefined): AutoRoutingSettings {
  return {
    ...DEFAULT_AUTO_ROUTING,
    ...stored,
    dataPolicy: { ...DEFAULT_AUTO_ROUTING.dataPolicy, ...stored?.dataPolicy },
    thresholds: { ...DEFAULT_AUTO_ROUTING.thresholds, ...stored?.thresholds },
    judge: {
      enabled: stored?.judge?.enabled ?? DEFAULT_AUTO_ROUTING.judge?.enabled ?? false,
      uncertaintyBand:
        stored?.judge?.uncertaintyBand ?? DEFAULT_AUTO_ROUTING.judge?.uncertaintyBand,
      timeoutMs: stored?.judge?.timeoutMs ?? DEFAULT_AUTO_ROUTING.judge?.timeoutMs,
    },
  }
}

export function AutoRoutingSection() {
  const t = useTranslations("providers.routingView.auto")
  const tRoot = useTranslations("providers.routingView")
  const stored = useSettingsStore((s) => s.settings?.autoRouting)
  const providerSettings = useSettingsStore((s) => s.settings?.providerSettings)
  const customProviders = useSettingsStore((s) => s.settings?.customProviders)
  const modelMappings = useSettingsStore((s) => s.settings?.modelMappings)
  const settings = withDefaults(stored)
  const save = useSettingsStore((s) => s.save)

  const patch = (
    edit:
      | Partial<AutoRoutingSettings>
      | ((current: AutoRoutingSettings) => Partial<AutoRoutingSettings>)
  ) =>
    void save(({ autoRouting }) => {
      const current = withDefaults(autoRouting)
      return {
        autoRouting: { ...current, ...(typeof edit === "function" ? edit(current) : edit) },
      }
    })

  // Same provider universe the alias editor and constraints editor use —
  // a provider the router cannot see must not be selectable here either.
  const providerIds = useMemo(
    () => listEnabledProviderIds({ providerSettings, customProviders }),
    [providerSettings, customProviders]
  )
  const nameOf = (id: string) => providerDisplayName(id, { providerSettings, customProviders })
  const enabledAliasNames = useMemo(
    () => (modelMappings ?? []).filter((m) => m.enabled !== false).map((m) => m.alias),
    [modelMappings]
  )

  const judgeActive = settings.enabled && settings.judge?.enabled === true

  const patchJudge = (partial: Partial<NonNullable<AutoRoutingSettings["judge"]>>) =>
    patch(({ judge }) => ({ judge: { enabled: false, ...judge, ...partial } }))

  // Preferred/excluded are mutually exclusive: adding a provider to one list
  // removes it from the other in the same patch.
  const toggleProvider = (key: "preferredProviders" | "excludedProviders", id: string) => {
    const other = key === "preferredProviders" ? "excludedProviders" : "preferredProviders"
    const adding = !settings[key].includes(id as ProviderName)
    patch((current) => {
      const rest = current[key].filter((p) => p !== id)
      return adding
        ? {
            [key]: [...rest, id as ProviderName],
            [other]: current[other].filter((p) => p !== id),
          }
        : { [key]: rest }
    })
  }

  const setCategoryAlias = (category: TaskCategory, raw: string) =>
    patch((current) => {
      const next = { ...current.categoryAliases }
      if (raw === FOLLOW_LADDER_VALUE) {
        delete next[category]
      } else {
        next[category] = raw
      }
      return { categoryAliases: next }
    })

  const setFallbackTier = (raw: string) => {
    // `undefined` is a first-class value here: the default is no tier retry,
    // so "none" and an absent key converge after the settings merge.
    patch({ fallbackTier: raw === NONE_VALUE ? undefined : (raw as ModelTier) })
  }

  return (
    <div className="space-y-4" data-testid="auto-routing-section">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor="auto-routing-enabled" className="text-xs">
          {t("enabled")}
        </Label>
        <Switch
          id="auto-routing-enabled"
          checked={settings.enabled}
          onCheckedChange={(checked) => patch({ enabled: checked === true })}
        />
      </div>

      <div className="flex items-center justify-between gap-2">
        <div className="space-y-0.5">
          <Label htmlFor="auto-routing-default" className="text-xs">
            {t("defaultSelection")}
          </Label>
          <p className="text-[11px] text-muted-foreground">{t("defaultSelectionHint")}</p>
        </div>
        <Switch
          id="auto-routing-default"
          checked={settings.defaultSelection === "auto"}
          onCheckedChange={(checked) =>
            patch({ defaultSelection: checked === true ? "auto" : "manual" })
          }
          disabled={!settings.enabled}
        />
      </div>

      <div className="flex items-center justify-between gap-2">
        <div className="space-y-0.5">
          <Label htmlFor="auto-routing-local-only" className="text-xs">
            {t("localOnly")}
          </Label>
          <p className="text-[11px] text-muted-foreground">{t("localOnlyHint")}</p>
        </div>
        <Switch
          id="auto-routing-local-only"
          checked={settings.dataPolicy.locality === "local-only"}
          onCheckedChange={(checked) =>
            patch(({ dataPolicy }) => ({
              dataPolicy: { ...dataPolicy, locality: checked === true ? "local-only" : "any" },
            }))
          }
        />
      </div>

      <ThresholdFields
        thresholds={settings.thresholds}
        disabled={!settings.enabled}
        onSave={(thresholds) => patch({ thresholds })}
      />

      <p className="text-[11px] text-muted-foreground">
        {t("hint", { tiers: settings.candidateAliases.join(" → ") })}
      </p>

      {/* Second-opinion difficulty judge (ADR-0043) */}
      <div className="space-y-3 border-t pt-3">
        <div className="flex items-center justify-between gap-2">
          <div className="space-y-0.5">
            <Label htmlFor="auto-judge-enabled" className="text-xs">
              {t("judgeEnabled")}
            </Label>
            <p className="text-[11px] text-muted-foreground">{t("judgeHint")}</p>
          </div>
          <Switch
            id="auto-judge-enabled"
            checked={settings.judge?.enabled === true}
            onCheckedChange={(checked) => patchJudge({ enabled: checked === true })}
            disabled={!settings.enabled}
          />
        </div>

        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="auto-judge-band">
              {t("judgeUncertaintyBand")}
            </Label>
            <ClampedNumberInput
              id="auto-judge-band"
              min={0}
              max={0.5}
              step={0.01}
              value={settings.judge?.uncertaintyBand ?? 0.08}
              commitWhileTyping={false}
              onCommit={(uncertaintyBand) => patchJudge({ uncertaintyBand })}
              className="h-8 text-xs"
              disabled={!judgeActive}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs" htmlFor="auto-judge-timeout">
              {t("judgeTimeoutMs")}
            </Label>
            <ClampedNumberInput
              id="auto-judge-timeout"
              integer
              min={100}
              max={5000}
              step={50}
              value={settings.judge?.timeoutMs ?? 400}
              commitWhileTyping={false}
              onCommit={(timeoutMs) => patchJudge({ timeoutMs })}
              className="h-8 text-xs"
              disabled={!judgeActive}
            />
          </div>
        </div>

        <fieldset className="space-y-1.5" disabled={!judgeActive}>
          <legend className="text-xs font-medium">{t("routerModel")}</legend>
          <ModelField
            label={t("routerModel")}
            provider={settings.routerModel?.provider}
            model={settings.routerModel?.model}
            emptyLabel={t("routerModelClear")}
            className="h-8 text-xs"
            onChange={(choice) =>
              patch({
                routerModel: choice
                  ? {
                      provider: choice.providerId as ProviderName,
                      model: choice.modelId,
                      priority: 0,
                    }
                  : undefined,
              })
            }
          />
          <p className="text-[11px] text-muted-foreground">{t("routerModelHint")}</p>
        </fieldset>
      </div>

      {/* Judge/routing-decision cache */}
      <div className="space-y-3 border-t pt-3">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor="auto-cache-enabled" className="text-xs">
            {t("cacheEnabled")}
          </Label>
          <Switch
            id="auto-cache-enabled"
            checked={settings.enableCache}
            onCheckedChange={(checked) => patch({ enableCache: checked === true })}
            disabled={!settings.enabled}
          />
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs" htmlFor="auto-cache-ttl">
            {t("cacheTtl")}
          </Label>
          <ClampedNumberInput
            id="auto-cache-ttl"
            integer
            min={10}
            max={86400}
            step={1}
            value={settings.cacheTTL}
            commitWhileTyping={false}
            onCommit={(cacheTTL) => patch({ cacheTTL })}
            className="h-8 text-xs"
            disabled={!settings.enabled || !settings.enableCache}
          />
        </div>
      </div>

      {/* Provider policy: preferred order, exclusions, soft per-request cap */}
      <div className="space-y-3 border-t pt-3">
        <p className="text-xs font-medium">{t("providerPolicyTitle")}</p>
        <div className="space-y-1.5">
          <Label className="text-xs">{t("preferredProviders")}</Label>
          <div className="flex flex-wrap gap-1">
            {providerIds.map((id) => (
              <ProviderChip
                key={id}
                label={nameOf(id)}
                pressed={settings.preferredProviders.includes(id as ProviderName)}
                disabled={!settings.enabled}
                onToggle={() => toggleProvider("preferredProviders", id)}
                testId={`auto-preferred-${id}`}
              />
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">{t("preferredProvidersHint")}</p>
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs">{t("excludedProviders")}</Label>
          <div className="flex flex-wrap gap-1">
            {providerIds.map((id) => (
              <ProviderChip
                key={id}
                label={nameOf(id)}
                pressed={settings.excludedProviders.includes(id as ProviderName)}
                onToggle={() => toggleProvider("excludedProviders", id)}
                testId={`auto-excluded-${id}`}
              />
            ))}
          </div>
        </div>
        <div className="space-y-1.5">
          <Label className="text-xs" htmlFor="auto-max-cost">
            {t("maxCostPerRequest")}
          </Label>
          <OptionalNumberInput
            id="auto-max-cost"
            min={0}
            step={1}
            value={settings.maxCostPerRequest}
            parse={nonNegativeOrUndefined}
            onCommit={(maxCostPerRequest) => patch({ maxCostPerRequest })}
            className="h-8 w-32 text-xs"
            disabled={!settings.enabled}
          />
          <p className="text-[11px] text-muted-foreground">{t("maxCostPerRequestHint")}</p>
        </div>
      </div>

      {/* Task-category → alias overrides */}
      <div className="space-y-2 border-t pt-3">
        <p className="text-xs font-medium">{t("categoryAliasesTitle")}</p>
        {TASK_CATEGORIES.map((category) => (
          <div key={category} className="flex items-center justify-between gap-2">
            <Label className="text-xs">{tRoot(`taskCategory.${category}`)}</Label>
            <Select
              value={settings.categoryAliases?.[category] ?? FOLLOW_LADDER_VALUE}
              onValueChange={(v) => setCategoryAlias(category, v)}
              disabled={!settings.enabled}
            >
              <SelectTrigger
                className="h-8 w-44 text-xs"
                aria-label={tRoot(`taskCategory.${category}`)}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={FOLLOW_LADDER_VALUE}>{t("categoryFollowLadder")}</SelectItem>
                {enabledAliasNames.map((alias) => (
                  <SelectItem key={alias} value={alias}>
                    {alias}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
        <p className="text-[11px] text-muted-foreground">{t("categoryAliasesHint")}</p>
      </div>

      {/* Fallback used only when Auto finds no viable candidate */}
      <div className="space-y-2 border-t pt-3">
        <p className="text-xs font-medium">{t("fallbackTitle")}</p>
        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1.5">
            <Label className="text-xs">{t("fallbackTier")}</Label>
            <Select
              value={settings.fallbackTier ?? NONE_VALUE}
              onValueChange={setFallbackTier}
              disabled={!settings.enabled}
            >
              <SelectTrigger className="h-8 text-xs" aria-label={t("fallbackTier")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE_VALUE}>{t("fallbackNone")}</SelectItem>
                {settings.candidateAliases.map((alias) => (
                  <SelectItem key={alias} value={alias}>
                    {alias}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs">{t("fallbackProvider")}</Label>
            <Select
              value={settings.fallbackProvider ?? NONE_VALUE}
              onValueChange={(v) =>
                patch({ fallbackProvider: v === NONE_VALUE ? undefined : (v as ProviderName) })
              }
              disabled={!settings.enabled}
            >
              <SelectTrigger className="h-8 text-xs" aria-label={t("fallbackProvider")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NONE_VALUE}>{t("fallbackNone")}</SelectItem>
                {providerIds.map((id) => (
                  <SelectItem key={id} value={id}>
                    {nameOf(id)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <p className="text-[11px] text-muted-foreground">{t("fallbackHint")}</p>
      </div>

      <div className="flex items-center justify-between gap-2 border-t pt-3">
        <Label htmlFor="auto-show-indicator" className="text-xs">
          {t("showIndicator")}
        </Label>
        <Switch
          id="auto-show-indicator"
          checked={settings.showRoutingIndicator}
          onCheckedChange={(checked) => patch({ showRoutingIndicator: checked === true })}
        />
      </div>
    </div>
  )
}
