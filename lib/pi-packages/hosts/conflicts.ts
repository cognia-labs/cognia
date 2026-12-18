/**
 * Overlap and conflict detection across every agent host, as a graph.
 *
 * Extends `../conflicts.ts` (Pi's curated overlap groups) with what the
 * desktop inventory can see in the other hosts' packages:
 *
 *   - **Same host.** Two packages hooking the same event compete for it (both
 *     run, in an order the user did not choose); two packages naming the same
 *     MCP server, slash command or subagent shadow each other or get renamed
 *     by the host. Pi's footer / permission / MCP-adapter groups come from the
 *     curated catalog, exactly as the Pi pane shows them.
 *   - **Across hosts.** The same MCP server, slash command or subagent
 *     installed into two hosts is not a runtime clash (the hosts are separate
 *     processes) but it is duplicated capability that drifts apart; it is
 *     reported as overlap so the user can keep one source of truth.
 *
 * Inactive packages are skipped: the host does not load them. The output is
 * graph-ready: nodes are the packages involved, edges carry the kind, the
 * shared name and whether the hosts differ. Ordering is stable so the graph
 * does not reshuffle between renders.
 */

import type { PiOverlapGroup } from "../catalog"
import { detectPiOverlaps } from "../conflicts"
import { piPackageIdentity } from "../identity"
import type { PiPackageSource } from "../types"
import { isHostPackageActive, type AgentHost, type HostPackage } from "./types"

export type HostConflictKind =
  /** Pi's curated overlap group (footer, permission, mcp-adapter, …). */
  | "overlap-group"
  /** Same host: two packages hook the same event. */
  | "hook-event"
  | "mcp-server"
  | "command"
  | "agent"

export type HostConflictScope = "same-host" | "cross-host"

export interface HostConflictNode {
  key: string
  host: AgentHost
  name: string
  scope: HostPackage["scope"]
}

export interface HostConflictGroup {
  kind: HostConflictKind
  /** The shared name, event or Pi overlap group. */
  label: string
  scope: HostConflictScope
  /** Package keys, sorted. */
  members: string[]
}

export interface HostConflictEdge {
  id: string
  kind: HostConflictKind
  label: string
  scope: HostConflictScope
  source: string
  target: string
}

export interface HostConflictGraph {
  nodes: HostConflictNode[]
  edges: HostConflictEdge[]
  groups: HostConflictGroup[]
}

type NameKind = Exclude<HostConflictKind, "overlap-group" | "hook-event">

const NAME_KINDS: ReadonlyArray<[NameKind, (pkg: HostPackage) => readonly string[]]> = [
  ["mcp-server", (pkg) => pkg.contributes.mcpServers],
  ["command", (pkg) => pkg.contributes.commands],
  ["agent", (pkg) => pkg.contributes.agents],
]

interface Bucket {
  label: string
  members: Set<string>
}

function bucket(
  packages: readonly HostPackage[],
  names: (pkg: HostPackage) => readonly string[],
  keyOf: (pkg: HostPackage, name: string) => string
): Map<string, Bucket> {
  const buckets = new Map<string, Bucket>()
  for (const pkg of packages) {
    for (const raw of names(pkg)) {
      const name = raw.trim()
      if (!name) continue
      const key = keyOf(pkg, name)
      const entry = buckets.get(key) ?? { label: name, members: new Set<string>() }
      entry.members.add(pkg.key)
      buckets.set(key, entry)
    }
  }
  return buckets
}

/**
 * Detect every same-host and cross-host overlap.
 *
 * @param packages     every host's packages (Pi's folded in by `piHostPackages`)
 * @param piInstalled  Pi's active specs, for the curated overlap groups
 */
export function detectHostConflicts(
  packages: readonly HostPackage[],
  piInstalled: readonly PiPackageSource[] = []
): HostConflictGraph {
  const active = packages.filter(isHostPackageActive)
  const byKey = new Map(active.map((pkg) => [pkg.key, pkg]))
  const groups: HostConflictGroup[] = []

  const scopeOf = (members: readonly string[]): HostConflictScope =>
    new Set(members.map((key) => byKey.get(key)!.host)).size > 1 ? "cross-host" : "same-host"

  // Same host only: hooks of different hosts never meet.
  for (const entry of bucket(
    active,
    (pkg) => pkg.contributes.hooks,
    (pkg, event) => `${pkg.host}\u0000${event}`
  ).values()) {
    if (entry.members.size > 1) {
      groups.push({
        kind: "hook-event",
        label: entry.label,
        scope: "same-host",
        members: [...entry.members].sort(),
      })
    }
  }

  // Names compare case-insensitively: hosts resolve commands and agents so.
  for (const [kind, names] of NAME_KINDS) {
    for (const entry of bucket(active, names, (_pkg, name) => name.toLowerCase()).values()) {
      if (entry.members.size > 1) {
        const members = [...entry.members].sort()
        groups.push({ kind, label: entry.label, scope: scopeOf(members), members })
      }
    }
  }

  // Pi's curated groups, mapped onto the folded Pi packages by identity.
  const piByIdentity = new Map<string, string>()
  for (const pkg of active) {
    if (pkg.host === "pi") piByIdentity.set(piPackageIdentity(pkg.source.spec), pkg.key)
  }
  for (const overlap of detectPiOverlaps(piInstalled)) {
    const members = [
      ...new Set(
        overlap.entries
          .map((entry) => piByIdentity.get(piPackageIdentity(entry.spec)))
          .filter((key): key is string => key !== undefined)
      ),
    ].sort()
    if (members.length > 1) {
      const label: PiOverlapGroup = overlap.group
      groups.push({ kind: "overlap-group", label, scope: "same-host", members })
    }
  }

  groups.sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      a.scope.localeCompare(b.scope) ||
      a.label.localeCompare(b.label)
  )

  const edges: HostConflictEdge[] = []
  const involved = new Set<string>()
  for (const group of groups) {
    for (let i = 0; i < group.members.length; i += 1) {
      for (let j = i + 1; j < group.members.length; j += 1) {
        const source = group.members[i]
        const target = group.members[j]
        involved.add(source)
        involved.add(target)
        edges.push({
          id: `${group.kind}:${group.label}:${source}->${target}`,
          kind: group.kind,
          label: group.label,
          scope: group.scope,
          source,
          target,
        })
      }
    }
  }

  const nodes = [...involved].sort().map((key) => {
    const pkg = byKey.get(key)!
    return { key, host: pkg.host, name: pkg.name, scope: pkg.scope }
  })

  return { nodes, edges, groups }
}

/** Overlaps one package takes part in, for a per-row badge. */
export function hostConflictsFor(graph: HostConflictGraph, key: string): HostConflictGroup[] {
  return graph.groups.filter((group) => group.members.includes(key))
}
