import type { Skill } from "@cognia/agent-config-types"

/** The fields a skill's own source defines, as a parsed draft carries them. */
const SKILL_SOURCE_FIELDS = [
  "description",
  "compatibility",
  "metadata",
  "invocationPolicy",
  "context",
  "agent",
  "frontmatterExtensions",
  "codexOpenAiYaml",
  "content",
  "allowedTools",
  "tags",
] as const satisfies readonly (keyof Skill)[]

type SkillSourceField = (typeof SKILL_SOURCE_FIELDS)[number]

/**
 * The fields a skill's own source defines: its SKILL.md frontmatter and body,
 * and the Codex `openai.yaml` beside it. A write from a parsed draft takes
 * every one of them, absent ones included, so a key the source dropped leaves
 * the row too. One list, because writers that each listed these by hand
 * drifted: none kept `context` or `agent`, so a `context: fork` skill was saved
 * (and re-synced) as an inline one.
 */
export function skillSourceFields(
  draft: Pick<Skill, "content"> & Partial<Pick<Skill, SkillSourceField>>
): Pick<Skill, "content"> & Partial<Pick<Skill, SkillSourceField>> {
  const fields: Partial<Pick<Skill, SkillSourceField>> = {}
  for (const field of SKILL_SOURCE_FIELDS) {
    ;(fields as Record<string, unknown>)[field] = draft[field]
  }
  return fields as Pick<Skill, "content"> & Partial<Pick<Skill, SkillSourceField>>
}
