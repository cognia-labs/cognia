/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { getDb, CogniaDB } from "@/lib/db/schema"

const readCompleteMock = jest.fn()
const getHistoryModeMock = jest.fn((_id: string): "timeline" | "local" | null => null)
const getSettingsMock = jest.fn(async () => ({}) as Record<string, unknown>)

jest.mock("@/lib/sync/session-history", () => ({
  getSessionHistoryMode: (id: string) => getHistoryModeMock(id),
  readCompleteSessionHistory: (...args: unknown[]) => readCompleteMock(...args),
}))
jest.mock("@/lib/db/settings", () => ({
  getSettings: () => getSettingsMock(),
}))

import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { resolveAuthoritativeSessionMessages } from "./resolve-session-messages"

function makeSession(id: string): ChatSession {
  return {
    id,
    title: "Test Chat",
    kind: "direct",
    createdAt: 1000,
    updatedAt: 2000,
  } as ChatSession
}

function makeMessage(id: string, sessionId: string, createdAt: number): StoredMessage {
  return {
    id,
    sessionId,
    role: "user",
    parts: [{ type: "text", text: id }],
    createdAt,
  } as StoredMessage
}

describe("resolveAuthoritativeSessionMessages (F1 / F25)", () => {
  beforeEach(async () => {
    readCompleteMock.mockReset()
    getHistoryModeMock.mockReset()
    getHistoryModeMock.mockReturnValue(null)
    getSettingsMock.mockReset()
    getSettingsMock.mockResolvedValue({})
    await getDb().messages.clear()
  })

  it("pulls complete history from Host on paired clients instead of partial local cache", async () => {
    const db = getDb()
    // Local cache only has 1 recent message.
    await db.messages.put(makeMessage("m-recent", "s-host", 2000))
    const hostMessages = [
      makeMessage("m-old", "s-host", 1000),
      makeMessage("m-recent", "s-host", 2000),
    ]
    readCompleteMock.mockResolvedValueOnce({
      session: { ...makeSession("s-host"), title: "Authoritative Host Title" },
      messages: hostMessages,
      assertCurrent: () => {},
    })

    const resolved = await resolveAuthoritativeSessionMessages(makeSession("s-host"), {
      preferHost: true,
      transport: { call: jest.fn() } as never,
      database: db,
    })

    expect(resolved.source).toBe("host")
    expect(resolved.session.title).toBe("Authoritative Host Title")
    expect(resolved.messages.map((m) => m.id)).toEqual(["m-old", "m-recent"])
  })

  it("falls back to local pinned DB when Host does not own the session (returns null)", async () => {
    const db = getDb()
    await db.messages.put(makeMessage("m-browser", "s-local-only", 1000))
    readCompleteMock.mockResolvedValueOnce(null)

    const resolved = await resolveAuthoritativeSessionMessages(makeSession("s-local-only"), {
      preferHost: true,
      transport: { call: jest.fn() } as never,
      database: db,
    })

    expect(resolved.source).toBe("local")
    expect(resolved.messages.map((m) => m.id)).toEqual(["m-browser"])
  })

  it("propagates Host read failures rather than silently exporting partial local cache", async () => {
    const db = getDb()
    await db.messages.put(makeMessage("m-cached", "s-host", 2000))
    readCompleteMock.mockRejectedValueOnce(new Error("host offline"))

    await expect(
      resolveAuthoritativeSessionMessages(makeSession("s-host"), {
        preferHost: true,
        transport: { call: jest.fn() } as never,
        database: db,
      })
    ).rejects.toThrow("host offline")
  })

  it("reads strictly from the pinned database instance even when another DB exists (F25)", async () => {
    const otherDb = new CogniaDB(`pinned-export-test-${Date.now()}`, "active-singleton")
    try {
      await getDb().messages.put(makeMessage("m-wrong-db", "s1", 100))
      await otherDb.messages.put(makeMessage("m-pinned-db", "s1", 100))

      const resolved = await resolveAuthoritativeSessionMessages(makeSession("s1"), {
        preferHost: false,
        database: otherDb,
      })
      expect(resolved.messages.map((m) => m.id)).toEqual(["m-pinned-db"])
    } finally {
      otherDb.close()
      await otherDb.delete()
    }
  })

  it("reads local messages on cold standalone BYOK mobile sessions without requiring pairing (#11)", async () => {
    const db = getDb()
    await db.messages.put(makeMessage("m-local-byok", "s-cold-byok", 100))
    // Cold session: session-history mode is not yet initialized (`null`).
    getHistoryModeMock.mockReturnValue(null)
    readCompleteMock.mockRejectedValue(new Error("not_paired"))
    setRuntimeSnapshot({
      target: { id: "mobile-standalone", kind: "standalone", platform: "mobile" },
      vaultState: "unavailable",
      connectionState: "offline",
    })
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        mobileRuntimeMode: "standalone",
      } as never,
    })

    try {
      const resolved = await resolveAuthoritativeSessionMessages(makeSession("s-cold-byok"), {
        database: db,
      })
      expect(resolved.source).toBe("local")
      expect(resolved.messages.map((m) => m.id)).toEqual(["m-local-byok"])
      expect(readCompleteMock).not.toHaveBeenCalled()
    } finally {
      __resetRuntimeSnapshotForTesting()
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          mobileRuntimeMode: undefined,
        } as never,
      })
    }
  })

  it("checks persisted Dexie mobileRuntimeMode on cold boot before settings store hydrates (#11)", async () => {
    const db = getDb()
    await db.messages.put(makeMessage("m-cold-unhydrated", "s-cold-unhydrated", 100))
    getHistoryModeMock.mockReturnValue(null)
    getSettingsMock.mockResolvedValueOnce({ mobileRuntimeMode: "standalone" })
    readCompleteMock.mockRejectedValue(new Error("not_paired"))
    __resetRuntimeSnapshotForTesting()
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        mobileRuntimeMode: undefined,
      } as never,
    })

    const resolved = await resolveAuthoritativeSessionMessages(makeSession("s-cold-unhydrated"), {
      database: db,
    })
    expect(resolved.source).toBe("local")
    expect(resolved.messages.map((m) => m.id)).toEqual(["m-cold-unhydrated"])
    expect(readCompleteMock).not.toHaveBeenCalled()
  })
})
