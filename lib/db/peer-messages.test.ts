/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import {
  approvePeerRequestAutomatically,
  getPeerMessage,
  getPeerReply,
  getPeerRoute,
  isPeerRouteOpen,
  listOpenPeerRequests,
  listPeerChain,
  listPeerMessages,
  listPeerMessagesOfRuns,
  listPeerRoutes,
  listUnreadPeerNotices,
  markPeerMessagesRead,
  movePeerRequest,
  PEER_CONTENT_RETENTION_MS,
  PEER_MESSAGE_RETENTION_MS,
  prunePeerMessages,
  recordPeerMessage,
  settlePeerRequest,
  sweepPeerRoutes,
  writePeerRoute,
  type PeerMessageRow,
} from "./peer-messages"
import { getDb } from "./schema"

const A = "bot:a" as const
const B = "squad:b" as const
const LIMITS = { perPair: 3, perRun: 10, windowMs: 60_000 }

function message(id: string, patch: Partial<PeerMessageRow> = {}): PeerMessageRow {
  return {
    id,
    kind: "request",
    status: "accepted",
    revision: 1,
    fromKey: A,
    fromName: "A",
    toKey: B,
    toName: "B",
    workspaceId: "w1",
    digest: `digest-${id}`,
    chainId: id,
    chain: [A],
    depth: 1,
    sourceRunId: "run-a",
    subject: "Review",
    text: "Please review",
    materials: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...patch,
  }
}

async function open(accepts: "notices" | "requests" = "requests") {
  await writePeerRoute(
    { fromKey: A, toKey: B, workspaceId: "w1", change: { sendAllowed: true } },
    1
  )
  return writePeerRoute(
    { fromKey: A, toKey: B, workspaceId: "w1", change: { receiveAllowed: true, accepts } },
    2
  )
}

beforeEach(async () => {
  await Promise.all([getDb().peerRoutes.clear(), getDb().peerMessages.clear()])
})

describe("routes", () => {
  it("opens only when both sides allow it, and asks by default", async () => {
    const half = await writePeerRoute(
      { fromKey: A, toKey: B, workspaceId: "w1", change: { sendAllowed: true } },
      1
    )
    expect(half).toMatchObject({ accepts: "requests", start: "ask", sendAllowedAt: 1 })
    expect(isPeerRouteOpen(half)).toBe(false)
    const both = await open()
    expect(isPeerRouteOpen(both)).toBe(true)
    // A consent keeps the moment it was given.
    expect(both?.sendAllowedAt).toBe(1)
    // The other direction is its own route.
    expect(isPeerRouteOpen(await getPeerRoute(B, A))).toBe(false)
    expect((await listPeerRoutes(B)).map((row) => row.id)).toEqual([`${A}>${B}`])
  })

  it("forgets a route neither side allows, automatic start included", async () => {
    await open()
    await writePeerRoute({
      fromKey: A,
      toKey: B,
      workspaceId: "w1",
      change: { start: "automatic" },
    })
    await writePeerRoute({
      fromKey: A,
      toKey: B,
      workspaceId: "w1",
      change: { sendAllowed: false },
    })
    await writePeerRoute({
      fromKey: A,
      toKey: B,
      workspaceId: "w1",
      change: { receiveAllowed: false },
    })
    expect(await getPeerRoute(A, B)).toBeUndefined()
    expect((await open())?.start).toBe("ask")
  })

  it("refuses a route to oneself and drops a deleted party's routes", async () => {
    const db = getDb()
    await expect(
      writePeerRoute({ fromKey: A, toKey: A, workspaceId: "w1", change: { sendAllowed: true } })
    ).rejects.toThrow("cannot contact itself")
    await open()
    await db.botInstallations.put({ id: "a" } as never)
    await db.agentTeams.put({ id: "b" } as never)
    const later = 2 * 60 * 60 * 1000
    expect(await sweepPeerRoutes(later)).toBe(0)
    await db.agentTeams.clear()
    // A Squad made a moment ago may not have reached its table yet.
    expect(await sweepPeerRoutes(10)).toBe(0)
    expect(await sweepPeerRoutes(later)).toBe(1)
    expect(await listPeerRoutes(A)).toEqual([])
    await db.botInstallations.clear()
  })
})

describe("sending", () => {
  it("stores a repeated send once and refuses the key with other content", async () => {
    await open()
    expect(await recordPeerMessage(message("m1"), LIMITS)).toMatchObject({ duplicate: false })
    expect(await recordPeerMessage(message("m1"), LIMITS)).toMatchObject({ duplicate: true })
    expect(await recordPeerMessage(message("m1", { digest: "other" }), LIMITS)).toEqual({
      refused: "key_reused",
    })
    expect(await getDb().peerMessages.count()).toBe(1)
  })

  it("reads the consent when it writes", async () => {
    expect(await recordPeerMessage(message("m1"), LIMITS)).toEqual({ refused: "not_allowed" })
    await open("notices")
    expect(await recordPeerMessage(message("m1"), LIMITS)).toEqual({ refused: "not_allowed" })
    expect(
      await recordPeerMessage(message("n1", { kind: "notice", status: "stored" }), LIMITS)
    ).toMatchObject({ duplicate: false })
  })

  it("limits a pair within the window and a run over its life", async () => {
    await open()
    for (const id of ["m1", "m2", "m3"]) await recordPeerMessage(message(id), LIMITS)
    expect(await recordPeerMessage(message("m4"), LIMITS)).toEqual({ refused: "too_many" })
    // Outside the window the pair may write again; the run's own limit still holds.
    const later = message("m5", { createdAt: 1_000 + LIMITS.windowMs + 1 })
    expect(await recordPeerMessage(later, { ...LIMITS, perRun: 3 })).toEqual({
      refused: "too_many",
    })
    expect(await recordPeerMessage(later, LIMITS)).toMatchObject({ duplicate: false })
  })
})

describe("a request's life", () => {
  it("moves once per revision and ends once, with its reply", async () => {
    await open()
    await recordPeerMessage(message("m1"), LIMITS)
    const read = (await getPeerMessage("m1"))!
    const moved = await movePeerRequest(read, { status: "awaiting_approval" }, 1_005)
    expect(moved).toMatchObject({ status: "awaiting_approval", revision: 2 })
    // A second mover that read the same revision lost the race.
    expect(await movePeerRequest(read, { status: "starting" }, 1_006)).toBeUndefined()
    expect((await listOpenPeerRequests()).map((row) => row.id)).toEqual(["m1"])

    const settled = await settlePeerRequest("m1", { outcome: "completed", text: "Done" }, 1_009)
    expect(settled?.reply).toMatchObject({
      kind: "reply",
      fromKey: B,
      toKey: A,
      replyTo: "m1",
      outcome: "completed",
      text: "Done",
      chainId: "m1",
    })
    expect(await settlePeerRequest("m1", { outcome: "failed" }, 1_010)).toBeUndefined()
    expect(await getPeerReply("m1")).toMatchObject({ outcome: "completed" })
    expect(await listOpenPeerRequests()).toEqual([])
    expect((await listPeerChain("m1")).map((row) => row.kind)).toEqual(["request", "reply"])
  })

  it("hands out a pair's automatic starts one at a time", async () => {
    await open()
    const limit = { starts: 1, windowMs: 1_000 }
    await recordPeerMessage(message("m1"), LIMITS)
    await recordPeerMessage(message("m2"), LIMITS)
    const [first, second] = await Promise.all(
      ["m1", "m2"].map(async (id) =>
        approvePeerRequestAutomatically((await getPeerMessage(id))!, limit, 2_000)
      )
    )
    expect([first, second].filter((result) => "row" in result)).toHaveLength(1)
    const waiting = (await listOpenPeerRequests()).find((row) => row.status === "accepted")!
    expect(await approvePeerRequestAutomatically(waiting, limit, 2_500)).toEqual({
      refused: "limit",
    })
    expect(await approvePeerRequestAutomatically(waiting, limit, 3_001)).toMatchObject({
      row: { status: "approved", startedBy: "automatic" },
    })
  })
})

describe("reading", () => {
  it("lists both directions newest first and a run's own exchange", async () => {
    await open()
    await recordPeerMessage(message("m1", { createdAt: 10 }), LIMITS)
    await recordPeerMessage(
      message("m2", { createdAt: 20, sourceRunId: "run-z", targetRunId: "run-t" }),
      LIMITS
    )
    await settlePeerRequest("m1", { outcome: "declined" }, 30)
    expect((await listPeerMessages(A)).map((row) => row.id)).toEqual(["m1:reply", "m2", "m1"])
    expect((await listPeerMessages(B, 2)).map((row) => row.id)).toEqual(["m1:reply", "m2"])
    expect((await listPeerMessagesOfRuns(["run-t"])).map((row) => row.id)).toEqual(["m2"])
    expect((await listPeerMessagesOfRuns(["run-a"])).map((row) => row.id)).toEqual(["m1"])
  })

  it("receipts only what its recipient read", async () => {
    await open()
    await recordPeerMessage(message("n1", { kind: "notice", status: "stored" }), LIMITS)
    await markPeerMessagesRead(["n1"], A, 50)
    expect((await listUnreadPeerNotices(B)).map((row) => row.id)).toEqual(["n1"])
    await markPeerMessagesRead(["n1"], B, 60)
    await markPeerMessagesRead(["n1"], B, 70)
    expect(await getPeerMessage("n1")).toMatchObject({ readAt: 60 })
    expect(await listUnreadPeerNotices(B)).toEqual([])
  })
})

it("empties settled messages after 14 days and deletes them after 90", async () => {
  await open()
  const material = { name: "a.md", mimeType: "text/markdown", bytes: 1, hash: "h", content: "x" }
  await recordPeerMessage(message("done", { materials: [material], data: { a: 1 } }), LIMITS)
  await recordPeerMessage(message("open"), LIMITS)
  await settlePeerRequest("done", { outcome: "completed", text: "Done" }, 1_001)

  expect(await prunePeerMessages(PEER_CONTENT_RETENTION_MS)).toBe(0)
  expect(await prunePeerMessages(PEER_CONTENT_RETENTION_MS + 2_000)).toBe(2)
  const purged = (await getPeerMessage("done"))!
  expect(purged).toMatchObject({ subject: "", text: "", status: "completed", fromName: "A" })
  expect(purged.data).toBeUndefined()
  expect(purged.materials).toEqual([
    { name: "a.md", mimeType: "text/markdown", bytes: 1, hash: "h" },
  ])
  // Work still under way keeps what it needs.
  expect((await getPeerMessage("open"))?.text).toBe("Please review")

  await prunePeerMessages(PEER_MESSAGE_RETENTION_MS + 2_000)
  expect(await getPeerMessage("done")).toBeUndefined()
  expect(await getPeerMessage("open")).toBeDefined()
})
