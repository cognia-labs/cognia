/**
 * Which names a model alias can take. An alias is looked up by name in any
 * letter case and the first match serves, so a second one with the same name
 * would never be used. `auto` asks for automatic routing.
 */

import type { ModelMapping } from "@cognia/provider-types/model-mapping"

export type AliasNameProblem = "reserved" | "taken"

const nameKey = (alias: string) => alias.trim().toLowerCase()

/**
 * Why this mapping cannot be saved under its name, or null. A mapping that
 * keeps its name takes none, so an older duplicate can still be edited.
 */
export function aliasNameProblem(
  mapping: Pick<ModelMapping, "id" | "alias">,
  mappings: readonly ModelMapping[]
): AliasNameProblem | null {
  const name = nameKey(mapping.alias)
  const stored = mappings.find(({ id }) => id === mapping.id)
  if (stored && nameKey(stored.alias) === name) return null
  if (name === "auto") return "reserved"
  return mappings.some(({ id, alias }) => id !== mapping.id && nameKey(alias) === name)
    ? "taken"
    : null
}

/** A save refused because of the alias's name. */
export class AliasNameError extends Error {
  constructor(
    readonly problem: AliasNameProblem,
    alias: string
  ) {
    super(`The model alias name "${alias}" is ${problem}`)
    this.name = "AliasNameError"
  }
}
