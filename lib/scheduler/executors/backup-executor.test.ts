/** @jest-environment jsdom */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import type { DispatchResult } from "@/lib/data/destinations"
import { appendBackupHistory, listBackupHistory } from "@/lib/db/backup-history"
import { getDb } from "@/lib/db/schema"
import { schedulerDb } from "../scheduler-db"
import { getSettings, saveSettings } from "@/lib/db/settings"
import { executeBackupTask, __TESTING__ } from "./backup-executor"

// The host gate (`lib/scheduler/host-support`) reads `detectPlatform()`.
// State lives inside the factory: `detectPlatform()` runs during module
// import (transport selection), before a top-level `let` would be initialised.
jest.mock("@/lib/platform/detect", () => {
  const hostState = { tauri: true }
  return {
    ...jest.requireActual("@/lib/platform/detect"),
    __hostState: hostState,
    detectPlatform: () => (hostState.tauri ? "tauri" : "web"),
    isTauri: () => hostState.tauri,
  }
})
import * as platformDetect from "@/lib/platform/detect"
const hostState = (platformDetect as unknown as { __hostState: { tauri: boolean } }).__hostState

const writeTextFileMock = jest.fn(async (_path: string, _body: string) => {})
const mkdirMock = jest.fn(async (_path: string, _opts?: unknown) => {})
const attachPortableRetrievalKeysMock = jest.fn(async (pkg: unknown, _passphrase?: string) => pkg)
jest.mock("@/lib/files/file-bridge", () => ({
  writeBackupStreamFile: async (path: string, source: AsyncIterable<Uint8Array>) => {
    const chunks: string[] = []
    for await (const chunk of source) chunks.push(new TextDecoder().decode(chunk))
    const text = chunks.join("")
    await writeTextFileMock(path, text)
    return new TextEncoder().encode(text).byteLength
  },
}))

jest.mock(
  "@tauri-apps/plugin-fs",
  () => ({
    writeTextFile: (...args: unknown[]) => writeTextFileMock(...(args as [string, string])),
    mkdir: (...args: unknown[]) => mkdirMock(...(args as [string, unknown])),
  }),
  { virtual: true }
)

jest.mock(
  "@tauri-apps/api/path",
  () => ({
    appDataDir: jest.fn(async () => "/tmp/app-data"),
    join: jest.fn(async (...parts: string[]) => parts.join("/")),
  }),
  { virtual: true }
)

let syncPassphrase: string | null = null
jest.mock("@/lib/webdav/passphrase-cache", () => ({
  getSyncPassphrase: () => syncPassphrase,
}))

const dispatchMock = jest.fn(async (..._args: unknown[]): Promise<DispatchResult> => ({
  ok: true,
  target: "/cognia-backups/cognia-backup-x.enc.cbk",
}))
const mockWebdavUpload = jest.fn()
jest.mock("@/lib/data/destinations/webdav", () => ({
  ...jest.requireActual("@/lib/data/destinations/webdav"),
  uploadSnapshotToWebDav: (...args: unknown[]) => mockWebdavUpload(...args),
}))
jest.mock("@/lib/data/destinations", () => ({
  ...jest.requireActual("@/lib/data/destinations"),
  dispatchBackupDestination: (...args: unknown[]) => dispatchMock(...args),
  // Protocol dispatch is injected in this suite; destination-account readiness
  // belongs to registry/integration tests, while the real Host key gate stays active.
  readBackupDestinationReadiness: async () =>
    syncPassphrase
      ? { state: "ready" }
      : { state: "needs-setup", reasonKey: "syncPassphraseLocked" },
}))
jest.mock("@/lib/data/retrieval-key-backup", () => ({
  ...jest.requireActual("@/lib/data/retrieval-key-backup"),
  attachPortableRetrievalKeys: (pkg: unknown, passphrase: string) =>
    attachPortableRetrievalKeysMock(pkg, passphrase),
}))

function makeTask(payload: ScheduledTask["payload"]): ScheduledTask {
  return {
    id: "task-1",
    name: "Backup",
    type: "backup",
    trigger: { type: "cron", cronExpression: "0 0 * * *" },
    payload,
    config: {
      timeout: 300_000,
      maxRetries: 0,
      retryDelay: 1000,
      runMissedOnStartup: false,
      maxMissedRuns: 1,
      allowConcurrent: false,
    },
    notification: { onStart: false, onComplete: false, onError: false, channels: ["toast"] },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function makeExecution(): TaskExecution {
  return {
    id: "exec-1",
    taskId: "task-1",
    taskName: "Backup",
    taskType: "backup",
    status: "running",
    retryAttempt: 0,
    startedAt: new Date(),
    logs: [],
  }
}

const destination = {
  enabled: true,
  baseUrl: "https://old.invalid",
  remoteDir: "/backups",
  username: "a",
}
function dispatchActualOnce() {
  const actual =
    jest.requireActual<typeof import("@/lib/data/destinations")>("@/lib/data/destinations")
  dispatchMock.mockImplementationOnce((...args) =>
    actual.dispatchBackupDestination(
      ...(args as Parameters<typeof actual.dispatchBackupDestination>)
    )
  )
  return actual
}

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  await dbFixture.restore()
  hostState.tauri = true
  syncPassphrase = null
  writeTextFileMock.mockClear()
  mkdirMock.mockClear()
  dispatchMock.mockClear()
  dispatchMock.mockResolvedValue({
    ok: true,
    target: "/cognia-backups/cognia-backup-x.enc.cbk",
  })
  attachPortableRetrievalKeysMock.mockClear()
})

describe("executeBackupTask", () => {
  it("keeps distinct local snapshots when ids contain separators, repeat or exceed a file name", async () => {
    const signal = new AbortController().signal
    const files = new Set<string>()
    for (const [taskId, requestId, runRevision] of [
      ["job-manual-2", "X", "a"],
      ["job", "2-manual-X", "b"],
      ["job", "2-manual-X", "c"],
      ["测".repeat(26), "X", "d"],
    ]) {
      const task = { ...makeTask({ backupType: "settings", destination: "local" }), id: taskId }
      const run = { ...makeExecution(), id: `manual-${requestId}`, taskId, runRevision }
      const result = await executeBackupTask(task, run, signal)
      expect(result.success).toBe(true)
      const { filename } = result.output?.local as { filename: string }
      const temporaryName = `${filename}.${"0".repeat(36)}.tmp`
      expect(new TextEncoder().encode(temporaryName).length).toBeLessThanOrEqual(255)
      files.add(filename)
    }
    expect(files.size).toBe(4)
    expect(await listBackupHistory()).toHaveLength(4)
  })

  it("recovers only the original physical backup receipt across retries and a restored task", async () => {
    const task = makeTask({ destination: "webdav" })
    const signal = new AbortController().signal
    syncPassphrase = "sync-pass"
    const original = { ...makeExecution(), runRevision: "old" }
    expect((await executeBackupTask(task, original, signal)).success).toBe(true)
    const replacement = { ...original, runRevision: "new", status: "failed" as const }
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(replacement)
    const retry = {
      ...makeExecution(),
      id: "retry",
      runRevision: "another-attempt",
      originExecutionId: replacement.id,
      originRunRevision: replacement.runRevision,
      retryAttempt: 1,
    }
    await schedulerDb.createExecution(retry)
    expect((await executeBackupTask(task, retry, signal)).success).toBe(true)
    expect(dispatchMock).toHaveBeenCalledTimes(2)
    expect(await listBackupHistory()).toHaveLength(2)
    await getDb().scheduledTaskRuns.clear()
    await getDb().scheduledTasks.update(task.id, { recentRunReceipts: undefined })
    const restored = { ...retry, id: "restored", runRevision: "last", retryAttempt: 2 }
    expect((await executeBackupTask(task, restored, signal)).success).toBe(true)
    expect(dispatchMock).toHaveBeenCalledTimes(2)
  })

  it("recovers a legacy receipt for an unversioned retry chain", async () => {
    const task = makeTask({ destination: "webdav" })
    syncPassphrase = "sync-pass"
    await appendBackupHistory({
      id: "bh_cron:task-1:exec-1:webdav",
      completedAt: Date.now(),
      type: "scheduled",
      success: true,
      encryption: "passphrase",
      producer: "cron",
      destination: "webdav",
    })
    const retry = {
      ...makeExecution(),
      id: "retry",
      runRevision: "new-attempt",
      originExecutionId: "exec-1",
      retryAttempt: 1,
    }
    const result = await executeBackupTask(task, retry, new AbortController().signal)
    expect(result).toMatchObject({ success: true, output: { webdav: { status: "success" } } })
    expect(dispatchMock).not.toHaveBeenCalled()
  })

  it("recovers the original upload checkpoint outside the newest history page", async () => {
    const task = makeTask({ destination: "webdav" })
    syncPassphrase = "sync-pass"
    await schedulerDb.createTask(task)
    const original = { ...makeExecution(), runRevision: "first", status: "failed" as const }
    await schedulerDb.createExecution({
      ...original,
      output: { webdav: { status: "receipt-unknown", filename: "sent.enc.cbk" } },
    })
    for (let i = 0; i < 51; i++) {
      const id = `unrelated-${i}`
      await schedulerDb.createExecution({ ...original, id, runRevision: id, status: "skipped" })
    }
    const retry = {
      ...makeExecution(),
      id: "retry",
      runRevision: "retry-run",
      originExecutionId: original.id,
      originRunRevision: original.runRevision,
      retryAttempt: 1,
    }
    const result = await executeBackupTask(task, retry, new AbortController().signal)
    expect(result.success).toBe(true)
    expect(dispatchMock).not.toHaveBeenCalled()
    expect(await listBackupHistory()).toMatchObject([{ success: true, filename: "sent.enc.cbk" }])
  })

  it("ignores an old retry checkpoint after the root ID is reused", async () => {
    const task = makeTask({ destination: "webdav" })
    syncPassphrase = "sync-pass"
    await schedulerDb.createTask(task)
    const root = { ...makeExecution(), runRevision: "new", status: "failed" as const }
    const retry = {
      ...makeExecution(),
      id: "next-retry",
      runRevision: "next-run",
      originExecutionId: root.id,
      originRunRevision: root.runRevision,
      retryAttempt: 1,
    }
    await schedulerDb.createExecution(root)
    await schedulerDb.createExecution({
      ...retry,
      id: "old-retry",
      runRevision: "old-run",
      originRunRevision: "old",
      status: "completed",
      output: { webdav: { status: "success" } },
    })
    const result = await executeBackupTask(task, retry, new AbortController().signal)
    expect(result.success).toBe(true)
    expect(dispatchMock).toHaveBeenCalledTimes(1)
  })

  it.each(["Error", "AbortError"])(
    "stores an unknown upload receipt after a provider %s and never replays it",
    async (name) => {
      mockWebdavUpload.mockClear()
      syncPassphrase = "sync-pass"
      const task = makeTask({ destination: "webdav" })
      task.config.maxRetries = 1
      const run = makeExecution()
      await schedulerDb.createTask(task)
      await schedulerDb.createExecution(run)
      await saveSettings({ webdavSync: destination }, { mirrorToHost: false })
      dispatchActualOnce()
      mockWebdavUpload.mockRejectedValueOnce(
        Object.assign(new Error("acknowledgement lost"), { name })
      )
      const result = await executeBackupTask(task, run, new AbortController().signal)
      expect(result).toMatchObject({
        success: false,
        retryable: false,
        output: { webdav: { status: "upload-uncertain" } },
      })
      expect(await listBackupHistory()).toMatchObject([
        { success: false, result: { status: "upload-uncertain" } },
      ])
      await getDb().scheduledTaskRuns.clear()
      await getDb().scheduledTasks.update(task.id, { recentRunReceipts: undefined })
      const retry = { ...run, id: "retry", originExecutionId: run.id, retryAttempt: 1 }
      await schedulerDb.createExecution(retry)
      expect(await executeBackupTask(task, retry, new AbortController().signal)).toMatchObject({
        success: false,
        retryable: false,
        output: { webdav: { status: "upload-uncertain" } },
      })
      expect(dispatchMock).toHaveBeenCalledTimes(1)
      expect(mockWebdavUpload).toHaveBeenCalledTimes(1)
    }
  )

  it.each([0, 1])(
    "isolates an interrupted receipt and retries only its write with budget %i",
    async (budget) => {
      syncPassphrase = "sync-pass"
      const task = makeTask({ destination: "all" })
      task.config.maxRetries = budget
      task.config.retryDelay = 1
      const execution = makeExecution()
      await schedulerDb.createTask(task)
      await schedulerDb.createExecution(execution)
      let writes = 0
      getDb().backupHistory.hook("creating", (_id, row) => {
        if (row.destination === "github" && row.success && writes++ === 0)
          throw new Error("history write interrupted")
      })
      const result = await executeBackupTask(task, execution, new AbortController().signal)
      expect(dispatchMock.mock.calls.map(([name]) => name)).toEqual([
        "webdav",
        "github",
        "googledrive",
      ])
      expect(result.output).toMatchObject({
        local: { status: "success" },
        webdav: { status: "success" },
        github: { status: budget ? "success" : "receipt-unknown" },
        googledrive: { status: "success" },
      })
      const history = await listBackupHistory()
      expect(history).toHaveLength(3 + budget)
      expect(history.every((row) => row.success)).toBe(true)
      expect(writes).toBe(1 + budget)
      expect((await schedulerDb.getExecution(execution.id))?.output).toMatchObject({
        webdav: { status: "success" },
        github: { status: budget ? "success" : "receipt-unknown" },
      })
    }
  )

  it.each(["success", "upload-uncertain", "failed"])(
    "retries only a rejected leg through the scheduler and persists its %s result",
    async (finalStatus) => {
      const { createTaskScheduler, registerTaskExecutor, unregisterTaskExecutor } =
        await import("../task-scheduler")
      const scheduler = createTaskScheduler()
      const task = makeTask({ destination: "all" })
      task.status = "paused"
      task.config.maxRetries = 2
      task.config.retryDelay = 1
      syncPassphrase = "sync-pass"
      let attempts = 0
      dispatchMock.mockImplementation(async (leg): Promise<DispatchResult> => {
        if (leg === "webdav" && (++attempts === 1 || finalStatus === "failed"))
          return { ok: false, error: "rejected" }
        if (leg === "github" || (leg === "webdav" && finalStatus === "upload-uncertain"))
          return { ok: false, uploadUncertain: true, error: "reply lost" }
        return { ok: true, target: "uploaded" }
      })
      registerTaskExecutor("backup", executeBackupTask)
      try {
        await schedulerDb.createTask(task)
        const run = await scheduler.runTaskNow(task.id)
        expect({ status: run?.status, error: run?.error }).toEqual({ status: "completed" })
        expect(dispatchMock.mock.calls.map(([leg]) => leg)).toEqual([
          "webdav",
          "github",
          "googledrive",
          "webdav",
          ...(finalStatus === "failed" ? ["webdav"] : []),
        ])
        expect(writeTextFileMock).toHaveBeenCalledTimes(1)
        expect(attachPortableRetrievalKeysMock).toHaveBeenCalledTimes(1)
        for (const [, body, meta] of dispatchMock.mock.calls.slice(3)) {
          expect(body).toBe(dispatchMock.mock.calls[0][1])
          expect(meta).toBe(dispatchMock.mock.calls[0][2])
        }
        const expected = {
          local: { status: "success" },
          webdav: { status: finalStatus },
          github: { status: "upload-uncertain" },
          googledrive: { status: "success" },
        }
        expect(run?.output).toMatchObject(expected)
        expect(await schedulerDb.getTaskExecutions(task.id)).toMatchObject([
          { id: run?.id, status: "completed", output: expected },
        ])
        const history = await listBackupHistory()
        expect(history).toHaveLength(4)
        expect(
          Object.fromEntries(history.map((row) => [row.destination, row.result]))
        ).toMatchObject(expected)
      } finally {
        unregisterTaskExecutor("backup")
        scheduler.stop()
      }
    }
  )

  it("shares the retry budget with receipt writes and replaces a recovered rejection", async () => {
    syncPassphrase = "sync-pass"
    const task = makeTask({ destination: "all" })
    task.config.maxRetries = 1
    task.config.retryDelay = 1
    const run = makeExecution()
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(run)
    dispatchMock.mockResolvedValueOnce({ ok: false, error: "rejected" })
    let writes = 0
    getDb().backupHistory.hook("creating", (_id, row) => {
      if (row.destination === "webdav" && row.success && writes++ === 0)
        throw new Error("history write interrupted")
    })
    const result = await executeBackupTask(task, run, new AbortController().signal)
    expect(dispatchMock).toHaveBeenCalledTimes(4)
    expect(writes).toBe(1)
    expect(result).toMatchObject({
      success: true,
      output: { webdav: { status: "receipt-unknown", receiptError: "history write interrupted" } },
    })
    expect((await listBackupHistory()).map((row) => row.destination).sort()).toEqual([
      "github",
      "googledrive",
      "local",
    ])
  })

  it("replays only a missed destination, including after a snapshot restart", async () => {
    syncPassphrase = "sync-pass"
    const task = makeTask({ destination: "all" })
    const origin = makeExecution()
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(origin)
    dispatchMock.mockResolvedValueOnce({ ok: false, error: "not available" })
    const first = await executeBackupTask(task, origin, new AbortController().signal)
    await schedulerDb.updateExecution({ ...origin, status: "failed", output: first.output })
    await getDb().scheduledTaskRuns.clear()
    const retry = { ...makeExecution(), id: "retry", originExecutionId: origin.id, retryAttempt: 1 }
    await schedulerDb.createExecution(retry)
    const result = await executeBackupTask(task, retry, new AbortController().signal)
    expect(result.success).toBe(true)
    expect(writeTextFileMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock.mock.calls.map(([name]) => name)).toEqual([
      "webdav",
      "github",
      "googledrive",
      "webdav",
    ])
    expect((await listBackupHistory()).filter((row) => row.success)).toHaveLength(4)
  })

  it("keeps confirmed results and marks a thrown transfer uncertain without skipping later legs", async () => {
    syncPassphrase = "sync-pass"
    dispatchMock
      .mockResolvedValueOnce({ ok: true, target: "first" })
      .mockRejectedValueOnce(new Error("ack lost"))
    const result = await executeBackupTask(
      makeTask({ destination: "all" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(result.output).toMatchObject({
      webdav: { status: "success", target: "first" },
      github: { status: "upload-uncertain" },
      googledrive: { status: "success" },
    })
    expect(dispatchMock).toHaveBeenCalledTimes(3)
    expect((await listBackupHistory()).map((row) => row.destination).sort()).toEqual([
      "googledrive",
      "local",
      "webdav",
    ])
  })
  it("keeps different cron requests as distinct files without stamping interval progress", async () => {
    await saveSettings(
      {
        backupAutoSchedule: {
          enabled: true,
          intervalDays: 7,
          retainCount: 3,
          dirPath: "/interval",
          lastRunAt: "2026-10-01T00:00:00.000Z",
        },
      },
      { mirrorToHost: false }
    )
    const task = makeTask({ backupType: "settings", destination: "local" })
    const first = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    const second = await executeBackupTask(
      { ...task, id: "other-task" },
      { ...makeExecution(), id: "other-execution" },
      new AbortController().signal
    )
    expect(first.success).toBe(true)
    expect(second.success).toBe(true)
    expect((first.output?.local as { filename: string }).filename).not.toBe(
      (second.output?.local as { filename: string }).filename
    )
    expect((await listBackupHistory()).every((row) => row.producer === "cron")).toBe(true)
    expect((await getSettings()).backupAutoSchedule?.lastRunAt).toBe("2026-10-01T00:00:00.000Z")
    expect((await getSettings()).backupAutoSchedule?.lastLocalRun).toBeUndefined()
  })
  it("writes an encrypted backup, records success in history, and returns the path", async () => {
    const task = makeTask({ backupType: "full", destination: "local" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(result.success).toBe(true)
    expect(writeTextFileMock).toHaveBeenCalledTimes(1)
    expect((result.output as { local: { sizeBytes: number } }).local.sizeBytes).toBeGreaterThan(0)

    const history = await listBackupHistory()
    expect(history[0]).toMatchObject({
      success: true,
      type: "scheduled",
      encryption: "auto-key",
    })
  })

  it("rejects non-local destinations with a clear error", async () => {
    const task = makeTask({ destination: "convex" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/local/i)
    expect(writeTextFileMock).not.toHaveBeenCalled()
    const history = await listBackupHistory()
    expect(history[0].success).toBe(false)
  })

  it("returns a structured unsupported-on-host result on a host without a filesystem", async () => {
    hostState.tauri = false
    const task = makeTask({ destination: "local" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/host filesystem/i)
    expect(result.terminalReason).toBe("unsupported-on-host")
    const history = await listBackupHistory()
    expect(history[0].success).toBe(false)
  })

  it("records a failure row when writeTextFile throws", async () => {
    writeTextFileMock.mockRejectedValueOnce(new Error("disk full"))
    const task = makeTask({ destination: "local" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(result.success).toBe(false)
    expect(result.error).toBe("disk full")
    const history = await listBackupHistory()
    expect(history[0]).toMatchObject({
      success: false,
      type: "scheduled",
      errorMessage: "disk full",
    })
  })

  it("creates the backups directory once before writing", async () => {
    const task = makeTask({ destination: "local" })
    await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(mkdirMock).toHaveBeenCalledTimes(1)
  })

  it("uploads to webdav with the sync passphrase when unlocked", async () => {
    syncPassphrase = "sync-pass"
    const task = makeTask({ destination: "webdav" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(result.success).toBe(true)
    expect(dispatchMock).toHaveBeenCalledWith(
      "webdav",
      expect.any(String),
      expect.objectContaining({
        filename: expect.stringMatching(/-owner-[a-f0-9]{64}\.enc\.cbk$/),
      }),
      expect.any(Function),
      expect.any(AbortSignal),
      { executionRunId: "exec-1" },
      expect.any(Function)
    )
    // webdav-only never touches the disk.
    expect(writeTextFileMock).not.toHaveBeenCalled()
    const history = await listBackupHistory()
    expect(history[0]).toMatchObject({ success: true, encryption: "passphrase" })
  })

  it("fails a webdav task when the sync passphrase is locked", async () => {
    syncPassphrase = null
    const task = makeTask({ destination: "webdav" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/unlock/i)
    expect(dispatchMock).not.toHaveBeenCalled()
    const history = await listBackupHistory()
    expect(history[0]).toMatchObject({ success: false, encryption: "passphrase" })
  })

  it("`all` writes to disk AND fans out to every remote leg (webdav, github, googledrive)", async () => {
    syncPassphrase = "sync-pass"
    const task = makeTask({ destination: "all" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(result.success).toBe(true)
    expect(writeTextFileMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock.mock.calls.map((call) => call[0])).toEqual([
      "webdav",
      "github",
      "googledrive",
    ])
    // The local v4 stream wraps retrieval keys inside its encrypted records;
    // only the legacy remote artifact uses the package-level wrapper.
    expect(attachPortableRetrievalKeysMock.mock.calls.map((call) => call[1])).toEqual(["sync-pass"])
    const localHeader = JSON.parse(writeTextFileMock.mock.calls[0]![1].split("\n")[0]!)
    expect(localHeader).toMatchObject({ format: "cognia-backup-stream", version: "4.0" })
    expect(localHeader.encryption).not.toBeNull()
    const history = await listBackupHistory()
    expect(
      history
        .filter((row) => row.success)
        .map((row) => row.destination)
        .sort()
    ).toEqual(["github", "googledrive", "local", "webdav"])
  })

  it("a single remote destination (github) fails hard when its upload fails", async () => {
    syncPassphrase = "sync-pass"
    dispatchMock.mockResolvedValueOnce({ ok: false, error: "public repo" })
    const task = makeTask({ destination: "github" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(result.success).toBe(false)
    expect(result.error).toBe("public repo")
    expect(writeTextFileMock).not.toHaveBeenCalled()
    dispatchMock.mockResolvedValueOnce({ ok: true, target: "o/r:cognia-backups/x" })
    const ok = await executeBackupTask(
      makeTask({ destination: "googledrive" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(ok.success).toBe(true)
    expect((ok.output as { googledrive: { target: string } }).googledrive.target).toBe(
      "o/r:cognia-backups/x"
    )
  })

  it("retries remote preparation without rewriting the completed local stream", async () => {
    syncPassphrase = "sync-pass"
    const task = makeTask({ destination: "all" })
    task.config.maxRetries = 1
    task.config.retryDelay = 1
    attachPortableRetrievalKeysMock.mockRejectedValueOnce(new Error("remote package unavailable"))
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(attachPortableRetrievalKeysMock).toHaveBeenCalledTimes(2)
    expect(writeTextFileMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock.mock.calls.map(([leg]) => leg)).toEqual(["webdav", "github", "googledrive"])
    expect(result.success).toBe(true)
    expect(await listBackupHistory({ successOnly: true })).toHaveLength(4)
  })

  it("keeps the local stream and reports each remote leg when remote preparation fails", async () => {
    syncPassphrase = "sync-pass"
    attachPortableRetrievalKeysMock.mockRejectedValueOnce(new Error("remote package unavailable"))
    const result = await executeBackupTask(
      makeTask({ destination: "all" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(result.success).toBe(true)
    expect(writeTextFileMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock).not.toHaveBeenCalled()
    expect(result.output).toMatchObject({
      local: { sizeBytes: expect.any(Number) },
      webdav: { failed: true, error: "remote package unavailable" },
      github: { failed: true, error: "remote package unavailable" },
      googledrive: { failed: true, error: "remote package unavailable" },
    })
    expect((await listBackupHistory()).filter((row) => row.success)).toHaveLength(1)
  })

  it("refuses the deprecated convex destination with an actionable error", async () => {
    const result = await executeBackupTask(
      makeTask({ destination: "convex" }),
      makeExecution(),
      new AbortController().signal
    )
    expect(result.success).toBe(false)
    expect(result.error).toMatch(/deprecated/)
    const history = await listBackupHistory()
    expect(history[0]).toMatchObject({ success: false, destination: "convex" })
  })

  it("`all` keeps partial success but surfaces a locked webdav leg in output", async () => {
    syncPassphrase = null // sync passphrase locked this session
    const task = makeTask({ destination: "all" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    // Local leg succeeded → partial success is still reported as success...
    expect(result.success).toBe(true)
    expect(writeTextFileMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock).not.toHaveBeenCalled()
    // ...but the skipped webdav leg is no longer silent at the result level.
    expect((result.output as { webdav?: { skipped?: boolean } }).webdav).toMatchObject({
      skipped: true,
    })
  })

  it("`all` surfaces a failed webdav upload in output without failing the task", async () => {
    syncPassphrase = "sync-pass"
    dispatchMock.mockResolvedValueOnce({ ok: false, error: "server down" })
    const task = makeTask({ destination: "all" })
    const result = await executeBackupTask(task, makeExecution(), new AbortController().signal)
    expect(result.success).toBe(true)
    expect(writeTextFileMock).toHaveBeenCalledTimes(1)
    expect(
      (result.output as { webdav?: { failed?: boolean; error?: string } }).webdav
    ).toMatchObject({ failed: true, error: "server down" })
  })
})

describe("payloadToBuildOptions", () => {
  it("defaults to including sessions, never includes the API key", () => {
    expect(__TESTING__.payloadToBuildOptions(undefined, undefined)).toEqual({
      includeSessions: true,
      includeApiKey: false,
      includeSettings: true,
      includeCoreData: true,
      includePlugins: false,
      includeLocalStorage: true,
      includeArtifacts: true,
    })
  })

  it("settings type exports only settings-backed state", () => {
    expect(__TESTING__.payloadToBuildOptions("settings", undefined)).toEqual({
      includeSessions: false,
      includeApiKey: false,
      includeSettings: true,
      includeCoreData: false,
      includePlugins: false,
      includeLocalStorage: true,
      includeArtifacts: false,
    })
  })

  it("respects every selection option for the `full` type", () => {
    expect(
      __TESTING__.payloadToBuildOptions("full", {
        includeSessions: false,
        includeSettings: false,
        includeArtifacts: false,
        includeIndexedDB: false,
      })
    ).toEqual({
      includeSessions: false,
      includeApiKey: false,
      includeSettings: false,
      includeCoreData: false,
      includePlugins: false,
      includeLocalStorage: true,
      includeArtifacts: false,
    })
  })

  it("maps `plugins` to the plugin domain only", () => {
    expect(__TESTING__.payloadToBuildOptions("plugins", { includeSessions: false })).toEqual({
      includeSessions: false,
      includeApiKey: false,
      includeSettings: false,
      includeCoreData: false,
      includePlugins: true,
      includeLocalStorage: false,
    })
  })
})

describe("payload → build options", () => {
  it("maps every backup type to an exact ExportOptions contract", () => {
    const { payloadToBuildOptions } = __TESTING__
    expect(payloadToBuildOptions("sessions", undefined)).toMatchObject({
      includeApiKey: false,
      includeSessions: true,
      includeSettings: false,
      includePlugins: false,
    })
    expect(payloadToBuildOptions("settings", undefined)).toMatchObject({
      includeSettings: true,
      includeLocalStorage: true,
      includeArtifacts: false,
    })
    expect(payloadToBuildOptions("plugins", undefined)).toMatchObject({ includePlugins: true })
    expect(payloadToBuildOptions("all", undefined)).toMatchObject({
      includeSessions: true,
      includePlugins: true,
      includeArtifacts: true,
    })
    expect(
      payloadToBuildOptions("full", {
        includeSessions: false,
        includeIndexedDB: false,
        includeArtifacts: false,
      })
    ).toMatchObject({ includeSessions: false, includeCoreData: false, includeArtifacts: false })
  })
})

describe("local leg without a writable host directory", () => {
  it("fails a local-only task but keeps `all` going with a skipped local leg", async () => {
    // Injected host without a configured directory (headless brain, no dirPath).
    const { setBackupHostFilesystem, createInjectedBackupHost } =
      await import("@/lib/data/backup-host-filesystem")
    const dispose = setBackupHostFilesystem(
      createInjectedBackupHost({
        writeTextFile: async () => undefined,
        readDirNames: async () => [],
        remove: async () => undefined,
      })
    )
    try {
      const local = await executeBackupTask(
        makeTask({ destination: "local" }),
        makeExecution(),
        new AbortController().signal
      )
      expect(local.success).toBe(false)
      expect(local.error).toMatch(/no backup directory/)
      syncPassphrase = "sync-pass"
      const all = await executeBackupTask(
        makeTask({ destination: "all" }),
        makeExecution(),
        new AbortController().signal
      )
      expect(all.success).toBe(true)
      expect((all.output as { local: { skipped: boolean } }).local.skipped).toBe(true)
      expect(dispatchMock).toHaveBeenCalledTimes(3)
    } finally {
      dispose()
    }
  })
})

describe("destination helpers", () => {
  it("supports local / webdav / all / undefined, rejects other clouds", () => {
    expect(__TESTING__.isSupportedDestination(undefined)).toBe(true)
    expect(__TESTING__.isSupportedDestination("local")).toBe(true)
    expect(__TESTING__.isSupportedDestination("webdav")).toBe(true)
    expect(__TESTING__.isSupportedDestination("all")).toBe(true)
    expect(__TESTING__.isSupportedDestination("convex")).toBe(false)
    expect(__TESTING__.isSupportedDestination("github")).toBe(true)
    expect(__TESTING__.isSupportedDestination("googledrive")).toBe(true)
  })

  it("routes local vs webdav intent", () => {
    expect(__TESTING__.wantsLocal("local")).toBe(true)
    expect(__TESTING__.wantsLocal("all")).toBe(true)
    expect(__TESTING__.wantsLocal("webdav")).toBe(false)
  })
})

describe("T038 cron admission", () => {
  it.each(["changed", "detached", "stable"])(
    "publishes only to the configured headless directory (%s)",
    async (mode) => {
      const { setBackupHostFilesystem, createInjectedBackupHost } =
        await import("@/lib/data/backup-host-filesystem")
      const schedule = { enabled: false, dirPath: "/old", intervalDays: 7, retainCount: 3 }
      await saveSettings({ backupAutoSchedule: schedule }, { mirrorToHost: false })
      const published: string[] = []
      let prepared = false
      const fs = createInjectedBackupHost({
        async writeStream(target, source, assertActive, beforePublish) {
          let size = 0
          for await (const chunk of source) size += chunk.byteLength
          prepared = true
          if (mode === "changed")
            await saveSettings(
              { backupAutoSchedule: { ...schedule, dirPath: "/new" } },
              { mirrorToHost: false }
            )
          if (mode === "detached") setBackupHostFilesystem(null)
          await beforePublish?.()
          assertActive?.()
          published.push(target)
          return size
        },
        writeTextFile: jest.fn(),
        readDirNames: jest.fn(),
        remove: jest.fn(),
      })
      const dispose = setBackupHostFilesystem(fs)
      try {
        const result = await executeBackupTask(
          makeTask({ destination: "local", backupType: "settings" }),
          makeExecution(),
          new AbortController().signal
        )
        expect(prepared).toBe(true)
        expect(published).toEqual(mode === "stable" ? [expect.stringMatching(/^\/old\//)] : [])
        if (mode === "stable") expect(result.success).toBe(true)
        else
          expect(result).toMatchObject({
            success: false,
            retryable: false,
            output: { local: { status: "cancelled" } },
          })
      } finally {
        dispose()
      }
    }
  )
  it.each(["changed", "stable", "rejected", "unknown"])(
    "pins the original WebDAV destination through publication (%s)",
    async (mode) => {
      await saveSettings({ webdavSync: destination }, { mirrorToHost: false })
      dispatchActualOnce()
      syncPassphrase = "sync-pass"
      const changeDestination = () =>
        saveSettings(
          { webdavSync: { ...destination, remoteDir: "/different" } },
          { mirrorToHost: false }
        )
      mockWebdavUpload.mockReset().mockImplementationOnce(async () => {
        if (mode === "stable") return { ok: true, remotePath: "/file" }
        await changeDestination()
        return { ok: false, error: "backup_interval_changed", uploadUncertain: mode === "unknown" }
      })
      attachPortableRetrievalKeysMock.mockImplementationOnce(async (pkg) => {
        if (mode === "changed") await changeDestination()
        return pkg
      })
      const result = await executeBackupTask(
        makeTask({ destination: "webdav", backupType: "settings" }),
        makeExecution(),
        new AbortController().signal
      )
      expect(mockWebdavUpload).toHaveBeenCalledTimes(mode === "changed" ? 0 : 1)
      if (mode === "stable") expect(result.success).toBe(true)
      else
        expect(result).toMatchObject({
          success: false,
          retryable: false,
          output: { webdav: { status: mode === "unknown" ? "upload-uncertain" : "cancelled" } },
        })
    }
  )
  it("does not upload to a reloaded plugin under the same ID", async () => {
    const actual = dispatchActualOnce()
    syncPassphrase = "sync-pass"
    const original = {
      id: "archive",
      label: "Archive",
      readiness: async () => ({ state: "ready" as const }),
      upload: jest.fn(async () => ({ remoteId: "original", bytes: 1 })),
    }
    const replacement = {
      ...original,
      upload: jest.fn(async () => ({ remoteId: "replacement", bytes: 1 })),
    }
    const owner = { pluginId: "cron-archive", declarations: [original] }
    let dispose = actual.registerBackupDestination(original, owner)
    attachPortableRetrievalKeysMock.mockImplementationOnce(async (pkg) => {
      dispose()
      dispose = actual.registerBackupDestination(replacement, owner)
      return pkg
    })
    try {
      const result = await executeBackupTask(
        makeTask({ destination: "plugin:cron-archive/archive", backupType: "settings" }),
        makeExecution(),
        new AbortController().signal
      )
      expect(original.upload).not.toHaveBeenCalled()
      expect(replacement.upload).not.toHaveBeenCalled()
      expect(result).toMatchObject({
        success: false,
        retryable: false,
        output: { "plugin:cron-archive/archive": { status: "cancelled" } },
      })
    } finally {
      dispose()
    }
  })
})
