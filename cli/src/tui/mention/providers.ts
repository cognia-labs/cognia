/**
 * Candidate sources for the composer's `@` mention popup. Files are synchronous
 * (the directory listing is injected); skills and agents are async (disk + Dexie
 * discovery) and cached after the first load so per-keystroke filtering is cheap.
 *
 * Each source reuses existing discovery/seed code rather than reimplementing it:
 *   - files  → `completeAtPath` (`commands/file-completer.ts`)
 *   - skills → `seedDiskSkills` + `listSkills` (CLI disk import → Dexie)
 *   - agents → `discoverDispatchableAgents` (`agent/discover-agents.ts`): native
 *     `.cognia/agents` + autonomously-reused Claude Code / Codex subagents
 */
import { listSkills as dbListSkills, upsertSkillByCanonicalId } from "@/lib/db/skills"
import type { Skill } from "@cognia/agent-config-types"

import {
  completeAtPath,
  invalidateRepoFileCache,
  searchRepoFiles,
  type ListDir,
} from "../commands/file-completer"
import {
  seedDiskSkills,
  skillOriginLabel,
  skillScanOptionsOf,
  type SkillScanDeps,
} from "../../skill/discover-skills"
import { ensureCliDb } from "../../db/bootstrap"
import { discoverDispatchableAgents, type AgentSummary } from "../../agent/discover-agents"
import { withBuiltinAgents } from "../../agent/builtin-agents"
import { displaySkillName } from "../runtime/active-skills"
import { fuzzyFilter } from "../runtime/fuzzy-filter"
import type { MentionCandidate } from "./types"

export interface MentionProviderDeps extends SkillScanDeps {
  cwd: string
  /** Discovery roots (project + home) for `.cognia/agents`. */
  roots: string[]
  // ── Injectable seams (tests) ──────────────────────────────────────────────
  /** List all skills (defaults to the Dexie reader). */
  listSkills?: () => Promise<Skill[]>
  /** Import on-disk SKILL.md skills before listing (defaults to the seeder). */
  seedSkills?: () => Promise<unknown>
  /** Open the CLI-local Dexie before reads (defaults to {@link ensureCliDb}). */
  ensureDb?: () => Promise<unknown>
  /** List subagents (defaults to disk discovery). */
  listAgents?: () => Promise<AgentSummary[]>
  /** Optional recursive fuzzy file search override (tests); defaults to `searchRepoFiles(cwd, q)`. */
  searchFiles?: (query: string) => string[]
}

export interface MentionProviders {
  /** File path candidates for the given `@` query. Synchronous. */
  files(query: string, listDir: ListDir): MentionCandidate[]
  /** Skill candidates matching `query` (case-insensitive on name/id). */
  skills(query: string): Promise<MentionCandidate[]>
  /** Agent candidates matching `query` (case-insensitive on name/id). */
  agents(query: string): Promise<MentionCandidate[]>
  /** Clear cached skill, agent, and repo-file discovery snapshots (P31). */
  invalidate?: () => void
}

export { skillScanOptionsOf, type SkillScanDeps } from "../../skill/discover-skills"

/**
 * Friendly, space-free mention token for a skill. The Dexie row id is opaque for
 * built-ins (`skill_builtin_im_auto_reply`); the canonical id carries the human
 * slug after its last colon (`builtin:im-auto-reply` → `im-auto-reply`,
 * `cli-disk:project:my-skill` → `my-skill`). Falls back to the raw id when there
 * is no canonical id (legacy custom skills).
 */
export function skillMentionSlug(skill: Skill): string {
  if (!skill.canonicalId) return skill.id
  const fromCanonical = displaySkillName(skill.canonicalId).trim()
  return fromCanonical.length > 0 ? fromCanonical : skill.id
}

function skillToCandidate(skill: Skill): MentionCandidate {
  const origin = skillOriginLabel(skill.canonicalId)
  const slug = skillMentionSlug(skill)
  return {
    kind: "skill",
    id: skill.id,
    label: skill.name,
    hint: skill.description,
    origin,
    slug,
    category: skill.category,
    usageCount: skill.usageCount,
    warning: (skill.validationErrors?.length ?? 0) > 0,
    insert: `@skill:${slug}`,
  }
}

function agentToCandidate(agent: AgentSummary): MentionCandidate {
  return {
    kind: "agent",
    id: agent.id,
    label: agent.name,
    hint: agent.description,
    origin: "agent",
    insert: `@agent:${agent.id}`,
  }
}

/**
 * Build the three mention providers. Skills/agents are loaded once and cached
 * for the lifetime of the returned object (i.e. the `Input` mount).
 */
export function createMentionProviders(deps: MentionProviderDeps): MentionProviders {
  const listAllSkills = deps.listSkills ?? dbListSkills
  const ensureDb = deps.ensureDb ?? (() => ensureCliDb({ home: deps.home }))
  const seedSkills =
    deps.seedSkills ?? (() => seedDiskSkills(skillScanOptionsOf(deps), upsertSkillByCanonicalId))
  const listAllAgents =
    deps.listAgents ?? (async () => withBuiltinAgents(await discoverDispatchableAgents(deps.roots)))

  let skillCache: MentionCandidate[] | null = null
  let agentCache: MentionCandidate[] | null = null
  let generation = 0

  async function loadSkills(): Promise<MentionCandidate[]> {
    if (skillCache) return skillCache
    const request = generation
    try {
      await ensureDb()
      await seedSkills()
      const skills = await listAllSkills()
      if (request !== generation) return []
      skillCache = skills.map(skillToCandidate)
    } catch {
      // Discovery failed (corrupt db, unreadable dir, …) — degrade to empty so
      // the popup still shows files + agents. Don't cache the failure so a later
      // keystroke can retry.
      return []
    }
    return skillCache
  }

  async function loadAgents(): Promise<MentionCandidate[]> {
    if (agentCache) return agentCache
    const request = generation
    try {
      const agents = await listAllAgents()
      if (request !== generation) return []
      agentCache = agents.map(agentToCandidate)
    } catch {
      return []
    }
    return agentCache
  }

  return {
    files(query, listDir) {
      // Single-directory prefix completion (`completeAtPath`) plus recursive
      // `.gitignore`-aware fuzzy search across the repo when `query` is non-empty (P31).
      const direct = completeAtPath(`@${query}`, listDir)
      const recursive =
        query.trim().length > 0 && !query.startsWith("/") && !query.startsWith("~")
          ? (deps.searchFiles ?? ((q: string) => searchRepoFiles(deps.cwd, q)))(query)
          : []
      const seen = new Set<string>(direct)
      const merged = [...direct]
      for (const hit of recursive) {
        if (!seen.has(hit)) {
          seen.add(hit)
          merged.push(hit)
        }
      }
      return merged.map((path) => ({
        kind: "file",
        id: path,
        label: path,
        insert: path,
      }))
    },
    async skills(query) {
      const all = await loadSkills()
      // Fuzzy-rank on name / slug / description so a partial, scattered query
      // surfaces the best match first (an empty query keeps discovery order).
      return fuzzyFilter(all, query, (c) => [c.label, c.slug ?? c.id, c.hint ?? ""])
    },
    async agents(query) {
      const all = await loadAgents()
      return fuzzyFilter(all, query, (c) => [c.label, c.id, c.hint ?? ""])
    },
    invalidate() {
      generation++
      skillCache = null
      agentCache = null
      invalidateRepoFileCache(deps.cwd)
    },
  }
}
