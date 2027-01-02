/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { waitFor } from "@testing-library/react"

import type { StoredMessage } from "@cognia/agent-config-types"
import { TranscriptController } from "@/lib/chat/transcript/controller"
import { transcriptCapabilitiesV1 } from "@/lib/chat/transcript/source"
import type { MediaResponse } from "@/lib/headless/types"
import { messageRepository } from "@/lib/plugin/api/message-repository"
import { getDb } from "@/lib/db/schema"
import { __resetSearchIndexerForTesting } from "@/lib/chat/search/indexer"
import * as messageMedia from "@/lib/db/message-media"
import { putMessageMedia } from "@/lib/db/message-media"
import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import responseSchemas from "@/protocol/companion-response-schemas.json"

jest.mock("@/lib/db/message-media", () => {
  const actual = jest.requireActual("@/lib/db/message-media")
  return {
    ...actual,
    getMessageMedia: jest.fn((...args: unknown[]) => actual.getMessageMedia(...args)),
  }
})

const mockGetMessageMedia = jest.mocked(messageMedia.getMessageMedia)

// Persistence schedules a trailing search-index drain. Do not let one test's
// timer run against another test's deliberately bounded cursor fixtures.
afterEach(__resetSearchIndexerForTesting)

import {
  __resetInstalledForTests,
  installDesktopMessageSource,
  locateTranscriptMessage,
  persistIncomingMessage,
  readMessagesPage,
  readSessionPage,
  readTranscriptTimeline,
  readTranscriptTurnMessages,
} from "./desktop-message-source"

// Most of these tests never exercise the media path; they only have to
// satisfy `RuntimeBridge`, whose `respondMedia` is required precisely so a
// bridge that cannot answer media cannot be passed off as one that can.
const respondMedia = jest.fn(async () => {})

async function putExposedSession(id: string): Promise<void> {
  await getDb().sessions.put({
    id,
    title: id,
    kind: "direct",
    createdAt: 1,
    updatedAt: 1,
  } as never)
}

it("describes every field of a stored message in the page a device reads", () => {
  // A field added to the row fails to compile here until the contract has it.
  const fields: Record<keyof StoredMessage, true> = {
    id: true,
    sessionId: true,
    workingSetSnapshot: true,
    turnKey: true,
    projectId: true,
    role: true,
    parts: true,
    senderId: true,
    senderKind: true,
    collaboration: true,
    platformMessageId: true,
    platformConversationKey: true,
    metadata: true,
    createdAt: true,
  }
  expect(Object.keys(responseSchemas.$defs.BridgeMessageRow.properties).sort()).toEqual(
    Object.keys(fields).sort()
  )
})

describe("readSessionPage", () => {
  beforeEach(async () => {
    __resetInstalledForTests()
    await getDb().sessions.clear()
    await getDb().messages.clear()
  })

  it("returns sessions ordered by updatedAt desc without an unbounded total scan", async () => {
    const db = getDb()
    await db.sessions.bulkPut([
      { id: "s1", title: "old", kind: "direct", createdAt: 0, updatedAt: 1 } as never,
      { id: "s2", title: "mid", kind: "direct", createdAt: 0, updatedAt: 5 } as never,
      { id: "s3", title: "new", kind: "direct", createdAt: 0, updatedAt: 10 } as never,
    ])
    const page = await readSessionPage(10, 0, undefined, "owner")
    expect(page.rows.map((r) => r.id)).toEqual(["s3", "s2", "s1"])
    expect(page).not.toHaveProperty("total")
    expect(page.has_more).toBe(false)
    expect(page.next_offset).toBeUndefined()
  })

  it("keeps owner derived text and excludes heavyweight execution-only session fields", async () => {
    const db = getDb()
    await db.sessions.put({
      id: "s-heavy",
      title: "Heavy",
      kind: "direct",
      projectId: "p1",
      characterId: "c1",
      teamId: "team1",
      lastMessagePreview: "Last answer",
      lastMessageAt: 2,
      systemPrompt: "x".repeat(64 * 1024),
      scratchpad: "y".repeat(64 * 1024),
      branchSeed: { kind: "transcript", content: "z".repeat(64 * 1024) },
      createdAt: 1,
      updatedAt: 2,
    } as never)

    const page = await readSessionPage(10, 0, undefined, "owner")

    expect(page.rows).toEqual([
      {
        id: "s-heavy",
        title: "Heavy",
        kind: "direct",
        projectId: "p1",
        characterId: "c1",
        teamId: "team1",
        lastMessagePreview: "Last answer",
        lastMessageAt: 2,
        createdAt: 1,
        updatedAt: 2,
      },
    ])
    expect(JSON.stringify(page).length).toBeLessThan(1024)
    expect(await db.sessions.get("s-heavy")).toMatchObject({
      title: "Heavy",
      lastMessagePreview: "Last answer",
      scratchpad: "y".repeat(64 * 1024),
    })
  })

  it("does not expose embedded resource sessions to the companion connector", async () => {
    const db = getDb()
    await db.sessions.bulkPut([
      { id: "visible", title: "Visible", kind: "direct", createdAt: 0, updatedAt: 1 } as never,
      {
        id: "embedded",
        title: "Embedded",
        kind: "resource-workbench",
        visibility: "embedded",
        createdAt: 0,
        updatedAt: 2,
      } as never,
    ])

    const page = await readSessionPage(10, 0, undefined, "owner")
    expect(page.rows.map((row) => row.id)).toEqual(["visible"])
    expect(page.has_more).toBe(false)
  })

  it("paginates with limit + offset and reports next_offset", async () => {
    const db = getDb()
    const rows = Array.from({ length: 5 }, (_, i) => ({
      id: `s${i}`,
      title: `t${i}`,
      kind: "direct",
      createdAt: 0,
      updatedAt: i,
    })) as never[]
    await db.sessions.bulkPut(rows)

    const page1 = await readSessionPage(2, 0, undefined, "owner")
    expect(page1.rows.map((r) => r.id)).toEqual(["s4", "s3"])
    expect(page1.next_offset).toBe(2)

    const page2 = await readSessionPage(2, 2, undefined, "owner")
    expect(page2.rows.map((r) => r.id)).toEqual(["s2", "s1"])
    expect(page2.next_offset).toBe(4)

    const page3 = await readSessionPage(2, 4, undefined, "owner")
    expect(page3.rows.map((r) => r.id)).toEqual(["s0"])
    expect(page3.next_offset).toBeUndefined()
  })

  it("caps an oversized page request", async () => {
    const db = getDb()
    await db.sessions.bulkPut(
      Array.from({ length: 205 }, (_, i) => ({
        id: `s${i}`,
        title: `t${i}`,
        kind: "direct",
        createdAt: 0,
        updatedAt: i,
      })) as never[]
    )

    const page = await readSessionPage(10_000, 0, undefined, "owner")

    expect(page.rows).toHaveLength(200)
    expect(page.has_more).toBe(true)
    expect(page.next_offset).toBe(200)
  })

  it("filters by before cursor", async () => {
    const db = getDb()
    await db.sessions.bulkPut([
      { id: "old", title: "o", kind: "direct", createdAt: 0, updatedAt: 1 } as never,
      { id: "mid", title: "m", kind: "direct", createdAt: 0, updatedAt: 5 } as never,
      { id: "new", title: "n", kind: "direct", createdAt: 0, updatedAt: 10 } as never,
    ])
    const page = await readSessionPage(10, 0, 5, "owner")
    expect(page.rows.map((r) => r.id)).toEqual(["old"])
    expect(page.has_more).toBe(false)
  })

  it("rejects a non-positive limit", async () => {
    await expect(readSessionPage(0, 0, undefined, "owner")).rejects.toThrow(/limit/)
    await expect(readSessionPage(-1, 0, undefined, "owner")).rejects.toThrow(/limit/)
  })

  it("rejects a negative offset", async () => {
    await expect(readSessionPage(10, -1, undefined, "owner")).rejects.toThrow(/offset/)
  })
})

describe("installDesktopMessageSource — update", () => {
  beforeEach(async () => {
    __resetInstalledForTests()
    const db = getDb()
    await db.messages.clear()
    await db.sessions.clear()
    await putExposedSession("s1")
  })

  it("calls update on a message-update-request and reports success", async () => {
    type Listener = (e: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    const listen = jest.fn(async (event: string, h: Listener) => {
      handlers[event] = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: true,
    })

    // Seed a message.
    const db = getDb()
    await db.messages.put({
      id: "m1",
      sessionId: "s1",
      role: "user",
      parts: [{ type: "text", text: "old" }],
      createdAt: 1,
    } as never)

    handlers["companion://message-update-request"]({
      payload: {
        requestId: "rid-u",
        kind: "update",
        sessionId: "s1",
        messageId: "m1",
        updates: { content: "new" },
      },
    })

    await waitFor(() => expect(invoke).toHaveBeenCalled())

    expect(invoke).toHaveBeenCalledWith("companion_message_response", {
      requestId: "rid-u",
      result: null,
      error: null,
    })

    const after = await db.messages.get("m1")
    const txt = (after?.parts?.[0] as { text?: string } | undefined)?.text
    expect(txt).toBe("new")
  })

  it("reports an error when update throws", async () => {
    type Listener = (e: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    const listen = jest.fn(async (event: string, h: Listener) => {
      handlers[event] = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: true,
    })

    // Force the repository to throw by passing an `updates` shape that
    // breaks Dexie. Easiest path: stub the underlying table.
    const db = getDb()
    const original = db.messages.get.bind(db.messages)
    db.messages.get = (() => {
      throw new Error("dexie offline")
    }) as unknown as typeof db.messages.get

    handlers["companion://message-update-request"]({
      payload: {
        requestId: "rid-err",
        kind: "update",
        sessionId: "s1",
        messageId: "m1",
        updates: { content: "x" },
      },
    })

    await waitFor(() => expect(invoke).toHaveBeenCalled())

    expect(invoke).toHaveBeenCalledWith("companion_message_response", {
      requestId: "rid-err",
      result: null,
      error: expect.stringContaining("dexie offline"),
    })

    db.messages.get = original
  })
})

describe("installDesktopMessageSource — delete", () => {
  beforeEach(async () => {
    __resetInstalledForTests()
    await getDb().messages.clear()
    await getDb().sessions.clear()
    await putExposedSession("s1")
  })

  it("deletes the message and reports success", async () => {
    type Listener = (e: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    const listen = jest.fn(async (event: string, h: Listener) => {
      handlers[event] = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: true,
    })

    const db = getDb()
    await db.messages.put({
      id: "m1",
      sessionId: "s1",
      role: "user",
      parts: [],
      createdAt: 1,
    } as never)

    handlers["companion://message-delete-request"]({
      payload: { requestId: "rid-d", kind: "delete", sessionId: "s1", messageId: "m1" },
    })

    await waitFor(() => expect(invoke).toHaveBeenCalled())

    expect(await db.messages.get("m1")).toBeUndefined()
    expect(invoke).toHaveBeenCalledWith("companion_message_response", {
      requestId: "rid-d",
      result: null,
      error: null,
    })
  })

  it("reports error on delete failure", async () => {
    type Listener = (e: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    const listen = jest.fn(async (event: string, h: Listener) => {
      handlers[event] = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: true,
    })

    const db = getDb()
    await db.messages.put({
      id: "m1",
      sessionId: "s1",
      role: "user",
      parts: [],
      createdAt: 1,
    } as never)
    const original = db.messages.bulkDelete.bind(db.messages)
    db.messages.bulkDelete = (() => {
      throw new Error("write blocked")
    }) as unknown as typeof db.messages.bulkDelete

    handlers["companion://message-delete-request"]({
      payload: { requestId: "rid-de", kind: "delete", sessionId: "s1", messageId: "m1" },
    })
    await waitFor(() => expect(invoke).toHaveBeenCalled())

    expect(invoke).toHaveBeenCalledWith("companion_message_response", {
      requestId: "rid-de",
      result: null,
      error: expect.stringContaining("write blocked"),
    })

    db.messages.bulkDelete = original
  })
})

describe("installDesktopMessageSource — session_list", () => {
  beforeEach(async () => {
    __resetInstalledForTests()
    await getDb().sessions.clear()
  })

  it("returns a paginated session page", async () => {
    type Listener = (e: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    const listen = jest.fn(async (event: string, h: Listener) => {
      handlers[event] = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: true,
    })

    const db = getDb()
    await db.sessions.bulkPut([
      { id: "s1", title: "a", kind: "direct", createdAt: 0, updatedAt: 1 } as never,
      { id: "s2", title: "b", kind: "direct", createdAt: 0, updatedAt: 2 } as never,
    ])

    handlers["companion://session-list-request"]({
      payload: { requestId: "rid-l", kind: "session_list", limit: 10, offset: 0 },
    })

    await waitFor(() => expect(invoke).toHaveBeenCalled())

    expect(invoke).toHaveBeenCalledWith("companion_message_response", {
      requestId: "rid-l",
      result: expect.objectContaining({
        rows: expect.arrayContaining([expect.objectContaining({ id: "s2" })]),
        has_more: false,
      }),
      error: null,
    })
  })

  it("reports error on invalid limit", async () => {
    type Listener = (e: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    const listen = jest.fn(async (event: string, h: Listener) => {
      handlers[event] = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: true,
    })

    handlers["companion://session-list-request"]({
      payload: { requestId: "rid-bad", kind: "session_list", limit: 0, offset: 0 },
    })

    await waitFor(() => expect(invoke).toHaveBeenCalled())

    expect(invoke).toHaveBeenCalledWith("companion_message_response", {
      requestId: "rid-bad",
      result: null,
      error: expect.stringContaining("limit"),
    })
  })
})

describe("install guard", () => {
  beforeEach(() => __resetInstalledForTests())

  it("second call returns a no-op when already installed", async () => {
    type Listener = (e: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    const listen = jest.fn(async (event: string, h: Listener) => {
      handlers[event] = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    const teardown1 = await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: true,
    })
    const teardown2 = await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: false,
    })
    teardown2()
    teardown1()
    // The second listener set did NOT fire.
    expect(listen).toHaveBeenCalledTimes(11)
  })

  it("forceReinstall: false short-circuits when already installed", async () => {
    type Listener = (e: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    const listen = jest.fn(async (event: string, h: Listener) => {
      handlers[event] = h
      return () => {}
    })
    const invoke = jest.fn(async () => ({}))

    const teardown1 = await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: true,
    })
    // All bridge listeners registered once.
    expect(listen).toHaveBeenCalledTimes(11)

    // Second call with forceReinstall: false short-circuits — no extra listens.
    const teardown2 = await installDesktopMessageSource({
      bridge: { listen, invoke, respondMedia },
      forceReinstall: false,
    })
    expect(listen).toHaveBeenCalledTimes(11)

    teardown2()
    teardown1()
  })
})

describe("readMessagesPage", () => {
  beforeEach(async () => {
    __resetInstalledForTests()
    await getDb().messages.clear()
    await getDb().sessions.clear()
    await putExposedSession("s1")
  })

  it("returns messages in createdAt-ascending order for the session", async () => {
    const db = getDb()
    await db.messages.bulkPut([
      {
        id: "m3",
        sessionId: "s1",
        role: "user",
        parts: [{ type: "text", text: "third" }],
        createdAt: 30,
      },
      {
        id: "m1",
        sessionId: "s1",
        role: "user",
        parts: [{ type: "text", text: "first" }],
        createdAt: 10,
      },
      {
        id: "m2",
        sessionId: "s1",
        role: "assistant",
        parts: [{ type: "text", text: "second" }],
        createdAt: 20,
      },
      {
        id: "x",
        sessionId: "other",
        role: "user",
        parts: [{ type: "text", text: "elsewhere" }],
        createdAt: 0,
      },
    ] as never)

    const page = await readMessagesPage("s1")
    expect(page.rows.map((r) => r.id)).toEqual(["m1", "m2", "m3"])
    expect(page).not.toHaveProperty("total")
    expect(page.next_offset).toBeUndefined()
  })

  it("keeps the host's syncRevision clock off the wire rows", async () => {
    await getDb().messages.put({
      id: "m1",
      sessionId: "s1",
      role: "user",
      parts: [{ type: "text", text: "hello" }],
      createdAt: 10,
    } as never)
    const stored = (await getDb().messages.get("m1")) as unknown as Record<string, unknown>
    expect(typeof stored.syncRevision).toBe("number")

    const page = await readMessagesPage("s1")
    expect(page.rows).toHaveLength(1)
    expect(page.rows[0]).not.toHaveProperty("syncRevision")
    expect(page.rows[0]).toMatchObject({ id: "m1", parts: [{ type: "text", text: "hello" }] })
  })

  it("paginates with limit + offset and reports next_offset", async () => {
    const db = getDb()
    const rows = Array.from({ length: 5 }, (_, i) => ({
      id: `m${i}`,
      sessionId: "s1",
      role: "user" as const,
      parts: [{ type: "text" as const, text: `t${i}` }],
      createdAt: i,
    }))
    await db.messages.bulkPut(rows as never)

    const page1 = await readMessagesPage("s1", 2, 0)
    expect(page1.rows.map((r) => r.id)).toEqual(["m0", "m1"])
    expect(page1.next_offset).toBe(2)

    const page2 = await readMessagesPage("s1", 2, 2)
    expect(page2.rows.map((r) => r.id)).toEqual(["m2", "m3"])
    expect(page2.next_offset).toBe(4)

    const page3 = await readMessagesPage("s1", 2, 4)
    expect(page3.rows.map((r) => r.id)).toEqual(["m4"])
    expect(page3.next_offset).toBeUndefined()
  })

  it("uses a bounded indexed query instead of materializing the full session history", async () => {
    const db = getDb()
    await db.messages.bulkPut(
      Array.from({ length: 10 }, (_, i) => ({
        id: `m${i}`,
        sessionId: "s1",
        role: "user",
        parts: [{ type: "text", text: String(i) }],
        createdAt: i + 1,
      })) as never[]
    )
    const fullMaterialization = jest
      .spyOn(messageRepository, "getBySessionId")
      .mockRejectedValue(new Error("full materialization must not run"))

    try {
      const page = await readMessagesPage("s1", 2, 0)

      expect(fullMaterialization).not.toHaveBeenCalled()
      expect(page.rows).toHaveLength(2)
      expect(page.rows[0]).toEqual(
        expect.objectContaining({ id: "m0", sessionId: "s1", createdAt: 1 })
      )
    } finally {
      fullMaterialization.mockRestore()
    }
  })

  it("returns an empty page for a session with no messages", async () => {
    await putExposedSession("ghost")
    const page = await readMessagesPage("ghost")
    expect(page.rows).toEqual([])
    expect(page).not.toHaveProperty("total")
    expect(page.next_offset).toBeUndefined()
  })

  it("expands media refs only on the bounded legacy message page", async () => {
    await putExposedSession("legacy-session")
    const hash = "c".repeat(64)
    await getDb().messages.put({
      id: "legacy-media",
      sessionId: "legacy-session",
      role: "assistant",
      parts: [{ type: "file", url: `cognia-media:${hash}`, mediaType: "image/png" }],
      createdAt: 1,
    } as never)
    mockGetMessageMedia.mockResolvedValueOnce({
      hash,
      mediaType: "image/png",
      width: 1,
      height: 1,
      blob: {
        arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
      } as Blob,
      byteSize: 3,
      createdAt: 1,
      lastUsedAt: 1,
    })

    const page = await readMessagesPage("legacy-session", 1, 0)

    expect((page.rows[0]?.parts[0] as { url?: string }).url).toBe("data:image/png;base64,AQID")
  })
})

describe("shared conversations (shared-session-access port)", () => {
  const binding = {
    orgId: "org-1",
    workspaceId: "ws-1",
    sessionId: "remote-1",
    policyRevision: 1,
    syncCursor: 0,
  }
  const port = {
    assertRead: jest.fn(async (_session: unknown) => undefined),
    assertLocalMutation: jest.fn(async (_session: unknown, _action: unknown) => undefined),
    runRequester: jest.fn(async (_id: string) => undefined),
    finishRun: jest.fn(async (_id: string, _status: unknown) => undefined),
  }

  beforeEach(async () => {
    __resetInstalledForTests()
    __resetPortsForTesting()
    jest.clearAllMocks()
    await getDb().messages.clear()
    await getDb().sessions.clear()
    await getDb().sessions.put({
      id: "shared",
      title: "shared",
      kind: "direct",
      createdAt: 1,
      updatedAt: 1,
      collaboration: binding,
    } as never)
  })
  afterAll(() => __resetPortsForTesting())

  it("reads a shared conversation only once the collab module's read check passes", async () => {
    __setPortForTesting("shared-session-access", port)
    await expect(readMessagesPage("shared")).resolves.toMatchObject({ rows: [] })
    expect(port.assertRead).toHaveBeenCalledWith(expect.objectContaining({ id: "shared" }))

    port.assertRead.mockRejectedValueOnce(new Error("SESSION_NOT_FOUND"))
    await expect(readMessagesPage("shared")).rejects.toThrow("SESSION_NOT_FOUND")
  })

  it("refuses a shared conversation to every paired reader when no module provides the port", async () => {
    __setPortForTesting("shared-session-access", null)
    await expect(readMessagesPage("shared")).rejects.toThrow("SESSION_NOT_FOUND")
    const page = await readSessionPage(10, 0, undefined, "owner")
    expect(page.rows.map((row) => row.id)).not.toContain("shared")
  })

  it("leaves a local conversation's reads and writes to the local checks alone", async () => {
    __setPortForTesting("shared-session-access", port)
    await putExposedSession("local")
    await expect(readMessagesPage("local")).resolves.toMatchObject({ rows: [] })
    await expect(persistIncomingMessage("local", "hello", undefined)).resolves.toMatchObject({
      message_id: expect.any(String),
    })
    expect(port.assertRead).not.toHaveBeenCalled()
    expect(port.assertLocalMutation).not.toHaveBeenCalled()
  })

  it("posts into a shared conversation only through its server", async () => {
    __setPortForTesting("shared-session-access", port)
    port.assertLocalMutation.mockRejectedValueOnce(new Error("SHARED_SESSION_SERVER_REQUIRED"))
    await expect(persistIncomingMessage("shared", "hello", undefined)).rejects.toThrow(
      "SHARED_SESSION_SERVER_REQUIRED"
    )
    expect(port.assertLocalMutation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "shared" }),
      "session.post"
    )

    __setPortForTesting("shared-session-access", null)
    await expect(persistIncomingMessage("shared", "hello", undefined)).rejects.toThrow(
      "SHARED_SESSION_SERVER_REQUIRED"
    )
    expect(await getDb().messages.where("sessionId").equals("shared").count()).toBe(0)
  })
})

describe("persistIncomingMessage", () => {
  beforeEach(async () => {
    __resetInstalledForTests()
    await getDb().messages.clear()
    await getDb().sessions.clear()
    await putExposedSession("s1")
  })

  it("creates a user message in Dexie and returns its id", async () => {
    const out = await persistIncomingMessage("s1", "hello from phone", undefined)
    expect(out.message_id).toMatch(/^[0-9a-z]+$/)

    const row = await getDb().messages.get(out.message_id)
    expect(row?.sessionId).toBe("s1")
    expect(row?.role).toBe("user")
    const text = (row?.parts?.[0] as { text?: string } | undefined)?.text
    expect(text).toBe("hello from phone")
  })

  it("honors explicit assistant role", async () => {
    const out = await persistIncomingMessage("s1", "from assistant", "assistant")
    const row = await getDb().messages.get(out.message_id)
    expect(row?.role).toBe("assistant")
  })

  it("rejects empty content", async () => {
    await expect(persistIncomingMessage("s1", "", undefined)).rejects.toThrow(/content/)
  })

  it("rejects empty sessionId", async () => {
    await expect(persistIncomingMessage("", "x", undefined)).rejects.toThrow(/sessionId/)
  })
})

/**
 * The `[sessionId+createdAt]` index as the keyset reader uses it, over rows
 * already in descending order: `between` bounds the newest timestamp,
 * `filter` drops the cursor row's ties, `limit` reads a chunk.
 */
function keysetCollection(
  rowsDescending: Array<{ createdAt: number; id: string }>,
  reads?: number[]
) {
  const make = (keep: (row: { createdAt: number; id: string }) => boolean) => ({
    between: (_lower: unknown, upper: [string, number]) =>
      make((row) => row.createdAt <= upper[1] && keep(row)),
    reverse: () => make(keep),
    filter: (predicate: (row: { createdAt: number; id: string }) => boolean) =>
      make((row) => keep(row) && predicate(row)),
    limit: (count: number) => ({
      toArray: async () => {
        const page = rowsDescending.filter(keep).slice(0, count)
        reads?.push(page.length)
        return page
      },
    }),
  })
  return make(() => true)
}

/** A completed turn's version as the Host's timeline reports it to `pairedReader`. */
async function versionOf(
  turnKey: string,
  sessionId = "s1",
  pairedReader?: unknown
): Promise<number> {
  const page = await readTranscriptTimeline({ sessionId, limit: 100, pairedReader })
  const item = page.items.find(
    (entry) => entry.kind === "completed-turn" && entry.turnKey === turnKey
  )
  if (!item || item.kind !== "completed-turn") throw new Error(`no completed turn ${turnKey}`)
  return item.detailRevision
}

describe("transcript bridge projections", () => {
  beforeEach(async () => {
    __resetInstalledForTests()
    await getDb().messages.clear()
    await getDb().sessions.clear()
    await getDb().sessions.put({
      id: "s1",
      title: "Transcript",
      kind: "direct",
      transcriptRevision: 4,
      createdAt: 1,
      updatedAt: 1,
    } as never)
  })

  it("keeps explicit turns complete and unique across single-turn pages", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 9 }, (_, index) => ({
        id: `message-${index}`,
        sessionId: "s1",
        turnKey: `explicit-${Math.floor(index / 3)}`,
        role: index % 3 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `message ${index}` }],
        createdAt: index + 1,
      })) as never[]
    )

    let cursor: string | undefined
    for (const turn of [2, 1, 0]) {
      const page = await readTranscriptTimeline({ sessionId: "s1", limit: 1, cursor })
      expect(page.items).toHaveLength(1)
      expect(page.items[0]).toMatchObject({
        itemKey: `explicit-${turn}`,
        userMessages: [{ id: `message-${turn * 3}` }],
        finalResponse: { id: `message-${turn * 3 + 2}` },
        collapsed: { messageCount: 3 },
      })
      expect(page.hasMore).toBe(turn > 0)
      cursor = page.nextCursor
    }
  })

  it("does not consume system items excluded by the page limit", async () => {
    await getDb().messages.bulkPut(
      ["system", "system", "user", "assistant"].map((role, index) => ({
        id: `message-${index}`,
        sessionId: "s1",
        role,
        parts: [{ type: "text", text: role }],
        createdAt: index + 1,
      })) as never[]
    )
    const newest = await readTranscriptTimeline({ sessionId: "s1", limit: 1 })
    const middle = await readTranscriptTimeline({
      sessionId: "s1",
      limit: 1,
      cursor: newest.nextCursor,
    })
    const oldest = await readTranscriptTimeline({
      sessionId: "s1",
      limit: 1,
      cursor: middle.nextCursor,
    })
    expect(newest.items.map((item) => item.itemKey)).toEqual(["turn:message-2"])
    expect(middle.items.map((item) => item.itemKey)).toEqual(["system:message-1"])
    expect(middle.hasMore).toBe(true)
    expect(oldest.items.map((item) => item.itemKey)).toEqual(["system:message-0"])
    expect(oldest.hasMore).toBe(false)
  })

  it("finishes an explicit turn across scan chunks and preserves equal-timestamp index order", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 202 }, (_, index) => ({
        id: `message-${String(index).padStart(3, "0")}`,
        sessionId: "s1",
        turnKey: index === 0 ? "older" : "newest",
        role: index <= 1 ? "user" : "assistant",
        parts: [{ type: "text", text: `message ${index}` }],
        createdAt: 1,
      })) as never[]
    )
    const page = await readTranscriptTimeline({ sessionId: "s1", limit: 1 })
    expect(page.items[0]).toMatchObject({
      itemKey: "newest",
      userMessages: [{ id: "message-001" }],
      finalResponse: { id: "message-201" },
      collapsed: { messageCount: 201 },
    })
    const older = await readTranscriptTimeline({
      sessionId: "s1",
      limit: 1,
      cursor: page.nextCursor,
    })
    expect(older.items.map((item) => item.itemKey)).toEqual(["older"])
    expect(older.hasMore).toBe(false)
  })

  it("returns only complete turns at the scan cap and paginates an oversized single turn instead of throwing", async () => {
    const rows = Array.from({ length: 2_003 }, (_, index) => ({
      id: `message-${index}`,
      sessionId: "s1",
      turnKey: index < 2_001 ? "oversized" : "newest",
      role: index === 0 || index === 2_001 ? "user" : "assistant",
      parts: [{ type: "text", text: "message" }],
      createdAt: index + 1,
    })).reverse()
    // Keep the cap check deterministic without fake-indexeddb's expensive
    // reverse cursor emulation. Smaller tests above exercise actual DB order;
    // this mock only has to honour the keyset bound the reader asks for.
    const reads: number[] = []
    const query = jest
      .spyOn(getDb().messages, "where")
      .mockReturnValue(keysetCollection(rows, reads) as never)
    try {
      const page = await readTranscriptTimeline({ sessionId: "s1", limit: 2 })
      expect(page.items).toHaveLength(1)
      expect(page.items[0]).toMatchObject({ itemKey: "newest", collapsed: { messageCount: 2 } })
      expect(page.hasMore).toBe(true)
      // Ten scan chunks, then one row to learn whether anything is older.
      expect(reads).toEqual([...Array(10).fill(200), 1])
      reads.length = 0
      const oversizedPage = await readTranscriptTimeline({
        sessionId: "s1",
        cursor: page.nextCursor,
      })
      expect(oversizedPage.items).toHaveLength(1)
      expect(oversizedPage.items[0]).toMatchObject({ itemKey: "oversized" })
      expect(oversizedPage.hasMore).toBe(false)
      expect(oversizedPage.nextCursor).toBeUndefined()
    } finally {
      query.mockRestore()
    }
  })

  it("paginates a system-only history beyond the scan cap without losing entries", async () => {
    const rows = Array.from({ length: 2_001 }, (_, index) => ({
      id: `system-${index}`,
      sessionId: "s1",
      role: "system",
      parts: [],
      createdAt: index + 1,
    })).reverse()
    const query = jest
      .spyOn(getDb().messages, "where")
      .mockReturnValue(keysetCollection(rows) as never)
    try {
      const seen: string[] = []
      let cursor: string | undefined
      do {
        const page = await readTranscriptTimeline({ sessionId: "s1", limit: 100, cursor })
        expect(page.items.length).toBeLessThanOrEqual(100)
        seen.unshift(...page.items.map((item) => item.itemKey))
        cursor = page.nextCursor
        expect(page.hasMore).toBe(Boolean(cursor))
      } while (cursor)
      expect(seen).toEqual(Array.from({ length: 2_001 }, (_, index) => `system:system-${index}`))
    } finally {
      query.mockRestore()
    }
  })

  // A paired browser owns the conversations it starts, so a session this brain
  // has never stored is not a malformed request. Answering `INVALID_PARAMS`
  // gave the client nothing to act on and it rendered the refusal instead of
  // its own transcript.
  it("names an unknown session absent rather than malformed", async () => {
    await expect(readTranscriptTimeline({ sessionId: "never-here" })).rejects.toMatchObject({
      code: "SESSION_NOT_FOUND",
    })
  })

  it("still refuses a session it holds but does not expose on this channel", async () => {
    await getDb().sessions.put({
      id: "embedded",
      title: "Embedded",
      kind: "workflow-editor",
      visibility: "embedded",
      createdAt: 1,
      updatedAt: 1,
    } as never)

    await expect(readTranscriptTimeline({ sessionId: "embedded" })).rejects.toMatchObject({
      code: "INVALID_PARAMS",
    })
  })

  it("reads newest turns through the index and binds the backward cursor to revision", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 6 }, (_, index) => ({
        id: `${index % 2 === 0 ? "u" : "a"}${index}`,
        sessionId: "s1",
        role: index % 2 === 0 ? "user" : "assistant",
        parts: [{ type: "text", text: `message ${index}` }],
        createdAt: index + 1,
      })) as never[]
    )

    const newest = await readTranscriptTimeline({ sessionId: "s1", limit: 2 })

    expect(newest.revision).toBe(4)
    expect(newest.items.map((item) => item.itemKey)).toEqual(["turn:u2", "turn:u4"])
    expect(newest.hasMore).toBe(true)
    expect(newest.nextCursor).toBeDefined()

    const older = await readTranscriptTimeline({
      sessionId: "s1",
      limit: 2,
      cursor: newest.nextCursor,
    })
    expect(older.items.map((item) => item.itemKey)).toEqual(["turn:u0"])
  })

  it("still returns a bounded page when the resumable summary index cannot be written", async () => {
    await getDb().messages.bulkPut([
      {
        id: "u-index",
        sessionId: "s1",
        role: "user",
        parts: [{ type: "text", text: "question" }],
        createdAt: 1,
      },
      {
        id: "a-index",
        sessionId: "s1",
        role: "assistant",
        parts: [{ type: "text", text: "answer" }],
        createdAt: 2,
      },
    ] as never[])
    const indexWrite = jest
      .spyOn(getDb().chatTurnSummaries, "bulkPut")
      .mockRejectedValueOnce(new Error("quota exceeded"))

    try {
      const page = await readTranscriptTimeline({ sessionId: "s1", limit: 1 })

      expect(page.items.map((item) => item.itemKey)).toEqual(["turn:u-index"])
    } finally {
      indexWrite.mockRestore()
    }
  })

  it("pages one turn detail without returning messages from the next turn", async () => {
    await getDb().messages.bulkPut([
      {
        id: "u1",
        sessionId: "s1",
        role: "user",
        parts: [{ type: "text", text: "question" }],
        createdAt: 1,
      },
      {
        id: "a1",
        sessionId: "s1",
        role: "assistant",
        parts: [{ type: "text", text: "answer" }],
        createdAt: 2,
      },
      {
        id: "u2",
        sessionId: "s1",
        role: "user",
        parts: [{ type: "text", text: "next" }],
        createdAt: 3,
      },
    ] as never[])

    const page = await readTranscriptTurnMessages({
      sessionId: "s1",
      turnKey: "turn:u1",
      revision: 4,
      detailRevision: await versionOf("turn:u1"),
    })

    expect(page.messages.map((message) => message.id)).toEqual(["u1", "a1"])
    expect(page.hasMore).toBe(false)
    expect(page.approximateBytes).toBeLessThanOrEqual(2 * 1024 * 1024)
  })

  it("starts implicit details at the requested anchor when timestamps tie", async () => {
    await getDb().messages.bulkPut([
      { id: "a-old", sessionId: "s1", role: "assistant", parts: [], createdAt: 1 },
      { id: "b-user", sessionId: "s1", role: "user", parts: [], createdAt: 1 },
      { id: "c-answer", sessionId: "s1", role: "assistant", parts: [], createdAt: 2 },
    ] as never[])
    const page = await readTranscriptTurnMessages({
      sessionId: "s1",
      turnKey: "turn:b-user",
      revision: 4,
      detailRevision: await versionOf("turn:b-user"),
    })
    expect(page.messages.map((message) => message.id)).toEqual(["b-user", "c-answer"])
  })

  it("stops reading implicit details before later turns", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 52 }, (_, index) => ({
        id: `message-${index}`,
        sessionId: "s1",
        role: index % 2 === 0 ? "user" : "assistant",
        parts: [],
        createdAt: index + 1,
      })) as never[]
    )
    const detailRevision = await versionOf("turn:message-0")
    const read = jest.fn((message) => message)
    getDb().messages.hook("reading", read)
    try {
      const page = await readTranscriptTurnMessages({
        sessionId: "s1",
        turnKey: "turn:message-0",
        revision: 4,
        detailRevision,
      })
      expect(page.messages.map((message) => message.id)).toEqual(["message-0", "message-1"])
      expect(read).toHaveBeenCalledTimes(3)
    } finally {
      getDb().messages.hook("reading").unsubscribe(read)
    }
  })

  it("rejects a detail read once its own turn has changed", async () => {
    await getDb().messages.bulkPut([
      { id: "u1", sessionId: "s1", turnKey: "t1", role: "user", parts: [], createdAt: 1 },
      { id: "a1", sessionId: "s1", turnKey: "t1", role: "assistant", parts: [], createdAt: 2 },
    ] as never[])
    const detailRevision = await versionOf("t1")
    await getDb().messages.update("a1", { parts: [{ type: "text", text: "edited" }] } as never)
    await expect(
      readTranscriptTurnMessages({ sessionId: "s1", turnKey: "t1", revision: 4, detailRevision })
    ).rejects.toMatchObject({ code: "TRANSCRIPT_STALE" })
    await getDb().messages.delete("a1")
    await expect(
      readTranscriptTurnMessages({
        sessionId: "s1",
        turnKey: "t1",
        revision: 4,
        detailRevision: await versionOf("t1"),
      })
    ).resolves.toMatchObject({ messages: [{ id: "u1" }] })
  })

  // A reply streaming into the newest turn bumps the session revision on
  // every checkpoint. An older turn's detail, and its cursor, stay readable.
  it("keeps an older turn's detail and cursor valid while another turn grows", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 3 }, (_, index) => ({
        id: `old-${index}`,
        sessionId: "s1",
        turnKey: "old",
        role: index === 0 ? "user" : "assistant",
        parts: [],
        createdAt: index + 1,
      })) as never[]
    )
    const detailRevision = await versionOf("old")
    const request = { sessionId: "s1", turnKey: "old", revision: 4, detailRevision, limit: 2 }
    const first = await readTranscriptTurnMessages(request)
    await getDb().messages.bulkPut([
      { id: "new-u", sessionId: "s1", turnKey: "new", role: "user", parts: [], createdAt: 10 },
      { id: "new-a", sessionId: "s1", turnKey: "new", role: "assistant", parts: [], createdAt: 11 },
    ] as never[])
    await getDb().sessions.update("s1", { transcriptRevision: 9 } as never)
    const second = await readTranscriptTurnMessages({ ...request, cursor: first.nextCursor })
    expect(second.messages.map((message) => message.id)).toEqual(["old-2"])
    expect(second.revision).toBe(9)
    expect(second.detailRevision).toBe(detailRevision)
  })

  it.each([
    ["transcript-capabilities", {}, false],
    ["session-timeline", { sessionId: "s1" }, false],
    ["session-timeline", { sessionId: "missing" }, true],
    [
      "session-turn-messages",
      { sessionId: "s1", turnKey: "explicit", revision: 4, detailRevision: 4 },
      false,
    ],
    [
      "session-turn-messages",
      { sessionId: "s1", turnKey: "missing", revision: 4, detailRevision: 4 },
      true,
    ],
    ["message-get-by-session", { sessionId: "s1" }, false],
    ["message-get-by-session", { sessionId: "missing" }, true],
    ["message-send", { sessionId: "s1", content: "question" }, false],
    ["message-send", { sessionId: "s1", content: "" }, true],
  ])(
    "answers %s bridge requests and preserves error envelopes (%j)",
    async (event, payload, fails) => {
      await getDb().messages.put({
        id: "explicit-user",
        sessionId: "s1",
        turnKey: "explicit",
        role: "user",
        parts: [],
        createdAt: 1,
      } as never)
      const handlers: Record<string, (event: { payload: unknown }) => void> = {}
      let resolve!: (value: unknown) => void
      const response = new Promise((done) => {
        resolve = done
      })
      const stop = await installDesktopMessageSource({
        forceReinstall: true,
        bridge: {
          listen: jest.fn(async (name, handler) => {
            handlers[name] = handler as never
            return () => {}
          }),
          invoke: jest.fn(async (_name, args) => {
            resolve(args)
            return undefined as never
          }),
          respondMedia,
        },
      })
      try {
        // A turn-detail read names the turn's own version, as a client takes
        // it from the timeline item.
        const request =
          event === "session-turn-messages" && !fails
            ? { ...payload, detailRevision: await versionOf("explicit") }
            : payload
        handlers[`companion://${event}-request`]({
          payload: { requestId: "round-trip", ...request },
        })
        await expect(response).resolves.toMatchObject({
          requestId: "round-trip",
          error: fails ? expect.any(String) : null,
          result: fails ? null : expect.anything(),
        })
      } finally {
        stop()
      }
    }
  )

  it("paginates explicit detail by message count and validates the cursor", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 3 }, (_, index) => ({
        id: `detail-${index}`,
        sessionId: "s1",
        turnKey: "explicit",
        role: index === 0 ? "user" : "assistant",
        parts: [],
        createdAt: index + 1,
      })) as never[]
    )
    const request = {
      sessionId: "s1",
      turnKey: "explicit",
      revision: 4,
      detailRevision: await versionOf("explicit"),
      limit: 2,
    }
    const first = await readTranscriptTurnMessages(request)
    expect(first.messages.map((message) => message.id)).toEqual(["detail-0", "detail-1"])
    expect(first.total).toBe(3)
    const second = await readTranscriptTurnMessages({ ...request, cursor: first.nextCursor })
    expect(second.messages.map((message) => message.id)).toEqual(["detail-2"])
    expect(second.hasMore).toBe(false)
    await expect(
      readTranscriptTurnMessages({ ...request, cursor: "invalid" })
    ).rejects.toMatchObject({ code: "INVALID_PARAMS" })
    await expect(
      readTranscriptTimeline({ sessionId: "s1", cursor: "invalid" })
    ).rejects.toMatchObject({ code: "INVALID_PARAMS" })
    await expect(
      readTranscriptTimeline({ sessionId: "s1", direction: "forward" })
    ).rejects.toMatchObject({ code: "INVALID_PARAMS" })
  })

  it("applies the serialized byte budget before adding another detail message", async () => {
    await getDb().messages.bulkPut(
      Array.from({ length: 2 }, (_, index) => ({
        id: `large-${index}`,
        sessionId: "s1",
        turnKey: "large",
        role: "assistant",
        parts: [{ type: "text", text: "x".repeat(1_100_000) }],
        createdAt: index + 1,
      })) as never[]
    )
    const page = await readTranscriptTurnMessages({
      sessionId: "s1",
      turnKey: "large",
      revision: 4,
      detailRevision: await versionOf("large"),
    })
    expect(page.messages).toHaveLength(1)
    expect(page.hasMore).toBe(true)
    await getDb().messages.bulkPut([
      {
        id: "large-0",
        sessionId: "s1",
        turnKey: "large",
        role: "assistant",
        parts: [{ type: "text", text: "x".repeat(2_100_000) }],
        createdAt: 1,
      },
      {
        id: "large-2",
        sessionId: "s1",
        turnKey: "large",
        role: "assistant",
        parts: [{ type: "text", text: "x".repeat(1_100_000) }],
        createdAt: 3,
      },
    ] as never[])
    const omittedPage = await readTranscriptTurnMessages({
      sessionId: "s1",
      turnKey: "large",
      revision: 4,
      detailRevision: await versionOf("large"),
    })
    // F31: oversized single row returns a bounded omission placeholder and packs
    // subsequent rows that fit, while issuing a continuation cursor for the rest.
    expect(omittedPage.messages.map((m) => m.id)).toEqual(["large-0", "large-1"])
    expect(omittedPage.messages[0]?.metadata).toMatchObject({
      transcriptOmitted: { reason: "oversized" },
    })
    expect(omittedPage.hasMore).toBe(true)
    expect(omittedPage.nextCursor).toBeDefined()
    const nextPage = await readTranscriptTurnMessages({
      sessionId: "s1",
      turnKey: "large",
      revision: 4,
      detailRevision: await versionOf("large"),
      cursor: omittedPage.nextCursor,
    })
    expect(nextPage.messages.map((m) => m.id)).toEqual(["large-2"])
    expect(nextPage.hasMore).toBe(false)
  })

  it("provides a continuation cursor past a single turn spanning more than 2,000 rows (F9)", async () => {
    await getDb().sessions.put({
      id: "s-huge",
      title: "Huge Turn",
      createdAt: 1,
      updatedAt: 1,
      transcriptRevision: 2,
    } as never)
    const rows = [
      {
        id: "older-u",
        sessionId: "s-huge",
        turnKey: "turn-older",
        role: "user",
        parts: [{ type: "text", text: "older turn question" }],
        createdAt: 1,
      },
      {
        id: "huge-u",
        sessionId: "s-huge",
        turnKey: "turn-huge",
        role: "user",
        parts: [{ type: "text", text: "huge turn prompt" }],
        createdAt: 2,
      },
      ...Array.from({ length: 2_050 }, (_, index) => ({
        id: `huge-a-${String(index).padStart(4, "0")}`,
        sessionId: "s-huge",
        turnKey: "turn-huge",
        role: "assistant",
        parts: [{ type: "text", text: `step ${index}` }],
        createdAt: 3 + index,
      })),
    ]
    await getDb().messages.bulkPut(rows as never[])

    const page1 = await readTranscriptTimeline({ sessionId: "s-huge", limit: 1 })
    expect(page1.items.map((item) => item.itemKey)).toEqual(["turn-huge"])
    expect(page1.hasMore).toBe(true)
    expect(page1.nextCursor).toBeDefined()

    const page2 = await readTranscriptTimeline({
      sessionId: "s-huge",
      limit: 1,
      cursor: page1.nextCursor,
    })
    expect(page2.items.map((item) => item.itemKey)).toEqual(["turn-older"])
    expect(page2.hasMore).toBe(false)
  })

  it.each(["turn:", "turn:missing", "turn:other-session"])(
    "rejects unavailable implicit anchors: %s",
    async (turnKey) => {
      await getDb().messages.put({
        id: "other-session",
        sessionId: "other",
        role: "user",
        parts: [],
        createdAt: 1,
      } as never)
      await expect(
        readTranscriptTurnMessages({ sessionId: "s1", turnKey, revision: 4, detailRevision: 4 })
      ).rejects.toMatchObject({ code: "TURN_NOT_FOUND" })
    }
  )

  it("keeps sender and branch metadata and stops an implicit turn before an explicit turn", async () => {
    await getDb().sessions.update("s1", { activeBranchByGroup: { group: "answer" } } as never)
    await getDb().messages.bulkPut([
      {
        id: "user",
        sessionId: "s1",
        role: "user",
        parts: [],
        createdAt: 1,
        collaboration: {
          author: { kind: "human", id: "person-b", displayName: "Bea" },
          sourceEventId: "e1",
          eventSequence: 1,
          version: 1,
        },
      },
      {
        id: "answer",
        sessionId: "s1",
        role: "assistant",
        parts: [],
        createdAt: 2,
        senderId: "agent",
        senderKind: "assistant",
        metadata: {
          branchGroupId: "group",
          branchIndex: 1,
          personalMarks: [{ person: { kind: "local-person" }, source: "mcp-oauth", markedAt: 5 }],
          personalMarkVersion: 1,
        },
      },
      { id: "next", sessionId: "s1", turnKey: "explicit", role: "user", parts: [], createdAt: 3 },
    ] as never[])
    const page = await readTranscriptTurnMessages({
      sessionId: "s1",
      turnKey: "turn:user",
      pairedReader: "owner",
      revision: 4,
      detailRevision: await versionOf("turn:user"),
    })
    expect(page.messages.map((message) => message.id)).toEqual(["user", "answer"])
    // A shared room's author record names who wrote the question.
    expect(page.messages[0]).toMatchObject({
      collaboration: { author: { kind: "human", id: "person-b", displayName: "Bea" } },
    })
    expect(page.messages[1]).toMatchObject({
      senderId: "agent",
      senderKind: "assistant",
      metadata: {
        branchGroupId: "group",
        personalMarks: [{ person: { kind: "local-person" }, source: "mcp-oauth", markedAt: 5 }],
        personalMarkVersion: 1,
      },
    })
    const timeline = await readTranscriptTimeline({ sessionId: "s1" })
    expect(timeline.items[0]).toMatchObject({
      branchSummary: { groups: [{ selectedMessageId: "answer" }] },
    })
  })

  it("opens a turn on the version shown, not on every regenerated reply", async () => {
    const reply = (id: string, branchIndex: number) => ({
      id,
      sessionId: "s1",
      role: "assistant",
      parts: [{ type: "text", text: id }],
      createdAt: 2 + branchIndex,
      metadata: { branchGroupId: "replies", branchIndex },
    })
    await getDb().sessions.update("s1", { activeBranchByGroup: { replies: "first" } } as never)
    await getDb().messages.bulkPut([
      { id: "asked", sessionId: "s1", role: "user", parts: [], createdAt: 1 },
      reply("first", 0),
      reply("second", 1),
    ] as never[])
    const request = {
      sessionId: "s1",
      turnKey: "turn:asked",
      revision: 4,
      detailRevision: await versionOf("turn:asked"),
    }
    const page = await readTranscriptTurnMessages(request)
    expect(page.messages.map((message) => message.id)).toEqual(["asked", "first"])
    expect(page.hasMore).toBe(false)
    // The hidden rows are passed over, not stopped at, page by page.
    const ids: string[] = []
    let cursor: string | undefined
    do {
      const next = await readTranscriptTurnMessages({ ...request, limit: 1, cursor })
      ids.push(...next.messages.map((message) => message.id))
      cursor = next.nextCursor
    } while (cursor)
    expect(ids).toEqual(["asked", "first"])
  })

  it.each([
    ["bad-hash", "canonical", "INVALID_PARAMS"],
    ["a".repeat(64), "bad-variant", "INVALID_PARAMS"],
    ["a".repeat(64), "original", "MEDIA_NOT_FOUND"],
    ["a".repeat(64), "thumbnail", null],
  ])("responds to media lookup %s/%s", async (hash, variant, error) => {
    const media = {
      hash: "a".repeat(64),
      mediaType: "image/png",
      width: 1,
      height: 1,
      blob: new Blob([new Uint8Array([1])], { type: "image/png" }),
      byteSize: 1,
      createdAt: 1,
      lastUsedAt: 1,
    }
    await putMessageMedia(media)
    // fake-indexeddb cannot preserve jsdom Blob identity through cloning.
    if (variant === "thumbnail") mockGetMessageMedia.mockResolvedValueOnce(media)
    await getDb().messageMediaRefs.put({
      messageId: "media",
      sessionId: "s1",
      hash: "a".repeat(64),
    })
    let handler!: (event: { payload: unknown }) => void
    let resolve!: (response: MediaResponse) => void
    const response = new Promise<MediaResponse>((done) => {
      resolve = done
    })
    const stop = await installDesktopMessageSource({
      forceReinstall: true,
      bridge: {
        listen: jest.fn(async (name, callback) => {
          if (name === "companion://session-media-request") handler = callback as never
          return () => {}
        }),
        invoke: jest.fn(async () => undefined as never),
        respondMedia: async (value) => {
          resolve(value)
        },
      },
    })
    try {
      handler({ payload: { requestId: "media", sessionId: "s1", hash, variant } })
      const result = await response
      expect(result.error ?? null).toBe(error)
      expect(result.bytes.byteLength).toBe(error ? 0 : 1)
    } finally {
      stop()
    }
  })

  it("serves authorized session media through a raw invoke body", async () => {
    const hash = "a".repeat(64)
    await putMessageMedia({
      hash,
      mediaType: "image/png",
      width: 1,
      height: 1,
      blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      byteSize: 3,
      createdAt: 1,
      lastUsedAt: 1,
    })
    mockGetMessageMedia.mockResolvedValueOnce({
      hash,
      mediaType: "image/png",
      width: 1,
      height: 1,
      blob: {
        type: "image/png",
        arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer,
      } as unknown as Blob,
      byteSize: 3,
      createdAt: 1,
      lastUsedAt: 1,
    })
    await getDb().messageMediaRefs.put({ messageId: "m1", sessionId: "s1", hash })
    type Listener = (event: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    let resolveMedia: ((value: MediaResponse) => void) | undefined
    const answered = new Promise<MediaResponse>((resolve) => {
      resolveMedia = resolve
    })
    await installDesktopMessageSource({
      forceReinstall: true,
      bridge: {
        listen: jest.fn(async (event: string, handler: Listener) => {
          handlers[event] = handler
          return () => {}
        }),
        invoke: jest.fn(async () => undefined),
        respondMedia: jest.fn(async (response: MediaResponse) => {
          resolveMedia?.(response)
        }),
      },
    })

    handlers["companion://session-media-request"]({
      payload: {
        requestId: "media-rid",
        kind: "session_media",
        sessionId: "s1",
        hash,
        variant: "canonical",
      },
    })

    // A typed answer, not an `invoke` with the bytes in the args slot. That
    // shape type-checked against a locally-declared three-parameter interface
    // and silently dropped both the bytes and the headers on the headless
    // bridge, where `invoke` takes two.
    await expect(answered).resolves.toEqual({
      requestId: "media-rid",
      bytes: new Uint8Array([1, 2, 3]),
      mediaType: "image/png",
      etag: `"${hash}:canonical"`,
    })
  })

  it("answers a live file share's asset slice on the media channel", async () => {
    type Listener = (event: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    let resolveMedia: ((value: MediaResponse) => void) | undefined
    const answered = new Promise<MediaResponse>((resolve) => {
      resolveMedia = resolve
    })
    await getDb().artifacts.put({
      id: "art-1",
      sessionId: "s1",
      title: "Notes",
      type: "document",
      content: "hello world",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await installDesktopMessageSource({
      forceReinstall: true,
      bridge: {
        listen: jest.fn(async (event: string, handler: Listener) => {
          handlers[event] = handler
          return () => {}
        }),
        invoke: jest.fn(async () => undefined),
        respondMedia: jest.fn(async (response: MediaResponse) => {
          resolveMedia?.(response)
        }),
      },
    })

    handlers["companion://filespace-asset-request"]({
      payload: {
        requestId: "fs-rid",
        kind: "filespace_asset",
        sessionId: "s1",
        mountId: "artifacts",
        sourceId: "art-1",
        offset: 6,
        length: 5,
      },
    })

    await expect(answered).resolves.toEqual({
      requestId: "fs-rid",
      bytes: new TextEncoder().encode("world"),
      mediaType: "application/octet-stream",
    })
  })

  it("answers the host's mount-table pull on the JSON channel", async () => {
    type Listener = (event: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    const invoke = jest.fn(async () => undefined)
    await installDesktopMessageSource({
      forceReinstall: true,
      bridge: {
        listen: jest.fn(async (event: string, handler: Listener) => {
          handlers[event] = handler
          return () => {}
        }),
        invoke,
        respondMedia,
      },
    })

    handlers["companion://filespace-mounts-request"]({
      payload: { requestId: "mt-rid", kind: "filespace_mounts", sessionId: "gone-session" },
    })

    // A conversation that no longer exists answers `deleted`, which is what
    // makes the host revoke its grants.
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("companion_message_response", {
        requestId: "mt-rid",
        result: { sessionId: "gone-session", state: "deleted", mounts: [], assets: [] },
        error: null,
      })
    )
  })

  it("denies media hashes that are not referenced by the requested session", async () => {
    const hash = "b".repeat(64)
    type Listener = (event: { payload: unknown }) => void
    const handlers: Record<string, Listener> = {}
    let resolveMedia: ((value: MediaResponse) => void) | undefined
    const answered = new Promise<MediaResponse>((resolve) => {
      resolveMedia = resolve
    })
    await installDesktopMessageSource({
      forceReinstall: true,
      bridge: {
        listen: jest.fn(async (event: string, handler: Listener) => {
          handlers[event] = handler
          return () => {}
        }),
        invoke: jest.fn(async () => undefined),
        respondMedia: jest.fn(async (response: MediaResponse) => {
          resolveMedia?.(response)
        }),
      },
    })

    handlers["companion://session-media-request"]({
      payload: {
        requestId: "denied-rid",
        kind: "session_media",
        sessionId: "s1",
        hash,
        variant: "canonical",
      },
    })
    const answer = await answered

    expect(answer.bytes).toEqual(new Uint8Array())
    expect(answer.error).toBe("MEDIA_NOT_FOUND")
  })

  // ADR-0223 §9: a paired device's Files page reads the bytes of what this
  // desktop's Files keeps, through the library's sentinel session.
  describe("Files library media", () => {
    const sha = "c".repeat(64)
    type Listener = (event: { payload: unknown }) => void

    function bytesBlob(values: number[], type: string): Blob {
      // fake-indexeddb cannot preserve jsdom Blob identity through cloning.
      return { type, arrayBuffer: async () => Uint8Array.from(values).buffer } as unknown as Blob
    }

    async function ask(sessionId: string, variant: string): Promise<MediaResponse> {
      const handlers: Record<string, Listener> = {}
      let resolveMedia: ((value: MediaResponse) => void) | undefined
      const answered = new Promise<MediaResponse>((resolve) => {
        resolveMedia = resolve
      })
      const stop = await installDesktopMessageSource({
        forceReinstall: true,
        bridge: {
          listen: jest.fn(async (event: string, handler: Listener) => {
            handlers[event] = handler
            return () => {}
          }),
          invoke: jest.fn(async () => undefined),
          respondMedia: jest.fn(async (response: MediaResponse) => {
            resolveMedia?.(response)
          }),
        },
      })
      try {
        handlers["companion://session-media-request"]({
          payload: { requestId: "lib-rid", kind: "session_media", sessionId, hash: sha, variant },
        })
        return await answered
      } finally {
        stop()
      }
    }

    it("serves an image Files keeps, with no conversation row to check", async () => {
      await getDb().messageMediaRefs.put({
        messageId: `library:image:${sha}`,
        sessionId: "library:files",
        hash: sha,
      })
      mockGetMessageMedia.mockResolvedValueOnce({
        hash: sha,
        mediaType: "image/png",
        width: 1,
        height: 1,
        blob: bytesBlob([7, 8], "image/png"),
        byteSize: 2,
        createdAt: 1,
        lastUsedAt: 1,
      })

      const answer = await ask("library:files", "canonical")

      expect(answer.error ?? null).toBeNull()
      expect(answer.bytes).toEqual(new Uint8Array([7, 8]))
    })

    it("serves a Files upload's held original under its original key", async () => {
      await getDb().messageMediaRefs.put({
        messageId: "library:upload:asset-1",
        sessionId: "library:files",
        hash: `original:${sha}`,
      })
      mockGetMessageMedia.mockImplementation(async (key: string) =>
        key === `original:${sha}`
          ? {
              hash: key,
              mediaType: "application/pdf",
              width: 0,
              height: 0,
              blob: bytesBlob([1, 2, 3], "application/pdf"),
              byteSize: 3,
              createdAt: 1,
              lastUsedAt: 1,
            }
          : undefined
      )
      try {
        const answer = await ask("library:files", "original")
        expect(answer.error ?? null).toBeNull()
        expect(answer.bytes).toEqual(new Uint8Array([1, 2, 3]))
        expect(answer.mediaType).toBe("application/pdf")

        // A held original has only the original variant.
        expect((await ask("library:files", "canonical")).error).toBe("MEDIA_NOT_FOUND")
      } finally {
        mockGetMessageMedia.mockReset()
        mockGetMessageMedia.mockImplementation((...args: unknown[]) =>
          (jest.requireActual("@/lib/db/message-media") as typeof messageMedia).getMessageMedia(
            ...(args as [string])
          )
        )
      }
    })

    it("serves a conversation's file through that conversation, once it is exposed", async () => {
      await putExposedSession("s-files")
      await getDb().messageMediaRefs.put({
        messageId: "session-asset:x",
        sessionId: "s-files",
        hash: `original:${sha}`,
      })
      mockGetMessageMedia.mockImplementation(async (key: string) =>
        key === `original:${sha}`
          ? {
              hash: key,
              mediaType: "text/plain",
              width: 0,
              height: 0,
              blob: bytesBlob([9], "text/plain"),
              byteSize: 1,
              createdAt: 1,
              lastUsedAt: 1,
            }
          : undefined
      )
      try {
        expect((await ask("s-files", "original")).bytes).toEqual(new Uint8Array([9]))
        // The same bytes are not readable through a conversation that lacks them.
        await putExposedSession("s-other")
        expect((await ask("s-other", "original")).error).toBe("MEDIA_NOT_FOUND")
      } finally {
        mockGetMessageMedia.mockReset()
        mockGetMessageMedia.mockImplementation((...args: unknown[]) =>
          (jest.requireActual("@/lib/db/message-media") as typeof messageMedia).getMessageMedia(
            ...(args as [string])
          )
        )
      }
    })

    it("refuses bytes Files does not keep", async () => {
      expect((await ask("library:files", "canonical")).error).toBe("MEDIA_NOT_FOUND")
    })
  })
})

it("contains native unregister rejections for all message-source channels", async () => {
  const failures: Promise<void>[] = []
  const spies: jest.SpyInstance[] = []
  const off = jest.fn(() => {
    const failure = Promise.reject<void>(new TypeError("listeners[eventId].handlerId"))
    failures.push(failure)
    spies.push(jest.spyOn(failure, "catch"))
    return failure
  })
  const stop = await installDesktopMessageSource({
    forceReinstall: true,
    bridge: {
      listen: async () => off,
      invoke: jest.fn().mockResolvedValue(undefined),
      respondMedia,
    },
  })
  stop()
  const attached = spies.map((spy) => spy.mock.calls.length)
  await Promise.all(failures.map((failure) => failure.catch(() => {})))
  expect(attached).toEqual(Array(11).fill(1))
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
const injectedCloudProvenance = {
  ...cloudProvenance,
  accountId: "private-account",
  authorizationEpoch: "private-epoch",
  accountBinding: { accountId: "private-account" },
}
it("sanitizes provenance in paired-device message pages and turn details", async () => {
  await putExposedSession("cloud-owner")
  await getDb().sessions.update("cloud-owner", { transcriptRevision: 4 } as never)
  await getDb().messages.put({
    id: "cloud-user",
    sessionId: "cloud-owner",
    role: "user",
    parts: [{ type: "file", text: "body", remoteDocument: injectedCloudProvenance }],
    createdAt: 1,
    metadata: { mentions: [{ kind: "doc", id: "google:doc" }] },
  } as never)
  const page = await readMessagesPage("cloud-owner")
  const turn = await readTranscriptTurnMessages({
    sessionId: "cloud-owner",
    turnKey: "turn:cloud-user",
    revision: 4,
    detailRevision: await versionOf("turn:cloud-user", "cloud-owner"),
  })
  for (const row of [page.rows[0], turn.messages[0]]) {
    expect(row.parts[0]).toHaveProperty("remoteDocument", cloudProvenance)
    expect(JSON.stringify(row)).not.toMatch(/private-account|authorizationEpoch|accountBinding/)
  }
})

it("materializes legacy personal provenance in paired message-history pages without backfill", async () => {
  await getDb().sessions.update("s1", {
    platformBinding: {
      platform: "lark",
      adapterId: "legacy-adapter",
      conversationKey: "chat",
      conversationRef: { platform: "lark", adapterId: "legacy-adapter" },
    },
  })
  await getDb().adapterInstances.put({
    id: "legacy-adapter",
    type: "lark",
    settings: { connectedUser: { openId: "owner" } },
  } as never)
  await getDb().messages.put({
    id: "legacy-paired",
    sessionId: "s1",
    role: "assistant",
    parts: [],
    createdAt: 10,
  })
  const page = await readMessagesPage("s1", undefined, undefined, "owner")
  expect(page.rows.find((row) => row.id === "legacy-paired")?.metadata).toMatchObject({
    personalMarks: [
      {
        person: {
          kind: "platform",
          platform: "lark",
          adapterId: "legacy-adapter",
          remoteUserId: "owner",
        },
        source: "lark-user",
        markedAt: 10,
      },
    ],
  })
  expect((await getDb().messages.get("legacy-paired"))?.metadata).toBeUndefined()
})

it("keeps owner marked messages and derived titles across paired pages and timeline", async () => {
  await putExposedSession("private-paired")
  await getDb().sessions.update("private-paired", {
    title: "secret title",
    lastMessagePreview: "secret preview",
    transcriptRevision: 1,
  })
  await getDb().messages.put({
    id: "private-turn",
    sessionId: "private-paired",
    role: "user",
    createdAt: 1,
    parts: [{ type: "text", text: "secret body" }],
    metadata: {
      personalMarks: [{ person: { kind: "local-person" }, source: "personal", markedAt: 1 }],
    },
  })
  const page = await readMessagesPage("private-paired", undefined, undefined, "owner")
  const timeline = await readTranscriptTimeline({
    sessionId: "private-paired",
    pairedReader: "owner",
  })
  const detail = await readTranscriptTurnMessages({
    sessionId: "private-paired",
    pairedReader: "owner",
    turnKey: "turn:private-turn",
    revision: 1,
    detailRevision: await versionOf("turn:private-turn", "private-paired", "owner"),
  })
  const sessions = await readSessionPage(200, 0, undefined, "owner")
  expect(JSON.stringify(sessions)).toContain("secret title")
  expect(JSON.stringify(sessions)).toContain("secret preview")
  for (const result of [page, timeline, detail]) {
    expect(JSON.stringify(result)).toContain("secret body")
    expect(JSON.stringify(result)).not.toContain("[Withheld:")
  }
  expect((await getDb().messages.get("private-turn"))?.parts).toEqual([
    { type: "text", text: "secret body" },
  ])
  expect((await getDb().sessions.get("private-paired"))?.title).toBe("secret title")
})

it("withholds member and missing-role reads across every paired transcript projection", async () => {
  await putExposedSession("private-paired")
  await getDb().sessions.update("private-paired", {
    title: "secret title",
    lastMessagePreview: "secret preview",
    transcriptRevision: 1,
  })
  await getDb().messages.put({
    id: "private-turn",
    sessionId: "private-paired",
    role: "user",
    createdAt: 1,
    parts: [{ type: "text", text: "secret body" }],
    metadata: {
      personalMarks: [{ person: { kind: "local-person" }, source: "personal", markedAt: 1 }],
    },
  })
  for (const pairedReader of ["member", undefined, "forged"]) {
    const results = [
      await readMessagesPage("private-paired", undefined, undefined, pairedReader),
      await readTranscriptTimeline({ sessionId: "private-paired", pairedReader }),
      await readTranscriptTurnMessages({
        sessionId: "private-paired",
        pairedReader,
        turnKey: "turn:private-turn",
        revision: 1,
        // Taken from this reader's own, withheld timeline: the version is the
        // stored turn's, so the detail read it names is not refused as stale.
        detailRevision: await versionOf("turn:private-turn", "private-paired", pairedReader),
      }),
      await readSessionPage(200, 0, undefined, pairedReader),
    ]
    for (const result of results) {
      expect(JSON.stringify(result)).not.toMatch(/secret body|secret title|secret preview/)
      expect(JSON.stringify(result)).toContain("[Withheld:")
    }
  }
})

it.each(["member", undefined, "owner"])(
  "protects private canonical rows from paired %s write-back",
  async (pairedReader) => {
    const handlers: Record<string, (e: { payload: unknown }) => void> = {}
    const invoke = jest.fn(async () => ({}))
    await installDesktopMessageSource({
      bridge: {
        listen: async (event, handler) => {
          handlers[event] = handler as (e: { payload: unknown }) => void
          return () => {}
        },
        invoke,
        respondMedia,
      },
      forceReinstall: true,
    })
    await putExposedSession("write-private")
    const canonical = {
      id: "write-private-row",
      sessionId: "write-private",
      role: "assistant" as const,
      createdAt: 1,
      parts: [{ type: "text" as const, text: "canonical secret" }],
      metadata: {
        personalMarks: [
          { person: { kind: "local-person" as const }, source: "personal", markedAt: 1 },
        ],
      },
    }
    await getDb().messages.put(canonical)
    const { preparePairedHistory } = await import("@/lib/execution/personal-visibility")
    const placeholder = (await preparePairedHistory([canonical], "member")).messages[0].parts
    for (const updates of [
      { content: (placeholder[0] as { text: string }).text },
      { parts: placeholder },
      {
        parts: [
          { type: "text", text: "prefix " + (placeholder[0] as { text: string }).text + " suffix" },
        ],
      },
    ]) {
      invoke.mockClear()
      handlers["companion://message-update-request"]({
        payload: {
          requestId: "blocked",
          kind: "update",
          sessionId: "write-private",
          messageId: canonical.id,
          pairedReader,
          updates,
        },
      })
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith("companion_message_response", {
          requestId: "blocked",
          result: null,
          error: "personal_visibility_conflict",
        })
      )
      expect((await getDb().messages.get(canonical.id))?.parts).toEqual(canonical.parts)
    }
    if (pairedReader !== "owner") {
      for (const operation of ["update", "delete"]) {
        invoke.mockClear()
        handlers["companion://message-" + operation + "-request"]({
          payload: {
            requestId: operation,
            kind: operation,
            sessionId: "write-private",
            messageId: canonical.id,
            pairedReader,
            updates: { parts: [{ type: "text", text: "overwrite" }] },
          },
        })
        await waitFor(() =>
          expect(invoke).toHaveBeenCalledWith("companion_message_response", {
            requestId: operation,
            result: null,
            error: "personal_visibility_conflict",
          })
        )
        expect((await getDb().messages.get(canonical.id))?.parts).toEqual(canonical.parts)
      }
    } else {
      invoke.mockClear()
      handlers["companion://message-update-request"]({
        payload: {
          requestId: "owner-edit",
          kind: "update",
          sessionId: "write-private",
          messageId: canonical.id,
          pairedReader,
          updates: { parts: [{ type: "text", text: "owner edit" }] },
        },
      })
      await waitFor(() =>
        expect(invoke).toHaveBeenCalledWith("companion_message_response", {
          requestId: "owner-edit",
          result: null,
          error: null,
        })
      )
      expect((await getDb().messages.get(canonical.id))?.parts).toEqual([
        { type: "text", text: "owner edit" },
      ])
    }
  }
)

it("keeps marked media available to its owner and refuses it for paired members", async () => {
  const hash = "e".repeat(64)
  await putExposedSession("media-private")
  await getDb().messages.put({
    id: "media-private-row",
    sessionId: "media-private",
    role: "assistant",
    createdAt: 1,
    parts: [],
    metadata: {
      personalMarks: [{ person: { kind: "local-person" }, source: "personal", markedAt: 1 }],
    },
  })
  await getDb().messageMediaRefs.put({
    messageId: "media-private-row",
    sessionId: "media-private",
    hash,
  })
  const handlers: Record<string, (e: { payload: unknown }) => void> = {}
  const answers = jest.fn(async () => {})
  mockGetMessageMedia.mockResolvedValue({
    hash,
    blob: { arrayBuffer: async () => new Uint8Array([17]).buffer },
    mediaType: "image/png",
  } as never)
  const stop = await installDesktopMessageSource({
    bridge: {
      listen: async (event, handler) => {
        handlers[event] = handler as (e: { payload: unknown }) => void
        return () => {}
      },
      invoke: async () => ({}),
      respondMedia: answers,
    },
    forceReinstall: true,
  })
  for (const pairedReader of ["member", undefined, "owner"]) {
    answers.mockClear()
    handlers["companion://session-media-request"]({
      payload: {
        requestId: "media-private",
        kind: "session_media",
        sessionId: "media-private",
        hash,
        variant: "canonical",
        pairedReader,
      },
    })
    await waitFor(() => expect(answers).toHaveBeenCalled())
    if (pairedReader === "owner")
      expect(answers).toHaveBeenCalledWith(expect.objectContaining({ bytes: new Uint8Array([17]) }))
    else
      expect(answers).toHaveBeenCalledWith(
        expect.objectContaining({ error: "MEDIA_NOT_FOUND", bytes: new Uint8Array() })
      )
  }
  stop?.()
})

describe("locateTranscriptMessage (F6)", () => {
  function petTimeline(sessionId: string) {
    return new TranscriptController(sessionId, {
      capabilities: async () => transcriptCapabilitiesV1(),
      timeline: (request) => readTranscriptTimeline({ ...request, limit: 1 }),
      turnMessages: readTranscriptTurnMessages,
      locateMessage: locateTranscriptMessage,
    })
  }

  it("finds a new delivery before the card hears the transcript revision", async () => {
    const sessionId = "pet-new"
    await putExposedSession(sessionId)
    await getDb().messages.put({
      id: "previous",
      sessionId,
      createdAt: 10,
      turnKey: "turn:previous",
      role: "assistant",
      parts: [{ type: "text", text: "previous reply" }],
    })
    const controller = petTimeline(sessionId)
    await controller.loadInitial()
    expect(controller.getSnapshot().revision).toBe(0)
    await getDb().messages.put({
      id: "delivery",
      sessionId,
      createdAt: 20,
      turnKey: "turn:delivery",
      role: "system",
      parts: [{ type: "pet-delivery" } as never],
      metadata: {
        petDelivery: { source: { kind: "plugin", id: "news", name: "News" }, text: "News body" },
      },
    })
    await getDb().sessions.update(sessionId, { transcriptRevision: 1 })
    await expect(controller.locateMessage("delivery")).resolves.toEqual({
      found: true,
      itemKey: "system:delivery",
    })
    expect(controller.getSnapshot().items.map((item) => item.itemKey)).toEqual([
      "turn:previous",
      "system:delivery",
    ])
  })

  it.each(["turn:D", undefined])(
    "finds a paged pet delivery with turn key %s as its own system item",
    async (turnKey) => {
      const sessionId = "pet-jump"
      const petDelivery = {
        source: { kind: "plugin", id: "news", name: "News" },
        text: "News body",
      }
      await putExposedSession(sessionId)
      await getDb().messages.bulkPut([
        {
          id: "A",
          sessionId,
          createdAt: 10,
          turnKey: "turn:A",
          role: "assistant",
          parts: [{ type: "text", text: "old reply" }],
        },
        {
          id: "D",
          sessionId,
          createdAt: 20,
          turnKey,
          role: "system",
          parts: [{ type: "pet-delivery" } as never],
          metadata: { petDelivery },
        },
        {
          id: "B",
          sessionId,
          createdAt: 30,
          turnKey: "turn:B",
          role: "assistant",
          parts: [{ type: "text", text: "new reply" }],
        },
      ])
      const controller = petTimeline(sessionId)
      await controller.loadInitial()
      const keys = () => controller.getSnapshot().items.map((item) => item.itemKey)
      expect(keys()).toEqual(["turn:B"])
      await expect(controller.locateMessage("D")).resolves.toEqual({
        found: true,
        itemKey: "system:D",
      })
      expect(keys()).toEqual(["system:D", "turn:B"])
      for (const [messageId, itemKey] of [
        ["A", "turn:A"],
        ["D", "system:D"],
      ]) {
        const location = await locateTranscriptMessage({ sessionId, messageId })
        expect(location).toMatchObject({ found: true, itemKey, pageCursor: expect.any(String) })
        const page = await readTranscriptTimeline({
          sessionId,
          cursor: location.pageCursor,
          limit: 1,
        })
        expect(page.items.map((item) => item.itemKey)).toEqual([itemKey])
      }
      await getDb().messages.update("D", {
        metadata: {
          petDelivery,
          personalMarks: [{ person: { kind: "local-person" }, source: "personal", markedAt: 1 }],
        },
      })
      await expect(locateTranscriptMessage({ sessionId, messageId: "D" })).resolves.toEqual({
        found: false,
        revision: 0,
      })
    }
  )

  it("locates an older message's turn, detailRevision, position and cursor while respecting branches and privacy", async () => {
    await getDb().sessions.put({
      id: "s-locate",
      title: "Locate Test",
      createdAt: 1,
      updatedAt: 1,
      transcriptRevision: 7,
      activeBranchByGroup: { "edit::u1": "u2" },
    } as never)
    await getDb().messages.bulkPut([
      {
        id: "u1",
        sessionId: "s-locate",
        turnKey: "turn:u1",
        role: "user",
        parts: [{ type: "text", text: "old branch prompt" }],
        metadata: { branchGroupId: "edit::u1", branchIndex: 0 },
        createdAt: 10,
      },
      {
        id: "a1",
        sessionId: "s-locate",
        turnKey: "turn:u1",
        role: "assistant",
        parts: [{ type: "text", text: "old branch answer" }],
        metadata: { branchOwnerId: "u1" },
        createdAt: 11,
      },
      {
        id: "u2",
        sessionId: "s-locate",
        turnKey: "turn:u2",
        role: "user",
        parts: [{ type: "text", text: "selected prompt" }],
        metadata: { branchGroupId: "edit::u1", branchIndex: 1 },
        createdAt: 20,
      },
      {
        id: "a2-mid",
        sessionId: "s-locate",
        turnKey: "turn:u2",
        role: "assistant",
        parts: [{ type: "text", text: "middle tool step" }],
        metadata: { branchOwnerId: "u2" },
        createdAt: 21,
      },
      {
        id: "a2-final",
        sessionId: "s-locate",
        turnKey: "turn:u2",
        role: "assistant",
        parts: [{ type: "text", text: "final reply" }],
        metadata: { branchOwnerId: "u2" },
        createdAt: 22,
      },
      {
        id: "u3",
        sessionId: "s-locate",
        turnKey: "turn:u3",
        role: "user",
        parts: [{ type: "text", text: "newer turn" }],
        createdAt: 30,
      },
    ] as never[])

    // Intermediate message in an older turn resolves with turnKey, positionInTurn & pageCursor.
    const located = await locateTranscriptMessage({
      sessionId: "s-locate",
      messageId: "a2-mid",
      pairedReader: "owner",
    })
    expect(located).toMatchObject({
      found: true,
      revision: 7,
      itemKey: "turn:u2",
      turnKey: "turn:u2",
      positionInTurn: 1,
    })
    expect(typeof located.detailRevision).toBe("number")
    expect(typeof located.pageCursor).toBe("string")

    // Hidden unselected edit branch turn reports found: false.
    const hidden = await locateTranscriptMessage({
      sessionId: "s-locate",
      messageId: "a1",
      pairedReader: "owner",
    })
    expect(hidden).toEqual({ found: false, revision: 7 })

    // Unknown message id reports found: false.
    const missing = await locateTranscriptMessage({
      sessionId: "s-locate",
      messageId: "does-not-exist",
      pairedReader: "owner",
    })
    expect(missing).toEqual({ found: false, revision: 7 })
  })
})

describe("searchSessionHistory (F6 / F16)", () => {
  it("runs the Host's history search with the shared-session read check", async () => {
    await jest.isolateModulesAsync(async () => {
      const search = jest.fn(async (_payload: unknown, _options: unknown) => ({ hits: [] }))
      jest.doMock("@/lib/chat/search/host-history-search", () => ({
        handleHostChatHistorySearch: search,
      }))
      const [{ searchSessionHistory }, { assertSharedSessionRead }] = await Promise.all([
        import("./desktop-message-source"),
        import("@/lib/execution/shared-session-access"),
      ])
      const payload = { query: "pnpm", pairedReader: "owner" }
      await expect(searchSessionHistory(payload)).resolves.toEqual({ hits: [] })
      expect(search).toHaveBeenCalledWith(payload, { assertSessionRead: assertSharedSessionRead })
    })
    jest.dontMock("@/lib/chat/search/host-history-search")
  })
})
