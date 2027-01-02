/** @jest-environment jsdom */
// Coverage for the pet Dexie layer (ADR-0273): skin bindings and the state row.

import { createRecreatedDbTestFixture } from "./test-fixture"
import {
  deletePetBinding,
  emptyPetState,
  getPetBinding,
  getPetState,
  readPetStateRow,
  listPetBindings,
  listPetBindingsWithCharacters,
  updatePetState,
  upsertPetBinding,
} from "./pet"
import { getDb } from "./schema"
import type { PetCharacterBinding } from "@cognia/plugin-contract/types/pet/index"
import type { Character } from "@cognia/agent-config-types"

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  await dbFixture.restore()
  await Promise.all([getDb().petCharacterBindings.clear(), getDb().petState.clear()])
})

describe("bindings", () => {
  function binding(characterId: string, partial: Partial<PetCharacterBinding> = {}) {
    return { characterId, updatedAt: new Date(1000).toISOString(), ...partial }
  }

  it("upserts, reads, lists newest-first, and deletes", async () => {
    await upsertPetBinding(binding("c1", { updatedAt: new Date(1).toISOString(), species: "cat" }))
    await upsertPetBinding(binding("c2", { updatedAt: new Date(2).toISOString(), species: "owl" }))
    expect(await getPetBinding("c1")).toMatchObject({ species: "cat" })
    expect((await listPetBindings()).map((b) => b.characterId)).toEqual(["c2", "c1"])
    await deletePetBinding("c1")
    expect(await getPetBinding("c1")).toBeUndefined()
  })

  it("stamps a binding written without a time", async () => {
    const stored = await upsertPetBinding(binding("c3", { updatedAt: "" }))
    expect(Date.parse(stored.updatedAt)).toBeGreaterThan(0)
    expect(await getPetBinding("c3")).toEqual(stored)
  })
})

describe("bindings with characters", () => {
  it("returns the bindable characters alongside every binding", async () => {
    const character = {
      id: "char-pet-test",
      name: "Pet Test Character",
      createdAt: 1,
      updatedAt: 1,
    } as unknown as Character
    await getDb().characters.put(character)
    await upsertPetBinding({
      characterId: "char-pet-test",
      updatedAt: new Date(1).toISOString(),
      species: "cat",
    })
    const { characters, bindings } = await listPetBindingsWithCharacters()
    expect(characters.map((c) => c.id)).toContain("char-pet-test")
    expect(bindings).toEqual([expect.objectContaining({ characterId: "char-pet-test" })])
  })
})

describe("pet state", () => {
  const inactiveDelivery = {
    pushLedger: { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null },
    watchList: [],
    declinedTopics: [],
    deliveryLedger: { day: "", counts: {} },
    stoppedSources: [],
  }

  it("reads an empty row before anything is written", async () => {
    expect(await getPetState()).toEqual(emptyPetState(0))
    expect(await getDb().petState.count()).toBe(0)
  })

  it("writes a change with the given time and keeps the singleton id", async () => {
    const next = await updatePetState((current) => ({ ...current, dndUntil: 5_000 }), 1_000)
    expect(next).toEqual({
      id: "pet",
      characterId: null,
      conversationId: null,
      ...inactiveDelivery,
      dndUntil: 5_000,
      updatedAt: 1_000,
    })
    expect(await getPetState()).toEqual(next)
  })

  it("leaves the row untouched when the change returns it unchanged", async () => {
    await updatePetState((current) => ({ ...current, dndUntil: 5_000 }), 1_000)
    const same = await updatePetState((current) => current, 2_000)
    expect(same.updatedAt).toBe(1_000)
    expect((await getPetState()).updatedAt).toBe(1_000)
  })

  it("fills the fields a stored row lacks from the empty state", async () => {
    await getDb().petState.put({ id: "pet", dndUntil: 7, updatedAt: 3 } as never)
    expect(await getPetState()).toEqual({
      id: "pet",
      characterId: null,
      conversationId: null,
      ...inactiveDelivery,
      dndUntil: 7,
      updatedAt: 3,
    })
    expect(readPetStateRow(undefined)).toEqual(emptyPetState(0))
  })

  it("serializes concurrent changes so neither is lost", async () => {
    await Promise.all([
      updatePetState((current) => ({ ...current, dndUntil: (current.dndUntil ?? 0) + 1 })),
      updatePetState((current) => ({ ...current, dndUntil: (current.dndUntil ?? 0) + 1 })),
    ])
    expect((await getPetState()).dndUntil).toBe(2)
  })
})
