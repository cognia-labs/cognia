"use client"

/**
 * Reactive source of `@skill:`-mentionable skills for the general chat
 * composer. Picking a skill from the `@skill:` panel ENABLES it for the
 * session (it becomes an ephemeral skill chip) rather than inserting text —
 * see `composer.tsx`'s `onPickPopoverItem`.
 *
 * Only skills a run here can use are surfaced: the ones on in this workspace,
 * like the composer's skill flyout (`components/chat/skill-picker.tsx`), plus
 * the usable ones enabled plugins contribute (`usePluginSkills`).
 * The list is a thin projection over `listEnabledSkills()`; `useLiveQuery` keeps
 * it current as the user adds / removes / toggles skills in Settings.
 */

import { useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { usePluginSkills } from "@/hooks/skills/use-plugin-skills"
import { listEnabledSkills } from "@/lib/db/skills"

/** Minimal skill shape the `@skill:` picker row needs. */
export interface SkillMentionTarget {
  /** Dexie skill id — toggled into `ephemeralSkillIds` on pick. */
  id: string
  /** Display name shown in the picker row + used for fuzzy match. */
  name: string
  /** Optional one-line description shown as the row's trailing meta. */
  description?: string
}

export function useMentionableSkills(enabled = true): SkillMentionTarget[] {
  // Gate the query so the picker only reads Dexie when the combined `@`
  // composer is actually mounted (parity with the subagent / preset hooks).
  const rows = useLiveQuery(() => (enabled ? listEnabledSkills() : Promise.resolve([])), [enabled])
  // Plugin-contributed skills are mentionable too: the send path resolves
  // their registry ids exactly like it does a chat skill's Dexie id.
  const pluginSkills = usePluginSkills("session", enabled)
  return useMemo(
    () => [
      ...(rows ?? []).map((s) => ({ id: s.id, name: s.name, description: s.description })),
      ...pluginSkills
        .filter((s) => !s.unavailable)
        .map((s) => ({ id: s.id, name: s.name, description: s.description })),
    ],
    [rows, pluginSkills]
  )
}
