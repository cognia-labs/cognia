"use client"

import { useMemo } from "react"

import { ModelField } from "@/components/shared/model-field"
import type { ModelProviderGroup } from "@/components/shared/model-select-rows"

import type { PickableModel } from "./managed-models"

/**
 * The model picker narrowed to one provider's own models. A model that only the
 * public catalog names is left out: this key may not have it.
 */
export function ProviderModelField({
  providerId,
  providerName,
  models,
  model,
  label,
  emptyLabel,
  onChange,
  id,
}: {
  providerId: string
  providerName: string
  models: readonly PickableModel[]
  model: string | undefined
  /** What the model is for: the picker's name. */
  label: string
  emptyLabel: string
  onChange: (modelId: string) => void
  id?: string
}) {
  const groups = useMemo<ModelProviderGroup[]>(
    () => [
      {
        providerId,
        providerName,
        models: models
          .filter(({ origin }) => origin !== "public")
          .map(({ id, name, metadata }) => ({
            id,
            name,
            contextLength: metadata.contextLength,
            supportsTools: metadata.supportsTools,
            supportsVision: metadata.supportsVision,
            supportsReasoning: metadata.supportsReasoning,
          })),
      },
    ],
    [providerId, providerName, models]
  )
  return (
    <ModelField
      label={label}
      provider={providerId}
      model={model}
      emptyLabel={emptyLabel}
      onChange={(choice) => choice && onChange(choice.modelId)}
      leadingGroups={groups}
      hideProviderGroups
      required
      id={id}
    />
  )
}
