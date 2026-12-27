/**
 * What the comparison page puts side by side, as data: one column per selected
 * model, and which values in a row differ or lead.
 */

import {
  getAllProviders,
  type CustomProviderSettings,
  type ModelPricing,
  type UserProviderSettings,
} from "@cognia/provider-types/provider"

import { listManagedModels, type ManagedModel } from "./managed-models"
import { knownRate, parseComparisonModelKey } from "./model-format"
import type { ModelRef } from "./model-measurements"

export interface ComparisonColumn extends ModelRef {
  key: string
  name: string
  providerName: string
  /** Undefined when neither the provider nor the public catalog has it any more. */
  model?: ManagedModel
}

/**
 * One column per key, in order. A model nobody lists any more keeps its column:
 * it takes one of the places, so it has to be there to remove.
 */
export function comparisonColumns(
  keys: readonly string[],
  providerSettings: Readonly<Record<string, UserProviderSettings | undefined>> = {},
  customProviders: readonly CustomProviderSettings[] = []
): ComparisonColumn[] {
  const catalog = getAllProviders()
  const custom = new Map(customProviders.map((row) => [row.id, row]))
  const models = new Map<string, ReadonlyMap<string, ManagedModel>>()
  const modelsOf = (providerId: string) => {
    let known = models.get(providerId)
    if (!known) {
      const row = custom.get(providerId) ?? providerSettings[providerId]
      known = new Map(listManagedModels(providerId, row).map((model) => [model.id, model]))
      models.set(providerId, known)
    }
    return known
  }
  return keys.map((key) => {
    const { providerId, modelId } = parseComparisonModelKey(
      key,
      (id) => custom.has(id) || catalog[id] !== undefined || providerSettings[id] !== undefined
    )
    const model = modelsOf(providerId).get(modelId)
    return {
      key,
      providerId,
      modelId,
      name: model?.name ?? modelId,
      providerName: custom.get(providerId)?.name || catalog[providerId]?.name || providerId,
      ...(model ? { model } : {}),
    }
  })
}

export type ComparedValue = number | boolean | undefined

export interface ValueComparison {
  differs: boolean
  /** The one column that leads. Null on a tie or with fewer than two values. */
  bestIndex: number | null
}

/** Compare one row. An unknown value differs from a known one but never leads. */
export function compareValues(
  values: readonly ComparedValue[],
  better?: "higher" | "lower"
): ValueComparison {
  const differs = values.some((value) => value !== values[0])
  const numbers = values.filter((value): value is number => typeof value === "number")
  if (!better || numbers.length < 2) return { differs, bestIndex: null }
  const best = better === "higher" ? Math.max(...numbers) : Math.min(...numbers)
  const first = values.indexOf(best)
  return { differs, bestIndex: first === values.lastIndexOf(best) ? first : null }
}

/** The call the cost estimate assumes, for every model alike. */
export const ESTIMATED_CALL = { inputTokens: 500, outputTokens: 200 } as const

/** USD for 1,000 calls of {@link ESTIMATED_CALL}, when both rates are known. */
export function estimateCostPer1K(pricing: Partial<ModelPricing> | undefined): number | undefined {
  const input = knownRate(pricing?.promptPer1M)
  const output = knownRate(pricing?.completionPer1M)
  if (input === undefined || output === undefined) return undefined
  return (input * ESTIMATED_CALL.inputTokens + output * ESTIMATED_CALL.outputTokens) / 1_000
}
