import { pausePetCare, resumePetCare } from "./set-care-pause"
import { MAX_CARE_PAUSE_MS } from "./pause"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createDefaultProfile } from "@/lib/pet/defaults"
import type { HostPetProfile } from "@/types/pet/host-profile"

const dbFixture = createDbTestFixture()
const HOUR = 3_600_000
const DAY = 24 * HOUR
const T0 = Date.parse("2026-12-04T12:00:00.000Z")
const iso = (ms: number) => new Date(ms).toISOString()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().petProfile.clear()
}, 30_000)
afterAll(dbFixture.dispose)

async function seed(overrides: Partial<HostPetProfile> = {}): Promise<void> {
  await getDb().petProfile.put({
    ...createDefaultProfile("acct", T0),
    needs: { energy: 80, mood: 80, bond: 80, lastTickAt: iso(T0) },
    ...overrides,
  })
}

const stored = async () => (await getDb().petProfile.get("global")) as HostPetProfile | undefined

describe("pausePetCare", () => {
  it("starts a pause now, settling needs to that moment first", async () => {
    await seed()
    const now = T0 + 2 * HOUR
    const result = await pausePetCare(now + 3 * DAY, now)

    expect(result).toEqual({ ok: true, active: { from: iso(now), until: iso(now + 3 * DAY) } })
    const profile = await stored()
    expect(profile?.carePauses).toEqual([{ from: iso(now), until: iso(now + 3 * DAY) }])
    // Two unpaused hours decayed; lastTickAt now sits at the pause start.
    expect(profile?.needs.lastTickAt).toBe(iso(now))
    expect(profile?.needs.energy).toBeLessThan(80)
    expect(Date.parse(profile!.updatedAt)).toBeGreaterThanOrEqual(now)
  })

  it("moves an active pause's end instead of stacking a second window", async () => {
    await seed()
    await pausePetCare(T0 + 3 * DAY, T0)
    const result = await pausePetCare(T0 + 7 * DAY, T0 + DAY)

    expect(result).toEqual({ ok: true, active: { from: iso(T0), until: iso(T0 + 7 * DAY) } })
    expect((await stored())?.carePauses).toEqual([{ from: iso(T0), until: iso(T0 + 7 * DAY) }])
  })

  it("refuses an end in the past or beyond the longest pause, and an absent pet", async () => {
    await seed()
    await expect(pausePetCare(T0 - 1, T0)).resolves.toEqual({
      ok: false,
      reason: "invalid-until",
    })
    await expect(pausePetCare(T0 + MAX_CARE_PAUSE_MS + 1, T0)).resolves.toEqual({
      ok: false,
      reason: "invalid-until",
    })
    expect((await stored())?.carePauses).toBeUndefined()

    await getDb().petProfile.clear()
    await expect(pausePetCare(T0 + DAY, T0)).resolves.toEqual({ ok: false, reason: "no-profile" })
  })

  it("drops windows no reader can still need and keeps the ones that can", async () => {
    await seed({
      // The streak's last day is the pause's first: its window still excuses days.
      streak: { days: 3, lastDay: "2026-11-20" },
      carePauses: [
        { from: iso(T0 - 30 * DAY), until: iso(T0 - 20 * DAY) },
        { from: "2026-11-20T18:00:00.000Z", until: iso(T0 - DAY) },
      ],
    })
    await pausePetCare(T0 + DAY, T0)
    const pauses = (await stored())?.carePauses
    expect(pauses).toEqual([
      { from: "2026-11-20T18:00:00.000Z", until: iso(T0 - DAY) },
      { from: iso(T0), until: iso(T0 + DAY) },
    ])
  })
})

describe("resumePetCare", () => {
  it("ends the active pause now and keeps the paused span on record", async () => {
    await seed({ streak: { days: 2, lastDay: "2026-12-03" } })
    await pausePetCare(T0 + 3 * DAY, T0)
    const now = T0 + DAY
    const result = await resumePetCare(now)

    expect(result).toEqual({ ok: true, active: null })
    const profile = await stored()
    // Kept so a streak gap it covered stays excused until the next care.
    expect(profile?.carePauses).toEqual([{ from: iso(T0), until: iso(now) }])
    // The paused day never decayed.
    expect(profile?.needs).toMatchObject({ energy: 80, mood: 80, bond: 80, lastTickAt: iso(now) })
  })

  it("is a no-op without an active pause", async () => {
    await seed()
    await expect(resumePetCare(T0)).resolves.toEqual({ ok: true, active: null })
    expect((await stored())?.carePauses).toEqual([])
  })
})
