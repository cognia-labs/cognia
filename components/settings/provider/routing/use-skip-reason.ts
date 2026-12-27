"use client"

import { useCallback } from "react"
import { useTranslations } from "next-intl"
import type { ModelMappingEntry } from "@cognia/provider-types/model-mapping"

import { useModelLabel } from "@/hooks/ai/use-model-label"
import { useDeploymentProblem } from "@/hooks/ai/use-runnable-deployment"

/** Which model of an alias is passed over on this device and why, or null for one that can run. */
export function useSkipReason(): (entry: ModelMappingEntry) => string | null {
  const t = useTranslations("providers.routingView.skipped")
  const problemOf = useDeploymentProblem()
  const modelLabel = useModelLabel()
  return useCallback(
    (entry) => {
      const problem = problemOf(entry)
      if (!problem) return null
      const { providerId, modelId } = entry
      return t(problem, { model: modelLabel({ providerId, model: modelId }) ?? modelId })
    },
    [t, problemOf, modelLabel]
  )
}
