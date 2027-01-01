/**
 * What "used" means for a skill: its body reached the model. Listing it in a
 * catalog, resolving it for a run, or failing to read it is not a use.
 */
import { recordPluginSkillUsage } from "@/lib/db/plugin-skill-usage"
import { recordSkillUsage } from "@/lib/db/skills"
import { getSkillEntry } from "@/lib/plugin/registries/skill-registry"

/** Plugin skills have no library row; their counters live in their own table. */
async function recordUses(ids: string[]): Promise<void> {
  const pluginIds = new Map<string, string>()
  const plugin: string[] = []
  const library: string[] = []
  for (const id of ids) {
    const entry = getSkillEntry(id)
    ;(entry ? plugin : library).push(id)
    if (entry?.pluginId) pluginIds.set(id, entry.pluginId)
  }
  await Promise.all([
    library.length > 0 ? recordSkillUsage(library) : undefined,
    plugin.length > 0 ? recordPluginSkillUsage(plugin, pluginIds) : undefined,
  ])
}

/**
 * One turn can resolve its options twice, retry on another engine, and load a
 * skill again after each. Only the latest turn of a session can still do that.
 */
const countedThisTurn = new Map<string, { turnId: string; ids: Set<string> }>()
const MAX_TRACKED_SESSIONS = 256

/**
 * Count skills whose body was delivered, once per turn and skill. Without a
 * turn there is nothing to compare with, so the caller counts each once itself.
 */
export async function countDeliveredSkills(
  turn: { sessionId: string; turnId?: string },
  ids: Iterable<string>,
  record: (ids: string[]) => Promise<void> = recordUses
): Promise<void> {
  let fresh = [...new Set(ids)]
  if (turn.turnId !== undefined) {
    let counted = countedThisTurn.get(turn.sessionId)
    if (counted?.turnId !== turn.turnId) counted = { turnId: turn.turnId, ids: new Set() }
    fresh = fresh.filter((id) => !counted.ids.has(id))
    for (const id of fresh) counted.ids.add(id)
    countedThisTurn.delete(turn.sessionId)
    countedThisTurn.set(turn.sessionId, counted)
    if (countedThisTurn.size > MAX_TRACKED_SESSIONS)
      countedThisTurn.delete(countedThisTurn.keys().next().value!)
  }
  if (fresh.length > 0) await record(fresh)
}
