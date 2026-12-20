/** @jest-environment jsdom */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { canAfford, consumeItem, purchaseItem } from "./shop"
import { getPetItem } from "./item-catalog"
import {
  activateAccountDatabase,
  activeDatabaseName,
  clearAccountDatabaseSelection,
  getDb,
} from "@/lib/db/schema"
import {
  AccountContentCipher,
  activateAccountContentCipher,
  lockAccountContentCipher,
} from "@/lib/accounts/content-cipher"
import { getPetInventoryItem, getPetProfile, upsertPetProfile } from "@/lib/db/pet"
import { createDefaultProfile } from "@/lib/pet/defaults"
import { __resetPetEventBusForTesting, getPetEventBus } from "@/lib/pet/events/pet-event-bus"
import {
  enqueuePetWork,
  handlePetEvent,
  whenPetEventsSettled,
} from "@/lib/pet/runtime/pet-controller"
import { PetScopeInvalidatedError } from "@/lib/pet/runtime/pet-scope"
import type { PetEvent, PetProfile } from "@cognia/plugin-contract/types/pet/index"

afterEach(() => {
  __resetPetEventBusForTesting()
})

// Cold fake-indexeddb open of the full schema can exceed jest's 5s default
// under parallel suite load — same allowance as the other Dexie-cold suites.
const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  await dbFixture.restore()
  await Promise.all([
    getDb().petProfile.clear(),
    getDb().petActivityLog.clear(),
    getDb().petAchievements.clear(),
    getDb().petInventory.clear(),
  ])
}, 30_000)

async function seedProfile(coins: number): Promise<PetProfile> {
  const profile: PetProfile = {
    ...createDefaultProfile("acct-1", 0),
    soul: { name: "Boba", personality: "x", hatchDate: "" },
    stage: "baby",
    coins,
  }
  await upsertPetProfile(profile)
  return profile
}

describe("canAfford", () => {
  const berry = getPetItem("berry")! // price 5
  it("compares the normalized balance against price × qty", () => {
    expect(canAfford(5, berry)).toBe(true)
    expect(canAfford(4, berry)).toBe(false)
    expect(canAfford(10, berry, 2)).toBe(true)
    expect(canAfford(9, berry, 2)).toBe(false)
    expect(canAfford(Number.NaN, berry)).toBe(false)
  })
})

describe("purchaseItem", () => {
  it("deducts coins and adds the item to the inventory", async () => {
    await seedProfile(20)
    const result = await purchaseItem("berry")
    expect(result).toEqual({ ok: true, coins: 15 })
    expect((await getPetProfile())?.coins).toBe(15)
    expect((await getPetInventoryItem("berry"))?.qty).toBe(1)
  })

  it("accumulates quantity across purchases", async () => {
    await seedProfile(20)
    await purchaseItem("berry")
    await purchaseItem("berry", 2)
    expect((await getPetInventoryItem("berry"))?.qty).toBe(3)
    expect((await getPetProfile())?.coins).toBe(5)
  })

  it("rejects an insufficient balance without any writes", async () => {
    await seedProfile(3)
    const result = await purchaseItem("berry")
    expect(result).toEqual({ ok: false, error: "insufficient-coins" })
    expect((await getPetProfile())?.coins).toBe(3)
    expect(await getPetInventoryItem("berry")).toBeUndefined()
  })

  it("rejects unknown items and a missing profile", async () => {
    expect(await purchaseItem("nope")).toEqual({ ok: false, error: "unknown-item" })
    expect(await purchaseItem("berry")).toEqual({ ok: false, error: "no-profile" })
  })

  it("survives a concurrent interaction event (serialized RMW)", async () => {
    await seedProfile(20)
    // Fire an XP/coin-earning event and a purchase back-to-back WITHOUT
    // awaiting in between — the purchase must not be overwritten by the
    // event's upsert, nor vice versa.
    const eventDone = handlePetEvent({ source: "user", kind: "fed", at: Date.now() } as PetEvent)
    const purchaseDone = purchaseItem("berry")
    await Promise.all([eventDone, purchaseDone])
    await whenPetEventsSettled()

    const profile = await getPetProfile()
    // 20 (seed) + 2 (fed award) − 5 (berry) = 17.
    expect(profile?.coins).toBe(17)
    expect((await getPetInventoryItem("berry"))?.qty).toBe(1)
  })
})

describe("consumeItem", () => {
  it("decrements a consumable and emits its interaction event with the item id", async () => {
    await seedProfile(20)
    await purchaseItem("berry", 2)
    const seen: PetEvent[] = []
    getPetEventBus().subscribe((e) => seen.push(e))

    const result = await consumeItem("berry")
    expect(result).toEqual({ ok: true })
    expect((await getPetInventoryItem("berry"))?.qty).toBe(1)
    expect(seen).toContainEqual(
      expect.objectContaining({ source: "user", kind: "fed", meta: { itemId: "berry" } })
    )
  })

  it("deletes the row when the last unit is consumed", async () => {
    await seedProfile(20)
    await purchaseItem("berry")
    await consumeItem("berry")
    expect(await getPetInventoryItem("berry")).toBeUndefined()
  })

  it("refuses to consume an item that is not owned", async () => {
    await seedProfile(20)
    const result = await consumeItem("berry")
    expect(result).toEqual({ ok: false, error: "not-owned" })
  })

  it("applies decor cosmetics without consuming the item", async () => {
    await seedProfile(50)
    await purchaseItem("star-charm")
    const result = await consumeItem("star-charm")
    expect(result).toEqual({ ok: true })
    expect((await getPetInventoryItem("star-charm"))?.qty).toBe(1)
    expect((await getPetProfile())?.cosmetic).toEqual({ hat: "crown" })
  })

  it("rejects unknown items", async () => {
    expect(await consumeItem("nope")).toEqual({ ok: false, error: "unknown-item" })
  })

  it("keeps the item when the controller would drop its event on cooldown", async () => {
    const now = 1_800_000_000_000
    await upsertPetProfile({
      ...(await seedProfile(20)),
      interactionGate: { lastAtByKind: { fed: now - 500 } },
    })
    await purchaseItem("berry")
    const seen: PetEvent[] = []
    getPetEventBus().subscribe((e) => seen.push(e))

    const result = await consumeItem("berry", { now: () => now })
    expect(result).toEqual({ ok: false, error: "cooling-down", retryAfterMs: 1000 })
    expect((await getPetInventoryItem("berry"))?.qty).toBe(1)
    expect(seen).toEqual([])
  })

  it("keeps the item for an egg, which cannot be nurtured", async () => {
    await upsertPetProfile({ ...(await seedProfile(20)), soul: null, stage: "egg" })
    await purchaseItem("berry")
    expect(await consumeItem("berry")).toEqual({ ok: false, error: "not-hatched" })
    expect((await getPetInventoryItem("berry"))?.qty).toBe(1)
  })

  it("keeps the item when there is no pet to give it to", async () => {
    // An inventory row can outlive the profile (it was cleared under it); the
    // item must not be spent on an event no pet will receive.
    await seedProfile(20)
    await purchaseItem("berry")
    await getDb().petProfile.clear()
    const seen: PetEvent[] = []
    getPetEventBus().subscribe((e) => seen.push(e))

    expect(await consumeItem("berry")).toEqual({ ok: false, error: "no-profile" })
    expect((await getPetInventoryItem("berry"))?.qty).toBe(1)
    expect(seen).toEqual([])
  })

  it("spends only one item when two concurrent consumables share a care cooldown (F16)", async () => {
    await seedProfile(50)
    await purchaseItem("berry")
    await purchaseItem("cookie")

    const [first, second] = await Promise.all([
      consumeItem("berry", { now: () => 5000 }),
      consumeItem("cookie", { now: () => 5000 }),
    ])
    const results = [first, second]
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.filter((r) => !r.ok)).toEqual([
      expect.objectContaining({ ok: false, error: "cooling-down" }),
    ])

    const remaining =
      ((await getPetInventoryItem("berry"))?.qty ?? 0) +
      ((await getPetInventoryItem("cookie"))?.qty ?? 0)
    expect(remaining).toBe(1)
    const fedRows = (await getDb().petActivityLog.toArray()).filter((r) => r.kind === "fed")
    expect(fedRows).toHaveLength(1)
  })

  it("merges decor cosmetics without wiping existing palette or eyes", async () => {
    const palette = { primary: "#111111", secondary: "#222222", accent: "#333333" }
    await upsertPetProfile({
      ...(await seedProfile(50)),
      cosmetic: { palette, eyes: "star" },
    })
    await purchaseItem("star-charm")
    expect(await consumeItem("star-charm")).toEqual({ ok: true })
    expect((await getPetProfile())?.cosmetic).toEqual({
      palette,
      eyes: "star",
      hat: "crown",
    })
  })

  it("aborts a queued purchase and decor apply when the active account switches before dequeue (F41)", async () => {
    try {
      activateAccountDatabase("shop-acct-b")
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting("shop-acct-b", activeDatabaseName())
      )
      await seedProfile(100)
      await getDb().petInventory.put({ id: "star-charm", qty: 1, acquiredAt: 1, updatedAt: 1 })

      activateAccountDatabase("shop-acct-a")
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting("shop-acct-a", activeDatabaseName())
      )
      await seedProfile(100)
      await getDb().petInventory.put({ id: "star-charm", qty: 1, acquiredAt: 1, updatedAt: 1 })

      // Hold the serialized pet queue so both writes enqueue under Account A.
      let releaseQueue!: () => void
      const hold = new Promise<void>((resolve) => {
        releaseQueue = resolve
      })
      const blocker = enqueuePetWork(() => hold)
      const pendingPurchase = purchaseItem("berry")
      const pendingDecor = consumeItem("star-charm")

      // Switch to Account B BEFORE the queue drains.
      activateAccountDatabase("shop-acct-b")
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting("shop-acct-b", activeDatabaseName())
      )
      releaseQueue()
      await blocker

      await expect(pendingPurchase).rejects.toThrow(PetScopeInvalidatedError)
      await expect(pendingDecor).rejects.toThrow(PetScopeInvalidatedError)

      // Account B's coins, inventory, and cosmetics must remain completely untouched.
      expect((await getPetProfile())?.coins).toBe(100)
      expect(await getPetInventoryItem("berry")).toBeUndefined()
      expect((await getPetProfile())?.cosmetic).toBeUndefined()

      await getDb().delete()
      activateAccountDatabase("shop-acct-a")
      await getDb().delete()
    } finally {
      lockAccountContentCipher()
      clearAccountDatabaseSelection()
    }
  })
})
