import { endPetFocus, startPetFocus, togglePetFocus } from "./set-focus"
import { DEFAULT_PET_FOCUS_MS, MAX_PET_FOCUS_MS } from "./focus"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createDefaultProfile } from "@/lib/pet/defaults"
import type { HostPetProfile } from "@/types/pet/host-profile"

const dbFixture = createDbTestFixture()
const HOUR = 3_600_000
const T0 = Date.parse("2026-12-04T09:00:00.000Z")
const iso = (ms: number) => new Date(ms).toISOString()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().petProfile.clear()
  await getDb().syncTombstones.clear()
}, 30_000)
afterAll(dbFixture.dispose)

async function seed(overrides: Partial<HostPetProfile> = {}): Promise<void> {
  await getDb().petProfile.put({ ...createDefaultProfile("acct", T0), ...overrides })
}

const stored = async () => (await getDb().petProfile.get("global")) as HostPetProfile | undefined

describe("startPetFocus", () => {
  it("records the end time and stamps the row past its previous write", async () => {
    await seed({ updatedAt: iso(T0 + 5 * HOUR) })
    const result = await startPetFocus(HOUR, T0)

    expect(result).toEqual({ ok: true, focusUntil: T0 + HOUR })
    const profile = await stored()
    expect(profile?.focusUntil).toBe(iso(T0 + HOUR))
    // The row was last written "in the future" (clock moved back): the new
    // stamp still moves forward so a paired mirror's cursor sees it.
    expect(Date.parse(profile!.updatedAt)).toBeGreaterThan(T0 + 5 * HOUR)
  })

  it("replaces a running session's end", async () => {
    await seed()
    await startPetFocus(HOUR, T0)
    await expect(startPetFocus(2 * HOUR, T0 + 10)).resolves.toEqual({
      ok: true,
      focusUntil: T0 + 10 + 2 * HOUR,
    })
  })

  it("stamps past a petProfile tombstone", async () => {
    await seed({ updatedAt: iso(T0 - HOUR) })
    await getDb().syncTombstones.put({
      table: "petProfile",
      id: "global",
      deletedAt: T0 + 3 * HOUR,
    })
    await startPetFocus(HOUR, T0)
    expect(Date.parse((await stored())!.updatedAt)).toBeGreaterThan(T0 + 3 * HOUR)
  })

  it("refuses an invalid length and a missing pet without writing", async () => {
    await seed()
    await expect(startPetFocus(0, T0)).resolves.toEqual({ ok: false, reason: "invalid-duration" })
    await expect(startPetFocus(MAX_PET_FOCUS_MS + 1, T0)).resolves.toEqual({
      ok: false,
      reason: "invalid-duration",
    })
    expect((await stored())?.focusUntil).toBeUndefined()

    await getDb().petProfile.clear()
    await expect(startPetFocus(HOUR, T0)).resolves.toEqual({ ok: false, reason: "no-profile" })
  })
})

describe("endPetFocus", () => {
  it("clears a running session", async () => {
    await seed()
    await startPetFocus(HOUR, T0)
    await expect(endPetFocus(T0 + 60_000)).resolves.toEqual({ ok: true, focusUntil: null })
    expect((await stored())?.focusUntil).toBeNull()
  })

  it("leaves the row untouched when nothing is running", async () => {
    await seed({ updatedAt: iso(T0), focusUntil: iso(T0 - HOUR) })
    await expect(endPetFocus(T0 + HOUR)).resolves.toEqual({ ok: true, focusUntil: null })
    const profile = await stored()
    expect(profile?.updatedAt).toBe(iso(T0))
    expect(profile?.focusUntil).toBe(iso(T0 - HOUR))
  })
})

describe("togglePetFocus", () => {
  it("starts the default length when idle and ends a running session", async () => {
    await seed()
    await expect(togglePetFocus(T0)).resolves.toEqual({
      ok: true,
      focusUntil: T0 + DEFAULT_PET_FOCUS_MS,
    })
    await expect(togglePetFocus(T0 + 1000)).resolves.toEqual({ ok: true, focusUntil: null })
    expect((await stored())?.focusUntil).toBeNull()
  })

  it("treats an expired session as idle", async () => {
    await seed({ focusUntil: iso(T0 - 1) })
    await expect(togglePetFocus(T0)).resolves.toEqual({
      ok: true,
      focusUntil: T0 + DEFAULT_PET_FOCUS_MS,
    })
  })

  it("serializes two quick presses: one starts, the next ends", async () => {
    await seed()
    const [first, second] = await Promise.all([togglePetFocus(T0), togglePetFocus(T0 + 1)])
    expect(first).toEqual({ ok: true, focusUntil: T0 + DEFAULT_PET_FOCUS_MS })
    expect(second).toEqual({ ok: true, focusUntil: null })
  })
})
