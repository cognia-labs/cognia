import { startToolExecutionRun, LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { shareConversationFromNow } from "./shared-chat-from-now"
import { SharedChatTeamSessionUnsupportedError } from "./shared-import-batch"
import {
  createFakeSharedChatServer,
  type FakeSharedChatServer,
} from "./testing/fake-shared-chat-server"

jest.mock("./shared-chat-feature", () => ({ assertSharedChatClientEnabled: jest.fn() }))

const dbFixture = createDbTestFixture()

const input = {
  localSessionId: "local_1",
  orgId: "org_1",
  workspaceId: "workspace_1",
  backgroundHeading: "Background",
}
const share = (
  server: FakeSharedChatServer,
  patch: Partial<typeof input & { background: string }> = {}
) => shareConversationFromNow(server.client as never, { ...input, ...patch })
const attemptOf = async () => (await getDb().sessions.get("local_1"))?.sharingAttempt
/** What the room's messages say now. */
const said = (server: FakeSharedChatServer) =>
  server.rooms().flatMap((room) => server.transcript(room.id).map(([, text]) => text))

describe("share a conversation from now on", () => {
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await startToolExecutionRun("local_1", { localAuthorization: LOCAL_PERSON_RUN })
    await getDb().sessions.put({
      id: "local_1",
      projectId: "workspace_1",
      title: "Private history",
      kind: "direct",
      createdAt: 1,
      updatedAt: 2,
    })
    await getDb().messages.put({
      id: "message_1",
      sessionId: "local_1",
      projectId: "workspace_1",
      role: "user",
      parts: [{ type: "text", text: "private earlier turn" }],
      createdAt: 3,
    })
  })
  afterAll(dbFixture.dispose)

  it("creates an empty active session and uploads nothing from the private history", async () => {
    const server = createFakeSharedChatServer()
    const result = await share(server)
    const [room] = server.rooms()
    expect(room).toMatchObject({ title: "Private history", status: "active" })
    expect(server.events(room.id)).toEqual([])
    expect(result).toMatchObject({ localSessionId: `shared:${room.id}`, session: { id: room.id } })
  })

  it("leaves the private conversation untouched and links the branch to it", async () => {
    const before = await getDb().sessions.get("local_1")
    const result = await share(createFakeSharedChatServer())
    expect(await getDb().sessions.get("local_1")).toEqual(before)
    expect(await getDb().messages.where("sessionId").equals("local_1").count()).toBe(1)
    expect((await getDb().sessions.get(result.localSessionId))?.parentSessionId).toBe("local_1")
  })

  it("posts the confirmed background under its heading as the owner's first message", async () => {
    const server = createFakeSharedChatServer()
    const { localSessionId } = await share(server, { background: "  We chose Postgres.  " })
    expect(said(server)).toEqual(["Background\n\nWe chose Postgres."])
    const [message] = await getDb().messages.where("sessionId").equals(localSessionId).toArray()
    expect(message).toMatchObject({ role: "user", senderId: "user_1" })
  })

  it("posts nothing for a blank background", async () => {
    const server = createFakeSharedChatServer()
    await share(server, { background: "   " })
    expect(server.client.appendSessionEvent).not.toHaveBeenCalled()
  })

  describe("a share that was interrupted (C05)", () => {
    /** Lose the answer of the next call, after the server did the work. */
    function loseAnswer(method: jest.Mock) {
      const answer = method.getMockImplementation()!
      method.mockImplementationOnce(async (...args: unknown[]) => {
        await answer(...args)
        throw new TypeError("connection lost")
      })
    }

    it.each([
      ["the room", "createSharedSession"],
      ["the background", "appendSessionEvent"],
      ["the first pull", "getSharedSession"],
    ] as const)(
      "goes on with one room and one background when %s's answer is lost",
      async (_step, method) => {
        const server = createFakeSharedChatServer()
        loseAnswer(server.client[method] as jest.Mock)
        await expect(share(server, { background: "We chose Postgres." })).rejects.toThrow(
          "connection lost"
        )
        // Nothing but the row survives a restart; it names the attempt and the text.
        expect(await attemptOf()).toMatchObject({
          kind: "from-now",
          background: "We chose Postgres.",
        })
        const result = await share(server, { background: "We chose Postgres." })
        expect(server.rooms()).toHaveLength(1)
        expect(said(server)).toEqual(["Background\n\nWe chose Postgres."])
        expect(result.session.id).toBe(server.rooms()[0].id)
        expect(await attemptOf()).toBeUndefined()
      }
    )

    it("corrects a background edited before the retry instead of posting a second one", async () => {
      const server = createFakeSharedChatServer()
      for (const [background, method] of [
        ["A", "appendSessionEvent"],
        ["B", "appendSessionEvent"],
      ] as const) {
        loseAnswer(server.client[method] as jest.Mock)
        await expect(share(server, { background })).rejects.toThrow("connection lost")
      }
      await share(server, { background: "A" })
      expect(said(server)).toEqual(["Background\n\nA"])
    })

    it("takes the background back when it was cleared, and can post one again", async () => {
      const server = createFakeSharedChatServer()
      loseAnswer(server.client.appendSessionEvent as jest.Mock)
      await expect(share(server, { background: "A" })).rejects.toThrow("connection lost")
      loseAnswer(server.client.getSharedSession as jest.Mock)
      await expect(share(server)).rejects.toThrow("connection lost")
      expect(said(server)).toEqual([])
      await share(server, { background: "B" })
      expect(said(server)).toEqual(["Background\n\nB"])
    })

    it("gives up the room of another workspace", async () => {
      const server = createFakeSharedChatServer()
      loseAnswer(server.client.getSharedSession as jest.Mock)
      await expect(share(server)).rejects.toThrow("connection lost")
      await share(server, { workspaceId: "workspace_2" })
      expect(server.rooms()).toMatchObject([{ workspaceId: "workspace_2" }])
    })

    it("starts a new room for the next share once this one is done", async () => {
      const server = createFakeSharedChatServer()
      await share(server)
      await share(server)
      expect(server.rooms()).toHaveLength(2)
    })
  })

  it("refuses a team conversation and an already shared one", async () => {
    await getDb().sessions.update("local_1", { kind: "team" })
    const server = createFakeSharedChatServer()
    await expect(share(server)).rejects.toBeInstanceOf(SharedChatTeamSessionUnsupportedError)
    await getDb().sessions.update("local_1", {
      kind: "direct",
      collaboration: {
        orgId: "org_1",
        workspaceId: "workspace_1",
        sessionId: "x",
        policyRevision: 1,
        syncCursor: 0,
      },
    })
    await expect(share(server)).rejects.toThrow("already shared")
    expect(server.requests()).toBe(0)
  })

  it("forgets a room the server no longer opens, so the next try makes another", async () => {
    const server = createFakeSharedChatServer()
    const create = server.client.createSharedSession.getMockImplementation()!
    server.client.createSharedSession.mockImplementationOnce(async (...args) => ({
      ...(await create(...args)),
      status: "archived",
    }))
    await expect(share(server, { background: "A" })).rejects.toThrow("did not open")
    expect(server.client.appendSessionEvent).not.toHaveBeenCalled()
    expect(await attemptOf()).toBeUndefined()
  })
})
