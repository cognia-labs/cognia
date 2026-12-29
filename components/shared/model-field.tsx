"use client"

import { useTranslations } from "next-intl"

import {
  ModelSelect,
  type ModelSelectChoice,
  type ModelSelectProps,
} from "@/components/shared/model-select"
import type { ModelProviderGroup } from "@/components/shared/model-select-rows"
import { useModelLabel } from "@/hooks/ai/use-model-label"
import { useSavedChoice } from "@/hooks/ai/use-saved-choice"
import { cn } from "@/lib/utils"

export interface ModelFieldProps extends Pick<
  ModelSelectProps,
  | "adaptProviderGroup"
  | "align"
  | "className"
  | "defaultOpen"
  | "disabled"
  | "hideProviderGroups"
  | "id"
  | "leadingGroups"
  | "leadingNotice"
  | "testId"
> {
  /** What the model is for: the picker's name. */
  label: string
  provider: string | undefined
  model: string | undefined
  /** What runs while the field is empty: "Same as the chat". */
  emptyLabel: string
  /** Takes the pair, or null when the field is emptied. */
  onChange: (choice: ModelSelectChoice | null) => void
  /** The field must name a model, so it offers no way back to empty. */
  required?: boolean
  /**
   * Also offer the user's model aliases, and Auto while it is on. They name no
   * provider, so `onChange` reports them with an empty `providerId`.
   */
  offersRouting?: boolean
}

/**
 * The model picker as a settings field. It always stores a provider and a
 * model together: an id alone would run on whichever provider is the default
 * at the time.
 */
export function ModelField({
  label,
  provider,
  model,
  emptyLabel,
  onChange,
  required = false,
  offersRouting = false,
  className,
  align = "start",
  hideProviderGroups,
  adaptProviderGroup,
  ...rest
}: ModelFieldProps) {
  const t = useTranslations("chat.composer.modelPicker")
  const modelLabel = useModelLabel()
  const { autoOn, routed, problem } = useSavedChoice({ provider, model, offersRouting })
  // Auto and an alias pick the provider, whatever was saved beside them.
  const pinned = routed ? undefined : provider
  const ownList = hideProviderGroups || adaptProviderGroup
  const note =
    problem && !("provider" in problem && ownList)
      ? "provider" in problem
        ? t(problem.key, { provider: problem.provider })
        : t(problem.key)
      : undefined
  return (
    <div className="min-w-0 space-y-1">
      <ModelSelect
        {...rest}
        label={label}
        provider={pinned ?? ""}
        model={model ?? ""}
        // A field that must name a model does not fall back on the provider's default.
        placeholder={(!required && !model && modelLabel({ providerId: provider })) || emptyLabel}
        triggerTitle={note}
        resetLabel={emptyLabel}
        onSelect={onChange}
        namesProvider
        onSelectAuto={autoOn ? () => onChange({ providerId: "", modelId: "auto" }) : undefined}
        offersAliases={offersRouting}
        autoEnabled={autoOn}
        onResetToInherited={!required && (provider || model) ? () => onChange(null) : undefined}
        hideProviderGroups={hideProviderGroups}
        adaptProviderGroup={adaptProviderGroup}
        align={align}
        side="bottom"
        className={cn(
          "h-9 w-full justify-start gap-2 rounded-md bg-[var(--control-bg,var(--control-fill))] px-3 text-sm text-foreground hover:bg-(--control-fill-hover) [&>svg:last-child]:ml-auto",
          className
        )}
      />
      {note ? (
        <p
          className={cn(
            "text-xs",
            problem?.key === "autoIsOff" ? "text-muted-foreground" : "text-destructive"
          )}
          data-testid="model-field-note"
        >
          {note}
        </p>
      ) : null}
    </div>
  )
}

/** For a use that brings its own API key: a provider without one can be picked. */
export const withoutSetupLock = (group: ModelProviderGroup): ModelProviderGroup => ({
  ...group,
  availability: undefined,
})
