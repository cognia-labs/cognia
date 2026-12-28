/**
 * Which parts of an environment's definition differ between two copies: the
 * one a person edited and the one that is stored.
 */

import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

import { canonicalJson } from "./setup-reuse"

/** Everything a person decides about an environment, in the order the editor shows it. */
export const ENVIRONMENT_FIELDS = [
  "name",
  "isEnabled",
  "setupScript",
  "setupReuse",
  "bootstrapAgent",
  "variables",
  "keyringReferences",
  "actions",
  "runtime",
  "policy",
] as const satisfies readonly (keyof ProjectEnvironment)[]

export type EnvironmentField = (typeof ENVIRONMENT_FIELDS)[number]
export type EnvironmentContent = Pick<ProjectEnvironment, EnvironmentField>

/** Without empty lists and maps, so `byOs: {}` and no `byOs` are the same script. */
function withoutEmpty(value: unknown): unknown {
  if (Array.isArray(value)) return value.length > 0 ? value.map(withoutEmpty) : undefined
  if (value === null || typeof value !== "object") return value
  const kept = Object.entries(value)
    .map(([key, entry]) => [key, withoutEmpty(entry)] as const)
    .filter(([, entry]) => entry !== undefined)
  return kept.length > 0 ? Object.fromEntries(kept) : undefined
}

const comparable = (value: unknown) => canonicalJson(withoutEmpty(value) ?? null)

/** The fields in which `left` and `right` differ, none when a save would change nothing. */
export function environmentDifferences(
  left: EnvironmentContent,
  right: EnvironmentContent
): EnvironmentField[] {
  return ENVIRONMENT_FIELDS.filter((field) => comparable(left[field]) !== comparable(right[field]))
}
