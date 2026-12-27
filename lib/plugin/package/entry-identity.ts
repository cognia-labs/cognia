/**
 * Which plugin a Discover card is, across every source Discover searches.
 *
 * Two sources can publish the same plugin id, and they are different plugins:
 * a favorite or a "Not interested" recorded for one must not touch the other.
 */

import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import type { CatalogCogpack, MarketplacePreset } from "@/lib/plugin/package/github-marketplace"
import type { GithubPluginRef } from "@/lib/plugin/package/github-source"

/** `github:<owner>/<repo>[@ref]` for a catalog; the other sources are single. */
export type PluginEntrySource = "registry" | "builtin" | "openvsx" | `github:${string}`

/** GitHub ignores the case of owner and repository names, but not of a ref. */
export function githubEntrySource(
  ref: Pick<GithubPluginRef, "owner" | "repo" | "ref">
): PluginEntrySource {
  return `github:${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}${ref.ref ? `@${ref.ref}` : ""}`
}

/** From a GitHub catalog, whose plugins a paired Host can install too. */
export function isGithubEntry(entry: PluginMarketplaceEntry): boolean {
  return (entry as { github?: GithubPluginRef }).github !== undefined
}

export function pluginEntrySource(entry: PluginMarketplaceEntry): PluginEntrySource {
  const github = (entry as { github?: GithubPluginRef }).github
  if (github) return githubEntrySource(github)
  if (entry.source === "builtin") return "builtin"
  return entry.type === "vscode-extension" ? "openvsx" : "registry"
}

export function pluginIdentityKey(source: string, id: string): string {
  return `${source}|${id}`
}

export function pluginEntryKey(entry: PluginMarketplaceEntry): string {
  return pluginIdentityKey(pluginEntrySource(entry), entry.id)
}

/** Whether any of `fields` contains `query`, already trimmed and lowercased. */
export function matchesQuery(query: string, fields: ReadonlyArray<string | undefined>): boolean {
  return !query || fields.some((field) => field?.toLowerCase().includes(query))
}

/**
 * What a search looks at in each thing a catalog lists. The Plugins page and the
 * Discover home search the same catalogs, so they must agree on what matches.
 */
export function pluginEntryFields(
  entry: Pick<PluginMarketplaceEntry, "name" | "id" | "description" | "author">
): Array<string | undefined> {
  return [entry.name, entry.id, entry.description, entry.author]
}

export function presetFields(
  preset: Pick<MarketplacePreset, "name" | "description" | "members">
): Array<string | undefined> {
  return [preset.name, preset.description, ...preset.members.map((member) => member.name)]
}

export function cogpackFields(
  pack: Pick<CatalogCogpack, "name" | "description" | "catalogId">
): Array<string | undefined> {
  return [pack.name, pack.description, pack.catalogId]
}
