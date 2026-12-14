/**
 * The built-in seeds feature modules contribute (ADR-0250 §14
 * `builtinSeeds`). A module that ships built-in rows declares the file that
 * writes them in its manifest; the generated registry
 * (`lib/modules/generated/builtin-seeds.ts`) lists one lazy import per module,
 * and this loader runs them, so the data layer never imports a module's
 * catalog itself. `./seed.ts` runs what it returns beside the data layer's own
 * seeds and fingerprints their revisions.
 *
 * Unlike the other contribution loaders, a contribution that fails to load,
 * or exports a malformed seed, fails the whole load rather than being left
 * out: the seed fingerprint covers every seed, so a pass that skipped one
 * would record it as done and never retry it. A failed load is forgotten, and
 * the next call (the next database open) tries again. A successful load is
 * kept for the life of the process, as the imports themselves are. An
 * `experimental` module contributes nothing.
 */

import type {
  BuiltInSeed,
  BuiltInSeedPhase,
  ModuleBuiltinSeedsEntry,
} from "@/lib/modules/manifest-types"
import { MODULE_BUILTIN_SEEDS } from "@/lib/modules/generated/builtin-seeds"

/** `BuiltInSeedPhase`, in the order one seeding pass runs them. */
export const BUILT_IN_SEED_PHASES: readonly BuiltInSeedPhase[] = [
  "catalog",
  "references",
  "reconcile",
]

/** One loaded seed and the module that contributed it. */
export interface ContributedBuiltInSeed {
  module: string
  seed: BuiltInSeed
}

const SEED_ID = /^[a-z][a-z0-9-]*$/

let entries: readonly ModuleBuiltinSeedsEntry[] = MODULE_BUILTIN_SEEDS
let loaded: Promise<readonly ContributedBuiltInSeed[]> | null = null

/** The problem with one exported seed, or `null` when it is well formed. */
function seedProblem(seed: unknown): string | null {
  if (!seed || typeof seed !== "object") return "a seed is not an object"
  const { id, phase, revision, run } = seed as Partial<Record<keyof BuiltInSeed, unknown>>
  if (typeof id !== "string" || !SEED_ID.test(id))
    return `seed id ${JSON.stringify(id)} is not kebab-case`
  if (!BUILT_IN_SEED_PHASES.includes(phase as BuiltInSeedPhase))
    return `seed "${id}" has phase ${JSON.stringify(phase)}, not one of ${BUILT_IN_SEED_PHASES.join(", ")}`
  if (revision !== undefined && typeof revision !== "function")
    return `seed "${id}" has a revision that is not a function`
  if (typeof run !== "function") return `seed "${id}" has no run function`
  return null
}

async function loadEntry(entry: ModuleBuiltinSeedsEntry): Promise<ContributedBuiltInSeed[]> {
  let seeds: unknown
  try {
    seeds = (await entry.load()).builtInSeeds
  } catch (error) {
    throw new Error(`built-in seeds of module "${entry.module}" failed to load: ${String(error)}`, {
      cause: error,
    })
  }
  if (!Array.isArray(seeds))
    throw new Error(`built-in seeds of module "${entry.module}" export no builtInSeeds list`)
  const ids = new Set<string>()
  return seeds.map((seed: unknown) => {
    const problem = seedProblem(seed)
    if (problem) throw new Error(`built-in seeds of module "${entry.module}": ${problem}`)
    const { id } = seed as BuiltInSeed
    if (ids.has(id))
      throw new Error(`built-in seeds of module "${entry.module}" name seed "${id}" twice`)
    ids.add(id)
    return { module: entry.module, seed: seed as BuiltInSeed }
  })
}

/**
 * Every active module's seeds, in registry (module id) order and, within a
 * module, in the order its file lists them. Rejects when any contribution
 * fails to load or is malformed.
 */
export function loadModuleBuiltInSeeds(): Promise<readonly ContributedBuiltInSeed[]> {
  if (loaded) return loaded
  const due = entries.filter((entry) => entry.stage !== "experimental")
  const pending = Promise.all(due.map(loadEntry)).then((lists) => lists.flat())
  loaded = pending
  pending.catch(() => {
    if (loaded === pending) loaded = null
  })
  return pending
}

/** Replace the registry the loader reads, and forget what it loaded. */
export function __setModuleBuiltInSeedsForTesting(
  next: readonly ModuleBuiltinSeedsEntry[] | null
): void {
  entries = next ?? MODULE_BUILTIN_SEEDS
  loaded = null
}
