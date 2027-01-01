import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  appendCollabChatEvents,
  listCollabChatEvents,
  listCollabChatSessions,
  purgeCollabChatSession,
  replaceCollabChatMembers,
  replaceCollabChatSessions,
  scrubCollabChatEvents,
  listCollabChatAttachments,
  listCollabChatSessionsAwaitingAttachments,
  listUnloadedJoinedRooms,
  noteCollabChatMembership,
  putCollabChatSyncState,
  replaceCollabChatAttachments,
} from "./collab-chat-mirror"

const dbFixture = createDbTestFixture()

describe("collab chat mirror", () => {
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await Promise.all([
      getDb().collabChatSessions.clear(),
      getDb().collabChatEvents.clear(),
      getDb().collabChatSyncStates.clear(),
      getDb().collabChatAttachments.clear(),
    ])
  })
  afterAll(dbFixture.dispose)

  it("handles empty event receipt without creating sync state", async () => {
    await appendCollabChatEvents([])
    expect(await getDb().collabChatSyncStates.count()).toBe(0)
  })

  it("replaces a message's waiting attachments and leaves other messages alone", async () => {
    await replaceCollabChatAttachments(
      "s",
      "o",
      new Map([
        ["m1", ["a", "b"]],
        ["m2", ["c"]],
      ])
    )
    await replaceCollabChatAttachments("other", "o2", new Map([["m3", ["a"]]]))
    await replaceCollabChatAttachments(
      "s",
      "o",
      new Map([
        ["m1", ["b"]],
        ["m4", []],
      ])
    )
    const waiting = (await listCollabChatAttachments("s")).map((row) => [
      row.messageId,
      row.attachmentId,
      row.status,
    ])
    expect(waiting.sort()).toEqual([
      ["m1", "b", "pending"],
      ["m2", "c", "pending"],
    ])
    expect(await listCollabChatSessionsAwaitingAttachments("o")).toEqual(new Set(["s"]))
    expect(await listCollabChatSessionsAwaitingAttachments("none")).toEqual(new Set())
  })

  it("replaces only one workspace slice", async () => {
    const row = (id: string, workspaceId: string) => ({
      id,
      orgId: "org_1",
      workspaceId,
      title: id,
      status: "active" as const,
      createdBy: { kind: "human" as const, id: "usr_1" },
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
      policyRevision: 1,
      fetchedAt: 2,
    })
    await replaceCollabChatSessions("org_1", "ws_2", [row("ses_2", "ws_2")])
    await replaceCollabChatSessions("org_1", "ws_1", [row("ses_old", "ws_1")])
    await replaceCollabChatSessions("org_1", "ws_1", [row("ses_new", "ws_1")])
    expect((await listCollabChatSessions("org_1", "ws_1")).map(({ id }) => id)).toEqual(["ses_new"])
    expect(await getDb().collabChatSessions.get("ses_2")).toBeDefined()
  })

  it("deduplicates received events without advancing the applied cursor", async () => {
    const base = {
      id: "evt_1",
      orgId: "org_1",
      sessionId: "ses_1",
      sequence: 4,
      kind: "message.created" as const,
      actor: { kind: "human" as const, id: "usr_1" },
      payload: { text: "hello" },
      createdAt: 1,
      operationId: "op_1",
      fetchedAt: 2,
    }
    await appendCollabChatEvents([base, { ...base, payload: { text: "same event" } }])
    expect(await listCollabChatEvents("ses_1")).toHaveLength(1)
    expect(await getDb().collabChatSyncStates.get("ses_1")).toBeUndefined()
    await appendCollabChatEvents([{ ...base, id: "evt_2", sequence: 2, operationId: "op_2" }])
    expect(await getDb().collabChatSyncStates.get("ses_1")).toBeUndefined()
  })

  describe("content a redaction withdrew (C07)", () => {
    const event = (
      id: string,
      sequence: number,
      kind: string,
      payload: Record<string, unknown>
    ) => ({
      id,
      orgId: "org_1",
      sessionId: "ses_1",
      sequence,
      kind: kind as "message.created",
      actor: { kind: "human" as const, id: "usr_1" },
      payload,
      createdAt: sequence,
      operationId: `op_${id}`,
      fetchedAt: 2,
    })
    const secret = [{ type: "text", text: "secret" }]
    const created = event("e1", 1, "message.created", {
      messageId: "m1",
      role: "user",
      parts: secret,
    })
    const corrected = event("e2", 2, "message.corrected", { targetMessageId: "m1", parts: secret })
    const other = event("e3", 3, "message.created", {
      messageId: "m2",
      role: "user",
      parts: secret,
    })
    const redacted = event("e4", 4, "message.redacted", { targetMessageId: "m1" })
    const expected = [
      { ...created, payload: { messageId: "m1", redacted: true } },
      { ...corrected, payload: { targetMessageId: "m1", redacted: true } },
      other,
      { ...redacted, payload: { targetMessageId: "m1", redacted: true } },
    ]

    it.each([
      ["after the message", [[created, corrected, other], [redacted]]],
      ["in the same batch", [[created, corrected, other, redacted]]],
      ["before the message is received again", [[redacted], [created, corrected, other]]],
      [
        "and the whole log is replayed",
        [
          [created, corrected, other, redacted],
          [created, corrected, other, redacted],
        ],
      ],
    ])("leaves the cache when it arrives %s", async (_when, batches) => {
      for (const batch of batches) await appendCollabChatEvents(batch)
      expect(await listCollabChatEvents("ses_1")).toEqual(expected)
    })

    it("touches only the session it was redacted in", async () => {
      const elsewhere = { ...created, id: "x1", sessionId: "ses_2" }
      await appendCollabChatEvents([elsewhere, created])
      await appendCollabChatEvents([redacted])
      expect(await listCollabChatEvents("ses_2")).toEqual([elsewhere])
    })

    it("does not read the transcript to add a new message to it", async () => {
      await appendCollabChatEvents([created])
      const table = getDb().collabChatEvents
      const read = jest.fn((value: unknown) => value)
      table.hook("reading", read as never)
      try {
        await appendCollabChatEvents([other])
        expect(read).not.toHaveBeenCalled()
      } finally {
        table.hook("reading").unsubscribe(read as never)
      }
    })

    it("scrubs a cache filled before the rule existed", async () => {
      await getDb().collabChatEvents.bulkPut([created, corrected, other, redacted])
      await scrubCollabChatEvents("ses_1")
      expect(await listCollabChatEvents("ses_1")).toEqual(expected)
    })
  })

  it("notes how far joining or leaving a room got, and nothing else about it", async () => {
    const state = {
      sessionId: "room",
      orgId: "org",
      lastSequence: 7,
      policyRevision: 3,
      connected: true,
    }
    await putCollabChatSyncState({ ...state, updatedAt: 1 })
    const joined = { sharedSessionId: "s1", inviteId: "i1" }
    await noteCollabChatMembership("room", "org", { joined })
    expect(await listUnloadedJoinedRooms()).toMatchObject([{ ...state, joined }])
    // Leaving is the later word.
    await noteCollabChatMembership("room", "org", { ended: "left" })
    expect(await listUnloadedJoinedRooms()).toEqual([])
    expect(await getDb().collabChatSyncStates.get("room")).toMatchObject({
      ...state,
      ended: "left",
    })
    // A room this device never pulled has no state yet.
    await noteCollabChatMembership("new", "org", { joined })
    expect(await listUnloadedJoinedRooms()).toMatchObject([
      { sessionId: "new", orgId: "org", lastSequence: 0, connected: false },
    ])
  })

  it("rewrites only the members that changed", async () => {
    const member = (userId: string, role: "member" | "viewer") => ({
      sessionId: "ses_1",
      orgId: "org_1",
      userId,
      role,
      approver: false,
      guest: false,
      createdAt: 1,
      updatedAt: 1,
      fetchedAt: 1,
    })
    await replaceCollabChatMembers("org_1", "ses_1", [
      member("a", "member"),
      member("b", "member"),
      member("c", "member"),
    ])
    const put = jest.spyOn(getDb().collabChatMemberships, "bulkPut")
    try {
      await replaceCollabChatMembers("org_1", "ses_1", [
        { ...member("a", "member"), fetchedAt: 9 },
        member("b", "viewer"),
      ])
      expect(put.mock.calls.flatMap(([rows]) => rows.map((row) => row.userId))).toEqual(["b"])
    } finally {
      put.mockRestore()
    }
    const rows = await getDb().collabChatMemberships.where("sessionId").equals("ses_1").toArray()
    expect(rows.map((row) => [row.userId, row.role]).sort()).toEqual([
      ["a", "member"],
      ["b", "viewer"],
    ])
  })

  it("purges every cached resource immediately after access is revoked", async () => {
    await getDb().collabChatSessions.put({
      id: "ses_1",
      orgId: "org_1",
      workspaceId: "ws_1",
      title: "Private",
      status: "active",
      createdBy: { kind: "human", id: "usr_1" },
      createdAt: 1,
      updatedAt: 1,
      revision: 1,
      policyRevision: 1,
      fetchedAt: 1,
    })
    await getDb().collabChatAttachments.put({
      id: "attachment_1",
      sessionId: "ses_1",
      orgId: "org_1",
      attachmentId: "attachment_1",
      messageId: "msg_1",
      status: "pending",
      updatedAt: 1,
    })
    await purgeCollabChatSession("ses_1")
    expect(await getDb().collabChatSessions.get("ses_1")).toBeUndefined()
    expect(await getDb().collabChatAttachments.get("attachment_1")).toBeUndefined()
  })
})
