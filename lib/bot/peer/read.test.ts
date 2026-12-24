/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { getPeerMessage, getPeerReply, settlePeerRequest } from "@/lib/db/peer-messages"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"

import {
  botPeerMessage,
  findPeerMaterial,
  getOwnPeerMessage,
  peerReplyEvent,
  takePeerNotices,
} from "./read"

beforeEach(async () => {
  __resetDbForTesting()
  await getDb().peerMessages.clear()
  await getDb().peerMessages.put({
    id: "m1",
    kind: "request",
    status: "running",
    revision: 1,
    fromKey: "bot:a",
    fromName: "A",
    toKey: "squad:s",
    toName: "S",
    depth: 1,
    subject: "Review",
    materials: [],
  } as never)
})

it("answers only the Bot that asked, once there is an answer", async () => {
  expect(await peerReplyEvent("m1", "a", 5)).toBeUndefined()
  await settlePeerRequest(
    "m1",
    {
      outcome: "failed",
      error: "busy",
      text: "Half done",
      materials: [{ name: "a.md", mimeType: "text/plain", bytes: 1, hash: "h", content: "x" }],
    },
    4
  )
  expect(await peerReplyEvent("m1", "other", 5)).toBeUndefined()
  expect(await peerReplyEvent("missing", "a", 5)).toBeUndefined()
  expect((await getPeerReply("m1"))!.readAt).toBeUndefined()

  const event = await peerReplyEvent("m1", "a", 5)
  expect(event).toMatchObject({
    type: "bot.peer.reply",
    correlation: "m1",
    provenance: { selfProduced: true, depth: 1 },
    payload: {
      requestId: "m1",
      from: { key: "squad:s", name: "S" },
      outcome: "failed",
      error: "busy",
      text: "Half done",
      materials: [{ name: "a.md", mimeType: "text/plain", bytes: 1 }],
    },
  })
  expect((await getPeerReply("m1"))!.readAt).toBe(5)
})

const answer = (name: string, content: string) => ({
  outcome: "completed" as const,
  text: "Done",
  materials: [{ name, mimeType: "text/plain", bytes: 1, hash: "h", content }],
})

it("shows a message to its two parties and to nobody else", async () => {
  expect(await getOwnPeerMessage("bot:a", "m1")).toBeDefined()
  expect(await getOwnPeerMessage("squad:s", "m1")).toBeDefined()
  expect(await getOwnPeerMessage("bot:other", "m1")).toBeUndefined()
  expect(await getOwnPeerMessage("bot:a", "missing")).toBeUndefined()
})

it("finds a material in the answer first for whoever asked, and in the request for both", async () => {
  await getDb().peerMessages.update("m1", {
    materials: [
      { name: "spec.md", mimeType: "text/plain", bytes: 1, hash: "h", content: "spec" },
      { name: "same.md", mimeType: "text/plain", bytes: 1, hash: "h", content: "asked" },
    ],
  })
  await settlePeerRequest("m1", answer("same.md", "answered"), 4)
  expect((await findPeerMaterial("bot:a", "m1", "same.md"))?.content).toBe("answered")
  expect((await findPeerMaterial("bot:a", "m1", "spec.md"))?.content).toBe("spec")
  expect((await findPeerMaterial("squad:s", "m1", "same.md"))?.content).toBe("asked")
  expect(await findPeerMaterial("bot:other", "m1", "spec.md")).toBeUndefined()
  expect(await findPeerMaterial("bot:a", "m1", "none")).toBeUndefined()
})

it("hands each notice over once", async () => {
  await getDb().peerMessages.put({
    id: "n1",
    kind: "notice",
    status: "stored",
    revision: 1,
    fromKey: "squad:s",
    fromName: "S",
    toKey: "bot:a",
    toName: "A",
    subject: "FYI",
    text: "Shipped",
    materials: [],
    createdAt: 1,
  } as never)
  const [notice] = await takePeerNotices("bot:a", 7)
  expect(notice).toMatchObject({ id: "n1", readAt: 7 })
  expect(await botPeerMessage(notice!, "bot:a")).toEqual({
    id: "n1",
    kind: "notice",
    from: { id: "squad:s", name: "S" },
    to: { id: "bot:a", name: "A" },
    subject: "FYI",
    text: "Shipped",
    materials: [],
    status: "read",
    createdAt: 1,
  })
  expect(await takePeerNotices("bot:a", 8)).toEqual([])
})

it("tells a plugin how a request stands, and counts the answer as read for its sender only", async () => {
  await getDb().peerMessages.update("m1", { status: "awaiting_approval" })
  const row = async () => (await getPeerMessage("m1"))!
  expect((await botPeerMessage(await row(), "bot:a")).status).toBe("waiting")
  await getDb().peerMessages.update("m1", { status: "running" })
  expect((await botPeerMessage(await row(), "bot:a")).status).toBe("running")

  await settlePeerRequest("m1", { ...answer("a.md", "x"), error: "personal_data" }, 4)
  const seen = await botPeerMessage(await row(), "squad:s")
  expect(seen).toMatchObject({
    status: "completed",
    reply: {
      text: "Done",
      error: "personal_data",
      materials: [{ name: "a.md", mimeType: "text/plain", bytes: 1 }],
    },
  })
  expect(seen.reply!.materials[0]).not.toHaveProperty("content")
  expect((await getPeerReply("m1"))!.readAt).toBeUndefined()
  await botPeerMessage(await row(), "bot:a")
  expect((await getPeerReply("m1"))!.readAt).toBeDefined()
})
