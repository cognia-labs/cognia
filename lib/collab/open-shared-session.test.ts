import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { listUnloadedJoinedRooms, sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"
import { CollabError } from "./client"
import {
  joinSharedSession,
  openAcceptedSharedSession,
  SharedSessionNotLoadedError,
} from "./open-shared-session"

const mockSetActiveProject = jest.fn()
const mockSetActiveSession = jest.fn()
jest.mock("@/stores/chat", () => ({
  useChatStore: { getState: () => ({ setActiveSession: mockSetActiveSession }) },
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ setActiveProject: mockSetActiveProject }) },
}))
jest.mock("./shared-chat-feature", () => ({ assertSharedChatClientEnabled: () => undefined }))

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  jest.clearAllMocks()
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

const room = {
  id: "ses_1",
  orgId: "org_1",
  workspaceId: "ws-1",
  title: "Room",
  status: "active",
  createdBy: { kind: "human", id: "owner" },
  createdAt: 1,
  updatedAt: 1,
  revision: 1,
  policyRevision: 1,
}

function createClient() {
  return {
    baseUrl: "https://collab.test",
    getSharedSession: jest.fn(async () => room),
    listSessionMembers: jest.fn(async () => []),
    listSessionEvents: jest.fn(async () => []),
  }
}
type Client = ReturnType<typeof createClient>

const KEY = sharedChatCacheKey("org_1", "ses_1", "https://collab.test")
const accept = async () => ({ invite: { id: "inv_1", sessionId: "ses_1" } })
const join = (client: Client, accepting: typeof accept = accept, switchToDm = jest.fn()) =>
  joinSharedSession({
    client: client as never,
    orgId: "org_1",
    accept: accepting,
    switchToDm,
  })
const localRoom = async () =>
  (await getDb().sessions.toArray()).find((row) => row.collaboration?.sessionId === "ses_1")

describe("openAcceptedSharedSession", () => {
  it("mirrors the shared session, then opens it where the sidebar would", async () => {
    const order: string[] = []
    mockSetActiveProject.mockImplementation(() => order.push("project"))
    mockSetActiveSession.mockImplementation(() => order.push("session"))
    const { localSessionId } = await openAcceptedSharedSession({
      client: createClient() as never,
      orgId: "org_1",
      sharedSessionId: "ses_1",
      switchToDm: () => void order.push("dm"),
    })

    expect((await localRoom())?.id).toBe(localSessionId)
    expect(mockSetActiveProject).toHaveBeenCalledWith("ws-1")
    expect(mockSetActiveSession).toHaveBeenCalledWith(localSessionId)
    // The workspace first: activating a session outside the active project
    // would be overwritten by the project switch.
    expect(order).toEqual(["project", "session", "dm"])
  })

  it("opens nothing when the pull fails, and lets the caller report it", async () => {
    const client = createClient()
    client.getSharedSession.mockRejectedValue(new Error("offline"))
    const switchToDm = jest.fn()
    await expect(
      openAcceptedSharedSession({
        client: client as never,
        orgId: "org_1",
        sharedSessionId: "ses_1",
        switchToDm,
      })
    ).rejects.toThrow("offline")
    expect(mockSetActiveProject).not.toHaveBeenCalled()
    expect(mockSetActiveSession).not.toHaveBeenCalled()
    expect(switchToDm).not.toHaveBeenCalled()
  })
})

describe("joinSharedSession (C08)", () => {
  it("leaves nothing to do once the conversation loaded", async () => {
    await join(createClient())
    expect(await localRoom()).toBeDefined()
    expect(await listUnloadedJoinedRooms()).toEqual([])
  })

  it("joins nothing when the invite is refused", async () => {
    const refused = new CollabError(410, "invite_unavailable")
    await expect(
      join(createClient(), async () => {
        throw refused
      })
    ).rejects.toBe(refused)
    expect(await listUnloadedJoinedRooms()).toEqual([])
  })

  it("remembers a joined conversation that did not load, until it does", async () => {
    const client = createClient()
    client.listSessionEvents.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    const error = await join(client).catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(SharedSessionNotLoadedError)
    expect((error as SharedSessionNotLoadedError).room).toEqual({
      key: KEY,
      sharedSessionId: "ses_1",
      inviteId: "inv_1",
    })
    // It survives the sync state the failed pull itself wrote.
    expect(await listUnloadedJoinedRooms()).toMatchObject([
      { sessionId: KEY, joined: { sharedSessionId: "ses_1", inviteId: "inv_1" } },
    ])
    expect(mockSetActiveSession).not.toHaveBeenCalled()

    await openAcceptedSharedSession({
      client: client as never,
      orgId: "org_1",
      sharedSessionId: "ses_1",
      switchToDm: jest.fn(),
    })
    expect(await listUnloadedJoinedRooms()).toEqual([])
  })

  it("has nothing to load when the membership ended before the first pull", async () => {
    const client = createClient()
    const refused = new CollabError(404, "not found")
    client.getSharedSession.mockRejectedValue(refused)
    await expect(join(client)).rejects.toBe(refused)
    expect(await listUnloadedJoinedRooms()).toEqual([])
  })
})
