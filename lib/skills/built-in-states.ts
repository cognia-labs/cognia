import type { Skill, SkillStatus } from "@cognia/agent-config-types"
import { listSkillsByIds } from "@/lib/db/skills"
import {
  loadWorkspaceCapabilityOverlay,
  type WorkspaceCapabilityScope,
} from "@/lib/db/workspace-capabilities"
import { resolveCapabilityEnabled } from "@/lib/workspace/capability-overlay"
import {
  BUILT_IN_SKILL_CATALOG,
  builtinSkillId,
  resolveBuiltinSkillIdentity,
  type BuiltInSkillCatalogEntry,
} from "./built-in-catalog"

export interface BuiltInSkillStates {
  /** What the library row says, or the catalog's default when there is none. */
  stored(entry: BuiltInSkillCatalogEntry): SkillStatus
  /** What counts in this workspace, by bundle id. */
  effective: Record<string, SkillStatus>
}

/**
 * Which built-ins are on in one workspace, decided as `listEnabledSkillsByIds`
 * decides it for library skills: the row's own switch, then the workspace's.
 */
export async function loadBuiltInSkillStates(
  scope?: WorkspaceCapabilityScope
): Promise<BuiltInSkillStates> {
  let rows: Skill[] = []
  try {
    rows = (await listSkillsByIds(BUILT_IN_SKILL_CATALOG.map(builtinSkillId))) ?? []
  } catch {
    // A missing IndexedDB projection is equivalent to a new install: descriptor
    // defaults apply, while the generated bodies/resources remain available.
  }
  const byBundle = new Map(
    rows.flatMap((row) => {
      const identity =
        resolveBuiltinSkillIdentity(row.id) ?? resolveBuiltinSkillIdentity(row.canonicalId ?? "")
      return identity ? [[identity.bundleId, row.status ?? "enabled"] as const] : []
    })
  )
  const stored = (entry: BuiltInSkillCatalogEntry): SkillStatus =>
    byBundle.get(entry.id) ?? (entry.defaultEnabled ? "enabled" : "disabled")
  const overlay = await loadWorkspaceCapabilityOverlay(scope)
  const effective: Record<string, SkillStatus> = {}
  for (const entry of BUILT_IN_SKILL_CATALOG) {
    const own = stored(entry)
    effective[entry.id] = resolveCapabilityEnabled(
      own === "enabled",
      overlay,
      "skill",
      builtinSkillId(entry)
    )
      ? "enabled"
      : own === "enabled"
        ? "disabled"
        : own
  }
  return { stored, effective }
}
