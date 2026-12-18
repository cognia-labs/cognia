/**
 * One context budget across every agent host.
 *
 * Extends the Pi budget model (`../budget.ts`) to the read-only hosts: per
 * host, what its active packages keep in front of the model on every request.
 * The same honesty rules carry over:
 *
 *   - **Tool schemas and commands are counted, not guessed.** MCP servers are
 *     counted as servers, because how many tools a server exposes is only
 *     known once it runs.
 *   - **Tokens are estimated from the text the inventory actually saw**
 *     (skill, command and agent descriptions, always-on rules, context files,
 *     hook definitions) with the renderer's own tokenizer
 *     (`estimateFallbackTokens`), scaled when the desktop truncated the text.
 *     Pi packages use the curated catalog's figures, as the Pi pane does.
 *   - **Unmeasurable packages are listed, never assumed free.** An OpenCode
 *     plugin is code that registers its tools at runtime, and a Pi spec
 *     outside the catalog has no reviewed figure.
 *
 * Pure apart from the tokenizer.
 */

import { estimateFallbackTokens } from "@/lib/ai/tokens/fallback-estimator"

import { computePiContextBudget, piBudgetLevel, type PiBudgetLevel } from "../budget"
import type { PiPackageSource } from "../types"
import { AGENT_HOSTS, isHostPackageActive, type AgentHost, type HostPackage } from "./types"

/** One package's contribution to its host's budget. */
export interface HostBudgetRow {
  key: string
  host: AgentHost
  name: string
  toolCount: number
  commandCount: number
  mcpServerCount: number
  skillCount: number
  agentCount: number
  hookCount: number
  estimatedTokens: number
  /** False when the cost could not be measured (see the module comment). */
  measured: boolean
}

export interface HostContextBudget {
  host: AgentHost
  /** Always-visible tool schemas the packages declare. */
  toolCount: number
  /** Slash commands the packages add (each is listed to the model). */
  commandCount: number
  /** MCP servers the packages start; their tool count is unknown until they run. */
  mcpServerCount: number
  skillCount: number
  agentCount: number
  hookCount: number
  estimatedTokens: number
  /** Packages that can start additional paid model contexts (subagents). */
  spawningPackages: string[]
  /** Packages whose cost could not be measured. */
  unmeasured: string[]
  level: PiBudgetLevel
  /** Largest estimated cost first. */
  rows: HostBudgetRow[]
}

export interface AgentHostsBudget {
  hosts: HostContextBudget[]
  total: {
    toolCount: number
    commandCount: number
    mcpServerCount: number
    estimatedTokens: number
  }
}

/**
 * Tokens for a package's always-loaded text. The desktop sends at most 32 KiB
 * of it, so a truncated sample is scaled by the full character count.
 */
export function estimateHostPackageTokens(
  pkg: Pick<HostPackage, "contextText" | "contextChars">
): number {
  if (!pkg.contextText || pkg.contextChars <= 0) return 0
  const sampled = estimateFallbackTokens(pkg.contextText)
  const sampledChars = [...pkg.contextText].length
  if (sampledChars === 0) return 0
  if (pkg.contextChars <= sampledChars) return sampled
  return Math.ceil(sampled * (pkg.contextChars / sampledChars))
}

/**
 * Whether a package's static cost can be read from disk. An OpenCode plugin is
 * a JS/TS module whose tools and hooks exist only once it runs; any package
 * without an installed directory has nothing to read.
 */
export function isHostPackageMeasurable(pkg: Pick<HostPackage, "host" | "path">): boolean {
  if (pkg.host === "opencode") return false
  return pkg.path !== null
}

function rowFor(pkg: HostPackage): HostBudgetRow {
  const measured = isHostPackageMeasurable(pkg)
  return {
    key: pkg.key,
    host: pkg.host,
    name: pkg.name,
    toolCount: pkg.contributes.tools.length,
    commandCount: pkg.contributes.commands.length,
    mcpServerCount: pkg.contributes.mcpServers.length,
    skillCount: pkg.contributes.skills.length,
    agentCount: pkg.contributes.agents.length,
    hookCount: pkg.contributes.hooks.length,
    estimatedTokens: estimateHostPackageTokens(pkg),
    measured,
  }
}

function emptyBudget(host: AgentHost): HostContextBudget {
  return {
    host,
    toolCount: 0,
    commandCount: 0,
    mcpServerCount: 0,
    skillCount: 0,
    agentCount: 0,
    hookCount: 0,
    estimatedTokens: 0,
    spawningPackages: [],
    unmeasured: [],
    level: "ok",
    rows: [],
  }
}

/**
 * The budget of every host.
 *
 * @param packages     every host's packages (the read-only hosts' inventory
 *                     plus Pi's, folded by `piHostPackages`); inactive ones
 *                     are skipped, since the host does not load them
 * @param piInstalled  Pi's active package specs, priced from the curated catalog
 */
export function computeAgentHostsBudget(
  packages: readonly HostPackage[],
  piInstalled: readonly PiPackageSource[] = []
): AgentHostsBudget {
  const byHost = new Map<AgentHost, HostContextBudget>(
    AGENT_HOSTS.map((host) => [host, emptyBudget(host)])
  )

  for (const pkg of packages) {
    if (pkg.host === "pi" || !isHostPackageActive(pkg)) continue
    const budget = byHost.get(pkg.host)!
    const row = rowFor(pkg)
    budget.rows.push(row)
    budget.toolCount += row.toolCount
    budget.commandCount += row.commandCount
    budget.mcpServerCount += row.mcpServerCount
    budget.skillCount += row.skillCount
    budget.agentCount += row.agentCount
    budget.hookCount += row.hookCount
    budget.estimatedTokens += row.estimatedTokens
    if (row.agentCount > 0) budget.spawningPackages.push(pkg.name)
    if (!row.measured) budget.unmeasured.push(pkg.name)
  }

  const pi = computePiContextBudget(piInstalled)
  const piBudget = byHost.get("pi")!
  piBudget.toolCount = pi.toolCount
  piBudget.estimatedTokens = pi.staticTokens
  piBudget.spawningPackages = pi.spawningPackages.map((entry) => entry.id)
  piBudget.unmeasured = [...pi.unknownSpecs]
  piBudget.rows = pi.rows.map((row) => ({
    key: `pi:catalog:${row.id}`,
    host: "pi",
    name: row.id,
    toolCount: row.toolCount,
    commandCount: 0,
    mcpServerCount: 0,
    skillCount: 0,
    agentCount: 0,
    hookCount: 0,
    estimatedTokens: row.staticTokens,
    measured: true,
  }))

  const hosts = AGENT_HOSTS.map((host) => {
    const budget = byHost.get(host)!
    budget.rows.sort(
      (a, b) => b.estimatedTokens - a.estimatedTokens || a.name.localeCompare(b.name)
    )
    budget.level = piBudgetLevel(budget)
    return budget
  })

  return {
    hosts,
    total: hosts.reduce(
      (sum, host) => ({
        toolCount: sum.toolCount + host.toolCount,
        commandCount: sum.commandCount + host.commandCount,
        mcpServerCount: sum.mcpServerCount + host.mcpServerCount,
        estimatedTokens: sum.estimatedTokens + host.estimatedTokens,
      }),
      { toolCount: 0, commandCount: 0, mcpServerCount: 0, estimatedTokens: 0 }
    ),
  }
}
