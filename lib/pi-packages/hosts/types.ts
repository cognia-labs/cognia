/**
 * The multi-host agent package layer: Pi plus the five coding agents whose
 * extension packages Cognia reads but does not manage (Claude Code, Codex CLI,
 * Gemini CLI, OpenCode, Cursor).
 *
 * The five read-only hosts are inventoried by the desktop's
 * `agent_extension_inventory` command (`crates/cognia-agents/src/
 * extension_inventory/`); the types below mirror its camelCase payload field
 * for field. Pi keeps its own, richer model in `lib/pi-packages/*` — this
 * layer only folds it into the same summaries, budget and conflict graph.
 *
 * Host ids are the plugin-conversion ecosystem ids, so a host package and a
 * conversion target never need a mapping table.
 */

import {
  AGENT_PACKAGE_HOSTS,
  type AgentPackageHost,
  type AgentPackageScope,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

/** Every host of the center, Pi first (the only one Cognia manages). */
export const AGENT_HOSTS: readonly AgentPackageHost[] = AGENT_PACKAGE_HOSTS
export type AgentHost = AgentPackageHost

/** The hosts the desktop inventory reads. Pi is read by `lib/pi-packages/host.ts`. */
export type ReadOnlyAgentHost = Exclude<AgentHost, "pi">
export const READ_ONLY_AGENT_HOSTS: readonly ReadOnlyAgentHost[] = AGENT_PACKAGE_HOSTS.filter(
  (host): host is ReadOnlyAgentHost => host !== "pi"
)

export type AgentPackageScopeName = AgentPackageScope

/** `ok`, `not-installed` (no trace of the host) or `unparseable` (its registry is broken). */
export type HostInventoryStatus = "ok" | "not-installed" | "unparseable"

/** Where a marketplace is added from, as its host records it. */
export interface AgentMarketplaceSource {
  /** `github` (`owner/repo`), `git` (a URL), `url` (a hosted file) or `local` (this machine only). */
  kind: string
  spec: string
}

/** Where a package came from, in its host's own terms. */
export interface AgentExtensionSource {
  /** `marketplace`, `npm`, `git`, `local`, `github-release` or `unknown`. */
  kind: string
  spec: string
  /** `marketplace` sources: where the marketplace itself is added from, when recorded. */
  marketplace: AgentMarketplaceSource | null
}

/** Names of what a package adds to its host. */
export interface AgentExtensionContributions {
  commands: string[]
  hooks: string[]
  mcpServers: string[]
  skills: string[]
  agents: string[]
  tools: string[]
}

/** One installed package, as the desktop inventory reports it. */
export interface AgentExtensionPackage {
  id: string
  name: string
  version: string | null
  description: string | null
  scope: AgentPackageScope
  /** `null` when the host records no enablement for this kind of package. */
  enabled: boolean | null
  source: AgentExtensionSource
  path: string | null
  contributes: AgentExtensionContributions
  /** Characters of always-loaded text the package puts in the model's context. */
  contextChars: number
  /** That text, truncated (32 KiB), for the token estimate. */
  contextText: string
}

/** One host's inventory. */
export interface HostExtensionInventory {
  host: ReadOnlyAgentHost
  status: HostInventoryStatus
  error: string | null
  /** `claude-plugin`, `codex-plugin`, `gemini-extension`, `opencode-plugin`, `cursor-plugin`. */
  manifestKind: string
  configPaths: string[]
  packages: AgentExtensionPackage[]
  warnings: string[]
}

/** The desktop command's whole answer. */
export interface AgentExtensionInventory {
  hosts: HostExtensionInventory[]
}

/**
 * A package of any host in the shape the budget, conflict graph and Cogpack
 * export share. Pi packages are folded in with the contribution names they
 * are known to carry (none, unless the curated catalog says otherwise).
 */
export interface HostPackage {
  host: AgentHost
  /** Unique across hosts and scopes: `<host>:<scope>:<id>`. */
  key: string
  id: string
  name: string
  version: string | null
  scope: AgentPackageScope
  enabled: boolean | null
  source: AgentExtensionSource
  path: string | null
  contributes: AgentExtensionContributions
  contextChars: number
  contextText: string
}

export const EMPTY_CONTRIBUTIONS: AgentExtensionContributions = Object.freeze({
  commands: [],
  hooks: [],
  mcpServers: [],
  skills: [],
  agents: [],
  tools: [],
}) as AgentExtensionContributions

export function hostPackageKey(host: AgentHost, scope: AgentPackageScope, id: string): string {
  return `${host}:${scope}:${id}`
}

/** Fold a desktop inventory package into the shared shape. */
export function toHostPackage(host: ReadOnlyAgentHost, pkg: AgentExtensionPackage): HostPackage {
  return {
    host,
    key: hostPackageKey(host, pkg.scope, pkg.id),
    id: pkg.id,
    name: pkg.name,
    version: pkg.version,
    scope: pkg.scope,
    enabled: pkg.enabled,
    source: pkg.source,
    path: pkg.path,
    contributes: pkg.contributes,
    contextChars: pkg.contextChars,
    contextText: pkg.contextText,
  }
}

/** Whether the host would load the package: unknown enablement counts as on. */
export function isHostPackageActive(pkg: Pick<HostPackage, "enabled">): boolean {
  return pkg.enabled !== false
}
