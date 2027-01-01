/** @jest-environment jsdom */

import { getDb } from "@/lib/db/schema"
import { markSharedLinkRevoked, recordSharedLink, type SharedLinkRow } from "@/lib/db/shared-links"
import { createDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/share/client", () => ({
  ...jest.requireActual("@/lib/share/client"),
  revokeShareLink: jest.fn(),
}))

import { revokeShareLink, ShareOwnerSyncError } from "@/lib/share/client"

import {
  listLiveShareLinksForSessions,
  retryPendingShareRevocations,
  revokeShareLinks,
  type ShareLinkRevocation,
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
  })
  it("offers a link whose publication went unanswered, never a draft nobody could open", async () => {
    await link("DRAFT", { sessionId: "s1", publication: "draft" })
    await link("MAYBE", { sessionId: "s1", publication: "publishing" })
    await link("GONE", { sessionId: "s1", remoteState: "unavailable" })
    await link("LATER", {
      sessionId: "s1",
      expiresAt: 1_000,
      renewal: { ttlSeconds: 1800, expiresAt: 3_000 },
    })
    const codes = (await listLiveShareLinksForSessions(["s1"], 2_000)).map((row) => row.code)
    expect(codes.sort()).toEqual(["LATER", "MAYBE"])
  })
})

const outcome = (results: ShareLinkRevocation[]) =>
  Object.fromEntries(results.map(({ link: row, revoked }) => [row.code, revoked]))

describe("revokeShareLinks", () => {
  it.each([48, 1_000])(
    "queues %i links before sending, caps parallel work and resumes only unsettled ones (K03)",
    async (count) => {
      const rows = Array.from({ length: count }, (_, i): SharedLinkRow => ({
        id: "sl_" + i,
        code: "batch-" + i,
        kind: "file-bundle",
        url: "https://share.example/share/view?c=batch-" + i,
        createdAt: i,
        burnAfterRead: false,
        hasPassphrase: false,
        revoked: false,
      }))
      await getDb().sharedLinks.bulkAdd(rows)
      let peak = 0
      let pending = 0
      let queued = 0
      const sent: string[] = []
      const revoke = async ({ code }: { code: string }) => {
        if (sent.length === 0) {
          queued = await getDb()
            .sharedLinks.filter((row) => row.revokePending === true)
            .count()
        }
        sent.push(code)
        peak = Math.max(peak, ++pending)
        await new Promise((resolve) => setTimeout(resolve, 0))
        pending--
        if (code === "batch-12") throw new Error("offline")
        await markSharedLinkRevoked(code)
      }
      const results = await revokeShareLinks(
        rows.map((row) => row.id),
        revoke
      )
      expect(queued).toBe(count)
      expect(new Set(sent).size).toBe(count)
      expect(sent).toHaveLength(count)
      expect(peak).toBe(4)
      expect(results).toHaveLength(count)
      expect(results.filter((result) => !result.revoked).map(({ link: row }) => row.code)).toEqual([
        "batch-12",
      ])

      const retry = jest.fn(async ({ code }: { code: string }) => {
        await markSharedLinkRevoked(code)
      })
      expect(outcome(await retryPendingShareRevocations(retry))).toEqual({ "batch-12": true })
      expect(retry).toHaveBeenCalledTimes(1)
      expect(await retryPendingShareRevocations(retry)).toEqual([])
    }
  )

  it("touches only the links picked, each answered for on its own (S10)", async () => {
    const a = await link("A", { sessionId: "s1" })
    const b = await link("B", { sessionIds: ["s1", "s2"] })
    await link("C", { sessionIds: ["s1", "s3"] })
    const revoke = jest.fn(async ({ code }: { code: string }) => {
      if (code === "B") throw new Error("offline")
    })
    expect(outcome(await revokeShareLinks([a.id, b.id], revoke))).toEqual({ A: true, B: false })
    expect(revoke).toHaveBeenCalledTimes(2)
    const untouched = await getDb().sharedLinks.where("code").equals("C").first()
    expect(untouched?.revokePending).toBeUndefined()
  })

  it("counts a link the server revoked as revoked when only its record is missing here", async () => {
    const a = await link("A", { sessionId: "s1" })
    jest
      .mocked(revokeShareLink)
      .mockRejectedValueOnce(new ShareOwnerSyncError("revoked", new Error("disk full")))
    expect(outcome(await revokeShareLinks([a.id]))).toEqual({ A: true })
    expect(revokeShareLink).toHaveBeenCalledWith("A", undefined, undefined, {
      retry: true,
      rowId: a.id,
    })
  })

  it("has nothing to do when nothing was picked or it is already revoked", async () => {
    const a = await link("A", { sessionId: "s1" })
    await markSharedLinkRevoked("A")
    const revoke = jest.fn(async () => {})
    expect(await revokeShareLinks([], revoke)).toEqual([])
    expect(await revokeShareLinks([a.id], revoke)).toEqual([])
    expect(revoke).not.toHaveBeenCalled()
  })
})
