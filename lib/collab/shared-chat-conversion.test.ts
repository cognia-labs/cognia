import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { getExecutionBroker } from "@/lib/execution/broker"
import { resolveAuthoritativeSessionMessages } from "@/lib/export/resolve-session-messages"
import {
  SharedImportChangedError,
  SharedImportMessageTooLargeError,
  convertLocalSessionToShared,
  resolveSharedAttachmentParts,
  uploadMessageAttachments,
} from "./shared-chat-conversion"
import { CollabError } from "./client"
import {
  prepareSharedImportBatch,
  SharedChatTeamSessionUnsupportedError,
  SharedImportTurnRunningError,
} from "./shared-import-batch"
import {
  createFakeSharedChatServer,
  type FakeSharedChatServer,
} from "./testing/fake-shared-chat-server"

jest.mock("@/lib/export/resolve-session-messages", () => {
  const actual = jest.requireActual("@/lib/export/resolve-session-messages")
  return {
    ...actual,
    resolveAuthoritativeSessionMessages: jest.fn((...args: unknown[]) =>
      actual.resolveAuthoritativeSessionMessages(...args)
    ),
  }
})

jest.mock("@/lib/db/schema", () => {
  const actual = jest.requireActual("@/lib/db/schema")
  const getDbMock = jest.fn((...args: unknown[]) => actual.getDb(...args))
  return new Proxy(actual, {
    get(target, prop, receiver) {
      if (prop === "getDb") return getDbMock
      return Reflect.get(target, prop, receiver)
    },
  })
})
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readHostPersonContext: jest.fn().mockResolvedValue({ connectedOwners: [] }),
  recordPersonalSinkReceipt: jest.fn().mockResolvedValue(undefined),
}))

const dbFixture = createDbTestFixture()

describe("shared attachment downloads", () => {
  const parts = [
    { type: "file" as const, mediaType: "text/plain", url: "cognia://shared-attachment/file" },
  ]
  function clientFor(patch = {}) {
    return {
      createSessionAttachmentDownloadTicket: jest.fn().mockResolvedValue({
        attachment: {
          id: "file",
          sessionId: "session",
          status: "available",
          mediaType: "text/plain",
          byteLength: 5,
          sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
          ...patch,
        },
        ticket: "single-use-header",
      }),
      downloadSessionAttachment: jest.fn().mockResolvedValue(new Blob(["hello"])),
    }
  }
  it("uses an authenticated ticket and checks bytes before returning renderable parts", async () => {
    const client = clientFor()
    expect(await resolveSharedAttachmentParts(client, "org", "session", parts)).toEqual([
      { ...parts[0], url: "data:text/plain;base64,aGVsbG8=" },
    ])
    expect(client.downloadSessionAttachment).toHaveBeenCalledWith(
      "org",
      "file",
      "single-use-header"
    )
  })
  it.each([{ id: "other" }, { sessionId: "other" }, { orgId: "other" }, { status: "deleted" }])(
    "rejects mismatched attachment scope %j",
    async (patch) => {
      const client = clientFor(patch)
      await expect(resolveSharedAttachmentParts(client, "org", "session", parts)).rejects.toThrow(
        "scope mismatch"
      )
      expect(client.downloadSessionAttachment).not.toHaveBeenCalled()
    }
  )
  it.each([{ byteLength: 9 }, { sha256: "0".repeat(64) }])(
    "rejects corrupt attachment bytes %j",
    async (patch) => {
      await expect(
        resolveSharedAttachmentParts(clientFor(patch), "org", "session", parts)
      ).rejects.toThrow("integrity mismatch")
    }
  )
  it("preserves ordinary text and inline files without issuing tickets", async () => {
    const client = clientFor()
    const normal = [
      { type: "text" as const, text: "hello" },
      { ...parts[0], url: "data:text/plain;base64,aA==" },
    ]
    expect(await resolveSharedAttachmentParts(client, "org", "session", normal)).toEqual(normal)
    expect(client.createSessionAttachmentDownloadTicket).not.toHaveBeenCalled()
  })
  it("keeps a placeholder for an attachment the server says is gone", async () => {
    const client = clientFor()
    client.createSessionAttachmentDownloadTicket.mockRejectedValueOnce(
      new CollabError(410, "attachment unavailable", "attachment_unavailable")
    )
    const named = [
      { ...parts[0], filename: "notes.txt" },
      { type: "text" as const, text: "hi" },
    ]
    expect(await resolveSharedAttachmentParts(client, "org", "session", named)).toEqual([
      {
        type: "data-shared-attachment-unavailable",
        data: { attachmentId: "file", filename: "notes.txt", mediaType: "text/plain" },
      },
      named[1],
    ])
    expect(client.downloadSessionAttachment).not.toHaveBeenCalled()
  })
  it("keeps a placeholder when the attachment is deleted between ticket and download", async () => {
    const client = clientFor()
    client.downloadSessionAttachment.mockRejectedValueOnce(new CollabError(404, "not found"))
    expect(await resolveSharedAttachmentParts(client, "org", "session", parts)).toEqual([
      {
        type: "data-shared-attachment-unavailable",
        data: { attachmentId: "file", mediaType: "text/plain" },
      },
    ])
  })
  it.each([
    ["the ticket", new CollabError(500, "storage unavailable")],
    ["the ticket", new CollabError(404, "not found")],
    ["the ticket", new TypeError("Failed to fetch")],
    ["the download", new CollabError(503, "unavailable")],
  ])("still fails the pull when %s fails for another reason", async (step, error) => {
    const client = clientFor()
    if (step === "the ticket")
      client.createSessionAttachmentDownloadTicket.mockRejectedValueOnce(error)
    else client.downloadSessionAttachment.mockRejectedValueOnce(error)
    await expect(resolveSharedAttachmentParts(client, "org", "session", parts)).rejects.toBe(error)
  })
})

const TARGET = { localSessionId: "local_1", orgId: "org_1", workspaceId: "workspace_1" }

const text = (value: string) => [{ type: "text" as const, text: value }]

async function putSession(patch: Partial<ChatSession> = {}) {
  await getDb().sessions.put({
    id: "local_1",
    projectId: "workspace_1",
    title: "Private history",
    kind: "direct",
    createdAt: 1,
    updatedAt: 2,
    ...patch,
  })
}

async function putMessage(id: string, patch: Partial<StoredMessage> = {}) {
  await getDb().messages.put({
    id,
    sessionId: "local_1",
    projectId: "workspace_1",
    role: "user",
    parts: text(id),
    createdAt: 3,
    ...patch,
  })
}

/** Review the conversation, then share what was reviewed. */
async function share(server: FakeSharedChatServer, target = TARGET) {
  const client = server.client as never
  const batch = await prepareSharedImportBatch(client, target)
  return convertLocalSessionToShared(client, { ...target, batchDigest: batch.digest })
}

const binding = async () => (await getDb().sessions.get("local_1"))?.collaboration
const attemptOf = async () => (await getDb().sessions.get("local_1"))?.sharingAttempt
/** [id, text] of the local conversation, oldest first. */
async function localTranscript(): Promise<[string, string][]> {
  const rows = await getDb().messages.where("sessionId").equals("local_1").sortBy("createdAt")
  return rows.map((row) => [
    row.id,
    row.parts.map((part) => (part as { text?: string }).text).join(""),
  ])
}
const importedPayloads = (server: FakeSharedChatServer) =>
  server.client.importSessionEvents.mock.calls.flatMap(([, , events]) =>
    events.map((event) => event.payload)
  )

describe("local-to-shared chat conversion", () => {
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await putSession()
    await putMessage("message_1", { parts: text("hello") })
    await putMessage("message_2", { role: "assistant", parts: text("hi"), createdAt: 4 })
  })
  afterAll(dbFixture.dispose)

  it("withholds personal content before any upload and protects later members", async () => {
    const parts = [
      { type: "text" as const, text: "owner private summary" },
      { type: "file" as const, url: "cognia-media:private", mediaType: "image/png" },
    ]
    await getDb().messages.update("message_2", {
      parts,
      metadata: {
        personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
      },
    })
    const server = createFakeSharedChatServer()
    const result = await share(server)
    expect(result.importedAttachmentCount).toBe(0)
    expect(server.transcript(result.session.id)).toEqual([
      ["message_1", "hello"],
      ["message_2", "[Withheld: personal content of Host owner]"],
    ])
    expect(JSON.stringify(server.events(result.session.id))).not.toMatch(
      /owner private summary|cognia-media:private/
    )
    expect(server.client.createSharedSession).toHaveBeenCalledWith(
      "org_1",
      "workspace_1",
      expect.objectContaining({ title: expect.stringContaining("[Withheld:") })
    )
    // Local canonical history remains intact, while future members receive
    // only the already safe event payloads.
    expect((await getDb().messages.get("message_2"))?.parts).toEqual(parts)
    expect(
      jest.requireMock("@/lib/execution/personal-sink").recordPersonalSinkReceipt
    ).toHaveBeenCalledWith(
      { sessionId: "local_1", sessionDerived: true },
      [{ kind: "local-person" }],
      "withhold",
      JSON.stringify(parts),
      { kind: "shared-session", orgId: "org_1", sessionId: result.session.id }
    )
  })

  it("deletes an unfinished room holding content that became personal since", async () => {
    const server = createFakeSharedChatServer()
    server.client.updateSharedSession.mockRejectedValueOnce(new TypeError("offline"))
    await expect(share(server)).rejects.toThrow("offline")
    const [old] = server.rooms()
    await getDb().messages.update("message_1", {
      metadata: {
        personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
      },
    })
    const { session } = await share(server)
    expect(server.rooms().map((room) => room.id)).toEqual([session.id])
    expect(session.id).not.toBe(old.id)
    expect(JSON.stringify(server.events(session.id))).not.toContain("hello")
  })

  it("binds the local session only after every message and the activation succeed", async () => {
    await getDb().sessions.update("local_1", { programmaticCreator: "plugin:example" })
    const server = createFakeSharedChatServer()
    const result = await share(server)

    const [room] = server.rooms()
    expect(room).toMatchObject({ title: "Private history", status: "active" })
    expect(server.transcript(room.id)).toEqual([
      ["message_1", "hello"],
      ["message_2", "hi"],
    ])
    expect(result).toMatchObject({ importedMessageCount: 2, refusedEditCount: 0 })
    const local = (await getDb().sessions.get("local_1"))!
    expect(local.programmaticCreator).toBe("plugin:example")
    expect(local.collaboration).toEqual({
      orgId: "org_1",
      workspaceId: "workspace_1",
      sessionId: room.id,
      policyRevision: 2,
      syncCursor: 2,
    })
    expect(local.sharingAttempt).toBeUndefined()
    // The chat is now a room several people read: memory turns off.
    expect(local).toMatchObject({ memoryUse: false, memoryLearn: false })
  })

  it("keeps the memory a room setting already chose when the chat becomes shared", async () => {
    const memory = { memoryUse: true, memoryLearn: true }
    await getDb().sessions.update("local_1", { roomSettings: { memory: true }, ...memory })
    await share(createFakeSharedChatServer())
    expect(await getDb().sessions.get("local_1")).toMatchObject(memory)
  })

  it("leaves the conversation private when the import fails", async () => {
    const server = createFakeSharedChatServer()
    server.client.importSessionEvents.mockRejectedValueOnce(new Error("import failed"))
    await expect(share(server)).rejects.toThrow("import failed")
    expect(await binding()).toBeUndefined()
    expect(server.client.updateSharedSession).not.toHaveBeenCalled()
  })

  it("refuses a character-team room before it creates anything on the server", async () => {
    // Converting one left `kind: "team"` and `teamId` on the row beside the
    // new `collaboration` block, so the session became two things at once:
    // `useTeamChat` kept writing replies straight to Dexie while the sync
    // pulled the server's events into the same list, and nobody outside ever
    // saw the room answer. Refusing is the honest outcome until a shared
    // session can carry a team.
    await putSession({ kind: "team", teamId: "team_1" })
    const server = createFakeSharedChatServer()
    await expect(
      convertLocalSessionToShared(server.client as never, { ...TARGET, batchDigest: "any" })
    ).rejects.toThrow(SharedChatTeamSessionUnsupportedError)
    expect(server.client.createSharedSession).not.toHaveBeenCalled()
    expect(await binding()).toBeUndefined()
  })

  it("publishes each message's reference metadata with its event", async () => {
    // The converted transcript's backlinks live in the payload: without the
    // field the shared copy of an `@chat:` turn has no `metadata.mentions`.
    const shared = {
      mentions: [{ kind: "entity", id: "session:source_a", label: "Sprint planning" }],
      continuationOf: "original-request",
      continuationRuntime: { kind: "external", agentId: "ext-1" },
      promptPreamble: {
        sections: ["references"],
        references: [{ kind: "entity", entityKind: "session", title: "Sprint planning" }],
      },
    }
    await putMessage("message_refs", {
      createdAt: 5,
      // `usage` is not part of the reference subset — must NOT cross the boundary.
      metadata: { ...shared, usage: { tokens: 12 } },
    } as never)
    const server = createFakeSharedChatServer()
    await share(server)
    const payloads = Object.fromEntries(
      importedPayloads(server).map((payload) => [payload.messageId, payload])
    )
    expect(payloads.message_refs.metadata).toEqual(shared)
    // Plain messages carry no metadata field at all.
    expect(payloads.message_1).not.toHaveProperty("metadata")
  })

  it("leaves out a message its author recalled", async () => {
    await putMessage("recalled", { parts: [], metadata: { deletedAt: 9 }, createdAt: 5 } as never)
    const server = createFakeSharedChatServer()
    const { importedMessageCount, session } = await share(server)
    expect(importedMessageCount).toBe(2)
    expect(server.transcript(session.id).map(([id]) => id)).toEqual(["message_1", "message_2"])
    expect((await getDb().messages.get("recalled"))?.collaboration).toBeUndefined()
  })

  describe("edits and deletions while the share runs (C01)", () => {
    it("sends nothing when the conversation is no longer the reviewed one (C04)", async () => {
      const server = createFakeSharedChatServer()
      const batch = await prepareSharedImportBatch(server.client, TARGET)
      await putMessage("message_3", { createdAt: 5 })
      await expect(
        convertLocalSessionToShared(server.client as never, {
          ...TARGET,
          batchDigest: batch.digest,
        })
      ).rejects.toThrow(SharedImportChangedError)
      expect(server.requests()).toBe(0)
    })

    it("does not open the room when a message changed during the import", async () => {
      const server = createFakeSharedChatServer()
      const store = server.client.importSessionEvents.getMockImplementation()!
      server.client.importSessionEvents.mockImplementationOnce(async (...args) => {
        await getDb().messages.update("message_1", { parts: text("hello, edited") })
        await getDb().messages.delete("message_2")
        return store(...args)
      })
      await expect(share(server)).rejects.toThrow(SharedImportChangedError)
      expect(server.rooms().map((room) => room.status)).toEqual(["importing"])
      expect(await localTranscript()).toEqual([["message_1", "hello, edited"]])

      // Reviewed again, the changed conversation replaces the unfinished room.
      const { session } = await share(server)
      expect(server.rooms().map((room) => room.id)).toEqual([session.id])
      expect(server.transcript(session.id)).toEqual(await localTranscript())
    })

    it("keeps what was changed while the room opened, and tells the room", async () => {
      await putMessage("message_3", { createdAt: 5 })
      const server = createFakeSharedChatServer()
      const open = server.client.updateSharedSession.getMockImplementation()!
      server.client.updateSharedSession.mockImplementationOnce(async (...args) => {
        await getDb().messages.update("message_1", { parts: text("hello, edited") })
        await getDb().messages.delete("message_3")
        return open(...args)
      })
      const { session, refusedEditCount } = await share(server)
      expect(refusedEditCount).toBe(0)
      const expected = [
        ["message_1", "hello, edited"],
        ["message_2", "hi"],
      ]
      expect(await localTranscript()).toEqual(expected)
      expect(server.transcript(session.id)).toEqual(expected)
      // The cursor stays at the import, so the next pull reads the two changes
      // as events; the corrected row already carries the later one.
      expect(await binding()).toMatchObject({ syncCursor: 3 })
      expect((await getDb().messages.get("message_1"))?.collaboration).toMatchObject({
        version: 2,
        eventSequence: 4,
      })
    })

    it("counts an edit the room refuses, and keeps it here", async () => {
      const server = createFakeSharedChatServer()
      const open = server.client.updateSharedSession.getMockImplementation()!
      server.client.updateSharedSession.mockImplementationOnce(async (...args) => {
        await getDb().messages.update("message_2", { parts: text("hi, edited") })
        return open(...args)
      })
      const { session, refusedEditCount } = await share(server)
      expect(refusedEditCount).toBe(1)
      expect((await localTranscript())[1]).toEqual(["message_2", "hi, edited"])
      expect(server.transcript(session.id)[1]).toEqual(["message_2", "hi"])
      expect(await binding()).toBeDefined()
    })
  })

  describe("messages added while the share runs (C01)", () => {
    const RUNNING_TURN = { kind: "chat", label: "turn", sessionId: "local_1" } as const
    /** Run `change` while the server opens the room. */
    const whileOpening = (server: FakeSharedChatServer, change: () => Promise<unknown>) => {
      const open = server.client.updateSharedSession.getMockImplementation()!
      server.client.updateSharedSession.mockImplementationOnce(async (...args) => {
        await change()
        return open(...args)
      })
    }

    it("does not bind while it holds a reply the room was never told of", async () => {
      const server = createFakeSharedChatServer()
      whileOpening(server, () => putMessage("late_reply", { role: "assistant", createdAt: 5 }))
      await expect(share(server)).rejects.toThrow(SharedImportChangedError)
      expect(await binding()).toBeUndefined()

      // Nobody joined the opened room: reviewed again, one with everything replaces it.
      const { session } = await share(server)
      expect(server.rooms().map((room) => room.id)).toEqual([session.id])
      expect((await localTranscript()).map(([id]) => id)).toContain("late_reply")
      expect(server.transcript(session.id)).toEqual(await localTranscript())
    })

    it("binds over a message that was recalled as soon as it was added", async () => {
      const server = createFakeSharedChatServer()
      whileOpening(server, () =>
        putMessage("recalled_now", { createdAt: 5, metadata: { deletedAt: 6 } as never })
      )
      const { session } = await share(server)
      expect(await binding()).toMatchObject({ sessionId: session.id })
    })

    it("asks the server for nothing while a turn is running", async () => {
      const leg = await getExecutionBroker().acquire(RUNNING_TURN)
      const server = createFakeSharedChatServer()
      await expect(share(server)).rejects.toThrow(SharedImportTurnRunningError)
      expect(server.requests()).toBe(0)
      leg.release()
      await share(server)
    })

    it("does not bind under a turn that started while the room opened", async () => {
      const server = createFakeSharedChatServer()
      let leg: Awaited<ReturnType<ReturnType<typeof getExecutionBroker>["acquire"]>> | undefined
      whileOpening(server, async () => {
        leg = await getExecutionBroker().acquire(RUNNING_TURN)
      })
      await expect(share(server)).rejects.toThrow(SharedImportTurnRunningError)
      expect(await binding()).toBeUndefined()
      leg?.release()
      const { session } = await share(server)
      expect(server.rooms().map((room) => room.id)).toEqual([session.id])
    })
  })

  describe("trying again (C02, C03)", () => {
    const failActivation = (server: FakeSharedChatServer) =>
      server.client.updateSharedSession.mockRejectedValueOnce(new TypeError("offline"))

    it("goes on with the same room when nothing changed", async () => {
      const server = createFakeSharedChatServer()
      failActivation(server)
      await expect(share(server)).rejects.toThrow("offline")
      const [draft] = server.rooms()
      expect(await attemptOf()).toMatchObject({ kind: "history", sharedSessionId: draft.id })
      const { session } = await share(server)
      expect(session.id).toBe(draft.id)
      expect(server.client.importSessionEvents).toHaveBeenCalledTimes(1)
      expect(server.client.deleteSharedSession).not.toHaveBeenCalled()
      expect(await attemptOf()).toBeUndefined()
    })

    it("lands on the room whose opening answer was lost", async () => {
      const server = createFakeSharedChatServer()
      const open = server.client.updateSharedSession.getMockImplementation()!
      server.client.updateSharedSession.mockImplementationOnce(async (...args) => {
        await open(...args)
        throw new TypeError("connection lost")
      })
      await expect(share(server)).rejects.toThrow("connection lost")
      const { session } = await share(server)
      expect(server.rooms().map((room) => room.id)).toEqual([session.id])
      expect(server.client.updateSharedSession).toHaveBeenCalledTimes(1)
      expect(await binding()).toMatchObject({ sessionId: session.id, syncCursor: 2 })
    })

    it("replaces the unfinished room when the history changed, so both ends are equal", async () => {
      const server = createFakeSharedChatServer()
      failActivation(server)
      await expect(share(server)).rejects.toThrow("offline")
      await getDb().messages.delete("message_2")
      await getDb().messages.update("message_1", { parts: text("hello, edited") })
      const { session, importedMessageCount } = await share(server)
      expect(importedMessageCount).toBe(1)
      expect(server.rooms().map((room) => room.id)).toEqual([session.id])
      expect(server.transcript(session.id)).toEqual(await localTranscript())
      expect(await binding()).toMatchObject({ sessionId: session.id, syncCursor: 1 })
    })

    it("shares into the workspace chosen now, and deletes the room of the earlier one", async () => {
      const server = createFakeSharedChatServer()
      failActivation(server)
      await expect(share(server)).rejects.toThrow("offline")
      const { session } = await share(server, { ...TARGET, workspaceId: "workspace_2" })
      expect(server.rooms()).toMatchObject([{ id: session.id, workspaceId: "workspace_2" }])
      expect(await binding()).toMatchObject({ workspaceId: "workspace_2" })
    })

    it("does not reuse a room it deleted when the conversation is changed back", async () => {
      const server = createFakeSharedChatServer()
      const first = (await prepareSharedImportBatch(server.client, TARGET)).digest
      failActivation(server)
      await expect(share(server)).rejects.toThrow("offline")
      await getDb().messages.update("message_1", { parts: text("other") })
      failActivation(server)
      await expect(share(server)).rejects.toThrow("offline")
      await getDb().messages.update("message_1", { parts: text("hello") })
      expect((await prepareSharedImportBatch(server.client, TARGET)).digest).toBe(first)
      await share(server)
      const operations = server.client.createSharedSession.mock.calls.map(
        ([, , input]) => input.operationId
      )
      expect(new Set(operations).size).toBe(3)
      expect(server.rooms()).toHaveLength(1)
    })

    it("starts over when the opened room was already told of a later edit", async () => {
      const server = createFakeSharedChatServer()
      const open = server.client.updateSharedSession.getMockImplementation()!
      server.client.updateSharedSession.mockImplementationOnce(async (...args) => {
        await getDb().messages.update("message_1", { parts: text("edited") })
        return open(...args)
      })
      const append = server.client.appendSessionEvent.getMockImplementation()!
      server.client.appendSessionEvent.mockImplementationOnce(async (...args) => {
        await append(...args)
        throw new TypeError("connection lost")
      })
      await expect(share(server)).rejects.toThrow("connection lost")
      await getDb().messages.update("message_1", { parts: text("hello") })
      const { session } = await share(server)
      expect(server.rooms().map((room) => room.id)).toEqual([session.id])
      expect(server.transcript(session.id)).toEqual(await localTranscript())
    })

    it("refuses a room the server answers from another workspace", async () => {
      const server = createFakeSharedChatServer()
      const create = server.client.createSharedSession.getMockImplementation()!
      server.client.createSharedSession.mockImplementationOnce(async (...args) => ({
        ...(await create(...args)),
        workspaceId: "workspace_9",
      }))
      await expect(share(server)).rejects.toThrow("another workspace")
      expect(server.client.importSessionEvents).not.toHaveBeenCalled()
    })

    it.each(["foreign-session", "gap", "message-id", "role", "parts"])(
      "refuses an unfinished room whose history does not match: %s",
      async (mismatch) => {
        const server = createFakeSharedChatServer()
        failActivation(server)
        await expect(share(server)).rejects.toThrow("offline")
        const list = server.client.listSessionEvents.getMockImplementation()!
        server.client.listSessionEvents.mockImplementationOnce(async (...args) => {
          const [first, ...rest] = await list(...args)
          const payload = first.payload as Record<string, unknown>
          if (mismatch === "foreign-session") first.sessionId = "other"
          if (mismatch === "gap") first.sequence = 2
          if (mismatch === "message-id") payload.messageId = "other"
          if (mismatch === "role") payload.role = "assistant"
          if (mismatch === "parts") payload.parts = null
          return [first, ...rest]
        })
        await expect(share(server)).rejects.toThrow(/history/)
        expect(await binding()).toBeUndefined()
      }
    )
  })

  describe("request count (K02)", () => {
    it.each([
      [200, 2],
      [2_000, 20],
    ])("imports %i messages in %i requests", async (count, imports) => {
      await getDb().messages.clear()
      await getDb().messages.bulkPut(
        Array.from({ length: count }, (_, index) => ({
          id: `m${String(index).padStart(4, "0")}`,
          sessionId: "local_1",
          role: "user" as const,
          parts: text(`message ${index}`),
          createdAt: index + 1,
        }))
      )
      const server = createFakeSharedChatServer()
      const { session } = await share(server)
      expect(server.client.importSessionEvents).toHaveBeenCalledTimes(imports)
      // Who I am, the room, and its opening: nothing else grows with the history.
      expect(server.requests()).toBe(imports + 3)
      expect(server.transcript(session.id)).toEqual(await localTranscript())
    })

    it("halves a batch that is too large for one request", async () => {
      await getDb().messages.clear()
      for (let index = 0; index < 8; index++)
        await putMessage(`m${index}`, { parts: text("x".repeat(1_000)), createdAt: index })
      const server = createFakeSharedChatServer({ bodyLimit: 4_000 })
      const { session } = await share(server)
      expect(server.transcript(session.id)).toEqual(await localTranscript())
      const sizes = server.client.importSessionEvents.mock.calls.map(
        ([, , events]) => events.length
      )
      expect(sizes).toEqual([8, 4, 2, 2, 4, 2, 2])
    })

    it("names the message that is too large by itself", async () => {
      await putMessage("huge", { parts: text("x".repeat(9_000)), createdAt: 9 })
      const server = createFakeSharedChatServer({ bodyLimit: 4_000 })
      const failure = await share(server).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(SharedImportMessageTooLargeError)
      expect(failure).toMatchObject({ messageId: "huge" })
    })
  })
})

describe("attachments of a converted conversation", () => {
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await putSession({ title: "Imported history" })
  })
  afterAll(dbFixture.dispose)

  const putFileMessage = (url: string) =>
    putMessage("message_1", {
      parts: [{ type: "file", url, mediaType: "image/png", filename: "shot.png" }],
    })
  const PNG = "data:image/png;base64,AQID"
  const sharedUrls = (server: FakeSharedChatServer, sessionId: string) =>
    server
      .events(sessionId)
      .flatMap((event) => event.payload.parts as { url?: string }[])
      .map((part) => part.url)

  it.each(["activation", "attachment-commit"])(
    "reuses uploaded files after an uncertain %s response",
    async (failure) => {
      await putFileMessage(PNG)
      const server = createFakeSharedChatServer()
      const method =
        failure === "activation"
          ? server.client.updateSharedSession
          : server.client.commitSessionAttachment
      const answer = method.getMockImplementation()! as (...args: unknown[]) => Promise<never>
      ;(method as jest.Mock).mockImplementationOnce(async (...args: unknown[]) => {
        await answer(...args)
        throw new Error("response lost")
      })
      await expect(share(server)).rejects.toThrow("response lost")
      expect(await binding()).toBeUndefined()
      const { session } = await share(server)
      expect(server.client.initializeSessionAttachment).toHaveBeenCalledTimes(1)
      expect(server.client.uploadSessionAttachment).toHaveBeenCalledTimes(1)
      expect(server.client.importSessionEvents).toHaveBeenCalledTimes(1)
      const [attachment] = server.client.uploadSessionAttachment.mock.calls[0].slice(1)
      expect(sharedUrls(server, session.id)).toEqual([`cognia://shared-attachment/${attachment}`])
      expect(server.client.commitSessionAttachment).toHaveBeenLastCalledWith(
        "org_1",
        session.id,
        attachment,
        server.events(session.id)[0].id
      )
      expect((await binding())?.sessionId).toBe(session.id)
    }
  )

  it("stores a message with files before the ones after it, in the order of the history", async () => {
    await putMessage("before", { createdAt: 1 })
    await putFileMessage(PNG)
    await putMessage("after", { createdAt: 9 })
    const server = createFakeSharedChatServer()
    const { session } = await share(server)
    const batches = server.client.importSessionEvents.mock.calls.map(([, , events]) =>
      events.map((event) => event.payload.messageId)
    )
    expect(batches).toEqual([["before", "message_1"], ["after"]])
    expect(server.events(session.id).map((event) => event.payload.messageId)).toEqual([
      "before",
      "message_1",
      "after",
    ])
  })

  // `part.url` comes from whatever a foreign transcript carried — the external
  // agent importers write it verbatim. Fetching it would make the authenticated
  // webview reach an attacker-chosen host and upload the response.
  it("refuses to fetch a loopback attachment URL", async () => {
    await putFileMessage("http://127.0.0.1:9999/secret")
    const fetchSpy = jest.spyOn(globalThis, "fetch")
    await expect(share(createFakeSharedChatServer())).rejects.toThrow(/private\/loopback/)
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it("keeps local media renderable and atomically caches namespaced server events", async () => {
    // `data:` resolves in-process and reaches no network, so the guard lets it through.
    await putFileMessage(PNG)
    const server = createFakeSharedChatServer({ baseUrl: "https://collab.example/" })
    const { importedAttachmentCount, session } = await share(server)
    expect(importedAttachmentCount).toBe(1)
    expect(server.client.uploadSessionAttachment.mock.calls[0][3]).toEqual(
      new Uint8Array([1, 2, 3])
    )
    expect((await getDb().messages.get("message_1"))?.parts[0]).toMatchObject({ url: PNG })
    const key = JSON.stringify(["https://collab.example", "org_1", session.id])
    expect(await getDb().collabChatEvents.toArray()).toEqual([
      expect.objectContaining({
        id: `${key}:event:${server.events(session.id)[0].id}`,
        sessionId: key,
      }),
    ])
  })

  it("retains extracted text and already shared attachments without reading bytes", async () => {
    const parts = [
      { type: "file", filename: "notes.txt", mediaType: "text/plain", text: "extracted text" },
      { type: "file", mediaType: "image/png", url: "cognia://shared-attachment/existing" },
    ] as unknown as StoredMessage["parts"]
    await putMessage("message_1", { parts })
    const server = createFakeSharedChatServer()
    await share(server)
    expect(server.client.initializeSessionAttachment).not.toHaveBeenCalled()
    expect(importedPayloads(server)[0].parts).toEqual(parts)
  })

  it("does not bind or cache events while binding a file is uncertain", async () => {
    await putFileMessage(PNG)
    const server = createFakeSharedChatServer()
    server.client.commitSessionAttachment.mockRejectedValue(new Error("connection lost"))
    await expect(share(server)).rejects.toThrow("connection lost")
    expect(await binding()).toBeUndefined()
    expect(await getDb().collabChatEvents.count()).toBe(0)
    expect(server.client.updateSharedSession).not.toHaveBeenCalled()
  })

  it.each(["missing", "shared"])(
    "rejects a %s source before creating a remote session",
    async (state) => {
      if (state === "missing") await getDb().sessions.delete("local_1")
      else
        await getDb().sessions.update("local_1", {
          collaboration: {
            orgId: "org_1",
            workspaceId: "workspace_1",
            sessionId: "existing",
            policyRevision: 1,
            syncCursor: 0,
          },
        })
      const server = createFakeSharedChatServer()
      await expect(share(server)).rejects.toThrow(
        state === "missing" ? "does not exist" : "already shared"
      )
      expect(server.client.createSharedSession).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])("resolves local media only when its bytes exist: %s", async (exists) => {
    await putFileMessage("cognia-media:hash")
    if (exists)
      await getDb().messageMedia.put({
        hash: "hash",
        mediaType: "image/png",
        width: 1,
        height: 1,
        byteSize: 3,
        blob: new Blob([new Uint8Array([1, 2, 3])]),
        createdAt: 1,
        lastUsedAt: 1,
      })
    const server = createFakeSharedChatServer()
    const result = share(server)
    if (exists) {
      await expect(result).resolves.toMatchObject({ importedAttachmentCount: 1 })
      expect(server.client.uploadSessionAttachment).toHaveBeenCalledWith(
        "org_1",
        expect.any(String),
        "ticket",
        new Uint8Array([1, 2, 3])
      )
    } else await expect(result).rejects.toThrow("could not be read")
  })

  it.each([true, false])("validates attachment fetch success: %s", async (ok) => {
    await putFileMessage("https://example.com/image.png")
    const fetchSpy = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: ok ? 200 : 404 }))
    try {
      const result = share(createFakeSharedChatServer())
      if (ok) await expect(result).resolves.toMatchObject({ importedAttachmentCount: 1 })
      else await expect(result).rejects.toThrow("could not be read")
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it("preserves existing author identity and system provenance", async () => {
    await putMessage("system", { role: "system", parts: [], createdAt: 1 })
    await putMessage("agent", { role: "assistant", senderId: "named-agent", createdAt: 2 })
    await putMessage("human", { senderId: "named-human", createdAt: 3 })
    await putMessage("attributed", {
      createdAt: 4,
      collaboration: {
        author: { kind: "human", id: "original", displayName: "Original" },
        sourceEventId: "old",
        eventSequence: 1,
        version: 1,
      },
    })
    const server = createFakeSharedChatServer()
    await share(server)
    expect(
      importedPayloads(server).map((payload) => (payload.author as { id: string }).id)
    ).toEqual(["system", "named-agent", "named-human", "original"])
  })

  it.each(["identity", "attachment", "upload", "event"] as const)(
    "fences account changes during %s before the next remote write",
    async (stage) => {
      await putFileMessage("https://example.com/image.png")
      const server = createFakeSharedChatServer()
      const { digest } = await prepareSharedImportBatch(server.client, TARGET)
      const sourceDb = getDb()
      const switchAccount = () => jest.mocked(getDb).mockReturnValue({} as typeof sourceDb)
      const fetchSpy = jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
        if (stage === "attachment") switchAccount()
        return new Response(new Uint8Array([1, 2, 3]))
      })
      const during = (method: jest.Mock) => {
        const answer = method.getMockImplementation()!
        method.mockImplementation(async (...args: unknown[]) => {
          const result = await answer(...args)
          switchAccount()
          return result
        })
      }
      if (stage === "identity") during(server.client.identity)
      if (stage === "upload") during(server.client.uploadSessionAttachment as jest.Mock)
      if (stage === "event") during(server.client.importSessionEvents as jest.Mock)
      try {
        await expect(
          convertLocalSessionToShared(server.client as never, { ...TARGET, batchDigest: digest })
        ).rejects.toMatchObject({ name: "AbortError" })
        expect(server.client.updateSharedSession).not.toHaveBeenCalled()
        expect(server.client.commitSessionAttachment).not.toHaveBeenCalled()
        if (stage === "identity") expect(server.client.createSharedSession).not.toHaveBeenCalled()
        if (stage === "attachment")
          expect(server.client.initializeSessionAttachment).not.toHaveBeenCalled()
      } finally {
        fetchSpy.mockRestore()
        jest.mocked(getDb).mockImplementation(jest.requireActual("@/lib/db/schema").getDb)
      }
      expect((await sourceDb.sessions.get("local_1"))?.collaboration).toBeUndefined()
    }
  )
})

const cloudProvenance = {
  v: 1 as const,
  providerId: "google" as const,
  resourceKind: "doc" as const,
  resourceId: "abcdefghijklmnop1234",
  url: "https://docs.google.com/document/d/abcdefghijklmnop1234/edit",
  title: "Plan",
  fetchedAt: 1,
  completeness: { status: "complete" as const },
}

it("re-parses a document's provenance before its message is uploaded", async () => {
  jest.mocked(getDb).mockReturnValue({} as ReturnType<typeof getDb>)
  const parts = [
    {
      type: "file",
      mediaType: "text/markdown",
      text: "body",
      remoteDocument: {
        ...cloudProvenance,
        accountId: "private-account",
        authorizationEpoch: "private-epoch",
        accountBinding: { accountId: "private-account" },
      },
    },
  ]
  const { client } = createFakeSharedChatServer()
  const result = await uploadMessageAttachments(client as never, "o", "remote", {
    id: "m",
    sessionId: "s",
    role: "user",
    parts,
    createdAt: 1,
  } as never)
  expect(result.parts[0]).toHaveProperty("remoteDocument", cloudProvenance)
  expect(JSON.stringify(result)).not.toMatch(/private-account|authorizationEpoch|accountBinding/)
  jest.mocked(getDb).mockImplementation(jest.requireActual("@/lib/db/schema").getDb)
})

describe("a conversation the paired Host holds (#10)", () => {
  const row = (id: string, role: "user" | "assistant", value: string, createdAt: number) => ({
    id,
    sessionId: "local_1",
    role,
    parts: text(value),
    createdAt,
  })
  let host: StoredMessage[]

  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await putSession({ title: "Paired chat" })
    host = [
      row("host_m1", "user", "First question", 100),
      row("host_m2", "assistant", "Host answer", 200),
    ]
    jest.mocked(resolveAuthoritativeSessionMessages).mockImplementation(async (session) => ({
      session,
      messages: JSON.parse(JSON.stringify(host)) as StoredMessage[],
      source: "host",
    }))
  })
  afterEach(() => {
    const actual = jest.requireActual("@/lib/export/resolve-session-messages")
    jest
      .mocked(resolveAuthoritativeSessionMessages)
      .mockImplementation(actual.resolveAuthoritativeSessionMessages)
  })
  afterAll(dbFixture.dispose)

  it("shares the whole history and stores what this device never cached", async () => {
    await getDb().messages.put(host[1])
    const server = createFakeSharedChatServer()
    const { importedMessageCount, session } = await share(server)
    expect(importedMessageCount).toBe(2)
    expect(server.transcript(session.id)).toEqual([
      ["host_m1", "First question"],
      ["host_m2", "Host answer"],
    ])
    expect((await getDb().messages.get("host_m1"))?.collaboration?.remoteMessageId).toBe("host_m1")
    expect((await getDb().messages.get("host_m2"))?.collaboration?.remoteMessageId).toBe("host_m2")
  })

  it("does not bring back a cached message deleted while the room opened (C01)", async () => {
    await getDb().messages.put(host[0])
    const server = createFakeSharedChatServer()
    const open = server.client.updateSharedSession.getMockImplementation()!
    server.client.updateSharedSession.mockImplementationOnce(async (...args) => {
      await getDb().messages.delete("host_m1")
      return open(...args)
    })
    const { session } = await share(server)
    expect(await localTranscript()).toEqual([["host_m2", "Host answer"]])
    expect(server.transcript(session.id)).toEqual([["host_m2", "Host answer"]])
  })

  it("follows a change the Host made while the room opened", async () => {
    const server = createFakeSharedChatServer()
    const open = server.client.updateSharedSession.getMockImplementation()!
    server.client.updateSharedSession.mockImplementationOnce(async (...args) => {
      host = [row("host_m1", "user", "First question, edited", 100)]
      return open(...args)
    })
    const { session } = await share(server)
    expect(server.transcript(session.id)).toEqual([["host_m1", "First question, edited"]])
    expect(await localTranscript()).toEqual([["host_m1", "First question, edited"]])
  })

  it("fails instead of opening an empty room when the Host is unreachable", async () => {
    jest
      .mocked(resolveAuthoritativeSessionMessages)
      .mockRejectedValueOnce(new Error("host offline"))
    const server = createFakeSharedChatServer()
    await expect(share(server)).rejects.toThrow("host offline")
    expect(server.requests()).toBe(0)
  })
})

describe("what an assistant's message shows in the room (#12)", () => {
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await putSession({ workingDir: "/Users/alice/work/repo" })
  })
  afterAll(dbFixture.dispose)

  it("leaves out reasoning, raw tool data and PII, and keeps uploaded attachments", async () => {
    await putMessage("asst_1", {
      role: "assistant",
      parts: [
        { type: "reasoning", text: "HIDDEN_REASONING_THOUGHT" },
        {
          type: "tool-bash",
          toolCallId: "tc-1",
          state: "output-available",
          input: { command: "cat /etc/passwd && echo secret-cmd" },
          output: "RAW_TOOL_STDOUT_SHOULD_NOT_LEAK",
        },
        {
          type: "tool-edit",
          toolCallId: "tc-2",
          state: "output-available",
          input: {
            file_path: "/Users/alice/work/repo/src/index.ts",
            old_string: "SECRET_OLD_CODE",
            new_string: "SECRET_NEW_CODE",
          },
          output: "ok",
        },
        { type: "text", text: "Contact alice@example.com for deploy status" },
        {
          type: "file",
          mediaType: "text/plain",
          filename: "report.txt",
          url: "data:text/plain;base64,aGVsbG8=",
        },
      ],
    } as never)
    const server = createFakeSharedChatServer()
    await share(server)
    const serialized = JSON.stringify(importedPayloads(server)[0].parts)
    expect(serialized).not.toMatch(
      /HIDDEN_REASONING_THOUGHT|cat \/etc\/passwd|RAW_TOOL_STDOUT|SECRET_OLD_CODE|SECRET_NEW_CODE|alice@example\.com/
    )
    // Summary projection keeps safe workspace-relative edit stats & uploaded attachment ref.
    expect(serialized).toContain("src/index.ts")
    expect(serialized).toContain("cognia://shared-attachment/")
  })

  it("binds an uploaded file on a retry although the projection moved its part", async () => {
    await putMessage("asst_retry", {
      role: "assistant",
      parts: [
        { type: "reasoning", text: "HIDDEN_REASONING" },
        { type: "text", text: "Here is the file" },
        {
          type: "file",
          mediaType: "text/plain",
          filename: "notes.txt",
          url: "data:text/plain;base64,aGVsbG8=",
        },
      ],
    } as never)
    const server = createFakeSharedChatServer()
    server.client.commitSessionAttachment.mockRejectedValueOnce(new Error("connection lost"))
    await expect(share(server)).rejects.toThrow("connection lost")
    const { session } = await share(server)
    const [first, second] = server.client.commitSessionAttachment.mock.calls
    expect(second).toEqual(first)
    expect(second[1]).toBe(session.id)
    expect(server.client.uploadSessionAttachment).toHaveBeenCalledTimes(1)
  })
})
