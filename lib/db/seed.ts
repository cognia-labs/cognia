// Idempotent first-run seeder for built-in characters, skills, and teams.
//
// Called once per process from `getDb()` (lazy import to avoid the cycle
// schema → seed → characters/skills/teams → schema). Each seeder uses stable
// ids and `bulkPut`, so reseeding is safe and never duplicates rows.
//
// A deterministic fingerprint over the shipped built-in catalogs and the schema
// version is persisted in `storageLayout` under `SEED_STATE_MARKER_ID`. On
// steady-state restarts where neither the schema nor any built-in catalog
// changed, boot skips all 6 seeders and the 4-table publication reconciliation
// scan entirely.

import { BUILT_IN_PRESET_IDS } from "@/lib/presets/built-ins"
import { BUILT_IN_SKILL_CATALOG } from "@/lib/skills/built-in-catalog"
import {
  buildBuiltInWorkflowTemplates,
  seedBuiltInWorkflowTemplates,
} from "@/lib/workflow/definition/seed"
import { BUILTIN_GOAL_TEMPLATES, seedGoalTemplates } from "@/lib/goal/seed-templates"
import { getBuiltinCharacterPack } from "./builtin-character-pack"
import { seedBuiltInCharacters } from "./characters"
import { seedBuiltInPresets } from "./prompt-presets"
import { CURRENT_SCHEMA_VERSION, getDb, type CogniaDB } from "./schema"
import { seedBuiltInSkills } from "./skills"
import { seedBuiltInTeams } from "./teams"

/** Marker row stored in `storageLayout` once built-ins & publications are reconciled. */
export const SEED_STATE_MARKER_ID = "builtin-seed-v1"

const BUILT_IN_TEAMS_REVISION = "teams-v1:brainstorm,research_squad,doc_polishers,code_review_pair"

interface BuiltInSeedMarker {
  id: typeof SEED_STATE_MARKER_ID
  fingerprint: string
  schemaVersion: number
  seededAt: number
}

let cachedFingerprint: string | null = null

function fnv1a32(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

/**
 * Deterministic fingerprint of every built-in catalog shipped by this build.
 * Any addition, removal, or version bump in built-in characters, skills,
 * presets, workflow templates, goal templates, teams, or schema version
 * invalidates the skip gate automatically.
 */
export function computeBuiltInSeedFingerprint(): string {
  if (cachedFingerprint) return cachedFingerprint
  const charPack = getBuiltinCharacterPack()
  const charsPart = charPack
    ? `chars:${charPack.version}:${charPack.characters.map((c) => `${c.localId}:${c.name}`).join(",")}`
    : "chars:none"
  const parts = [
    `schema:${CURRENT_SCHEMA_VERSION}`,
    charsPart,
    `skills:${BUILT_IN_SKILL_CATALOG.map(
      (s) => `${s.id}:${s.canonicalId}:${s.delivery}:${s.resourceManifest?.length ?? 0}`
    ).join(",")}`,
    `presets:${[...BUILT_IN_PRESET_IDS].join(",")}`,
    `workflows:${buildBuiltInWorkflowTemplates()
      .map((w) => `${w.id}:${w.updatedAt}:${w.nodes.length}`)
      .join(",")}`,
    `goals:${BUILTIN_GOAL_TEMPLATES.map((g) => g.id).join(",")}`,
    BUILT_IN_TEAMS_REVISION,
  ]
  cachedFingerprint = `v1:${fnv1a32(parts.join("|"))}:${parts.length}`
  return cachedFingerprint
}

/**
 * Drop the persisted seed skip marker so the next `seedBuiltIns()` (or boot)
 * re-runs all built-in seeders and `reconcileWorkflowPublications()`. Call
 * after full backup restores or destructive database clears.
 */
export async function invalidateBuiltInSeedState(database?: CogniaDB): Promise<void> {
  const db = database ?? getDb()
  try {
    await db.table<BuiltInSeedMarker, string>("storageLayout").delete(SEED_STATE_MARKER_ID)
  } catch {
    // Best-effort — a closed or uninitialized database will re-seed anyway.
  }
}

export interface SeedBuiltInsOptions {
  /** Bypass the steady-state skip marker and run every seeder + reconciler. */
  force?: boolean
}

/**
 * Run all built-in seeders. Skills, characters, presets, and workflow
 * templates seed in parallel — none of them reference each other. Teams seed
 * after because the built-in team references built-in character ids.
 *
 * When the database already carries a matching `SEED_STATE_MARKER_ID` for this
 * build's catalog fingerprint and schema version (and `force` is not set), the
 * call returns immediately without scanning or writing any data tables.
 */
export async function seedBuiltIns(options: SeedBuiltInsOptions = {}): Promise<void> {
  const db = getDb()
  const markers = db.table<BuiltInSeedMarker, string>("storageLayout")
  const fingerprint = computeBuiltInSeedFingerprint()

  if (!options.force) {
    try {
      const marker = await markers.get(SEED_STATE_MARKER_ID)
      if (
        marker &&
        marker.fingerprint === fingerprint &&
        marker.schemaVersion === CURRENT_SCHEMA_VERSION
      ) {
        return
      }
    } catch {
      // Fall through to full seeding if the marker read fails.
    }
  }

  await Promise.all([
    seedBuiltInCharacters(),
    seedBuiltInSkills(),
    seedBuiltInPresets(),
    seedBuiltInWorkflowTemplates(),
    seedGoalTemplates(),
  ])
  await seedBuiltInTeams()
  const { reconcileWorkflowPublications } =
    await import("@/lib/workflow/publish/publication-lifecycle")
  await reconcileWorkflowPublications()

  try {
    await markers.put({
      id: SEED_STATE_MARKER_ID,
      fingerprint,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      seededAt: Date.now(),
    })
  } catch {
    // Non-fatal: the next restart will simply re-seed idempotently.
  }
}
