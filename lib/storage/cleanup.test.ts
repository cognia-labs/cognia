import {
  cleanupCategories,
  deepCleanup,
  previewCleanup,
  quickCleanup,
  selectableCategories,
  suggestCleanup,
  getCleanupCategoryAvailability,
  getCleanupTargetKey,
  __TESTING__,
} from "./cleanup"
import {
  invalidateResidentCorpus,
  peekResidentCorpus,
  searchChatHistory,
} from "@/lib/chat/search/engine"
import { appendBackupHistory } from "@/lib/db/backup-history"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { RuntimeTargetRegistry } from "@/lib/runtime/target-registry"
import { AccountContentCipher, activateAccountContentCipher } from "@/lib/accounts/content-cipher"
import { loadCompanionConfig } from "@/lib/tauri/transport-companion"
import { readTopic } from "@/lib/runtime/topics"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import { saveSettings } from "@/lib/db/settings"
import { installHostStateSync } from "@/lib/sync/host-state-service"
import { hostStateDigest, sessionIndexChannel } from "@cognia/agent-config-types/host-state"
import type { Transport } from "@/lib/tauri/transport-types"
import { releaseSubjectPortLeases } from "@/lib/task-workspace/client"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"
import {
  setRuntimeSnapshot,
  __resetRuntimeSnapshotForTesting,
} from "@/lib/runtime/runtime-snapshot-store"
import {
  setActiveRuntimeTargetContext,
  clearActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
jest.mock("dexie", () => {
  // Node WebCrypto and Jest async callbacks have different Promise realms.
  // Let Dexie detect the callbacks' realm; the cipher still uses real crypto.
  const digest = crypto.subtle.digest.bind(crypto.subtle)
  const probe = jest
    .spyOn(crypto.subtle, "digest")
    .mockImplementation((...args) => Promise.resolve(digest(...args)))
  try {
    return jest.requireActual("dexie")
  } finally {
    probe.mockRestore()
  }
})
jest.mock("@/lib/tauri/transport-companion", () => ({
  ...jest.requireActual("@/lib/tauri/transport-companion"),
  loadCompanionConfig: jest.fn(() => null),
}))
// The cleanup target reads the notification identity from its topic.
jest.mock("@/lib/runtime/topics", () => ({
  ...jest.requireActual("@/lib/runtime/topics"),
  readTopic: jest.fn(jest.requireActual("@/lib/runtime/topics").readTopic),
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: jest.fn(() => false),
  isCapacitor: jest.fn(() => false),
}))
jest.mock("@/lib/task-workspace/client", () => ({
  ...jest.requireActual("@/lib/task-workspace/client"),
  releaseSubjectPortLeases: jest.fn(async () => undefined),
}))
jest.mock("@/lib/task-workspace/user-action", () => ({
  ...jest.requireActual("@/lib/task-workspace/user-action"),
  runWorkspaceUserAction: jest.fn((_command, operation) => operation()),
}))

const dbFixture = createRecreatedDbTestFixture()

beforeAll(async () => {
  await dbFixture.initialize()
})
beforeEach(async () => {
  jest.mocked(loadCompanionConfig).mockReturnValue(null)
  __resetRuntimeSnapshotForTesting()
  jest.mocked(isTauri).mockReturnValue(false)
  jest.mocked(isCapacitor).mockReturnValue(false)
  jest.mocked(releaseSubjectPortLeases).mockClear()
  useRemoteHostStore.setState({ activeHostId: null })
  await dbFixture.restore()
})

async function seedHistory(rows: number, baseAt = Date.now()) {
  for (let i = 0; i < rows; i += 1) {
    await appendBackupHistory({
      completedAt: baseAt - i * 1000,
      type: "manual",
      success: true,
      encryption: "none",
      filename: `f${i}.cbk`,
    })
  }
}

afterAll(dbFixture.dispose)

describe("base-account row ownership", () => {
  it.each(["sessions", "messages"] as const)(
    "revalidates new Host ownership before deleting %s",
    async (tableName) => {
      jest.mocked(isTauri).mockReturnValue(true)
      const accountId = "storage-owner-race"
      activateAccountDatabase(accountId)
      setActiveRuntimeTargetContext(accountId, "local-host")
      const db = getDb()
      activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, db.name))
      await db.sessions.put({ id: "new-mirror" } as never)
      await db.messages.put({
        id: "new-mirror-message",
        sessionId: "new-mirror",
        parts: [],
      } as never)
      const turnIntoMirror = () =>
        db.sessions.update("new-mirror", { programmaticCreator: "host-state" })
      // Change ownership after the page's candidates were read, before the
      // deletion revalidates them: while a session's cascade is counted, or
      // right before the message page's transaction opens.
      const drafts = db.tables.find((entry) => entry.name === "chatDrafts")!
      const where = drafts.where.bind(drafts) as unknown as (index: string) => {
        anyOf(ids: string[]): { each(visit: (row: unknown) => void): Promise<void> }
      }
      const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>
      const read =
        tableName === "sessions"
          ? jest.spyOn(drafts, "where").mockImplementationOnce(((index: string) => ({
              anyOf: (ids: string[]) => ({
                each: async (visit: (row: unknown) => void) => {
                  await turnIntoMirror()
                  await where(index).anyOf(ids).each(visit)
                },
              }),
            })) as never)
          : jest
              .spyOn(db as unknown as { transaction: typeof transaction }, "transaction")
              .mockImplementationOnce(async (...args) => {
                await turnIntoMirror()
                return transaction(...args)
              })
      try {
        const result = await cleanupCategories({
          categories: [tableName === "sessions" ? "session" : "chat"],
        })
        expect(result.deletedItems).toBe(0)
        if (tableName === "sessions")
          expect(result.errors).toEqual([expect.stringContaining("ownership changed")])
        else expect(result.errors).toEqual([])
        expect(await db.sessions.get("new-mirror")).toBeDefined()
        expect(await db.messages.get("new-mirror-message")).toBeDefined()
        expect(await db.syncTombstones.get(["sessions", "new-mirror"])).toBeUndefined()
        expect(await db.syncTombstones.get(["messages", "new-mirror-message"])).toBeUndefined()
        expect(releaseSubjectPortLeases).not.toHaveBeenCalled()
      } finally {
        read.mockRestore()
        await db.delete()
        clearAccountDatabaseSelection()
        clearActiveRuntimeTargetContext()
      }
    }
  )

  it.each([true, false])(
    "keeps HostState mirrors with remote Host selected: %s",
    async (selected) => {
      jest.mocked(isTauri).mockReturnValue(true)
      const accountId = "storage-native-mixed"
      activateAccountDatabase(accountId)
      setActiveRuntimeTargetContext(accountId, "local-host")
      const db = getDb()
      activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, db.name))
      const runtimeTargetId = "remote-reviewer"
      const channel = sessionIndexChannel(runtimeTargetId)
      const state = {
        kind: "session-index" as const,
        channel,
        revision: 1,
        sessions: ["mirrored", "existing-bound"].map((sessionId) => ({
          sessionId,
          title: "Remote",
          transcriptRevision: 0,
          conversation: "present" as const,
          turn: "idle" as const,
          revision: 1,
        })),
      }
      const transport: Transport = {
        subscribe: () => () => undefined,
        call: async (command) =>
          (command === "host_state_status"
            ? {
                hostId: runtimeTargetId,
                hostGeneration: 1,
                hostSeq: 1,
                leaseExpiresAt: 10000,
                pendingDispatch: 0,
                pendingBroadcast: 0,
                recovery: "ready",
              }
            : {
                channel,
                hostId: runtimeTargetId,
                hostGeneration: 1,
                cutHostSeq: 1,
                revision: 1,
                digest: hostStateDigest(state),
                state,
              }) as never,
      }
      let sync: Awaited<ReturnType<typeof installHostStateSync>> | undefined
      try {
        await db.sessions.put({ id: "existing-bound" } as never)
        sync = await installHostStateSync({
          transport,
          accountId,
          runtimeTargetId,
          channels: async () => [channel],
        })
        expect((await db.sessions.get("mirrored"))?.programmaticCreator).toBe("host-state")
        expect((await db.sessions.get("existing-bound"))?.programmaticCreator).toBeUndefined()
        sync.stop()
        useRemoteHostStore.setState({ activeHostId: selected ? runtimeTargetId : null })
        await db.sessions.bulkPut([
          { id: "genuinely-local", createdAt: 1 },
          {
            id: "host-child",
            parentSessionId: "mirrored",
            attachedChild: { parentSessionId: "mirrored", lifecycleOwnerSessionId: "mirrored" },
          },
          { id: "host-sidechat", surfaceBindingKey: "session:mirrored" },
        ] as never)
        await db.messages.bulkPut([
          { id: "mirror-message", sessionId: "mirrored", parts: [] },
          { id: "local-message", sessionId: "genuinely-local", parts: [] },
          { id: "child-message", sessionId: "host-child", parts: [] },
          { id: "side-message", sessionId: "host-sidechat", parts: [] },
        ] as never)
        await db.chatGoals.put({ id: "mirror-goal", sessionId: "mirrored" } as never)
        await db.chatGoalEvents.put({ id: "mirror-goal-event", goalId: "mirror-goal" } as never)
        await db.sessionPeerMessages.put({
          id: "cross-peer",
          senderSessionId: "genuinely-local",
          receiverSessionId: "mirrored",
        } as never)
        await db.skills.put({ id: "unmarked-source" } as never)
        const options = { categories: ["session", "chat"] as const }
        const preview = await previewCleanup({ categories: [...options.categories] })
        expect(preview.deletedItems).toBe(2)
        const result = await cleanupCategories({ categories: [...options.categories] })
        expect(result.errors).toEqual([])
        expect(result.deletedItems).toBe(preview.deletedItems)
        expect(await db.sessions.get("mirrored")).toBeDefined()
        for (const id of ["existing-bound", "host-child", "host-sidechat"])
          expect(await db.sessions.get(id)).toBeDefined()
        expect(await db.messages.get("mirror-message")).toBeDefined()
        for (const id of ["child-message", "side-message"])
          expect(await db.messages.get(id)).toBeDefined()
        expect(await db.chatGoals.get("mirror-goal")).toBeDefined()
        expect(await db.chatGoalEvents.get("mirror-goal-event")).toBeDefined()
        expect(await db.sessionPeerMessages.get("cross-peer")).toBeDefined()
        expect(await db.sessions.get("genuinely-local")).toBeUndefined()
        expect(await db.messages.get("local-message")).toBeUndefined()
        expect(await db.syncTombstones.get(["sessions", "mirrored"])).toBeUndefined()
        expect(await db.syncTombstones.get(["messages", "mirror-message"])).toBeUndefined()
        expect(jest.mocked(releaseSubjectPortLeases).mock.calls).toEqual([
          [{ kind: "desktop-session", key: "genuinely-local" }],
        ])
        expect(await db.hostStateChannels.get(channel)).toBeDefined()
        expect((await cleanupCategories({ categories: ["skill"] })).deletedItems).toBe(0)
        expect(await db.skills.get("unmarked-source")).toBeDefined()
      } finally {
        sync?.stop()
        useRemoteHostStore.setState({ activeHostId: null })
        await db.delete()
        clearAccountDatabaseSelection()
        clearActiveRuntimeTargetContext()
      }
    }
  )

  it.each([true, false])(
    "cleans standalone Capacitor history only with persisted mode: %s",
    async (persisted) => {
      jest.mocked(isCapacitor).mockReturnValue(true)
      const accountId = "storage-capacitor-base"
      activateAccountDatabase(accountId)
      setActiveRuntimeTargetContext(accountId, "mobile-companion")
      const db = getDb()
      activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, db.name))
      try {
        if (persisted)
          await saveSettings({ mobileRuntimeMode: "standalone" }, { mirrorToHost: false })
        await db.sessions.put({ id: "mobile-local" } as never)
        await db.messages.put({
          id: "mobile-message",
          sessionId: "mobile-local",
          parts: [],
        } as never)
        const result = await cleanupCategories({ categories: ["session", "chat"] })
        expect(result.errors).toEqual([])
        expect(result.deletedItems).toBe(persisted ? 2 : 0)
        expect(Boolean(await db.sessions.get("mobile-local"))).toBe(!persisted)
        expect(Boolean(await db.messages.get("mobile-message"))).toBe(!persisted)
      } finally {
        await db.delete()
        clearAccountDatabaseSelection()
        clearActiveRuntimeTargetContext()
      }
    }
  )
})

describe("persisted database ownership", () => {
  it.each(["companion", "standalone"] as const)(
    "uses the persisted %s kind when execution routing disagrees",
    async (kind) => {
      const registry = new RuntimeTargetRegistry()
      const accountId = "storage-ownership"
      const id = `storage-${kind}`
      await registry.addTarget({
        accountId,
        id,
        kind,
        label: id,
        ...(kind === "companion" ? { hostKind: "desktop" as const } : {}),
      })
      await registry.activateTarget(accountId, id)
      activateAccountDatabase(accountId, id)
      setActiveRuntimeTargetContext(accountId, id)
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting(accountId, getDb().name)
      )
      // Lost pairing on cold boot versus a server-URL build's companion executor.
      setRuntimeSnapshot({
        target:
          kind === "companion"
            ? { id, kind: "standalone", platform: "web" }
            : { id, kind: "companion", platform: "web", hostKind: "cloud" },
        vaultState: "unlocked",
        connectionState: "offline",
      })
      jest
        .mocked(loadCompanionConfig)
        .mockReturnValue(
          kind === "companion" ? null : ({ deviceId: "server-url", targetId: id } as never)
        )
      try {
        const db = getDb()
        await db.skills.put({ id: "ownership-skill", createdAt: 1 } as never)
        await db.sessions.put({ id: "ownership-session", createdAt: 1 } as never)
        await seedHistory(1)
        const result = await cleanupCategories({
          categories: ["skill", "session", "backupHistory"],
        })
        expect(result.errors).toEqual([])
        expect(await db.backupHistory.count()).toBe(0)
        if (kind === "companion") {
          expect(await db.skills.get("ownership-skill")).toBeDefined()
          expect(await db.sessions.get("ownership-session")).toBeDefined()
        } else {
          expect(await db.skills.get("ownership-skill")).toBeUndefined()
          expect(await db.sessions.get("ownership-session")).toBeUndefined()
        }
      } finally {
        await getDb().delete()
        clearAccountDatabaseSelection()
        clearActiveRuntimeTargetContext()
        await registry.deleteActiveTarget(accountId, id)
        registry.close()
      }
    }
  )

  it("protects synced rows when the persisted owner is missing while cleaning local-only rows", async () => {
    const accountId = "storage-unknown"
    activateAccountDatabase(accountId, "host-missing")
    setActiveRuntimeTargetContext(accountId, "host-missing")
    const db = getDb()
    activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, db.name))
    try {
      await db.skills.put({ id: "unknown-skill", createdAt: 1 } as never)
      await db.sessions.put({ id: "unknown-session", createdAt: 1 } as never)
      await seedHistory(1)
      const result = await cleanupCategories({ categories: ["skill", "session", "backupHistory"] })
      expect(result.errors).toEqual([])
      expect(await db.skills.get("unknown-skill")).toBeDefined()
      expect(await db.sessions.get("unknown-session")).toBeDefined()
      expect(await db.backupHistory.count()).toBe(0)
    } finally {
      await db.delete()
      clearAccountDatabaseSelection()
      clearActiveRuntimeTargetContext()
    }
  })
})

describe("paired mirror cleanup policy", () => {
  it.each(["local-host", "mobile-companion"])(
    "keeps base-account cleanup available on the %s route",
    async (route) => {
      activateAccountDatabase("storage-native")
      setActiveRuntimeTargetContext("storage-native", route)
      try {
        await seedHistory(1)
        const targetKey = getCleanupTargetKey()
        expect(
          (await previewCleanup({ categories: ["backupHistory"], targetKey })).deletedItems
        ).toBe(1)
        const result = await cleanupCategories({ categories: ["backupHistory"], targetKey })
        expect(result.errors).toEqual([])
        expect(result.deletedItems).toBe(1)
      } finally {
        await getDb().delete()
        clearAccountDatabaseSelection()
        clearActiveRuntimeTargetContext()
      }
    }
  )

  it("returns an unknown render key without throwing and refuses an empty confirmation binding", async () => {
    await seedHistory(1)
    jest.mocked(readTopic).mockImplementationOnce(() => {
      throw new Error("runtime identity unavailable")
    })
    expect(getCleanupTargetKey()).toBe("")
    const result = await cleanupCategories({ categories: ["backupHistory"], targetKey: "" })
    expect(result.errors).toEqual([expect.stringContaining("target changed")])
    expect(await getDb().backupHistory.count()).toBe(1)
  })
  it("protects an offline mirror before companion credentials hydrate", async () => {
    setRuntimeSnapshot({
      target: { id: "host", kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "offline",
    })
    await getDb().sessions.put({ id: "cold-host-session" } as never)
    expect((await cleanupCategories({ categories: ["session"] })).deletedItems).toBe(0)
    expect(await getDb().sessions.get("cold-host-session")).toBeDefined()
  })
  it("never previews or deletes mirrored tables through any cleanup entry point", async () => {
    jest
      .mocked(loadCompanionConfig)
      .mockReturnValue({ deviceId: "paired", targetId: "host" } as never)
    const db = getDb()
    await db.sessions.put({
      id: "host-session",
      createdAt: 1,
      deliverySourceHosts: [{ hostId: "host" }],
    } as never)
    await db.messages.put({ id: "host-message", sessionId: "host-session", createdAt: 1 } as never)
    await db.sessionState.put({ sessionId: "host-session", lastReadAt: 1 } as never)
    const read = jest.spyOn(db.sessions, "toArray")
    for (const run of [previewCleanup, cleanupCategories]) {
      const result = await run({ categories: ["session", "chat"] })
      expect(result.deletedItems).toBe(0)
      expect(result.errors).toEqual([])
    }
    await quickCleanup()
    await deepCleanup()
    expect(read).not.toHaveBeenCalled()
    read.mockRestore()
    expect(await db.sessions.get("host-session")).toBeDefined()
    expect(await db.messages.get("host-message")).toBeDefined()
    expect(await db.sessionState.get("host-session")).toBeDefined()
    expect(await db.managedDesktopDeletionOutbox.count()).toBe(0)
  })

  it("cleans local-only history offline without starting sync or resetting cursors", async () => {
    jest
      .mocked(loadCompanionConfig)
      .mockReturnValue({ deviceId: "paired", targetId: "host" } as never)
    await seedHistory(1)
    await getDb().hostSyncCursors.put({
      serverKey: "host",
      table: "messages",
      since: 100,
      lastSyncAt: 1,
      lastError: null,
    })
    expect((await previewCleanup({ categories: ["backupHistory"] })).deletedItems).toBe(1)
    expect((await cleanupCategories({ categories: ["backupHistory"] })).errors).toEqual([])
    expect(await getDb().backupHistory.count()).toBe(0)
    expect((await getDb().hostSyncCursors.get(["host", "messages"]))?.since).toBe(100)
    expect(getCleanupCategoryAvailability("session", ["sessions"])).toBe("host-managed")
    expect(getCleanupCategoryAvailability("backupHistory")).toBe("cleanable")
  })

  it("allows same-pairing baseUrl metadata replacement while cleanup is running", async () => {
    const config = { deviceId: "paired", targetId: "host", baseUrl: "http://old" }
    jest.mocked(loadCompanionConfig).mockReturnValue(config as never)
    await seedHistory(1)
    const table = getDb().backupHistory
    const firstPage = table.limit(500)
    jest.spyOn(table, "limit").mockReturnValueOnce(firstPage)
    const original = firstPage.toArray.bind(firstPage)
    const read = jest.spyOn(firstPage, "toArray").mockImplementationOnce(() =>
      original().then((rows) => {
        jest
          .mocked(loadCompanionConfig)
          .mockReturnValue({ ...config, baseUrl: "http://new" } as never)
        return rows
      })
    )
    try {
      expect((await cleanupCategories({ categories: ["backupHistory"] })).errors).toEqual([])
    } finally {
      read.mockRestore()
    }
    expect(await getDb().backupHistory.count()).toBe(0)
  })

  it("refuses a confirmation captured before a target activation changed", async () => {
    await seedHistory(1)
    const targetKey = getCleanupTargetKey()
    setActiveRuntimeTargetContext("storage-binding", "host-other")
    const result = await cleanupCategories({ categories: ["backupHistory"], targetKey })
    expect(result.errors).toEqual([expect.stringContaining("target changed")])
    expect(await getDb().backupHistory.count()).toBe(1)
    clearActiveRuntimeTargetContext()
  })
})

describe("previewCleanup", () => {
  it("returns zeroes for an empty bucket", async () => {
    // backupHistory starts empty after a fresh seed.
    const result = await previewCleanup({ categories: ["backupHistory"] })
    expect(result.deletedItems).toBe(0)
    expect(result.freedSpace).toBe(0)
    expect(result.details).toEqual([])
  })

  it("counts rows in the requested category without writing", async () => {
    await seedHistory(3)
    const result = await previewCleanup({ categories: ["backupHistory"] })
    expect(result.deletedItems).toBe(3)
    expect(result.freedSpace).toBeGreaterThan(0)
    expect(await getDb().backupHistory.count()).toBe(3)
  })
})

describe("cleanupCategories", () => {
  it("treats an explicit empty selection as no work", async () => {
    await seedHistory(1)
    expect(await cleanupCategories({ categories: [] })).toEqual({
      deletedItems: 0,
      freedSpace: 0,
      details: [],
      errors: [],
    })
    expect(await getDb().backupHistory.count()).toBe(1)
  })

  it("reports no reclaimed rows or bytes for a rejected delete", async () => {
    await seedHistory(1)
    const table = getDb().tables.find((entry) => entry.name === "backupHistory")!
    const spy = jest.spyOn(table, "bulkDelete").mockRejectedValueOnce(new Error("rejected"))
    try {
      const result = await cleanupCategories({ categories: ["backupHistory"] })
      expect(result.deletedItems).toBe(0)
      expect(result.freedSpace).toBe(0)
      expect(result.errors).toEqual([expect.stringContaining("rejected")])
      expect(await getDb().backupHistory.count()).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it("does not delete protected categories even when supplied directly", async () => {
    await getDb().petState.put({
      id: "pet",
      pushLedger: { day: "", briefs: 0, greeted: [], lastPushAt: null, lastOfferAt: null },
      watchList: [],
      declinedTopics: [],
      deliveryLedger: { day: "", counts: {} },
      stoppedSources: [],
      characterId: null,
      conversationId: null,
      dndUntil: null,
      updatedAt: 1,
    })
    const result = await cleanupCategories({ categories: ["pet", "settings"] })
    expect(result.deletedItems).toBe(0)
    expect(await getDb().petState.get("pet")).toBeDefined()
  })
  it("deletes rows in the requested category and returns a per-category detail", async () => {
    await seedHistory(2)
    const result = await cleanupCategories({ categories: ["backupHistory"] })
    expect(result.deletedItems).toBe(2)
    expect(result.details).toHaveLength(1)
    expect(result.details[0].category).toBe("backupHistory")
    expect(await getDb().backupHistory.count()).toBe(0)
  })

  it("respects olderThan and leaves newer rows alone", async () => {
    const now = 10_000
    await appendBackupHistory({
      completedAt: now - 5_000, // old
      type: "manual",
      success: true,
      encryption: "none",
    })
    await appendBackupHistory({
      completedAt: now + 5_000, // new
      type: "manual",
      success: true,
      encryption: "none",
    })
    const result = await cleanupCategories({
      categories: ["backupHistory"],
      olderThan: now,
    })
    expect(result.deletedItems).toBe(1)
    expect(await getDb().backupHistory.count()).toBe(1)
  })

  it("defaults to the selectable category set when none supplied", async () => {
    await seedHistory(2)
    const result = await cleanupCategories()
    // The default set excludes seed-driven buckets (characters/skills/teams),
    // so only the rows we just appended should be deleted. Asserting >= 2
    // keeps the test resilient to future selectableCategories tweaks while
    // still catching regressions that skip the explicit ones.
    expect(result.deletedItems).toBeGreaterThanOrEqual(2)
    expect(await getDb().backupHistory.count()).toBe(0)
  })
})

describe("quickCleanup", () => {
  it("only touches transient buckets — leaves backup history alone", async () => {
    await seedHistory(3)
    const result = await quickCleanup()
    expect(result.errors).toEqual([])
    expect(await getDb().backupHistory.count()).toBe(3)
  })

  it("cleans governed cache tables in other, chat, and mcp without deleting authoritative data", async () => {
    await getDb().chatSearchState.put({ id: "cache", sessionId: "s1" } as never)
    await getDb().chatTranscriptIndexState.put({
      sessionId: "s1",
      revision: 1,
      updatedAt: 1,
    } as never)
    await getDb().mcpCapabilityCache.put({
      id: "cap-1",
      serverId: "srv-1",
      tools: [],
      resources: [],
      prompts: [],
      fetchedAt: 1,
    } as never)
    await getDb().chatGoals.put({
      id: "goal",
      sessionId: "s1",
      title: "keep",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    } as never)

    const result = await quickCleanup()

    expect(result.deletedItems).toBeGreaterThanOrEqual(3)
    expect(await getDb().chatSearchState.get("singleton")).toBeUndefined()
    expect(await getDb().chatTranscriptIndexState.get("s1")).toBeUndefined()
    expect(await getDb().mcpCapabilityCache.get("cap-1")).toBeUndefined()
    expect(await getDb().chatGoals.get("goal")).toBeDefined()
  })
})

describe("deepCleanup", () => {
  it("drops backup history and at-timestamped audit rows older than the 7-day window", async () => {
    const now = Date.now()
    const oldMs = now - __TESTING__.DEEP_CLEANUP_AGE_MS - 1000
    await appendBackupHistory({
      completedAt: oldMs,
      type: "manual",
      success: true,
      encryption: "none",
    })
    await appendBackupHistory({
      completedAt: now - 1000,
      type: "manual",
      success: true,
      encryption: "none",
    })
    await getDb().connectorAudit.bulkPut([
      { id: "ca-old", adapterId: "a1", at: oldMs, kind: "inbound" } as never,
      { id: "ca-new", adapterId: "a1", at: now - 1000, kind: "inbound" } as never,
    ])
    await getDb().gatewayRequestLog.bulkPut([
      { id: "gw-old", at: new Date(oldMs).toISOString(), status: 200 } as never,
      { id: "gw-new", at: new Date(now - 1000).toISOString(), status: 200 } as never,
    ])
    await getDb().inboxTelemetryEvents.bulkPut([
      { id: "it-old", at: oldMs, kind: "view" } as never,
      { id: "it-new", at: now - 1000, kind: "view" } as never,
    ])
    await getDb().remoteControlAudit.bulkPut([
      { id: "rc-old", at: oldMs, action: "ping" } as never,
      { id: "rc-new", at: now - 1000, action: "ping" } as never,
    ])

    const result = await deepCleanup()
    expect(result.errors).toEqual([])
    expect(result.deletedItems).toBeGreaterThanOrEqual(5)
    expect(await getDb().backupHistory.count()).toBe(1)
    expect((await getDb().connectorAudit.toArray()).map((r) => r.id)).toEqual(["ca-new"])
    expect((await getDb().gatewayRequestLog.toArray()).map((r) => r.id)).toEqual(["gw-new"])
    expect((await getDb().inboxTelemetryEvents.toArray()).map((r) => r.id)).toEqual(["it-new"])
    expect((await getDb().remoteControlAudit.toArray()).map((r) => r.id)).toEqual(["rc-new"])
  })
})

describe("selectableCategories", () => {
  it("excludes settings + seed-driven categories", () => {
    const set = selectableCategories()
    expect(set).not.toContain("settings")
    expect(set).not.toContain("character")
    expect(set).toContain("backupHistory")
  })
})

describe("governed other table plan", () => {
  it("includes safe governed tables and excludes protected tables", () => {
    const telemetry = __TESTING__.cleanupTableNames(
      "telemetry",
      ["agentTraces", "traceAnnotations"],
      new Set(["quick", "deep"])
    )
    expect(telemetry).toContain("agentTraces")
    expect(telemetry).not.toContain("traceAnnotations")

    const system = __TESTING__.cleanupTableNames("system", [
      "modelsDevCatalog",
      "storageLayout",
      "agentTasks",
    ])
    expect(system).toContain("modelsDevCatalog")
    expect(system).not.toContain("storageLayout")
    expect(system).not.toContain("agentTasks")
  })

  it("fails closed for an unknown runtime table", () => {
    expect(__TESTING__.cleanupTableNames("other", ["unknown-table"])).toEqual([])
  })

  it("does not infer generic deletion safety from a queue or audit-shaped name", () => {
    expect(
      __TESTING__.cleanupTableNames("other", ["agentTasks", "browserRecordings", "hostSyncCursors"])
    ).toEqual([])
  })

  it("fails closed for undated rows during age-based cleanup", () => {
    expect(__TESTING__.isEligibleForCleanup({ id: "undated" }, Date.now())).toBe(false)
    expect(__TESTING__.isEligibleForCleanup({ id: "trace", startTime: 10 }, 20)).toBe(true)
    expect(__TESTING__.isEligibleForCleanup({ id: "trace", startTime: 30 }, 20)).toBe(false)
  })
})

describe("rowSize fallback (cleanup.ts:32-33)", () => {
  it("returns 0 for a circular structure that JSON.stringify rejects", () => {
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    expect(__TESTING__.rowSize(cyclic)).toBe(0)
  })

  it("returns the JSON length for normal rows", () => {
    expect(__TESTING__.rowSize({ x: 1 })).toBe(JSON.stringify({ x: 1 }).length)
  })
})

describe("previewCleanup with olderThan filter", () => {
  it("only counts rows older than the cutoff (preview parity with cleanup)", async () => {
    const now = 100_000
    await appendBackupHistory({
      completedAt: now - 5_000, // old
      type: "manual",
      success: true,
      encryption: "none",
    })
    await appendBackupHistory({
      completedAt: now + 5_000, // new — must be skipped
      type: "manual",
      success: true,
      encryption: "none",
    })
    const result = await previewCleanup({
      categories: ["backupHistory"],
      olderThan: now,
    })
    expect(result.deletedItems).toBe(1)
    // Preview is non-destructive — both rows still in the table.
    expect(await getDb().backupHistory.count()).toBe(2)
  })
})

describe("category iteration robustness", () => {
  it("rechecks and commits only one page at a time, then resumes after interruption", async () => {
    const db = getDb()
    await db.backupHistory.bulkPut(
      Array.from({ length: 501 }, (_, i) => ({ id: String(i), completedAt: i })) as never
    )
    const table = db.tables.find((t) => t.name === "backupHistory")!
    const read = jest.spyOn(table, "toArray")
    const del = table.bulkDelete.bind(table)
    const write = jest
      .spyOn(table, "bulkDelete")
      .mockImplementationOnce(del)
      .mockRejectedValueOnce(new Error("interrupted"))
    try {
      expect((await previewCleanup({ categories: ["backupHistory"] })).deletedItems).toBe(501)
      const result = await cleanupCategories({ categories: ["backupHistory"] })
      expect(result.errors[0]).toMatch(/interrupted/)
      expect(result.deletedItems).toBe(500)
      expect(await db.backupHistory.count()).toBe(1)
      expect((await cleanupCategories({ categories: ["backupHistory"] })).deletedItems).toBe(1)
      expect(write.mock.calls.map(([keys]) => keys.length)).toEqual([500, 1, 1])
      expect(read).not.toHaveBeenCalled()
    } finally {
      read.mockRestore()
      write.mockRestore()
    }
  })

  it("surfaces page read errors as result.errors entries", async () => {
    await seedHistory(2)
    const db = getDb()
    const table = db.tables.find((t) => t.name === "backupHistory")
    if (!table) throw new Error("backupHistory table missing")
    const firstPage = table.limit(500)
    jest.spyOn(table, "limit").mockReturnValueOnce(firstPage)
    const original = firstPage.toArray.bind(firstPage)
    const spy = jest
      .spyOn(firstPage, "toArray")
      .mockRejectedValueOnce(new Error("simulated read failure"))

    const result = await cleanupCategories({ categories: ["backupHistory"] })
    expect(result.errors.some((e) => e.includes("simulated read failure"))).toBe(true)

    spy.mockRestore()
    void original
  })

  it("surfaces bulkDelete failures as result.errors entries", async () => {
    await seedHistory(2)
    const db = getDb()
    const table = db.tables.find((t) => t.name === "backupHistory") as unknown as {
      bulkDelete: (ids: unknown[]) => Promise<unknown>
    }
    const spy = jest
      .spyOn(table, "bulkDelete")
      .mockRejectedValueOnce(new Error("simulated bulkDelete fail"))

    const result = await cleanupCategories({ categories: ["backupHistory"] })
    expect(result.errors.some((e) => e.includes("simulated bulkDelete fail"))).toBe(true)
    spy.mockRestore()
  })

  it("surfaces non-Error throws as String(err) entries", async () => {
    await seedHistory(1)
    const db = getDb()
    const table = db.tables.find((t) => t.name === "backupHistory")!
    const firstPage = table.limit(500)
    jest.spyOn(table, "limit").mockReturnValueOnce(firstPage)
    const spy = jest.spyOn(firstPage, "toArray").mockRejectedValueOnce("plain string failure")
    const result = await cleanupCategories({ categories: ["backupHistory"] })
    expect(result.errors.some((e) => e.includes("plain string failure"))).toBe(true)
    spy.mockRestore()
  })
})

describe("categories the Custom tab must not offer", () => {
  it("withholds every category whose tables it would delete wholesale", () => {
    // `cleanupTableNames` short-circuits for any non-`other` category, so an
    // offered category ignores `cleanupPolicy: "protected"` entirely. Offering
    // the pet would put "delete the pet you raised" behind a checkbox.
    for (const category of ["pet", "artifact", "character", "vector"] as const) {
      expect(selectableCategories()).not.toContain(category)
    }
  })

  it("still offers the ones that are safe to clear", () => {
    expect(selectableCategories()).toContain("session")
    expect(selectableCategories()).toContain("other")
  })
})

describe("row size estimation", () => {
  it("counts nested binary payloads by bytes", () => {
    expect(
      __TESTING__.rowSize({
        nested: [new Blob([new Uint8Array(4096)]), new ArrayBuffer(2048), new Uint16Array(512)],
      })
    ).toBeGreaterThanOrEqual(7168)
  })
  it("believes a row that declares its own byte count", () => {
    // JSON.stringify turns a Blob into `{}`, so the binaries a pet stores
    // measured about two bytes. The rows holding them record `totalBytes`.
    expect(__TESTING__.rowSize({ id: "a", totalBytes: 25 * 1024 * 1024 })).toBe(25 * 1024 * 1024)
  })

  it("ignores a nonsensical declared size and falls back", () => {
    expect(__TESTING__.rowSize({ id: "a", totalBytes: -1 })).toBeGreaterThan(0)
    expect(__TESTING__.rowSize({ id: "a", totalBytes: Number.NaN })).toBeGreaterThan(0)
    expect(__TESTING__.rowSize({ id: "a", totalBytes: "big" })).toBeGreaterThan(0)
  })
})

/** A local target: every table, protocol sources included, belongs to this device. */
function useLocalTarget(accountId: string, targetId: string) {
  let registry: RuntimeTargetRegistry
  beforeEach(async () => {
    registry = new RuntimeTargetRegistry()
    await registry.ensureStandaloneTarget(accountId)
    await registry.activateTarget(accountId, targetId)
    activateAccountDatabase(accountId, targetId)
    setActiveRuntimeTargetContext(accountId, targetId)
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting(accountId, getDb().name)
    )
  })
  afterEach(async () => {
    activateAccountDatabase(accountId, targetId)
    await getDb().delete()
    clearAccountDatabaseSelection()
    clearActiveRuntimeTargetContext()
    await registry.deleteAccountTargets(accountId)
    registry.close()
  })
}

describe("cleanup ownership and target fences", () => {
  const accountId = "storage-cascade"
  const targetId = "web-standalone"
  useLocalTarget(accountId, targetId)
  it.each([["session"], ["session", "chat"], ["chat", "session"]] as const)(
    "previews the same session cascade including attached descendants: %j",
    async (...categories) => {
      const db = getDb()
      await db.sessions.bulkPut([
        { id: "root", createdAt: 1 },
        {
          id: "attached",
          parentSessionId: "root",
          createdAt: 1000,
          attachedChild: { parentSessionId: "root", lifecycleOwnerSessionId: "root" },
        },
        { id: "sidechat", surfaceBindingKey: "session:root", createdAt: 1000 },
        { id: "ordinary-branch", parentSessionId: "root", createdAt: 1000 },
      ] as never)
      await db.messages.bulkPut([
        { id: "root-message", sessionId: "root", createdAt: 1 },
        { id: "child-message", sessionId: "attached", createdAt: 1000 },
        { id: "side-message", sessionId: "sidechat", createdAt: 1000 },
      ] as never)
      const opts = { categories: [...categories], olderThan: 10 }
      const preview = await previewCleanup(opts)
      const deleted = await cleanupCategories(opts)
      expect(preview.errors).toEqual([])
      expect(deleted.errors).toEqual([])
      expect(preview.deletedItems).toBe(6)
      expect(deleted.deletedItems).toBe(preview.deletedItems)
      expect(deleted.freedSpace).toBe(preview.freedSpace)
      expect(await db.sessions.get("ordinary-branch")).toBeDefined()
    }
  )

  it.each([false, true])(
    "accounts plan and loop events by owner and peer rows once across both session indexes (sync %s)",
    async (armed) => {
      const db = getDb()
      if (armed)
        await db.accountSyncState.put({
          id: "capture",
          spaceId: "s".repeat(43),
          deviceId: "dev_" + "A".repeat(26),
          hlc: null,
          classes: { content: true, settings: true },
        })
      await db.sessions.put({ id: "candidate", createdAt: 1 } as never)
      await db.agentPlans.bulkPut([
        { id: "owned-plan", sessionId: "candidate" },
        { id: "other-plan", sessionId: "elsewhere" },
      ] as never)
      await db.agentPlanEvents.bulkPut([
        { id: "owned-plan-event", planId: "owned-plan" },
        { id: "other-plan-event", planId: "other-plan" },
      ] as never)
      await db.loops.bulkPut([
        { id: "owned-loop", sessionId: "candidate" },
        { id: "other-loop", sessionId: "elsewhere" },
      ] as never)
      await db.loopEvents.bulkPut([
        { id: "owned-loop-event", loopId: "owned-loop" },
        { id: "other-loop-event", loopId: "other-loop" },
      ] as never)
      await db.sessionPeerMessages.bulkPut([
        { id: "outgoing", senderSessionId: "candidate", receiverSessionId: "elsewhere" },
        { id: "incoming", senderSessionId: "elsewhere", receiverSessionId: "candidate" },
        { id: "both", senderSessionId: "candidate", receiverSessionId: "candidate" },
        {
          id: "unrelated",
          senderSessionId: "elsewhere",
          receiverSessionId: "elsewhere",
          createdAt: 1000,
        },
      ] as never)
      const result = await cleanupCategories({ categories: ["session"], olderThan: 10 })
      expect(result.errors).toEqual([])
      expect(result.deletedItems).toBe(8)
      expect(await db.syncTombstones.get(["sessionState", "candidate"])).toBeDefined()
      if (armed)
        expect(await db.accountSyncOutbox.get(["sessions", "candidate"])).toMatchObject({
          deleted: true,
        })
      expect(await db.agentPlanEvents.get("other-plan-event")).toBeDefined()
      expect(await db.loopEvents.get("other-loop-event")).toBeDefined()
      expect((await db.sessionPeerMessages.toArray()).map((row) => row.id)).toEqual(["unrelated"])
    }
  )

  it("never reads another session's cascade rows into cleanup accounting", async () => {
    const db = getDb()
    await db.sessions.bulkPut([
      { id: "candidate", createdAt: 1 },
      { id: "survivor", createdAt: 1000 },
    ] as never)
    await db.messages.bulkPut([
      { id: "candidate-message", sessionId: "candidate" },
      { id: "survivor-message", sessionId: "survivor" },
    ] as never)
    await db.chatGoals.bulkPut([
      { id: "candidate-goal", sessionId: "candidate" },
      { id: "survivor-goal", sessionId: "survivor" },
    ] as never)
    await db.chatGoalEvents.bulkPut([
      { id: "candidate-event", goalId: "candidate-goal" },
      { id: "survivor-event", goalId: "survivor-goal" },
    ] as never)
    const readRows: string[] = []
    const read = (row: { id: string } | undefined) => {
      if (row) readRows.push(row.id)
      return row
    }
    db.messages.hook("reading", read)
    db.chatGoals.hook("reading", read)
    db.chatGoalEvents.hook("reading", read)
    try {
      const result = await cleanupCategories({ categories: ["session"], olderThan: 10 })
      expect(result.errors).toEqual([])
      expect(result.deletedItems).toBe(4)
      expect(readRows.filter((id) => id.startsWith("survivor"))).toEqual([])
      expect(readRows).toEqual(expect.arrayContaining(["candidate-message", "candidate-event"]))
    } finally {
      db.messages.hook("reading").unsubscribe(read)
      db.chatGoals.hook("reading").unsubscribe(read)
      db.chatGoalEvents.hook("reading").unsubscribe(read)
    }
    expect(await db.messages.get("survivor-message")).toBeDefined()
    expect(await db.chatGoalEvents.get("survivor-event")).toBeDefined()
  })

  it("deletes sessions with their canonical cascade and sync tombstones", async () => {
    const db = getDb()
    await db.sessions.put({ id: "owned-session", title: "Owned" } as never)
    await db.messages.put({ id: "owned-message", sessionId: "owned-session", parts: [] } as never)
    await db.chatGoals.put({ id: "owned-goal", sessionId: "owned-session" } as never)
    await db.sessionUsage.put({
      id: "owned-usage",
      sessionId: "owned-session",
      messageId: "owned-message",
    } as never)
    const result = await cleanupCategories({ categories: ["session"] })
    expect(result.errors).toEqual([])
    expect(await db.sessions.get("owned-session")).toBeUndefined()
    expect(await db.messages.get("owned-message")).toBeUndefined()
    expect(await db.chatGoals.get("owned-goal")).toBeUndefined()
    // Usage rows intentionally outlive conversation deletion (F13 / commit 65c9bd7929).
    expect(await db.sessionUsage.where("sessionId").equals("owned-session").count()).toBe(1)
    for (const key of [
      ["sessions", "owned-session"],
      ["messages", "owned-message"],
      ["goals", "owned-goal"],
    ]) {
      expect(await db.syncTombstones.get(key)).toBeDefined()
    }
    expect(await db.syncTombstones.get(["sessionUsage", "owned-message"])).toBeUndefined()
  })

  it("drops resident chat search results on cleanup commit, never on rollback", async () => {
    const db = getDb()
    const id = "clear-search"
    const sessionId = "cached"
    await db.sessions.put({ id: sessionId, title: "Cached", updatedAt: 1, createdAt: 1 } as never)
    await db.messages.put({ id, sessionId, parts: [], createdAt: 1 } as never)
    await db.chatSearchText.put({
      messageId: id,
      sessionId,
      projectId: "",
      role: "user",
      text: "retained until commit",
      createdAt: 1,
    })
    invalidateResidentCorpus()
    const search = () => searchChatHistory({ query: "retained until commit" })
    expect((await search()).results.map((row) => row.messageId)).toContain(id)
    const before = peekResidentCorpus()
    expect(before).not.toBeNull()
    const fail = jest
      .spyOn(db.syncTombstones, "bulkPut")
      .mockRejectedValueOnce(new Error("sync write failed"))
    try {
      const rollback = await cleanupCategories({ categories: ["chat"] })
      expect(rollback.errors.join(" ")).toContain("sync write failed")
      expect(peekResidentCorpus()).toBe(before)
      expect((await search()).results.map((row) => row.messageId)).toContain(id)
      fail.mockRestore()
      const commit = await cleanupCategories({ categories: ["chat"] })
      expect(commit.errors).toEqual([])
      expect(peekResidentCorpus()).toBeNull()
      expect((await search()).results).toEqual([])
    } finally {
      fail.mockRestore()
      invalidateResidentCorpus()
    }
  })

  it("keeps attachments of a message whose tombstone rolls back", async () => {
    const db = getDb()
    await db.messages.put({ id: "retained", sessionId: "s", parts: [], createdAt: 1 } as never)
    await db.messageMedia.put({ hash: "image", byteSize: 10, createdAt: 1 } as never)
    await db.messageMediaRefs.put({ hash: "image", messageId: "retained", sessionId: "s" })
    const fail = jest
      .spyOn(db.syncTombstones, "bulkPut")
      .mockRejectedValueOnce(new Error("sync write failed"))
    try {
      const result = await cleanupCategories({ categories: ["chat"] })
      expect(result.errors.join(" ")).toContain("sync write failed")
      expect(await db.messages.get("retained")).toBeDefined()
      expect(await db.messageMediaRefs.get(["retained", "image"])).toBeDefined()
      expect(await db.messageMedia.get("image")).toBeDefined()
      expect(result.deletedItems).toBe(0)
    } finally {
      fail.mockRestore()
    }
  })

  it("keeps chat cleanup and its memory citations in the same page transaction", async () => {
    const db = getDb()
    const sessionId = "cleanup-citations"
    const messageId = "cited"
    await db.sessions.put({ id: sessionId, updatedAt: 1 } as never)
    await db.messages.put({ id: messageId, sessionId, parts: [], createdAt: 1 } as never)
    const { createMemoryEvidence } = await import("@/lib/db/memory-governance")
    const evidence = await createMemoryEvidence({
      sessionId,
      messageId,
      kind: "message",
      sourceId: messageId,
      contaminationState: "clean",
      reviewed: false,
    })
    const write = jest
      .spyOn(db.memoryEvidence, "bulkPut")
      .mockRejectedValueOnce(new Error("citation update refused"))
    try {
      const rollback = await cleanupCategories({ categories: ["chat"] })
      expect(rollback.errors.join(" ")).toContain("citation update refused")
      expect(await db.messages.get(messageId)).toMatchObject({ sessionId })
      expect(await db.syncTombstones.get(["messages", messageId])).toBeUndefined()
      expect(await db.memoryEvidence.get(evidence.id)).toEqual(evidence)
    } finally {
      write.mockRestore()
    }
    expect((await cleanupCategories({ categories: ["chat"] })).errors).toEqual([])
    expect(await db.messages.get(messageId)).toBeUndefined()
    expect((await db.memoryEvidence.get(evidence.id))?.validationState).toBe("revoked")
  })

  it("keeps Files owners and session-less jobs while tombstoning removed messages", async () => {
    const db = getDb()
    await db.sessions.put({
      id: "conversation",
      updatedAt: 1,
      lastMessagePreview: "old",
      lastMessageAt: 1,
    } as never)
    await db.chatSearchText.put({
      messageId: "message",
      sessionId: "conversation",
      text: "old",
      createdAt: 1,
    } as never)
    await db.messageMedia.bulkPut(
      ["pin", "chat", "shared", "twin", "asset"].map((hash) => ({ hash, createdAt: 1 })) as never
    )
    await db.messages.put({ id: "message", sessionId: "conversation", parts: [] } as never)
    await db.messageMediaRefs.bulkPut([
      { messageId: "library:pin", sessionId: "library:files", hash: "pin" },
      { messageId: "message", sessionId: "conversation", hash: "chat" },
      { messageId: "message", sessionId: "conversation", hash: "shared" },
      { messageId: "library:pin", sessionId: "library:files", hash: "shared" },
      { messageId: "twin-source:source", sessionId: "twin:sources", hash: "twin" },
      {
        messageId: "session-asset:file",
        sessionId: "conversation",
        hash: "asset",
        sessionAsset: {} as never,
      },
    ])
    await db.mediaGenerationJobs.bulkPut([
      { id: "independent" },
      { id: "session-job", sessionId: "conversation", settledAt: 1 },
      { id: "running-job", sessionId: "conversation" },
    ] as never)
    const preview = await previewCleanup({ categories: ["chat"] })
    const result = await cleanupCategories({ categories: ["chat"] })
    expect(result.errors).toEqual([])
    expect(result.deletedItems).toBe(preview.deletedItems)
    expect(await db.messageMediaRefs.get(["library:pin", "pin"])).toBeDefined()
    expect(await db.messageMedia.toCollection().primaryKeys()).toEqual([
      "asset",
      "pin",
      "shared",
      "twin",
    ])
    expect(await db.chatSearchText.get("message")).toBeUndefined()
    expect((await db.sessions.get("conversation"))?.lastMessagePreview).toBeUndefined()
    expect((await db.sessions.get("conversation"))?.lastMessageAt).toBeUndefined()
    expect(await db.messageMediaRefs.get(["message", "chat"])).toBeUndefined()
    expect(await db.mediaGenerationJobs.get("independent")).toBeDefined()
    expect(await db.mediaGenerationJobs.get("session-job")).toBeUndefined()
    expect(await db.mediaGenerationJobs.get("running-job")).toBeDefined()
    expect(await db.syncTombstones.get(["messages", "message"])).toBeDefined()
  })

  it("leaves the prompt and model of a generated video kept in Files (C11)", async () => {
    const db = getDb()
    await db.sessions.put({ id: "conversation", updatedAt: 1 } as never)
    await db.libraryItems.put({
      key: "session-upload:video-hash",
      kind: "session-upload",
      sourceId: "video-hash",
      originSessionId: "conversation",
      favoritedAt: 1,
      snapshot: { title: "boat.mp4" },
      createdAt: 1,
      updatedAt: 1,
    } as never)
    await db.messageMediaRefs.put({
      messageId: "session-asset:conversation:video",
      sessionId: "conversation",
      hash: "original:video-hash",
      sessionAsset: { sessionId: "conversation", assetId: "video", contentHash: "video-hash" },
    } as never)
    await db.mediaGenerationJobs.put({
      id: "video-job",
      kind: "video",
      sessionId: "conversation",
      status: "succeeded",
      settledAt: 1,
      request: { prompt: "a boat at dawn" },
      provider: { providerId: "google", modelId: "veo-3" },
      result: {
        content: { kind: "session-asset", sessionId: "conversation", assetId: "video" },
        mediaType: "video/mp4",
      },
    } as never)

    expect((await cleanupCategories({ categories: ["chat"] })).errors).toEqual([])

    expect(await db.mediaGenerationJobs.get("video-job")).toBeUndefined()
    expect((await db.libraryItems.get("session-upload:video-hash"))?.snapshot).toMatchObject({
      title: "boat.mp4",
      generated: { prompt: "a boat at dawn", providerId: "google", modelId: "veo-3" },
    })
  })

  it("stops before the next category when the active database changes", async () => {
    const account = "cleanup-account",
      target = "cleanup-target"
    activateAccountDatabase(account, target)
    await getDb().backupHistory.put({ id: "other-target", completedAt: 1 } as never)
    clearAccountDatabaseSelection()
    const first = getDb()
    await first.backupHistory.put({ id: "first-target", completedAt: 1 } as never)
    const table = first.tables.find((entry) => entry.name === "backupHistory")!
    const original = table.bulkDelete.bind(table)
    const spy = jest.spyOn(table, "bulkDelete").mockImplementationOnce((keys) =>
      original(keys).then(() => {
        activateAccountDatabase(account, target)
      })
    )
    try {
      const result = await cleanupCategories({ categories: ["backupHistory", "chat"] })
      expect(result.errors.join(" ")).toMatch(/target changed/)
      expect(await getDb().backupHistory.get("other-target")).toBeDefined()
    } finally {
      spy.mockRestore()
      activateAccountDatabase(account, target)
      await getDb().delete()
      clearAccountDatabaseSelection()
    }
  })

  it("Deep cleanup keeps ordinary messages older than seven days", async () => {
    const db = getDb()
    await db.messages.put({
      id: "old-message",
      sessionId: "session",
      createdAt: 1,
      parts: [],
    } as never)
    expect((await deepCleanup()).errors).toEqual([])
    expect(await db.messages.get("old-message")).toBeDefined()
  })
})

describe("suggestCleanup", () => {
  const entry = (category: string, megabytes: number, sources: string[]) =>
    ({
      category,
      displayName: "",
      itemCount: 1,
      totalSize: megabytes * 1024 * 1024,
      sources,
    }) as never
  it("names only large categories the user can clean up here, largest first", () => {
    expect(
      suggestCleanup([
        entry("backupHistory", 6, ["backupHistory"]),
        entry("artifact", 90, ["artifacts"]),
        entry("settings", 80, ["settings"]),
        // Host rows on this target: conversations cannot be cleaned from here.
        entry("session", 70, ["sessions"]),
        entry("ttsKey", 1, ["tts_provider_keys"]),
        entry("canvas", 9, ["canvasDocuments"]),
      ]).map((suggestion) => suggestion.category)
    ).toEqual(["canvas", "backupHistory"])
  })
})

describe("cleanup follows each table's own deletion", () => {
  useLocalTarget("storage-domain-deletion", "web-standalone")
  const server = (id: string, enabled = true) =>
    ({
      id,
      name: id,
      transport: "stdio",
      config: { command: "npx" },
      enabled,
      appsEnabled: { codex: true },
      createdAt: 1,
      updatedAt: 1,
    }) as never

  it("keeps built-in skills with their files and removes the rest with theirs", async () => {
    const db = getDb()
    await db.skills.bulkPut([
      { id: "built-in", name: "built-in", isBuiltIn: true },
      { id: "mine", name: "mine", isBuiltIn: false },
    ] as never)
    await db.skillResources.bulkPut([
      { id: "r-built-in", skillId: "built-in", name: "a.md" },
      { id: "r-mine", skillId: "mine", name: "b.md" },
    ] as never)
    const preview = await previewCleanup({ categories: ["skill"] })
    expect(await db.skills.get("mine")).toBeDefined()
    const result = await cleanupCategories({ categories: ["skill"] })
    expect(result.errors).toEqual([])
    // The skill and its file count together, in the preview and in the result.
    expect(preview.deletedItems).toBe(result.deletedItems)
    expect(result.deletedItems).toBe(2)
    expect(await db.skills.get("built-in")).toBeDefined()
    expect(await db.skillResources.get("r-built-in")).toBeDefined()
    expect(await db.skillResources.get("r-mine")).toBeUndefined()
    expect(await db.syncTombstones.get(["skills", "mine"])).toBeDefined()
  })

  it("never offers a child table while its parent stays", () => {
    for (const child of ["skillResources", "mcpServerSummaries", "mcpSyncJobs"])
      for (const policies of [undefined, new Set(["quick", "deep"] as const)])
        for (const category of ["skill", "mcp", "other"] as const)
          expect(
            __TESTING__.cleanupTableNames(category, [child], policies as never, "local")
          ).toEqual([])
  })

  it("removes an MCP server's summary and queues its removal from other apps", async () => {
    const db = getDb()
    await db.mcpServers.put(server("mine"))
    await db.mcpServerSummaries.put({ id: "mine", name: "mine" } as never)
    await db.mcpCapabilityCache.put({ id: "c", serverId: "mine", fetchedAt: 1 } as never)
    await quickCleanup()
    expect(await db.mcpServerSummaries.get("mine")).toBeDefined()
    const result = await cleanupCategories({ categories: ["mcp"] })
    expect(result.errors).toEqual([])
    expect(await db.mcpServers.count()).toBe(0)
    expect(await db.mcpServerSummaries.count()).toBe(0)
    expect(await db.syncTombstones.get(["mcpServers", "mine"])).toBeDefined()
    expect(await db.mcpSyncJobs.toArray()).toEqual([
      expect.objectContaining({ id: "codex", status: "pending", tombstones: ["mine"] }),
    ])
  })
})

describe("a confirmed preview", () => {
  useLocalTarget("storage-confirmed-preview", "web-standalone")
  it("deletes only the rows it counted", async () => {
    await seedHistory(2)
    const { plan } = await previewCleanup({ categories: ["backupHistory"] })
    expect(plan?.members.size).toBe(2)
    await seedHistory(1, Date.now() + 60_000)
    const result = await cleanupCategories({ plan })
    expect(result).toMatchObject({ deletedItems: 2, errors: [] })
    expect(await getDb().backupHistory.count()).toBe(1)
  })

  it("keeps a message that arrived after the preview and its conversation", async () => {
    const db = getDb()
    await db.sessions.put({ id: "s", createdAt: 1, updatedAt: 1 } as never)
    await db.messages.put({ id: "old", sessionId: "s", createdAt: 1, parts: [] } as never)
    const { plan } = await previewCleanup({ categories: ["chat"] })
    await db.messages.put({ id: "new", sessionId: "s", createdAt: 2, parts: [] } as never)
    expect((await cleanupCategories({ plan })).errors).toEqual([])
    expect(await db.messages.toCollection().primaryKeys()).toEqual(["new"])
  })

  it("keeps its age limit when it runs", async () => {
    const now = Date.now()
    await seedHistory(1, now)
    await seedHistory(1, now - 10 * 86_400_000)
    const { plan } = await previewCleanup({
      categories: ["backupHistory"],
      olderThan: now - 5 * 86_400_000,
    })
    expect((await cleanupCategories({ plan })).deletedItems).toBe(1)
    expect(await getDb().backupHistory.count()).toBe(1)
  })

  it("has no plan when a table could not be read", async () => {
    const table = getDb().tables.find((entry) => entry.name === "backupHistory")!
    const fail = jest.spyOn(table, "limit").mockImplementation(() => {
      throw new Error("read failed")
    })
    try {
      const result = await previewCleanup({ categories: ["backupHistory"] })
      expect(result.errors).toEqual([expect.stringContaining("read failed")])
      expect(result.plan).toBeUndefined()
    } finally {
      fail.mockRestore()
    }
  })
})

/** The desktop's base database, which can hold Host mirrors next to its own rows. */
function useDesktopTarget(accountId: string) {
  beforeEach(async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    activateAccountDatabase(accountId)
    setActiveRuntimeTargetContext(accountId, "local-host")
    activateAccountContentCipher(
      await AccountContentCipher.createForTesting(accountId, getDb().name)
    )
  })
  afterEach(async () => {
    await getDb().delete()
    clearAccountDatabaseSelection()
    clearActiveRuntimeTargetContext()
  })
}

describe.each(["web", "desktop"] as const)(
  "a conversation that changed after the preview (%s)",
  (platform) => {
    if (platform === "web") useLocalTarget("storage-changed-preview", "web-standalone")
    else useDesktopTarget("storage-changed-desktop")
    const attached = (id: string, parentSessionId: string) => ({
      id,
      parentSessionId,
      attachedChild: { parentSessionId, lifecycleOwnerSessionId: parentSessionId },
      createdAt: 1,
      updatedAt: 1,
    })
    const message = (id: string, sessionId: string) =>
      ({ id, sessionId, createdAt: 1, parts: [{ type: "text", text: id }] }) as never

    /** `quiet` and `busy`, each with an attached child, a side chat and a message in all of them. */
    beforeEach(async () => {
      const db = getDb()
      for (const id of ["busy", "quiet"]) {
        const family = [id, `${id}-child`, `${id}-side`]
        await db.sessions.bulkPut([
          { id, title: `${id} chat`, createdAt: 1, updatedAt: 1 },
          attached(`${id}-child`, id),
          { id: `${id}-side`, surfaceBindingKey: `session:${id}`, createdAt: 1, updatedAt: 1 },
        ] as never)
        await db.messages.bulkPut(family.map((member) => message(`${member}-message`, member)))
        await db.sessionPeerMessages.put({ id: `${id}-peer`, senderSessionId: id } as never)
        await db.chatDrafts.put({ sessionId: id, text: "draft", updatedAt: 1 })
      }
    })
    const keys = async (table: "sessions" | "messages" | "sessionPeerMessages" | "chatDrafts") =>
      ((await getDb().table(table).toCollection().primaryKeys()) as string[]).sort()

    async function expectOnlyBusyKept(result: Awaited<ReturnType<typeof cleanupCategories>>) {
      expect(result.errors).toEqual([])
      expect(await keys("sessions")).toEqual(
        expect.arrayContaining(["busy", "busy-child", "busy-side"])
      )
      expect((await keys("sessions")).filter((id) => id.startsWith("quiet"))).toEqual([])
      expect(await keys("messages")).toEqual(
        expect.arrayContaining(["busy-child-message", "busy-message", "busy-side-message"])
      )
      expect((await keys("messages")).filter((id) => id.startsWith("quiet"))).toEqual([])
      expect(await keys("sessionPeerMessages")).toContain("busy-peer")
      expect(await keys("sessionPeerMessages")).not.toContain("quiet-peer")
      expect(await keys("chatDrafts")).toEqual(["busy"])
      // Three conversations with a message each, one peer message and one draft.
      expect(result.deletedItems).toBe(8)
      expect(result.skippedSessions).toEqual([{ id: "busy", title: "busy chat" }])
    }

    const changes: Array<[string, () => Promise<unknown>]> = [
      ["a new message", () => getDb().messages.put(message("new", "busy"))],
      [
        "a new message in an attached conversation",
        () => getDb().messages.put(message("new", "busy-child")),
      ],
      ["a new message in a side chat", () => getDb().messages.put(message("new", "busy-side"))],
      [
        "a new attachment",
        () =>
          getDb().messageMediaRefs.put({
            hash: "h",
            messageId: "busy-message",
            sessionId: "busy",
          } as never),
      ],
      [
        "a new attached conversation",
        () => getDb().sessions.put(attached("busy-new", "busy") as never),
      ],
      [
        "a reply that was still being written",
        () => getDb().sessions.update("busy", { transcriptRevision: 1 }),
      ],
      ["a rename", () => getDb().sessions.update("busy", { updatedAt: 2 })],
      ["an edited draft", () => getDb().chatDrafts.update("busy", { text: "more", updatedAt: 2 })],
      ["a new goal", () => getDb().chatGoals.put({ id: "g", sessionId: "busy" } as never)],
      [
        "a message from another conversation",
        async () => {
          await getDb().sessions.put({ id: "other", createdAt: 1 } as never)
          await getDb().sessionPeerMessages.put({
            id: "new-peer",
            senderSessionId: "other",
            receiverSessionId: "busy",
          } as never)
        },
      ],
    ]
    it.each(changes)(
      "keeps it whole after %s, deletes the rest and names it",
      async (_what, change) => {
        const { plan } = await previewCleanup({ categories: ["session"] })
        await change()
        await expectOnlyBusyKept(await cleanupCategories({ plan }))
        // The next preview shows the change, so it can go now.
        const next = await previewCleanup({ categories: ["session"] })
        const result = await cleanupCategories({ plan: next.plan })
        expect(result.skippedSessions).toBeUndefined()
        expect(result.deletedItems).toBe(next.deletedItems)
        expect(await keys("sessions")).toEqual([])
      }
    )

    it("keeps its messages when the messages were selected as well", async () => {
      const { plan } = await previewCleanup({ categories: ["session", "chat"] })
      await getDb().messages.put(message("new", "busy"))
      await expectOnlyBusyKept(await cleanupCategories({ plan }))
      expect(await keys("messages")).toContain("new")
    })

    it("notices a change that lands right before the delete transaction", async () => {
      const db = getDb()
      const { plan } = await previewCleanup({ categories: ["session"] })
      const transaction = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>
      let late = false
      const open = jest.spyOn(db, "transaction").mockImplementation((async (...args: unknown[]) => {
        const tables = args[1] as Array<{ name: string }>
        if (
          !late &&
          Array.isArray(tables) &&
          tables.some(({ name }) => name === "chatTurnSummaries")
        ) {
          late = true
          await db.messages.put(message("new", "busy-child"))
        }
        return transaction(...args)
      }) as never)
      try {
        await expectOnlyBusyKept(await cleanupCategories({ plan }))
        expect(late).toBe(true)
      } finally {
        open.mockRestore()
      }
    })

    if (platform === "desktop")
      it("does not take a message shared with a mirrored conversation for a change", async () => {
        const db = getDb()
        await db.sessions.put({ id: "mirror", programmaticCreator: "host-state" } as never)
        await db.sessionPeerMessages.put({
          id: "shared",
          senderSessionId: "mirror",
          receiverSessionId: "busy",
        } as never)
        const { plan } = await previewCleanup({ categories: ["session"] })
        const result = await cleanupCategories({ plan })
        expect(result.errors).toEqual([])
        expect(result.skippedSessions).toBeUndefined()
        expect(await keys("sessions")).toEqual(["mirror"])
      })

    it("does not take a message that was deleted meanwhile for a change", async () => {
      const { plan } = await previewCleanup({ categories: ["session"] })
      await getDb().messages.delete("busy-message")
      const result = await cleanupCategories({ plan })
      expect(result.skippedSessions).toBeUndefined()
      expect(await keys("sessions")).toEqual([])
    })
  }
)
