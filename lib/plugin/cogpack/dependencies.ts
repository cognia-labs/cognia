/**
 * Which required dependencies a cogpack import leaves unmet (ADR-0209).
 *
 * What is present after an import depends on the review's choices: a member
 * the user installs is at the cogpack's version, one the user keeps (or
 * cannot install) stays at its installed version, and one neither installed
 * nor chosen is absent. The members depend on each other as well as on
 * plugins the cogpack does not carry, so every requirement is checked against
 * that set. The review recomputes it whenever a choice changes; nothing is
 * installed behind the user's back.
 */

import { satisfiesConstraint } from "@/lib/plugin/package/dependency-resolver"

/** A plugin installed now, as dependency resolution reads it. */
export interface CogpackInstalledPlugin {
  version: string
  /** Its manifest's required dependencies, id → version constraint. */
  dependencies: Record<string, string>
}

export interface CogpackMissingDependency {
  /** The member that requires it. */
  pluginId: string
  dependencyId: string
  constraint: string
  /** It stays installed at this version, which does not satisfy the constraint. */
  installedVersion?: string
  /** The cogpack installs it at this version, which does not satisfy the constraint. */
  pinnedVersion?: string
}

/** What the check reads from a member's plan. */
export interface CogpackDependencyMember {
  member: { id: string; version: string }
  /** The manifest the review shows: the pinned one when the source could be previewed. */
  manifest?: { dependencies?: unknown }
  /** A git member: its manifest is read once fetched, and its own review lists what it needs. */
  reviewAfterInstall: boolean
  install?: unknown
}

/** A manifest's required dependencies, or none. */
export function dependenciesOf(
  manifest: { dependencies?: unknown } | undefined
): Record<string, string> {
  const dependencies = manifest?.dependencies
  if (!dependencies || typeof dependencies !== "object") return {}
  return Object.fromEntries(
    Object.entries(dependencies).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  )
}

/**
 * The requirements left unmet when each member in `install` is installed at
 * the cogpack's version and every other member stays as it is installed (or
 * absent). `installed` holds the installed plugins the members are or need.
 */
export function unmetCogpackDependencies(
  members: readonly CogpackDependencyMember[],
  installed: Readonly<Record<string, CogpackInstalledPlugin>>,
  install: ReadonlySet<string>
): CogpackMissingDependency[] {
  const present = new Map<string, { version: string; pinned: boolean }>()
  for (const [id, plugin] of Object.entries(installed))
    present.set(id, { version: plugin.version, pinned: false })
  const requirers: Array<[string, Record<string, string>]> = []
  for (const plan of members) {
    const id = plan.member.id
    if (plan.install && install.has(id)) {
      present.set(id, { version: plan.member.version, pinned: true })
      if (!plan.reviewAfterInstall) requirers.push([id, dependenciesOf(plan.manifest)])
    } else if (installed[id]) {
      requirers.push([id, installed[id].dependencies])
    }
  }

  const unmet: CogpackMissingDependency[] = []
  for (const [pluginId, dependencies] of requirers) {
    for (const [dependencyId, constraint] of Object.entries(dependencies)) {
      const dependency = present.get(dependencyId)
      if (!dependency) unmet.push({ pluginId, dependencyId, constraint })
      else if (!satisfiesConstraint(dependency.version, constraint))
        unmet.push({
          pluginId,
          dependencyId,
          constraint,
          ...(dependency.pinned
            ? { pinnedVersion: dependency.version }
            : { installedVersion: dependency.version }),
        })
    }
  }
  return unmet
}
