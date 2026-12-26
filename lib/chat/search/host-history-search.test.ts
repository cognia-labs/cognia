/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import { invalidateResidentCorpus } from "@/lib/chat/search/engine"
import {
  SESSION_HISTORY_SEARCH_COMMAND,
  handleHostChatHistorySearch,
  parseHostChatHistorySearchRequest,
  searchChatHistoryWithHost,
} from "./host-history-search"

function makeSession(overrides: Partial<ChatSession> & { id: string }): ChatSession {
  const now = 1_700_000_000_000
  return {
    title: "Session",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as ChatSession
}

function makeMessage(
  overrides: Partial<StoredMessage> & { id: string; sessionId: string }
): StoredMessage {
  return {
    role: "assistant",
    parts: [{ type: "text", text: "default text" }],
    createdAt: 1_700_000_000_000,
    ...overrides,
  } as StoredMessage
}

async function clearTables() {
  const db = getDb()
  await Promise.all([db.sessions.clear(), db.messages.clear(), db.chatSearchText.clear()])
}

describe("host-history-search (F16)", () => {
  beforeEach(async () => {
    invalidateResidentCorpus()
    await clearTables()
  })

  afterEach(async () => {
    invalidateResidentCorpus()
    await clearTables()
  })

  it("cancels a superseded paired request and publishes local results before the Host", async () => {
    const controller = new AbortController()
    const signal = controller.signal
    const call = jest.fn(
      (_name, _args, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(signal.reason))
        })
    )
    const onLocal = jest.fn(() => controller.abort())
    const options = { useHost: true, overrides: { signal }, transport: { call } as never, onLocal }
    await expect(searchChatHistoryWithHost({ query: "needle" }, options)).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(onLocal).toHaveBeenCalledTimes(1)
    await expect(searchChatHistoryWithHost({ query: "next" }, options)).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(call).toHaveBeenCalledTimes(1)
    expect(call.mock.calls[0][2].signal).toBe(signal)
  })

  it("validates wire payloads and extracts server-stamped pairedReader", () => {
    const parsed = parseHostChatHistorySearchRequest({
      query: "quarterly report",
      maxResults: 25,
      projectId: "proj-1",
      includeUnscoped: true,
      archivedFilter: "archived",
      collapseBySession: true,
      roles: ["user", "assistant"],
      createdAfter: 1000,
      createdBefore: 2000,
      pairedReader: "owner",
    })
    expect(parsed).toEqual({
      request: {
        query: "quarterly report",
        maxResults: 25,
        projectId: "proj-1",
        includeUnscoped: true,
        archivedFilter: "archived",
        collapseBySession: true,
        roles: ["user", "assistant"],
        createdAfter: 1000,
        createdBefore: 2000,
      },
      pairedReader: "owner",
    })
    expect(() => parseHostChatHistorySearchRequest({ query: "" })).toThrow(/query/)
    expect(() => parseHostChatHistorySearchRequest({ query: "ok", maxResults: 0 })).toThrow(
      /maxResults/
    )
    expect(() =>
      parseHostChatHistorySearchRequest({ query: "ok", archivedFilter: "bogus" })
    ).toThrow(/archivedFilter/)
    expect(() =>
      parseHostChatHistorySearchRequest({ query: "ok", includeUnscoped: "yes" })
    ).toThrow(/includeUnscoped/)
  })

  it("keeps the conversations of no workspace in one workspace's search, on both ends", async () => {
    const db = getDb()
    const rows = [
      { sessionId: "s-here", projectId: "w1" },
      { sessionId: "s-shared", projectId: undefined },
      { sessionId: "s-there", projectId: "w2" },
    ]
    await db.sessions.bulkPut(
      rows.map((row) => makeSession({ id: row.sessionId, projectId: row.projectId }))
    )
    const messages = rows.map((row, index) =>
      makeMessage({
        id: `m-${row.sessionId}`,
        sessionId: row.sessionId,
        parts: [{ type: "text", text: "deployment checklist" }],
        createdAt: 1_000 + index,
      })
    )
    await db.messages.bulkPut(messages)
    await db.chatSearchText.bulkPut(
      messages.map((message, index) => ({
        messageId: message.id,
        sessionId: message.sessionId,
        projectId: rows[index].projectId ?? "",
        role: "assistant" as const,
        text: "deployment checklist",
        createdAt: message.createdAt,
      }))
    )

    const hits = async (includeUnscoped?: boolean) =>
      (
        await handleHostChatHistorySearch({
          query: "deployment",
          projectId: "w1",
          ...(includeUnscoped ? { includeUnscoped } : {}),
          pairedReader: "owner",
        })
      ).results
        .map((result) => result.sessionId)
        .sort()
    expect(await hits(true)).toEqual(["s-here", "s-shared"])
    expect(await hits()).toEqual(["s-here"])

    // A paired client asks its Host the same question it asks itself.
    const call = jest.fn(async () => ({ results: [] }))
    await searchChatHistoryWithHost(
      { query: "deployment", projectId: "w1", includeUnscoped: true },
      { useHost: true, transport: { call } as never }
    )
    expect(call.mock.calls[0]).toEqual(
      expect.arrayContaining([expect.objectContaining({ projectId: "w1", includeUnscoped: true })])
    )
  })

  it("answers session_history_search on the Host while enforcing exposure and personal privacy", async () => {
    const db = getDb()
    await db.sessions.bulkPut([
      makeSession({ id: "s-exposed", title: "Exposed" }),
      makeSession({ id: "s-private", title: "Hidden", visibility: "embedded" } as ChatSession),
    ])
    const exposedMsg = makeMessage({
      id: "m-old-host",
      sessionId: "s-exposed",
      parts: [{ type: "text", text: "ancient Host-only deployment checklist" }],
      createdAt: 1_000,
    })
    const hiddenMsg = makeMessage({
      id: "m-hidden-session",
      sessionId: "s-private",
      parts: [{ type: "text", text: "ancient Host-only secret" }],
      createdAt: 2_000,
    })
    await db.messages.bulkPut([exposedMsg, hiddenMsg])
    await db.chatSearchText.bulkPut([
      {
        messageId: exposedMsg.id,
        sessionId: exposedMsg.sessionId,
        projectId: "",
        role: "assistant",
        text: "ancient Host-only deployment checklist",
        createdAt: exposedMsg.createdAt,
      },
      {
        messageId: hiddenMsg.id,
        sessionId: hiddenMsg.sessionId,
        projectId: "",
        role: "assistant",
        text: "ancient Host-only secret",
        createdAt: hiddenMsg.createdAt,
      },
    ])

    const response = await handleHostChatHistorySearch({
      query: "ancient Host-only",
      pairedReader: "owner",
    })
    expect(response.results.map((r) => r.messageId)).toEqual(["m-old-host"])

    // An index row that outlived its message has no visibility left to check.
    await db.messages.delete("m-old-host")
    const gone = await handleHostChatHistorySearch({
      query: "ancient Host-only",
      pairedReader: "owner",
    })
    expect(gone.results).toEqual([])
  })

  it("merges Host-only old history with local results on paired clients and falls back when offline", async () => {
    const db = getDb()
    await db.sessions.put(makeSession({ id: "s-local", title: "Local Browser Chat" }))
    await db.chatSearchText.bulkPut([
      {
        messageId: "m-local",
        sessionId: "s-local",
        projectId: "",
        role: "user",
        text: "release notes draft on browser",
        createdAt: 5_000,
      },
    ])

    const hostCall = jest.fn(async (cmd: string) => {
      if (cmd !== SESSION_HISTORY_SEARCH_COMMAND) throw new Error("unexpected")
      return {
        results: [
          {
            messageId: "m-host-old",
            sessionId: "s-host",
            sessionTitle: "Host Archive Chat",
            role: "assistant",
            snippet: { text: "release notes from 6 months ago", positions: [0, 1, 2] },
            score: 0.95,
            createdAt: 100,
            archived: false,
          },
        ],
        moreOlderHistory: false,
        indexIncomplete: false,
      }
    })

    const merged = await searchChatHistoryWithHost(
      { query: "release notes" },
      {
        useHost: true,
        transport: { call: hostCall } as never,
      }
    )
    expect(hostCall).toHaveBeenCalledWith(
      SESSION_HISTORY_SEARCH_COMMAND,
      expect.objectContaining({ query: "release notes" })
    )
    expect(merged.results.map((r) => r.messageId).sort()).toEqual(["m-host-old", "m-local"])

    // Offline / older Host fallback still serves local results without throwing.
    const fallback = await searchChatHistoryWithHost(
      { query: "release notes" },
      {
        useHost: true,
        transport: {
          call: jest.fn(async () => {
            throw new Error("host_offline")
          }),
        } as never,
      }
    )
    expect(fallback.results.map((r) => r.messageId)).toEqual(["m-local"])
  })
})
