/**
 * Which models of a provider are switched on, as edits to its settings row.
 *
 * Three states are stored, and each says something the others cannot: every
 * model, including ones the provider adds later; a list the user chose; none.
 * The provider's own default model is always part of a chosen list (see
 * `offeredModelIds` in the routing catalog), so it cannot be switched off here.
 */

import type { UserProviderSettings } from "@cognia/provider-types/provider"

export type ModelSelectionMode = "all" | "chosen" | "none"

type SelectionRow =
  | Partial<
      Pick<
        UserProviderSettings,
        | "enabledModels"
        | "allModelsDisabled"
        | "autoExcludedModels"
        | "defaultModel"
        | "customModels"
      >
    >
  | undefined

type SelectionPatch = Partial<
  Pick<UserProviderSettings, "enabledModels" | "allModelsDisabled" | "autoExcludedModels">
>

export function modelSelectionMode(row: SelectionRow): ModelSelectionMode {
  if (row?.allModelsDisabled) return "none"
  return row?.enabledModels?.length ? "chosen" : "all"
}

/** The ids that are on, given what the provider lists. */
export function switchedOnModels(row: SelectionRow, listedIds: readonly string[]): Set<string> {
  const mode = modelSelectionMode(row)
  if (mode === "none") return new Set()
  const on = new Set(mode === "chosen" ? row!.enabledModels : listedIds)
  if (row?.defaultModel) on.add(row.defaultModel)
  return on
}

/**
 * A list with nothing in it cannot be stored as a list, because an empty one
 * means every model.
 */
const chosen = (ids: readonly string[]): SelectionPatch =>
  ids.length > 0
    ? { enabledModels: [...ids], allModelsDisabled: undefined }
    : { enabledModels: undefined, allModelsDisabled: true }

/** Move to one of the three states. Null when the row is in it already. */
export function selectionModePatch(
  row: SelectionRow,
  mode: ModelSelectionMode,
  listedIds: readonly string[]
): SelectionPatch | null {
  const current = modelSelectionMode(row)
  if (mode === current) return null
  if (mode === "all") return { enabledModels: undefined, allModelsDisabled: undefined }
  // The chosen list stays in the row, so going back to it brings it back.
  if (mode === "none") return { allModelsDisabled: true }
  if (current === "all") return chosen([...switchedOnModels(row, listedIds)])
  if (row?.enabledModels?.length) return { allModelsDisabled: undefined }
  const first = row?.defaultModel || listedIds[0]
  return first ? chosen([first]) : null
}

/** Switch models on or off. Null when that changes nothing. */
export function switchModelsPatch(
  row: SelectionRow,
  modelIds: readonly string[],
  on: boolean,
  listedIds: readonly string[]
): SelectionPatch | null {
  const fixed = row?.defaultModel || undefined
  const next =
    modelSelectionMode(row) === "chosen"
      ? new Set(row!.enabledModels)
      : switchedOnModels(row, listedIds)
  const before = next.size
  for (const id of modelIds) {
    if (!on && id === fixed && modelSelectionMode(row) !== "none") continue
    if (on) next.add(id)
    else next.delete(id)
  }
  if (next.size === before) return null
  return chosen(next.size === 0 && fixed ? [fixed] : [...next])
}

/**
 * Take models the provider no longer has out of what the user chose. Losing the
 * last one leaves the default model, or nothing, and never every model.
 */
export function removeModelsPatch(row: SelectionRow, modelIds: readonly string[]): SelectionPatch {
  const left = (ids: readonly string[] | undefined) => ids?.filter((id) => !modelIds.includes(id))
  const [on, excluded] = [left(row?.enabledModels), left(row?.autoExcludedModels)]
  return {
    ...(excluded && { autoExcludedModels: excluded.length > 0 ? excluded : undefined }),
    ...(row?.allModelsDisabled
      ? on && { enabledModels: on.length > 0 ? on : undefined }
      : row?.enabledModels?.length &&
        chosen(on!.length === 0 && row.defaultModel ? [row.defaultModel] : on!)),
  }
}

/** Add a model by its id and switch it on. Null when it was added before. */
export function addModelPatch(
  row: SelectionRow,
  modelId: string,
  listedIds: readonly string[]
): (SelectionPatch & Pick<UserProviderSettings, "customModels">) | null {
  const added = row?.customModels ?? []
  if (added.includes(modelId)) return null
  return {
    customModels: [...added, modelId],
    ...(modelSelectionMode(row) === "all"
      ? {}
      : switchModelsPatch(row, [modelId], true, listedIds)),
  }
}

/** Take a model that was added by its id back out. */
export function removeAddedModelPatch(
  row: SelectionRow,
  modelId: string
): SelectionPatch & Pick<UserProviderSettings, "customModels"> {
  const left = row?.customModels?.filter((id) => id !== modelId)
  return { customModels: left?.length ? left : undefined, ...removeModelsPatch(row, [modelId]) }
}

/** Let Auto pick a model, or keep it for the user's own choice. */
export function autoUsePatch(
  row: SelectionRow,
  modelId: string,
  allowed: boolean
): SelectionPatch | null {
  const excluded = row?.autoExcludedModels ?? []
  if (excluded.includes(modelId) !== allowed) return null
  const next = allowed ? excluded.filter((id) => id !== modelId) : [...excluded, modelId]
  return { autoExcludedModels: next.length > 0 ? next : undefined }
}
