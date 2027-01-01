/** @jest-environment jsdom */

import { getDb } from "@/lib/db/schema"
import { markSharedLinkRevoked, recordSharedLink, type SharedLinkRow } from "@/lib/db/shared-links"
import { createDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/share/client", () => ({ revokeShareLink: jest.fn() }))

import {
  listLiveShareLinksForSessions,
  revokeShareLinksForSessions,
  retryPendingShareRevocations,
} from "./session-links"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().sharedLinks.clear()
})
afterAll(dbFixture.dispose)

function link(code: string, partial: Partial<SharedLinkRow> = {}) {
  return recordSharedLink({
    code,
    kind: "file-bundle",
    url: `https://share.example/share/view?c=${code}`,
    createdAt: Date.now(),
    burnAfterRead: false,
    hasPassphrase: false,
    ...partial,
  })
}

describe("listLiveShareLinksForSessions", () => {
  it("lists only working links made from the given conversations", async () => {
    await link("A", { sessionId: "s1" })
    await link("B", { sessionId: "s2" })
    await link("C", { sessionId: "s3" })
    await link("D", { sessionId: "s1", expiresAt: 1_000 })
    await link("E", { sessionId: "s1" })
    await markSharedLinkRevoked("E")
    await link("F")

    const codes = (await listLiveShareLinksForSessions(["s1", "s2"], 2_000)).map((row) => row.code)
    expect(codes.sort()).toEqual(["A", "B"])
    expect(await listLiveShareLinksForSessions([])).toEqual([])
  })
  it("includes multi-conversation links matched via sessionIds (S04)", async () => {
    await link("SINGLE", { sessionId: "s1" })
    await link("BATCH", { sessionIds: ["s2", "s3"] })
    await link("BATCH_EXPIRED", { sessionIds: ["s2", "s4"], expiresAt: 1_000 })
    await link("BATCH_REVOKED", { sessionIds: ["s2", "s5"] })
    await markSharedLinkRevoked("BATCH_REVOKED")

    const codes = (await listLiveShareLinksForSessions(["s2"], 2_000)).map((row) => row.code)
    expect(codes).toEqual(["BATCH"])

    const revoke = jest.fn(async () => {})
    expect(await revokeShareLinksForSessions(["s3"], revoke)).toEqual({ revoked: 1, failed: 0 })
    expect(revoke).toHaveBeenCalledWith("BATCH")
  })
})

describe("revokeShareLinksForSessions", () => {
  it("saves the queue before sending, caps parallel work and resumes only unsettled links (S33)", async () => {
    for (let i = 0; i < 48; i++) await link("batch-" + i, { sessionId: "s", createdAt: i })
    let peak = 0,
      pending = 0
    const revoke = jest.fn(async (code: string) => {
      const row = await getDb().sharedLinks.where("code").equals(code).first()
      expect(row?.revokePending).toBe(true)
      pending++
      peak = Math.max(peak, pending)
      await new Promise((resolve) => setTimeout(resolve, 3))
      pending--
      if (code === "batch-12") throw new Error("offline")
      await markSharedLinkRevoked(code)
    })
    expect(await revokeShareLinksForSessions(["s"], revoke)).toEqual({ revoked: 47, failed: 1 })
    expect(peak).toBeGreaterThan(0)
    expect(peak).toBeLessThanOrEqual(4)
    const retry = jest.fn(async (code: string) => {
      await markSharedLinkRevoked(code)
    })
    expect(await retryPendingShareRevocations(retry)).toEqual({ revoked: 1, failed: 0 })
    expect(retry.mock.calls).toEqual([["batch-12"]])
    expect(await retryPendingShareRevocations(retry)).toEqual({ revoked: 0, failed: 0 })
  })
  it("revokes each link on its own and counts the ones that failed", async () => {
    await link("A", { sessionId: "s1" })
    await link("B", { sessionId: "s1" })
    await link("C", { sessionId: "s2" })
    const revoke = jest.fn(async (code: string) => {
      if (code === "B") throw new Error("offline")
    })
    expect(await revokeShareLinksForSessions(["s1"], revoke)).toEqual({ revoked: 1, failed: 1 })
    expect(revoke.mock.calls.map(([code]) => code).sort()).toEqual(["A", "B"])
  })

  it("has nothing to do for a conversation that was never shared", async () => {
    const revoke = jest.fn(async () => {})
    expect(await revokeShareLinksForSessions(["s9"], revoke)).toEqual({ revoked: 0, failed: 0 })
    expect(revoke).not.toHaveBeenCalled()
  })
})

it("includes an unconfirmed renewal beyond the old deadline for session withdrawal (S08, S28)", async () => {
  await link("lost-reply", {
    sessionId: "s",
    expiresAt: 1000,
    renewal: { ttlSeconds: 1800, expiresAt: Date.now() + 1800000 },
  })
  const revoke = jest.fn(async () => {})
  expect(await revokeShareLinksForSessions(["s"], revoke)).toEqual({ revoked: 1, failed: 0 })
  expect(revoke).toHaveBeenCalledWith("lost-reply")
})
