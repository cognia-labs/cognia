import type { ExternalAgentConfig } from "@cognia/agent-contracts/external-agent"

import type {
  ExternalAgentRuntimeBinding,
  ExternalAgentRuntimeCatalog,
  ExternalAgentRuntimeCatalogEntry,
} from "@cognia/agent-contracts/external-agent-lifecycle"

// ============================================================================
// Launch resolution
// ============================================================================

export interface ResolvedLaunch {
  command: string
  args: string[]
}
export function createRuntimeCatalog(
  catalog: ExternalAgentRuntimeCatalog,
  identity: {
    presetId(config: Pick<ExternalAgentConfig, "metadata">): string | undefined
    baseCommandName(command: string): string
  }
) {
  const externalAgentPresetIdOf = identity.presetId
  const baseCommandName = identity.baseCommandName

  const EXTERNAL_AGENT_RUNTIME_CATALOG_VERSION = catalog.version

  /** Every runtime the catalog governs. */
  const EXTERNAL_AGENT_RUNTIMES: readonly ExternalAgentRuntimeCatalogEntry[] = catalog.runtimes

  /** Runtimes still launching through a resolving package runner, with reasons. */
  const UNPINNED_LAUNCH_WAIVERS: Readonly<Record<string, string>> =
    catalog.unpinnedLaunchWaivers.runtimes

  function findRuntimeById(runtimeId: string): ExternalAgentRuntimeCatalogEntry | undefined {
    return EXTERNAL_AGENT_RUNTIMES.find((entry) => entry.runtimeId === runtimeId)
  }

  function findRuntimeByPresetId(presetId: string): ExternalAgentRuntimeCatalogEntry | undefined {
    return EXTERNAL_AGENT_RUNTIMES.find((entry) => entry.presetIds.includes(presetId))
  }

  /** Every preset id the catalog claims to cover. */
  function catalogedPresetIds(): string[] {
    return EXTERNAL_AGENT_RUNTIMES.flatMap((entry) => entry.presetIds)
  }

  // ============================================================================
  // Binding a saved configuration to a runtime
  // ============================================================================

  /**
   * Which catalogued runtime a saved configuration actually launches.
   *
   * Two routes, in order. A config created from a preset carries the preset id on
   * `metadata.preset`, which is the exact answer. A hand-configured one does not,
   * so it is matched on what it would run: protocol plus the base launch command,
   * disambiguated by the package name when several runtimes share a package
   * runner (four of them launch through `npx`).
   *
   * Returns `undefined` rather than guessing when the match is ambiguous. An
   * incorrect binding is worse than none: it would attribute an agent's live
   * sessions, and the version found on this host, to the wrong runtime.
   */
  function findRuntimeForConfig(
    config: Pick<ExternalAgentConfig, "metadata" | "protocol" | "process">
  ): ExternalAgentRuntimeCatalogEntry | undefined {
    const presetId = externalAgentPresetIdOf(config)
    if (presetId) {
      const byPreset = findRuntimeByPresetId(presetId)
      if (byPreset) return byPreset
    }

    const command = config.process?.command
    if (!command) return undefined

    const base = baseCommandName(command.split(/[\\/]/).at(-1) ?? command)
    const legacy = EXTERNAL_AGENT_RUNTIMES.filter(
      (entry) =>
        entry.protocol === config.protocol &&
        entry.legacyLaunches?.some(
          (launch) =>
            baseCommandName(launch.command) === base &&
            JSON.stringify(launch.args) === JSON.stringify(config.process?.args ?? [])
        )
    )
    if (legacy.length === 1) return legacy[0]
    const candidates = EXTERNAL_AGENT_RUNTIMES.filter(
      (entry) =>
        entry.systemCommand &&
        baseCommandName(entry.systemCommand) === base &&
        entry.protocol === config.protocol
    )
    if (candidates.length === 1) return candidates[0]
    if (candidates.length === 0) return undefined

    // Several runtimes share this command — for `npx` that is the norm. The
    // package being run is what tells them apart.
    const target = (config.process?.args ?? []).find((arg) => !arg.startsWith("-"))
    if (!target) return undefined
    const matched = candidates.filter((entry) => (entry.launchArgs ?? []).includes(target))
    return matched.length === 1 ? matched[0] : undefined
  }

  /**
   * The runtime binding to persist for a configuration.
   *
   * Without this the binding-dependent machinery is inert: live sessions are
   * attributed to no runtime, the engines page lists nothing, and the Windows
   * consent path never engages because there is no runtime to check eligibility
   * against.
   */
  function deriveRuntimeBinding(
    config: Pick<ExternalAgentConfig, "metadata" | "protocol" | "process">
  ): ExternalAgentRuntimeBinding | undefined {
    const entry = findRuntimeForConfig(config)
    if (!entry) return undefined
    return { runtimeId: entry.runtimeId, ownership: entry.ownership }
  }

  // ============================================================================
  // Platform support
  // ============================================================================

  /** Tauri spells platforms differently from Node; accept both, as the policy does. */
  const PLATFORM_ALIASES: Record<string, string> = {
    macos: "darwin",
    windows: "win32",
    win: "win32",
  }

  function normalizePlatform(platform: string): string {
    return PLATFORM_ALIASES[platform] ?? platform
  }

  function runtimeSupportsPlatform(
    entry: ExternalAgentRuntimeCatalogEntry,
    platform: string
  ): boolean {
    return entry.platforms.includes(normalizePlatform(platform))
  }

  /**
   * The command a `system` runtime launches, straight from the catalog.
   *
   * A managed runtime launches what its installer put in place, which only that
   * installer can resolve; remote runtimes launch nothing.
   */
  function resolveSystemLaunch(
    entry: ExternalAgentRuntimeCatalogEntry
  ): ResolvedLaunch | undefined {
    if (!entry.systemCommand) return undefined
    return { command: entry.systemCommand, args: [...(entry.launchArgs ?? [])] }
  }

  /**
   * Does this runtime still launch through a network-resolving package runner?
   *
   * `npx -y <pkg>` re-resolves the package on every start, so the bytes that run
   * can change under the user without any consent. That is a governance hole, and
   * it has to be nameable to be counted.
   */
  function isUnpinnedLaunch(entry: ExternalAgentRuntimeCatalogEntry): boolean {
    const command = entry.systemCommand
    if (!command) return false
    const base = command.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, "")
    return base === "npx" || base === "uvx" || base === "pnpx" || base === "bunx"
  }

  /** Is this runtime's unpinned launch recorded as a known, reasoned hole? */
  function hasUnpinnedLaunchWaiver(runtimeId: string): boolean {
    return Object.prototype.hasOwnProperty.call(UNPINNED_LAUNCH_WAIVERS, runtimeId)
  }

  /**
   * Canonical text of what would actually launch, for the consent digest.
   *
   * JSON-encoded rather than space-joined so two different argument lists can
   * never canonicalize to the same string: `["a b"]` and `["a", "b"]` launch
   * different things and must not share a consent record.
   */
  function canonicalLaunchCommandString(launch: ResolvedLaunch): string {
    return JSON.stringify([launch.command, ...launch.args])
  }

  // ============================================================================
  // Sandbox and consent eligibility
  // ============================================================================

  /**
   * May this runtime be offered a Windows unsandboxed-launch consent?
   *
   * Three conditions, all required: the host is Windows, the catalog marks the
   * runtime eligible, and the runtime supports Windows at all. macOS and Linux
   * never reach this — their sandbox is mandatory and this returns false there,
   * so a caller cannot accidentally route a Unix launch through the consent path.
   */
  function isWindowsExceptionEligible(
    entry: ExternalAgentRuntimeCatalogEntry,
    platform: string
  ): boolean {
    return (
      normalizePlatform(platform) === "win32" &&
      entry.sandbox.windowsExceptionEligible &&
      runtimeSupportsPlatform(entry, platform)
    )
  }

  return {
    EXTERNAL_AGENT_RUNTIME_CATALOG_VERSION,
    EXTERNAL_AGENT_RUNTIMES,
    UNPINNED_LAUNCH_WAIVERS,
    findRuntimeById,
    findRuntimeByPresetId,
    catalogedPresetIds,
    findRuntimeForConfig,
    deriveRuntimeBinding,
    normalizePlatform,
    runtimeSupportsPlatform,
    resolveSystemLaunch,
    isUnpinnedLaunch,
    hasUnpinnedLaunchWaiver,
    canonicalLaunchCommandString,
    isWindowsExceptionEligible,
  }
}
export type RuntimeCatalog = ReturnType<typeof createRuntimeCatalog>
