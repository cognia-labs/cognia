// Idempotent first-run seeder for the built-in rows of a local database.
//
// Called once per process from `getDb()` (lazy import to avoid the cycle
// schema → seed → characters/teams → schema). Every seed uses stable ids, so
// reseeding is safe and never duplicates rows.
//
// The data layer seeds only the tables it owns outright: the built-in
// characters and teams. Every other built-in catalog is a module's
// contribution (ADR-0250 §14 `builtinSeeds`), collected through the generated
// registry by `./module-seeds.ts`, so this file imports no module.
//
// A deterministic fingerprint over the seeds' revisions and the schema version
// is persisted in `storageLayout` under `SEED_STATE_MARKER_ID`. On
// steady-state restarts where neither the schema nor any built-in catalog
// changed, boot skips every seed, the workflow publication reconciliation
// scan included.

import type { BuiltInSeed } from "@/lib/modules/manifest-types"
import { getBuiltinCharacterPack } from "./builtin-character-pack"
import { seedBuiltInCharacters } from "./characters"
import {
  BUILT_IN_SEED_PHASES,
  loadModuleBuiltInSeeds,
  type ContributedBuiltInSeed,
} from "./module-seeds"
import { CURRENT_SCHEMA_VERSION, getDb, type CogniaDB } from "./schema"
import { seedBuiltInTeams } from "./teams"

/** Marker row stored in `storageLayout` once built-ins & publications are reconciled. */
export const SEED_STATE_MARKER_ID = "builtin-seed-v1"

const BUILT_IN_TEAMS_REVISION = "teams-v1:brainstorm,research_squad,doc_polishers,code_review_pair"

/** The data layer's own seeds' owner, in a seed's `<owner>.<id>` key. */
const DATA_LAYER = "db"

/**
 * The seeds of the tables the data layer owns. The built-in team references
 * built-in character ids, so it seeds once the catalogs are in.
 */
const DATA_LAYER_SEEDS: readonly BuiltInSeed[] = [
  {
    id: "characters",
    phase: "catalog",
    revision() {
      const pack = getBuiltinCharacterPack()
      return pack
        ? `chars:${pack.version}:${pack.characters.map((c) => `${c.localId}:${c.name}`).join(",")}`
        : "chars:none"
    },
    run: () => seedBuiltInCharacters(),
  },
  {
    id: "teams",
    phase: "references",
    revision: () => BUILT_IN_TEAMS_REVISION,
    run: () => seedBuiltInTeams(),
  },
]

/**
 * Where the revisions of the seeds that predate module contributions sit in
 * the fingerprint, by `<owner>.<id>`: the order the data layer's seeder
 * joined them in when it imported each catalog itself. Keeping it keeps the
 * fingerprint of an unchanged build byte-identical, so moving a seed into its
 * module's manifest does not reseed every existing database. Frozen: a new
 * seed's revision follows these, in data-layer then registry order, and
 * joining the fingerprint already reseeds once. Never add to this list.
 */
const HISTORICAL_FINGERPRINT_ORDER: readonly string[] = [
  "db.characters",
  "skills.catalog",
  "presets.catalog",
  "workflow.templates",
  "goal.templates",
  "db.teams",
]

interface BuiltInSeedMarker {
  id: typeof SEED_STATE_MARKER_ID
  fingerprint: string
  schemaVersion: number
  seededAt: number
}

let cachedFingerprint: { from: readonly ContributedBuiltInSeed[]; fingerprint: string } | null =
  null

function fnv1a32(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, "0")
}

/** The data layer's seeds, then every active module's, each with its key. */
function allSeeds(
  contributed: readonly ContributedBuiltInSeed[]
): readonly (ContributedBuiltInSeed & { key: string })[] {
  return [...DATA_LAYER_SEEDS.map((seed) => ({ module: DATA_LAYER, seed })), ...contributed].map(
    (entry) => ({ ...entry, key: `${entry.module}.${entry.seed.id}` })
  )
}

/** The fingerprint parts of `seeds`: the historical ones in their order, then the rest. */
function fingerprintParts(seeds: ReturnType<typeof allSeeds>): string[] {
  const rank = (key: string) => {
    const index = HISTORICAL_FINGERPRINT_ORDER.indexOf(key)
    return index === -1 ? HISTORICAL_FINGERPRINT_ORDER.length : index
  }
  const revised = seeds.filter(({ seed }) => seed.revision !== undefined)
  // A stable sort keeps the seeds outside the historical list in collection order.
  const ordered = revised
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank(a.entry.key) - rank(b.entry.key) || a.index - b.index)
  return ordered.map(({ entry }) => entry.seed.revision!())
}

/**
 * Deterministic fingerprint of every built-in catalog this build seeds: the
 * schema version and each seed's revision. Any addition, removal, or version
 * bump in a catalog, or a seed that joins or leaves, invalidates the skip gate
 * automatically. Rejects when a module's seeds fail to load.
 */
export async function computeBuiltInSeedFingerprint(): Promise<string> {
  const contributed = await loadModuleBuiltInSeeds()
  if (cachedFingerprint?.from === contributed) return cachedFingerprint.fingerprint
  const parts = [`schema:${CURRENT_SCHEMA_VERSION}`, ...fingerprintParts(allSeeds(contributed))]
  const fingerprint = `v1:${fnv1a32(parts.join("|"))}:${parts.length}`
  cachedFingerprint = { from: contributed, fingerprint }
  return fingerprint
}

/**
 * Drop the persisted seed skip marker so the next `seedBuiltIns()` (or boot)
 * re-runs every built-in seed, the workflow publication reconciliation
 * included. Call after full backup restores or destructive database clears.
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
  /** Bypass the steady-state skip marker and run every seed. */
  force?: boolean
}

/**
 * Run every built-in seed, phase by phase (`BuiltInSeedPhase`): the catalogs
 * concurrently, as none of them reference each other, then the rows that
 * reference them (the built-in teams), then the reconciliations (workflow
 * publications). A seed that throws fails the pass before the marker is
 * written, so the next open retries it.
 *
 * When the database already carries a matching `SEED_STATE_MARKER_ID` for this
 * build's catalog fingerprint and schema version (and `force` is not set), the
 * call returns immediately without scanning or writing any data tables.
 */
export async function seedBuiltIns(options: SeedBuiltInsOptions = {}): Promise<void> {
  const db = getDb()
  const markers = db.table<BuiltInSeedMarker, string>("storageLayout")
  const contributed = await loadModuleBuiltInSeeds()
  const fingerprint = await computeBuiltInSeedFingerprint()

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

  const seeds = allSeeds(contributed)
  for (const phase of BUILT_IN_SEED_PHASES)
    await Promise.all(
      seeds.filter(({ seed }) => seed.phase === phase).map(({ seed }) => seed.run(db))
    )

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
