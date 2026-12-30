import { FILES_TRASH_RETENTION_MS, type LibraryItemRow } from "@/lib/db/files-library-types"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { LIBRARY_REF_SESSION_ID, type MessageMediaRefRow } from "@/lib/db/message-media-refs"

const mockRegisterTaskExecutor = jest.fn()
const mockGetAllTasks = jest.fn()
const mockCreateTask = jest.fn()

jest.mock("@/lib/scheduler/task-scheduler", () => ({
  registerTaskExecutor: (...args: unknown[]) => mockRegisterTaskExecutor(...args),
  getTaskScheduler: () => ({ getAllTasks: mockGetAllTasks, createTask: mockCreateTask }),
}))

import {
  FILES_TRASH_PURGE_INTERVAL_MS,
  FILES_TRASH_PURGE_TASK_TAG,
  FILES_TRASH_PURGE_TASK_TYPE,
  installFilesTrashPurgeSchedule,
  registerFilesTrashPurgeExecutor,
  runFilesTrashPurge,
} from "./trash-purge-schedule"

const row = { key: "image:h1", kind: "image", sourceId: "h1" } as LibraryItemRow

beforeEach(() => {
  mockRegisterTaskExecutor.mockReset()
  mockGetAllTasks.mockReset()
  mockCreateTask.mockReset()
})

describe("runFilesTrashPurge", () => {
  it("T004 reports cancellation while an expired page resolves to no rows", async () => {
    const controller = new AbortController()
    await expect(
      runFilesTrashPurge({
        signal: controller.signal,
        hostOwnsData: () => false,
        listExpired: async function* () {
          controller.abort(new Error("cancelled during query"))
          yield* []
        },
      })
    ).rejects.toThrow("cancelled during query")
  })

  it("T005 stops before resolving a second batch when the host takes over", async () => {
    let paired = false
    const resolveTargets = jest.fn(async () => [
      { ...row, originAlive: false, ownedByFiles: false },
    ])
    const result = await runFilesTrashPurge({
      hostOwnsData: () => paired,
      listExpired: async function* () {
        yield [row]
        yield [{ ...row, key: "image:h2", sourceId: "h2" }]
      },
      resolveTargets,
      purge: async () => {
        paired = true
        return { deleted: 1, retired: 0 }
      },
    })
    expect(resolveTargets).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ expired: 1, deleted: 1, retired: 0, skipped: "host-owned" })
  })

  it("does not purge from a replica after the authority changes during selection", async () => {
    const purge = jest.fn(async () => ({ deleted: 1, retired: 0 }))
    let paired = false
    const outcome = await runFilesTrashPurge({
      hostOwnsData: () => paired,
      listExpired: async () => [row],
      resolveTargets: async () => {
        paired = true
        return [{ ...row, originAlive: false, ownedByFiles: false }]
      },
      purge,
    })
    expect(purge).not.toHaveBeenCalled()
    expect(outcome).toMatchObject({ skipped: "host-owned", deleted: 0, retired: 0 })
  })

  it("purges rows trashed before the retention cutoff", async () => {
    const listExpired = jest.fn(async () => [row])
    const resolveTargets = jest.fn(async () => [
      {
        key: row.key,
        kind: row.kind,
        sourceId: row.sourceId,
        ownedByFiles: false,
        originAlive: false,
      },
    ])
    const purge = jest.fn(async () => ({ deleted: 1, retired: 0 }))
    const outcome = await runFilesTrashPurge({
      now: () => FILES_TRASH_RETENTION_MS + 100,
      hostOwnsData: () => false,
      listExpired,
      resolveTargets,
      purge,
    })
    expect(listExpired).toHaveBeenCalledWith(100)
    expect(resolveTargets).toHaveBeenCalledWith([row])
    expect(outcome).toEqual({ expired: 1, deleted: 1, retired: 0 })
  })

  it("skips on a paired client whose Host owns the library", async () => {
    const listExpired = jest.fn()
    expect(await runFilesTrashPurge({ hostOwnsData: () => true, listExpired })).toEqual({
      expired: 0,
      deleted: 0,
      retired: 0,
      skipped: "host-owned",
    })
    expect(listExpired).not.toHaveBeenCalled()
  })

  it("does not resolve anything when nothing expired", async () => {
    const resolveTargets = jest.fn()
    expect(
      await runFilesTrashPurge({
        hostOwnsData: () => false,
        listExpired: async () => [],
        resolveTargets,
      })
    ).toEqual({ expired: 0, deleted: 0, retired: 0 })
    expect(resolveTargets).not.toHaveBeenCalled()
  })
})

describe("T004 registered purge executor", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it.each(["before start", "during resolution"])("honors an abort %s", async (when) => {
    const db = getDb()
    await db.libraryItems.put({ ...row, createdAt: 1, updatedAt: 1, trashedAt: 1, mediaHash: "h1" })
    await db.messageMediaRefs.put({
      messageId: "library:image:h1",
      sessionId: LIBRARY_REF_SESSION_ID,
      hash: "h1",
    })
    registerFilesTrashPurgeExecutor()
    const executor = mockRegisterTaskExecutor.mock.calls[0][1]
    const controller = new AbortController()
    const stop = () => controller.abort(new Error("execution stopped"))
    const onRead = jest.fn((ref: MessageMediaRefRow) => {
      stop()
      return ref
    })
    if (when === "before start") stop()
    db.messageMediaRefs.hook("reading", onRead)
    try {
      await expect(executor({}, {}, controller.signal)).resolves.toEqual({
        success: false,
        error: "execution stopped",
      })
      expect(onRead).toHaveBeenCalledTimes(when === "before start" ? 0 : 1)
      expect(await db.libraryItems.count()).toBe(1)
      expect(await db.messageMediaRefs.count()).toBe(1)
    } finally {
      db.messageMediaRefs.hook("reading").unsubscribe(onRead)
    }
  })
})

describe("schedule install", () => {
  it("registers the executor under its task type", () => {
    registerFilesTrashPurgeExecutor()
    expect(mockRegisterTaskExecutor).toHaveBeenCalledWith(
      FILES_TRASH_PURGE_TASK_TYPE,
      expect.any(Function)
    )
  })

  it("creates exactly one interval task, tagged as system maintenance", async () => {
    mockGetAllTasks.mockResolvedValueOnce([])
    await installFilesTrashPurgeSchedule()
    expect(mockCreateTask).toHaveBeenCalledWith(
      expect.objectContaining({
        type: FILES_TRASH_PURGE_TASK_TYPE,
        trigger: { type: "interval", intervalMs: FILES_TRASH_PURGE_INTERVAL_MS },
        tags: [FILES_TRASH_PURGE_TASK_TAG],
        notification: expect.objectContaining({
          channels: ["none"],
          onError: false,
          dueReminder: false,
        }),
      })
    )
    mockGetAllTasks.mockResolvedValueOnce([
      {
        type: FILES_TRASH_PURGE_TASK_TYPE,
        notification: { channels: ["none"], dueReminder: false },
      },
    ])
    await installFilesTrashPurgeSchedule()
    expect(mockCreateTask).toHaveBeenCalledTimes(1)
  })
})
