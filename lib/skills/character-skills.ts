/**
 * The plugin-contributed half of a run's skills (`character.pluginSkillIds`,
 * plus any plugin skill somebody named for the run). They live in the plugin
 * registry, not in the library, and their bodies sit in the manifest, in the
 * plugin's files or in an archive.
 *
 * `resolvePluginSkills` opens none of those: it says which skills exist here
 * and how to read one. `anthropic-managed` skills are never among the usable
 * ones, because the Claude Agent SDK has no option that attaches an uploaded
 * skill (ADR-0020). They come back in `managed` so a caller can say so.
 */

import { getSkillEntry } from "@/lib/plugin/registries/skill-registry"
import {
  pluginSkillBodyReachable,
  pluginSkillMayHaveResources,
  resolveSkillMarkdown,
} from "@/lib/skills/markdown-io"
import type { LoadableSkill } from "@/lib/skills/runtime-loader"

export interface ResolvedPluginSkill extends LoadableSkill {
  readContent: () => Promise<string | undefined>
  /** Whether its package can hold files `load_skill_resource` would open. */
  mayHaveResources: boolean
}

export interface ResolvedPluginSkills {
  usable: ResolvedPluginSkill[]
  /** Hosted by Anthropic: selectable once, attachable to nothing. */
  managed: Array<{ id: string; name: string }>
  /** In the registry, but their files are on another machine. */
  unreachable: Array<{ id: string; name: string }>
}

/**
 * Ids no enabled plugin contributes are left out. An explicit-only skill is
 * left out too unless `chosen` names it.
 */
export function resolvePluginSkills(
  ids: Iterable<string>,
  chosen: (id: string) => boolean = () => false
): ResolvedPluginSkills {
  const resolved: ResolvedPluginSkills = { usable: [], managed: [], unreachable: [] }
  for (const id of new Set(ids)) {
    const entry = getSkillEntry(id)
    if (!entry) continue
    const def = entry.entry
    if (def.invocationPolicy === "explicit" && !chosen(id)) continue
    if (def.source.kind === "anthropic-managed") {
      resolved.managed.push({ id, name: def.name })
      continue
    }
    if (!pluginSkillBodyReachable(def)) {
      resolved.unreachable.push({ id, name: def.name })
      continue
    }
    resolved.usable.push({
      id,
      name: def.name,
      description: def.description,
      readContent: async () => (await resolveSkillMarkdown(def))?.trim() || undefined,
      allowedTools: def.allowedTools,
      invocationPolicy: def.invocationPolicy,
      // A folder on this disk needs no copy for its scripts to run.
      ...(def.source.kind === "local-folder" || def.source.kind === "local-bundle"
        ? { nativeDirectory: def.source.path }
        : {}),
      mayHaveResources: pluginSkillMayHaveResources(def),
      status: "enabled",
      source: "custom",
      createdAt: 0,
      updatedAt: 0,
    })
  }
  return resolved
}
