/**
 * The six-host center's model: one summary per host, every host's packages
 * in one shape, the unified budget and the conflict graph.
 *
 * Pi is read through its own layer (`../host.ts` + `../resolve.ts`, the only
 * host Cognia manages); the other five through the desktop inventory
 * (`./bridge.ts`). Versions come from the shared runtime probe
 * (`detectInstalledRuntimes`, cached app-wide) where the runtime catalog
 * governs the host's CLI; Claude Code's own CLI is not in that catalog, so its
 * version is omitted rather than probed here.
 *
 * One host failing never blanks the others: the inventory degrades per host,
 * a failed runtime probe only drops versions, and a failed Pi read only marks
 * Pi.
 */

import type { InstalledRuntime } from "@/lib/ai/agent/external/config/installed-runtimes"

import { loadPiPackages, type PiPackagesSnapshot } from "../host"
import { piPackageDisplayName, piPackageVersion, parsePiSource } from "../identity"
import { resolvePiPackages, type ResolvedPiPackage } from "../resolve"
import { isPiPackageAutoloaded, piPackageSourceString, type PiPackageSource } from "../types"
import { readAgentExtensionInventory, type AgentExtensionInventoryResult } from "./bridge"
import { computeAgentHostsBudget, type AgentHostsBudget } from "./budget"
import { detectHostConflicts, type HostConflictGraph } from "./conflicts"
import {
  AGENT_HOSTS,
  EMPTY_CONTRIBUTIONS,
  hostPackageKey,
  isHostPackageActive,
  toHostPackage,
  type AgentHost,
  type HostPackage,
  type ReadOnlyAgentHost,
} from "./types"

/** A host's state in the center. */
export type AgentHostStatus =
  | "ok"
  | "not-installed"
  | "unparseable"
  /** Not in the desktop app: the five read-only hosts cannot be read. */
  | "desktop-required"
  /** The read itself failed. */
  | "failed"

export interface AgentHostSummary {
  host: AgentHost
  /** The host is on this machine (or declared in the project). */
  detected: boolean
  status: AgentHostStatus
  /** CLI version, when a cheap probe knows it. */
  version: string | null
  packageCount: number
  activePackageCount: number
  /** Only Pi: Cognia installs, removes and toggles its packages. */
  managed: boolean
  error: string | null
  /** The package format the host installs. */
  manifestKind: string
  configPaths: string[]
  warnings: string[]
}

/**
 * The runtime catalog id whose probe reports each host's CLI version
 * (`protocol/external-agent-runtimes.json`). Claude Code's `claude` binary is
 * not catalogued (only its ACP adapter is), and Pi reports through `pi
 * --version` in `../host.ts`.
 */
export const HOST_VERSION_RUNTIME: Readonly<Partial<Record<AgentHost, string>>> = {
  codex: "codex-app-server",
  "gemini-cli": "gemini-cli",
  opencode: "opencode",
  cursor: "cursor-agent",
}

/**
 * What the inventory can see of each host. Cursor documents only its local
 * development folder; marketplace installs are not on disk anywhere it names.
 */
export const HOST_INVENTORY_COVERAGE: Readonly<Record<AgentHost, "full" | "local-only">> = {
  pi: "full",
  "claude-code": "full",
  codex: "full",
  "gemini-cli": "full",
  opencode: "full",
  cursor: "local-only",
}

/** Fold Pi's resolved packages into the shared shape. */
export function piHostPackages(resolved: readonly ResolvedPiPackage[]): HostPackage[] {
  return resolved.map((entry) => {
    const spec = piPackageSourceString(entry.pkg)
    const parsed = parsePiSource(spec)
    return {
      host: "pi" as const,
      key: hostPackageKey("pi", entry.scope, entry.identity),
      id: entry.identity,
      name: piPackageDisplayName(spec),
      version: piPackageVersion(spec) ?? null,
      scope: entry.scope,
      enabled: isPiPackageAutoloaded(entry.pkg),
      source: { kind: parsed.kind, spec, marketplace: null },
      path: null,
      contributes: EMPTY_CONTRIBUTIONS,
      contextChars: 0,
      contextText: "",
    }
  })
}

/** Resolve a Pi snapshot the way the Pi pane does. */
export function resolvePiSnapshot(snapshot: PiPackagesSnapshot): ResolvedPiPackage[] {
  return resolvePiPackages(snapshot.user.packages, snapshot.project.packages, {
    user: snapshot.userBaseDir ?? undefined,
    project: snapshot.projectCwd ? `${snapshot.projectCwd}/.pi` : undefined,
  })
}

function runtimeVersion(host: AgentHost, runtimes: readonly InstalledRuntime[] | null) {
  const id = HOST_VERSION_RUNTIME[host]
  if (!id || !runtimes) return null
  const runtime = runtimes.find((entry) => entry.runtimeId === id)
  return runtime?.resolution === "installed" ? runtime.version : null
}

export interface SummarizeAgentHostsInput {
  inventory: AgentExtensionInventoryResult
  /** Null when Pi could not be read at all. */
  pi: { snapshot: PiPackagesSnapshot; resolved: readonly ResolvedPiPackage[] } | null
  piError?: string | null
  runtimes: readonly InstalledRuntime[] | null
}

/** One summary per host, in center order. Pure. */
export function summarizeAgentHosts(input: SummarizeAgentHostsInput): AgentHostSummary[] {
  return AGENT_HOSTS.map((host): AgentHostSummary => {
    if (host === "pi") {
      if (!input.pi) {
        return {
          host,
          detected: false,
          status: "failed",
          version: null,
          packageCount: 0,
          activePackageCount: 0,
          managed: true,
          error: input.piError ?? null,
          manifestKind: "pi-package",
          configPaths: [],
          warnings: [],
        }
      }
      const { snapshot, resolved } = input.pi
      const detected = snapshot.cli.available || !snapshot.user.missing || resolved.length > 0
      return {
        host,
        detected,
        status:
          snapshot.user.unparseable || snapshot.project.unparseable
            ? "unparseable"
            : detected
              ? "ok"
              : "not-installed",
        version: snapshot.cli.version ?? null,
        packageCount: resolved.length,
        activePackageCount: resolved.filter((entry) => isPiPackageAutoloaded(entry.pkg)).length,
        managed: true,
        error: null,
        manifestKind: "pi-package",
        configPaths: [],
        warnings: [...snapshot.user.warnings, ...snapshot.project.warnings],
      }
    }
    const readOnly = host as ReadOnlyAgentHost
    if (!input.inventory.ok) {
      return {
        host,
        detected: false,
        status: input.inventory.reason,
        version: runtimeVersion(host, input.runtimes),
        packageCount: 0,
        activePackageCount: 0,
        managed: false,
        error: input.inventory.reason === "failed" ? input.inventory.error : null,
        manifestKind: "",
        configPaths: [],
        warnings: [],
      }
    }
    const entry = input.inventory.inventory.hosts.find((item) => item.host === readOnly)!
    return {
      host,
      detected: entry.status !== "not-installed",
      status: entry.status,
      version: runtimeVersion(host, input.runtimes),
      packageCount: entry.packages.length,
      activePackageCount: entry.packages.filter(isHostPackageActive).length,
      managed: false,
      error: entry.error,
      manifestKind: entry.manifestKind,
      configPaths: entry.configPaths,
      warnings: entry.warnings,
    }
  })
}

/** Every host's packages in one list: Pi's first, then the inventory's. */
export function collectHostPackages(
  inventory: AgentExtensionInventoryResult,
  piResolved: readonly ResolvedPiPackage[]
): HostPackage[] {
  const packages = piHostPackages(piResolved)
  if (inventory.ok) {
    for (const host of inventory.inventory.hosts) {
      for (const pkg of host.packages) packages.push(toHostPackage(host.host, pkg))
    }
  }
  return packages
}

export interface AgentHostCenter {
  summaries: AgentHostSummary[]
  packages: HostPackage[]
  budget: AgentHostsBudget
  conflicts: HostConflictGraph
  inventory: AgentExtensionInventoryResult
  pi: PiPackagesSnapshot | null
}

export interface AgentHostCenterDeps {
  readInventory: (projectRoot: string | null) => Promise<AgentExtensionInventoryResult>
  loadPi: (cwd: string | null) => Promise<PiPackagesSnapshot>
  /** Cached runtime probe; a rejection only drops versions. */
  detectRuntimes: () => Promise<readonly InstalledRuntime[]>
}

function defaultDeps(): AgentHostCenterDeps {
  return {
    readInventory: (projectRoot) => readAgentExtensionInventory(projectRoot),
    loadPi: (cwd) => loadPiPackages(cwd),
    detectRuntimes: async () => {
      const { detectInstalledRuntimes } =
        await import("@/lib/ai/agent/external/config/installed-runtimes")
      return detectInstalledRuntimes()
    },
  }
}

export interface BuildAgentHostCenterInput {
  inventory: AgentExtensionInventoryResult
  /** Pi as read; null when it could not be read at all. */
  pi: PiPackagesSnapshot | null
  piError?: string | null
  runtimes: readonly InstalledRuntime[] | null
}

/**
 * The center's model from what was read. Pure: the Agent Packages pane builds
 * it from the Pi snapshot it already holds (so a Pi change does not re-read
 * the other five hosts), and `loadAgentHostCenter` from a fresh read.
 */
export function buildAgentHostCenter(input: BuildAgentHostCenterInput): AgentHostCenter {
  const piResolved = input.pi ? resolvePiSnapshot(input.pi) : []
  const packages = collectHostPackages(input.inventory, piResolved)
  const piActive: PiPackageSource[] = piResolved
    .filter((entry) => isPiPackageAutoloaded(entry.pkg))
    .map((entry) => entry.pkg)
  return {
    summaries: summarizeAgentHosts({
      inventory: input.inventory,
      pi: input.pi ? { snapshot: input.pi, resolved: piResolved } : null,
      piError: input.piError ?? null,
      runtimes: input.runtimes,
    }),
    packages,
    budget: computeAgentHostsBudget(packages, piActive),
    conflicts: detectHostConflicts(packages, piActive),
    inventory: input.inventory,
    pi: input.pi,
  }
}

/** Read every host and build the center's model. */
export async function loadAgentHostCenter(
  projectRoot: string | null,
  deps?: Partial<AgentHostCenterDeps>
): Promise<AgentHostCenter> {
  const resolved = { ...defaultDeps(), ...deps }
  const [inventory, pi, runtimes] = await Promise.all([
    resolved.readInventory(projectRoot),
    resolved.loadPi(projectRoot).then(
      (snapshot) => ({ snapshot, error: null as string | null }),
      (error: unknown) => ({
        snapshot: null,
        error: error instanceof Error ? error.message : String(error),
      })
    ),
    resolved.detectRuntimes().then(
      (list) => list,
      () => null
    ),
  ])
  return buildAgentHostCenter({ inventory, pi: pi.snapshot, piError: pi.error, runtimes })
}
