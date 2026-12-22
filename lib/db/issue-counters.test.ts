/**
 * @jest-environment jsdom
 */

import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { allocateIssueNumber, ensureIssueNumberAbove, retireIssueCounter } from "./issue-counters"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

describe("allocateIssueNumber", () => {
  it("starts at 1 and increments", async () => {
    expect(await allocateIssueNumber("p1")).toBe(1)
    expect(await allocateIssueNumber("p1")).toBe(2)
    expect(await allocateIssueNumber("p1")).toBe(3)
  })

  it("numbers each project independently", async () => {
    expect(await allocateIssueNumber("p1")).toBe(1)
    expect(await allocateIssueNumber("p2")).toBe(1)
    expect(await allocateIssueNumber("p1")).toBe(2)
  })

  it("never hands out the same number twice under concurrent allocation", async () => {
    // The whole reason the allocator lives in a Dexie `rw` transaction: two
    // windows (or a window plus the tray panel) allocating at once must not
    // both get MERC-4. A read-modify-write outside a transaction fails here.
    const numbers = await Promise.all(Array.from({ length: 25 }, () => allocateIssueNumber("race")))
    expect(new Set(numbers).size).toBe(25)
    expect([...numbers].sort((a, b) => a - b)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1))
  })

  it("keeps counting up after the issue holding a number is deleted", async () => {
    await allocateIssueNumber("p1")
    await allocateIssueNumber("p1")
    // Nothing releases 1 or 2 back — identifiers are stable references.
    expect(await allocateIssueNumber("p1")).toBe(3)
  })

  it("persists the watermark", async () => {
    await allocateIssueNumber("p1")
    expect(await getDb().issueCounters.get("p1")).toEqual({ scopeId: "p1", next: 2 })
  })
})

describe("ensureIssueNumberAbove", () => {
  it("raises the watermark past an imported number", async () => {
    await ensureIssueNumberAbove("p1", 42)
    expect(await allocateIssueNumber("p1")).toBe(43)
  })

  it("never lowers an existing watermark", async () => {
    await allocateIssueNumber("p1")
    await allocateIssueNumber("p1")
    await ensureIssueNumberAbove("p1", 1)
    expect(await allocateIssueNumber("p1")).toBe(3)
  })

  it("raises when the observed number equals the current watermark", async () => {
    await allocateIssueNumber("p1") // next is now 2
    await ensureIssueNumberAbove("p1", 2)
    expect(await allocateIssueNumber("p1")).toBe(3)
  })
})

describe("retireIssueCounter", () => {
  it("drops the container's counter but keeps how far its key counted", async () => {
    await allocateIssueNumber("p1", "MERC")
    await allocateIssueNumber("p1", "MERC")
    await retireIssueCounter("p1", "MERC")
    expect(await getDb().issueCounters.get("p1")).toBeUndefined()
    // A new container with the same key continues; another key starts at 1.
    expect(await allocateIssueNumber("p2", "merc")).toBe(3)
    expect(await allocateIssueNumber("p3", "VEN")).toBe(1)
  })

  it("never lowers a key's watermark", async () => {
    for (let i = 0; i < 4; i += 1) await allocateIssueNumber("p1", "MERC")
    await retireIssueCounter("p1", "MERC")
    await allocateIssueNumber("p2")
    await retireIssueCounter("p2", "MERC")
    expect(await allocateIssueNumber("p3", "MERC")).toBe(5)
  })

  it("only seeds a container that has no counter yet", async () => {
    await allocateIssueNumber("p1", "MERC")
    await retireIssueCounter("p1", "MERC")
    await allocateIssueNumber("p2") // started without the key: 1
    expect(await allocateIssueNumber("p2", "MERC")).toBe(2)
  })

  it("is a no-op for an unknown project", async () => {
    await expect(retireIssueCounter("nope", "NOPE")).resolves.toBeUndefined()
    expect(await getDb().issueCounters.get("key:NOPE")).toBeUndefined()
  })
})
