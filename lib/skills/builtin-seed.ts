// The built-in skills' seed (ADR-0250 §14 `builtinSeeds`): the five generic
// style skills and the functional catalog authored under `skills/built-in/`.
// The skills manifest names this file and the data layer's boot seeder runs
// it, so the data layer never imports the catalog.

import type { Skill, SkillCategory, SkillSource, SkillStatus } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import type { BuiltInSeed } from "@/lib/modules/manifest-types"
import { BUILT_IN_SKILL_CATALOG, builtinSkillId, loadBuiltInSkillContent } from "./built-in-catalog"
import { allocateUniqueSkillSlug, deriveSkillSlug } from "./slug"

/**
 * Key-order-independent structural equality for two stored rows. Drops
 * `undefined` fields and sorts object keys recursively so the comparison
 * matches what Dexie would persist. Used to skip redundant built-in reseed
 * writes.
 */
function sameStoredRow(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm)
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, val]) => val !== undefined)
          .sort(([x], [y]) => x.localeCompare(y))
          .map(([k, val]) => [k, norm(val)])
      )
    }
    return v
  }
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b))
}

/**
 * Idempotent built-in seed. New built-ins are inserted; an existing one has
 * its content and category refreshed while the person's status and usage
 * telemetry are kept, and a row that would not change is not written.
 */
export async function seedBuiltInSkills(): Promise<void> {
  const db = getDb()
  const now = Date.now()
  const baseDefaults = {
    isBuiltIn: true,
    source: "builtin" as SkillSource,
    status: "enabled" as SkillStatus,
    syncOrigin: "builtin" as const,
    usageCount: 0,
    createdAt: now,
    updatedAt: now,
  }
  const builtIns: Skill[] = [
    {
      ...baseDefaults,
      id: "skill_builtin_concise",
      name: "Concise answers",
      description: "Replies are short, no preamble, no recap.",
      content:
        "Keep responses short. Skip greetings, recaps of the question, and apologies. Lead with the answer; only add explanation if the user asks for it.",
      tags: ["style"],
      category: "communication",
    },
    {
      ...baseDefaults,
      id: "skill_builtin_step_by_step",
      name: "Step-by-step reasoning",
      description: "Show numbered reasoning before the answer.",
      content:
        "Before giving the final answer, walk through your reasoning as a numbered list. Keep each step to one short sentence. Then state the answer clearly under a `### Answer` heading.",
      tags: ["reasoning"],
      category: "meta",
    },
    {
      ...baseDefaults,
      id: "skill_builtin_cite",
      name: "Cite sources",
      description: "Every factual claim cites where it came from.",
      content:
        "When you state a fact about the world, code, or the user's project, name the source: a file path with line number, a function name, a documentation URL the user shared, or 'I'm inferring this' when you have no source. Never present an inference as established fact.",
      tags: ["accuracy"],
      category: "meta",
    },
    {
      ...baseDefaults,
      id: "skill_builtin_code_review",
      name: "Code review checklist",
      description: "Reviews against correctness, clarity, security, perf.",
      content:
        "When reviewing code, work through this checklist explicitly:\n\n1. **Correctness** — does it do what it claims? Edge cases?\n2. **Clarity** — would a new contributor understand this in a year?\n3. **Security** — input validation, auth boundaries, injection surfaces.\n4. **Performance** — N+1 queries, sync work in hot paths.\n5. **Tests** — what's covered, what isn't.\n\nFor each item, either confirm \"OK\" with a short why, or describe the issue with the file path and line.",
      tags: ["engineering"],
      category: "development",
    },
    {
      ...baseDefaults,
      id: "skill_builtin_plain_english",
      name: "Plain-English explainer",
      description: "Explains technical topics without jargon.",
      content:
        "Explain technical concepts as if to a curious non-specialist. Define every acronym the first time you use it. Prefer concrete analogies to abstract definitions. If you must use a technical term, follow it with a parenthesized one-line definition.",
      tags: ["style"],
      category: "communication",
    },
    // Functional, surface-guidance skills (authored as SKILL.md under
    // skills/built-in/, codegen'd into BUILT_IN_SKILL_CATALOG). Unlike the five
    // generic style skills above, catalog skills declare whether they are
    // enabled by default. Enabled skills still contribute only their compact
    // discovery summary until the model calls load_skill; the full body is not
    // added to every plain chat. The read-merge below preserves user overrides.
    // Seeding is the one place that genuinely needs every body at once, and it
    // runs once per database. The bodies are per-skill chunks now, so this is
    // where they are pulled in rather than at import.
    ...(await Promise.all(
      BUILT_IN_SKILL_CATALOG.map(async (entry): Promise<Skill> => ({
        ...baseDefaults,
        status: (entry.defaultEnabled ? "enabled" : "disabled") as SkillStatus,
        id: builtinSkillId(entry),
        name: entry.name,
        description: entry.description,
        content: await loadBuiltInSkillContent(entry.id),
        tags: entry.tags,
        category: entry.category as SkillCategory | undefined,
        allowedTools: entry.allowedTools,
        canonicalId: `builtin:${entry.id}`,
      }))
    )),
  ]
  const usedBuiltInSlugs = new Set<string>()
  // Use `put` so newly-added defaults are applied to existing rows, but
  // never clobber user-added tags / status overrides on built-ins. Read first,
  // merge defaults, then write.
  for (const seed of builtIns) {
    seed.slug = allocateUniqueSkillSlug(deriveSkillSlug(seed), usedBuiltInSlugs)
    const existing = await db.skills.get(seed.id)
    if (!existing) {
      await db.skills.put(seed)
      continue
    }
    // Preserve user-toggled status & usage telemetry; refresh content/category.
    const merged: Skill = {
      ...seed,
      status: existing.status ?? seed.status,
      usageCount: existing.usageCount ?? 0,
      lastUsedAt: existing.lastUsedAt,
      createdAt: existing.createdAt,
      updatedAt: existing.updatedAt,
    }
    // Skip the write when reseeding would store a byte-identical row, so a
    // settled built-in catalog is a true no-op on every subsequent boot.
    if (sameStoredRow(merged, existing)) continue
    await db.skills.put(merged)
  }
}

/**
 * The built-in skills this build seeds, as the boot seed fingerprint reads
 * them: each catalog entry's id, canonical id, delivery and resource count.
 * The five generic style skills are not named, as they never were: an edit to
 * one reaches an existing database the next time any seed's revision changes.
 */
function builtInSkillSeedRevision(): string {
  return `skills:${BUILT_IN_SKILL_CATALOG.map(
    (s) => `${s.id}:${s.canonicalId}:${s.delivery}:${s.resourceManifest?.length ?? 0}`
  ).join(",")}`
}

/** What the boot seeder runs: the built-in skills, a catalog of their own. */
export const builtInSeeds: readonly BuiltInSeed[] = [
  {
    id: "catalog",
    phase: "catalog",
    revision: builtInSkillSeedRevision,
    run: () => seedBuiltInSkills(),
  },
]
