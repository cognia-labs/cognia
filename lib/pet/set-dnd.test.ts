/** @jest-environment jsdom */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { getPetState } from "@/lib/db/pet"
import { getDb } from "@/lib/db/schema"
import { DEFAULT_PET_DND_MS, MAX_PET_DND_MS } from "./dnd"
import { endPetDnd, startPetDnd, togglePetDnd } from "./set-dnd"

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().petState.clear()
})

describe("pet do not disturb writes", () => {
  it("starts for a length and replaces a running end", async () => {
    await expect(startPetDnd(60_000, 1_000)).resolves.toEqual({ ok: true, dndUntil: 61_000 })
    await expect(startPetDnd(120_000, 2_000)).resolves.toEqual({ ok: true, dndUntil: 122_000 })
    expect((await getPetState()).dndUntil).toBe(122_000)
  })

  it("refuses an invalid length and writes nothing", async () => {
    await expect(startPetDnd(MAX_PET_DND_MS + 1, 1_000)).resolves.toEqual({
      ok: false,
      reason: "invalid-duration",
    })
    expect(await getDb().petState.count()).toBe(0)
  })

  it("ends a running session and leaves an idle row untouched", async () => {
    await startPetDnd(60_000, 1_000)
    await expect(endPetDnd(2_000)).resolves.toEqual({ ok: true, dndUntil: null })
    expect((await getPetState()).dndUntil).toBeNull()
    const before = await getPetState()
    await endPetDnd(3_000)
    expect(await getPetState()).toEqual(before)
  })

  it("treats an expired end as nothing running", async () => {
    await startPetDnd(60_000, 1_000)
    await expect(togglePetDnd(100_000)).resolves.toEqual({
      ok: true,
      dndUntil: 100_000 + DEFAULT_PET_DND_MS,
    })
  })

  it("toggles on and off, and two quick toggles never both start", async () => {
    await expect(togglePetDnd(1_000)).resolves.toEqual({
      ok: true,
      dndUntil: 1_000 + DEFAULT_PET_DND_MS,
    })
    await expect(togglePetDnd(2_000)).resolves.toEqual({ ok: true, dndUntil: null })
    await Promise.all([togglePetDnd(3_000), togglePetDnd(3_000)])
    expect((await getPetState()).dndUntil).toBeNull()
  })
})
