// The built-in presets' seed (ADR-0250 §14 `builtinSeeds`). The presets
// manifest names this file; the data layer's boot seeder runs it, and the
// presets section's "Reset to built-ins" action reruns it after a wipe. Both
// hand it the database to write, so presets imports the data layer only for
// its types.

import type { CogniaDB } from "@/lib/db/schema"
import type { BuiltInSeed } from "@/lib/modules/manifest-types"
import { buildBuiltInPresets } from "./built-ins"

/**
 * Idempotent built-in seed. Identified by stable ids so repeat calls never
 * duplicate built-ins or stomp on user-created rows. Re-puts the canonical
 * built-in payload every time, so seed-data improvements (typos, prompt
 * tuning) propagate to existing installs on the next launch. What a person
 * sets on a built-in (favorite, default, order) and its usage stay.
 */
export async function seedBuiltInPresets(db: CogniaDB): Promise<void> {
  const builtIns = buildBuiltInPresets(Date.now())
  await db.transaction("rw", db.promptPresets, async () => {
    const existing = await db.promptPresets.bulkGet(builtIns.map((preset) => preset.id))
    await db.promptPresets.bulkPut(
      builtIns.map((preset, index) => {
        const kept = existing[index]
        if (!kept) return preset
        const { isFavorite, isDefault, sortOrder, usageCount, lastUsedAt, createdAt } = kept
        return { ...preset, isFavorite, isDefault, sortOrder, usageCount, lastUsedAt, createdAt }
      })
    )
  })
}

/**
 * Wipe every preset (built-in and user-created) and reseed the built-ins.
 * Used by the section's "Reset to built-ins" action. The user is expected to
 * confirm in a dialog before reaching this; the helper does no extra
 * confirmation of its own.
 */
export async function resetPresetsToBuiltIns(db: CogniaDB): Promise<void> {
  await db.transaction("rw", db.promptPresets, async () => {
    await db.promptPresets.clear()
  })
  await seedBuiltInPresets(db)
}

/**
 * What the boot seeder runs: the built-in presets, a catalog of their own.
 */
export const builtInSeeds: readonly BuiltInSeed[] = [
  {
    id: "catalog",
    phase: "catalog",
    revision: () => JSON.stringify(buildBuiltInPresets(0)),
    run: seedBuiltInPresets,
  },
]
