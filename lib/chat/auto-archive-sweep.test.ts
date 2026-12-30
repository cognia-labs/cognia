/** @jest-environment jsdom */
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import {
  archiveSession,
  unarchiveSession,
  bulkSetSessionsPinned,
  listSessions,
} from "@/lib/db/sessions"
import { announceFileSpaceSessionsChanged } from "@/lib/filespace/lifecycle"
import { archiveSessionScratchWorkspace } from "@/lib/task-workspace/managed-workspace"
import { enqueueHostStateIntentIfAvailable } from "@/lib/db/mobile-outbound-queue"
import type { ChatSession } from "@cognia/agent-config-types"
import { runConversationAutoArchive } from "./auto-archive-schedule"

jest.mock("@/lib/task-workspace/managed-workspace", () => ({
  archiveSessionScratchWorkspace: jest.fn(),
}))
jest.mock("@/lib/filespace/lifecycle", () => ({ announceFileSpaceSessionsChanged: jest.fn() }))
jest.mock("@/lib/db/mobile-outbound-queue", () => ({
  enqueueHostStateIntentIfAvailable: jest.fn(async () => false),
  hostOwnsSessionState: () => false,
}))
jest.mock("@/lib/chat/session-deletion", () => ({ deleteSessionsWithTeardown: jest.fn() }))
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  registerTaskExecutor: jest.fn(),
  getTaskScheduler: jest.fn(),
}))
jest.mock("@/stores/chat/chat-store", () => ({
  useChatStore: {
    getState: () => ({
      openSessionIds: [],
      sessions: {},
      activeSessionId: null,
      paneIdsBySession: { open: ["pane"] },
      backgroundHolds: { held: ["attachment"] },
    }),
  },
}))

const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  jest.clearAllMocks()
})
afterAll(fixture.dispose)
const now = Date.now(),
  old = now - 40 * 86400000
const row = (id: string, patch: Partial<ChatSession> = {}) =>
  ({ id, title: id, createdAt: old, updatedAt: old, lastMessageAt: old, ...patch }) as ChatSession
const idle = { activeSessionId: null, openIds: new Set<string>(), runningIds: new Set<string>() }
const policy = {
  getSettings: async () => ({ conversationArchive: { autoArchiveAfterDays: 30 as const } }),
  hostOwnsSessions: () => false,
  now: () => now,
  liveState: async () => idle,
}

it("rereads real kernel state inside the same archive transaction", async () => {
  const db = getDb()
  await db.sessions.bulkPut(["idle", "running", "open", "held"].map((id) => row(id)))
  const result = await runConversationAutoArchive({
    getSettings: policy.getSettings,
    hostOwnsSessions: policy.hostOwnsSessions,
    now: policy.now,
    listSessions: async () => {
      const snapshot = await listSessions()
      await db.executionRuns.put({ id: "run", sessionId: "running", status: "running" } as never)
      return snapshot
    },
  })
  expect(result).toMatchObject({ archived: 1, scanned: 4 })
  expect(
    (await db.sessions.toArray())
      .filter((session) => session.archivedAt)
      .map((session) => session.id)
  ).toEqual(["idle"])
})

it.each(["pin", "recent", "version", "restore", "open", "activity"])(
  "claims only unchanged idle rows after a competing %s",
  async (event) => {
    const db = getDb()
    await db.sessions.bulkPut([row("candidate"), row("unchanged")])
    let scanned = false
    const result = await runConversationAutoArchive({
      ...policy,
      liveState: async () =>
        scanned
          ? {
              ...idle,
              openIds: new Set(event === "open" ? ["candidate"] : []),
              runningIds: new Set(event === "activity" ? ["candidate"] : []),
            }
          : idle,
      listSessions: async () => {
        const snapshot = await listSessions()
        if (event === "pin") await bulkSetSessionsPinned(["candidate"], true)
        if (event === "recent") await db.sessions.update("candidate", { lastMessageAt: now })
        if (event === "version") await db.sessions.update("candidate", { updatedAt: old + 1 })
        if (event === "restore") {
          await archiveSession("candidate")
          await unarchiveSession("candidate")
        }
        scanned = true
        return snapshot
      },
    })
    expect(result).toMatchObject({ archived: 1, scanned: 2 })
    expect((await db.sessions.get("candidate"))?.archivedAt).toBeUndefined()
    expect((await db.sessions.get("unchanged"))?.archivedAt).toEqual(expect.any(Number))
    expect(archiveSessionScratchWorkspace).not.toHaveBeenCalled()
    expect(enqueueHostStateIntentIfAvailable).not.toHaveBeenCalled()
    expect(announceFileSpaceSessionsChanged).toHaveBeenCalledWith(["unchanged"])
  }
)

it("ignores a parent when a grandchild starts after the scan, retaining explicit manual closure", async () => {
  const db = getDb()
  const child = (id: string, parentSessionId: string, status: "completed" | "running") =>
    row(id, {
      parentSessionId,
      attachedChild: {
        parentSessionId,
        lifecycleOwnerSessionId: parentSessionId,
        status,
        context: { mode: "none" },
        workspace: "shared",
        createdAt: old,
      },
    })
  await db.sessions.bulkPut([row("parent"), child("child", "parent", "completed")])
  const result = await runConversationAutoArchive({
    ...policy,
    listSessions: async () => {
      const snapshot = await listSessions()
      await db.sessions.put(child("leaf", "child", "running"))
      return snapshot
    },
  })
  expect(result.archived).toBe(0)
  expect((await db.sessions.get("leaf"))?.attachedChild?.status).toBe("running")
  expect(archiveSessionScratchWorkspace).not.toHaveBeenCalled()
  await archiveSession("parent")
  expect((await db.sessions.get("leaf"))?.attachedChild?.status).toBe("closed")
})
