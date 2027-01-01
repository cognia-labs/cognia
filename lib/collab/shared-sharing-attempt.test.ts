import type { ChatSharingAttempt } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  discardSharingAttempt,
  listUnfinishedSharedRooms,
  writeSharingAttempt,
} from "./shared-sharing-attempt"
import { createFakeSharedChatServer } from "./testing/fake-shared-chat-server"

const attempt = (patch: Partial<ChatSharingAttempt> = {}) =>
  ({
    kind: "history",
    operation: "op",
    orgId: "org",
    workspaceId: "ws",
    digest: "d",
    ...patch,
  }) as ChatSharingAttempt

async function serverWithRoom(importing = true) {
  const server = createFakeSharedChatServer()
  const room = await server.client.createSharedSession("org", "ws", {
    title: "T",
    operationId: "op:create",
    importing,
  })
  const recorded = attempt({ sharedSessionId: room.id })
  await writeSharingAttempt("s", recorded)
  return { server, room, recorded }
}
const stored = async () => (await getDb().sessions.get("s"))?.sharingAttempt

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  await getDb().sessions.put({ id: "s", title: "Chat", createdAt: 1, updatedAt: 7 })
})

it("remembers an attempt without touching the conversation's place in the list", async () => {
  const before = await getDb().sessions.get("s")
  await writeSharingAttempt("s", attempt())
  expect(await getDb().sessions.get("s")).toMatchObject({
    updatedAt: 7,
    sharingAttempt: attempt(),
  })
  await writeSharingAttempt("s", null)
  expect(await getDb().sessions.get("s")).toEqual(before)
})

it("lists the rooms of one org and service that are still being filled", async () => {
  const sessions = [
    attempt({ sharedSessionId: "a" }),
    attempt({ sharedSessionId: "b", orgId: "org2" }),
    attempt({ sharedSessionId: "c", endpoint: "https://collab.example" }),
    attempt(),
  ]
  await getDb().sessions.bulkPut(
    sessions.map((sharingAttempt, index) => ({
      id: `s${index}`,
      title: "",
      createdAt: 1,
      updatedAt: 1,
      sharingAttempt,
    }))
  )
  await expect(listUnfinishedSharedRooms("org")).resolves.toEqual(new Set(["a"]))
  await expect(listUnfinishedSharedRooms("org", "https://collab.example")).resolves.toEqual(
    new Set(["c"])
  )
})

it.each([true, false])("deletes the room and forgets it (importing: %s)", async (importing) => {
  const { server, recorded } = await serverWithRoom(importing)
  await discardSharingAttempt(server.client, "s", recorded)
  expect(server.rooms()).toEqual([])
  expect(await stored()).toBeUndefined()
})

it("keeps an open room somebody else joined", async () => {
  const { server, room, recorded } = await serverWithRoom(false)
  server.join(room.id, "user_2")
  await discardSharingAttempt(server.client, "s", recorded)
  expect(server.rooms()).toHaveLength(1)
  expect(await stored()).toBeUndefined()
})

it("finds the room again when the answer that named it was lost", async () => {
  const { server } = await serverWithRoom()
  await discardSharingAttempt(server.client, "s", attempt())
  expect(server.rooms()).toEqual([])
})

it("forgets a room that is already gone", async () => {
  const { server, room, recorded } = await serverWithRoom()
  await server.client.deleteSharedSession("org", room.id, { operationId: "x", baseRevision: 1 })
  await discardSharingAttempt(server.client, "s", recorded)
  expect(await stored()).toBeUndefined()
})

it("keeps the attempt while the server cannot be reached", async () => {
  const { server, recorded } = await serverWithRoom()
  server.client.getSharedSession.mockRejectedValueOnce(new TypeError("offline"))
  await expect(discardSharingAttempt(server.client, "s", recorded)).rejects.toThrow("offline")
  expect(await stored()).toEqual(recorded)
})

it("asks nothing of another service", async () => {
  const { server } = await serverWithRoom()
  const requests = server.requests()
  await discardSharingAttempt(server.client, "s", attempt({ endpoint: "https://old.example" }))
  expect(server.requests()).toBe(requests)
  expect(await stored()).toBeUndefined()
})
