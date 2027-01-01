/**
 * Chosen skills for a run that is one plain completion: no tools, so nothing
 * could load a skill later, and nothing could carry out one that works through
 * a tool. Each skill arrives as its body, or the run is refused.
 */
import type { AgentCapabilityGrantV1 } from "@cognia/agent-config-types/agent-capability-grant"
import type { Skill } from "@cognia/agent-config-types"
import { listSkillRecordingSources } from "@/lib/db/skill-recordings"
import { listEnabledSkillsByIds, listSkillsByIds } from "@/lib/db/skills"
import type { WorkspaceCapabilityScope } from "@/lib/db/workspace-capabilities"
import { preparePersonalDerivedHistory } from "@/lib/execution/personal-visibility"
import { resolveBuiltinSkillIdentity } from "./built-in-catalog"
import { loadBuiltInSkillStates } from "./built-in-states"
import { resolvePluginSkills } from "./character-skills"
import { ChosenSkills } from "./chosen-skills"
import { builtInDescriptorSkill, resolveSkillDelivery } from "./delivery"
import { listRuntimeResources, renderSkillWithResources } from "./runtime-loader"

export interface ChosenSkillBodies {
  /** Every body, ready for the system prompt. Empty when nothing was chosen. */
  text: string
  /** The ids whose bodies `text` carries. */
  skillIds: string[]
}

/** @throws ChosenSkillError naming every skill that cannot be given to this run. */
export async function readChosenSkillBodies(
  grant: NonNullable<AgentCapabilityGrantV1["skills"]>,
  run: { sessionId?: string; executionRunId?: string; scope?: WorkspaceCapabilityScope }
): Promise<ChosenSkillBodies> {
  const chosen = new ChosenSkills(grant.add ?? [])
  const bodies = new Map<string, Skill>()
  const permitted = (id: string) =>
    [grant.only, grant.restrictTo].every((list) => !list || new ChosenSkills(list).has(id))
  const ids = chosen.ids.filter((id) => {
    if (!permitted(id)) chosen.refuse(id, "not_permitted")
    return permitted(id)
  })

  const builtIns = ids.filter((id) => resolveBuiltinSkillIdentity(id))
  if (builtIns.length > 0) {
    const states = await loadBuiltInSkillStates(run.scope)
    const delivery = resolveSkillDelivery({
      skillStates: states.effective,
      explicitSkillIds: builtIns,
    })
    for (const entry of delivery.unavailable) {
      const disabled = states.effective[entry.bundleId] !== "enabled"
      chosen.refuse(
        entry.bundleId,
        disabled ? "disabled" : "unavailable",
        disabled ? {} : { detail: entry.reason }
      )
    }
    for (const entry of [...delivery.injected, ...delivery.catalog, ...delivery.explicit])
      if (chosen.has(entry.bundleId))
        bodies.set(entry.storageId, await builtInDescriptorSkill(entry))
  }

  const plugins = resolvePluginSkills(ids, () => true)
  for (const { id, name } of plugins.managed) chosen.refuse(id, "managed", { name })
  for (const { id, name } of plugins.unreachable) chosen.refuse(id, "unreadable", { name })
  for (const { readContent, ...row } of plugins.usable) {
    const content = await readContent()
    if (content === undefined) chosen.refuse(row.id, "unreadable", { name: row.name })
    else bodies.set(row.id, { ...row, content })
  }

  const known = new Set([...builtIns, ...bodies.keys()])
  const library = await listEnabledSkillsByIds(
    chosen.unexplained.filter((id) => !known.has(id)),
    run.scope
  )
  const recorded = library.flatMap((skill) => (skill.source === "generated" ? [skill.id] : []))
  const sources = recorded.length > 0 ? await listSkillRecordingSources(recorded) : new Map()
  for (const skill of library) {
    if (skill.source === "generated") {
      // A recorded skill is history: the run may only read it as it may read that.
      const source = sources.get(skill.id)
      const text = JSON.stringify(skill)
      const visible = await preparePersonalDerivedHistory(
        run.sessionId,
        [{ id: `recorded-skill:${skill.id}`, text }],
        {
          sessionId: source?.sessionId,
          runIds: source?.kind === "run" ? [source.runId] : undefined,
          executionRunId: run.executionRunId,
          legacyOwnerArtifact: true,
        }
      )
      if (visible.messages[0].text !== text) {
        chosen.refuse(skill.id, "private")
        continue
      }
    }
    if (skill.kind === "workflow") {
      chosen.refuse(skill.id, "unavailable", {
        name: skill.name,
        detail: "it runs a workflow, and this run has no tools",
      })
      continue
    }
    bodies.set(skill.id, skill)
  }

  const missing = chosen.unexplained.filter((id) => !known.has(id) && !bodies.has(id))
  for (const row of await listSkillsByIds(missing))
    chosen.refuse(row.id, "disabled", { name: row.name })

  const texts: string[] = []
  const skillIds: string[] = []
  for (const [id, skill] of bodies) {
    // Files nothing can open are left out of the list, not advertised.
    const resources = (await listRuntimeResources(id).catch(() => [])).filter((file) => file.inline)
    texts.push(renderSkillWithResources(skill, resources))
    skillIds.push(id)
    chosen.deliver(id)
  }
  chosen.assertDelivered()
  return { text: texts.join("\n\n"), skillIds }
}
