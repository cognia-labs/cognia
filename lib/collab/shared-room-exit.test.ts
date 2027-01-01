import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { appendCollabChatEvents, sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"
import { CollabConflictError, CollabError } from "./client"
import { deleteSharedRoom, leaveSharedRoom, removeSharedRoomCopy } from "./shared-room-exit"

const mockAnnounce = jest.fn()
jest.mock("@/lib/filespace/lifecycle", () => ({
  ...jest.requireActual("@/lib/filespace/lifecycle"),
  announceFileSpaceSessionsChanged: (...args: unknown[]) => mockAnnounce(...args),
}))

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)

const ENDPOINT = "https://collab.test"
const ROOM = { localSessionId: "local_1", orgId: "org_1", sharedSessionId: "room_1" }
const KEY = sharedChatCacheKey("org_1", "room_1", ENDPOINT)

function createClient() {
  return {
    baseUrl: ENDPOINT,
    getSharedSession: jest.fn(async () => ({ id: "room_1", status: "active" })),
    removeSessionMember: jest.fn(async () => undefined),
    deleteSharedSession: jest.fn(async () => undefined),
  }
}

const copyOf = async () => ({
  session: Boolean(await getDb().sessions.get("local_1")),
  messages: await getDb().messages.where("sessionId").equals("local_1").count(),
  events: await getDb().collabChatEvents.where("sessionId").equals(KEY).count(),
  state: await getDb().collabChatSyncStates.get(KEY),
})
const GONE = { session: false, messages: 0, events: 0, state: undefined }

beforeEach(async () => {
  jest.clearAllMocks()
  await dbFixture.restore()
  await getDb().sessions.put({
    id: "local_1",
    title: "Room",
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
    collaboration: {
      endpoint: ENDPOINT,
      orgId: "org_1",
      workspaceId: "ws_1",
      sessionId: "room_1",
      policyRevision: 1,
      syncCursor: 1,
    },
  })
  await getDb().messages.put({
    id: "m1",
    sessionId: "local_1",
    role: "user",
    parts: [{ type: "text", text: "hello" }],
    createdAt: 1,
  })
  await appendCollabChatEvents([
    {
      id: `${KEY}:event:1`,
      sessionId: KEY,
      orgId: "org_1",
      sequence: 1,
      kind: "message.created",
      actor: { kind: "human", id: "me" },
      payload: { messageId: "m1", parts: [{ type: "text", text: "hello" }] },
      createdAt: 1,
      operationId: "op_1",
      fetchedAt: 1,
    },
  ])
})
afterEach(() => jest.restoreAllMocks())

it("leaves nothing of the conversation here, and ends its live file shares", async () => {
  const client = createClient()
  await expect(leaveSharedRoom(client as never, ROOM, "me")).resolves.toBe("gone")
  expect(client.removeSessionMember).toHaveBeenCalledWith("org_1", "room_1", "me")
  // The cached events hold the transcript too.
  expect(await copyOf()).toEqual(GONE)
  expect(mockAnnounce).toHaveBeenCalledWith(["local_1"])
})

it("keeps everything when the server did not answer", async () => {
  const client = createClient()
  client.removeSessionMember.mockRejectedValue(new TypeError("Failed to fetch"))
  await expect(leaveSharedRoom(client as never, ROOM, "me")).rejects.toThrow("Failed to fetch")
  expect(await copyOf()).toMatchObject({ session: true, messages: 1, events: 1 })
})

it("remembers that this person left when the copy could not be removed (C08)", async () => {
  const client = createClient()
  jest.spyOn(getDb().sessions, "bulkDelete").mockRejectedValueOnce(new Error("disk full"))
  await expect(leaveSharedRoom(client as never, ROOM, "me")).resolves.toBe("copy-kept")
  expect(await copyOf()).toMatchObject({ session: true, state: { ended: "left" } })

  // What is left needs no server, and nobody leaves twice.
  await removeSharedRoomCopy(ROOM, ENDPOINT)
  expect(await copyOf()).toEqual(GONE)
  expect(client.removeSessionMember).toHaveBeenCalledTimes(1)
})

it("goes on when an earlier leave landed but its answer was lost", async () => {
  const client = createClient()
  client.removeSessionMember.mockRejectedValue(new CollabError(404, "not found"))
  client.getSharedSession.mockRejectedValue(new CollabError(404, "not found"))
  await expect(leaveSharedRoom(client as never, ROOM, "me")).resolves.toBe("gone")
  expect(await copyOf()).toEqual(GONE)
})

it("keeps the conversation when the server refuses to let its last owner go", async () => {
  const client = createClient()
  const refused = new CollabConflictError("conflict", { reason: "last_owner" })
  client.removeSessionMember.mockRejectedValue(refused)
  await expect(leaveSharedRoom(client as never, ROOM, "me")).rejects.toBe(refused)
  expect(await copyOf()).toMatchObject({ session: true, messages: 1 })
})

it("removes the copy of a room that is already being deleted", async () => {
  const client = createClient()
  client.deleteSharedSession.mockRejectedValue(new CollabConflictError("conflict", {}))
  client.getSharedSession.mockResolvedValue({ id: "room_1", status: "deleting" })
  await expect(deleteSharedRoom(client as never, ROOM, 3)).resolves.toBe("gone")
  expect(client.deleteSharedSession).toHaveBeenCalledWith("org_1", "room_1", {
    operationId: expect.stringMatching(/^delete-session:/),
    baseRevision: 3,
  })
  expect(await copyOf()).toEqual(GONE)
})
