"use client"

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { listSkillsByIds, resolveEffectiveSkills, type EffectiveSkillRef } from "@/lib/db/skills"
import type { ChosenSkillRefusalReason } from "@/lib/skills/chosen-skills"
import type { Skill } from "@cognia/agent-config-types"

import { usePluginSkillsById } from "./use-plugin-skills"

/** A resolved effective-skill entry with the fields a chip or badge shows. */
export interface EffectiveSkillItem extends EffectiveSkillRef {
  skill: Pick<Skill, "id" | "name" | "description">
  /** A chat skill (Dexie row) or a skill an enabled plugin contributes. */
  origin: "chat" | "plugin"
  /** Why the next send would be refused over this one. */
  unavailable?: Extract<ChosenSkillRefusalReason, "managed" | "not_found">
}

export interface EffectiveSkillsView {
  /** All resolved entries (character ∪ ephemeral, deduped), hydrated + tagged. */
  items: EffectiveSkillItem[]
  /** Count of entries that will actually be injected (not inert). */
  activeCount: number
  /** Total resolved entries (active + inert). */
  totalCount: number
}

/**
 * Hydrate + tag the effective skill set for a chat surface. Wraps the shared
 * `resolveEffectiveSkills` precedence (the same one `build-options` uses on
 * the send path) and looks up each row from Dexie, so the composer chips and
 * the per-session badge render exactly what the next send will inject —
 * including which attachments are inert because the session disabled them.
 *
 * An attachment that no longer exists (its skill was deleted, or its plugin
 * disabled) stays in `items` as `unavailable`: the send is refused over it, so
 * there has to be something to remove. The character's own stale ids are left out.
 */
export function useEffectiveSkills(input: {
  characterSkillIds?: readonly string[]
  ephemeralSkillIds?: readonly string[]
  disabledIds?: readonly string[]
}): EffectiveSkillsView {
  const refs = useMemo(
    () =>
      resolveEffectiveSkills({
        characterSkillIds: input.characterSkillIds,
        ephemeralSkillIds: input.ephemeralSkillIds,
        disabledIds: input.disabledIds,
      }),
    [input.characterSkillIds, input.ephemeralSkillIds, input.disabledIds]
  )
  const ids = refs.map((r) => r.id)
  const idsKey = ids.join(",")
  // Tagged with what was asked: after a new pick this is still the answer to the
  // previous ids for a moment, which must not read as "does not exist".
  const live = useLiveQuery(
    async () => ({ idsKey, rows: ids.length > 0 ? await listSkillsByIds(ids) : [] }),
    [idsKey]
  )
  // A picked plugin skill carries its registry id, not a Dexie id; without
  // this lookup its chip would vanish although the send still injects it.
  const pluginSkills = usePluginSkillsById()

  return useMemo(() => {
    const rows = live?.rows ?? []
    const byId = new Map(rows.map((s) => [s.id, s]))
    const items = refs
      .map((r): EffectiveSkillItem | null => {
        const skill = byId.get(r.id)
        if (skill) return { ...r, skill, origin: "chat" }
        const plugin = pluginSkills.get(r.id)
        if (plugin)
          return {
            ...r,
            skill: { id: plugin.id, name: plugin.name, description: plugin.description },
            origin: "plugin",
            ...(plugin.unavailable ? { unavailable: plugin.unavailable } : {}),
          }
        return r.source === "ephemeral" && live?.idsKey === idsKey
          ? { ...r, skill: { id: r.id, name: r.id }, origin: "chat", unavailable: "not_found" }
          : null
      })
      .filter((r): r is EffectiveSkillItem => r != null)
    return {
      items,
      activeCount: items.filter((i) => !i.inert && !i.unavailable).length,
      totalCount: items.length,
    }
  }, [refs, live, idsKey, pluginSkills])
}
