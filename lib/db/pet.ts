// Dexie access for the desktop pet (ADR-0273): the per-Character skin
// bindings and the pet's one state row. Nothing here is mirrored to a paired
// device; the remote pet page reads the live `pet_get` snapshot instead.

import type { Character } from "@cognia/agent-config-types"
import {
  PET_STATE_ID,
  type PetCharacterBinding,
  type PetState,
} from "@cognia/plugin-contract/types/pet/index"
import { getDb } from "./schema"

// ── Character bindings ───────────────────────────────────────────────────────

export async function getPetBinding(characterId: string): Promise<PetCharacterBinding | undefined> {
  return getDb().petCharacterBindings.get(characterId)
}

/** Store a binding, stamping `updatedAt` when the caller left it empty. */
export async function upsertPetBinding(binding: PetCharacterBinding): Promise<PetCharacterBinding> {
  const next = binding.updatedAt ? binding : { ...binding, updatedAt: new Date().toISOString() }
  await getDb().petCharacterBindings.put(next)
  return next
}

export async function deletePetBinding(characterId: string): Promise<void> {
  await getDb().petCharacterBindings.delete(characterId)
}

export async function listPetBindings(): Promise<PetCharacterBinding[]> {
  return getDb().petCharacterBindings.orderBy("updatedAt").reverse().toArray()
}

export interface PetBindingsWithCharacters {
  /** Every character a session can bind, each showing its effective profile. */
  characters: Character[]
  bindings: PetCharacterBinding[]
}

/**
 * What the binding editor lists: the characters and their bindings in one
 * read, so it renders one loading state instead of two.
 *
 * Characters come through `listResolvedCharacters`, not the raw table: that
 * includes pack characters and resolves a variant's effective name. Imported
 * lazily so the pet's other callers of this module do not load the character
 * and pack registries.
 */
export async function listPetBindingsWithCharacters(): Promise<PetBindingsWithCharacters> {
  const { listResolvedCharacters } = await import("./characters")
  const [characters, bindings] = await Promise.all([listResolvedCharacters(), listPetBindings()])
  return { characters, bindings }
}

// ── Pet state ────────────────────────────────────────────────────────────────

/** The row as stored, or a fresh one when nothing was written yet. */
export async function getPetState(): Promise<PetState> {
  return readPetStateRow(await getDb().petState.get(PET_STATE_ID))
}

/** A stored row with any field it lacks filled from the empty state. */
export function readPetStateRow(row: Partial<PetState> | undefined): PetState {
  return { ...emptyPetState(row?.updatedAt ?? 0), ...row, id: PET_STATE_ID }
}

export function emptyPetState(updatedAt: number): PetState {
  return {
    id: PET_STATE_ID,
    characterId: null,
    conversationId: null,
    dndUntil: null,
    pushLedger: { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null },
    watchList: [],
    declinedTopics: [],
    deliveryLedger: { day: "", counts: {} },
    stoppedSources: [],
    updatedAt,
  }
}

/**
 * Change the row inside one transaction: `change` sees the latest stored row
 * and returns the next one, or the same object to leave it untouched.
 */
export async function updatePetState(
  change: (current: PetState) => PetState,
  now = Date.now()
): Promise<PetState> {
  const db = getDb()
  return db.transaction("rw", db.petState, async () => {
    const current = readPetStateRow(await db.petState.get(PET_STATE_ID))
    const next = change(current)
    if (next === current) return current
    const stored: PetState = { ...next, id: PET_STATE_ID, updatedAt: now }
    await db.petState.put(stored)
    return stored
  })
}
