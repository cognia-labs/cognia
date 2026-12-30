/** @jest-environment jsdom */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { saveSettings } from "@/lib/db/settings"
import { getDb } from "@/lib/db/schema"
import { listBackupHistory } from "@/lib/db/backup-history"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { executeBackupTask } from "@/lib/scheduler/executors/backup-executor"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import {
  makeExecutionConfig,
  makeScheduledTask,
  makeTaskExecution,
} from "@/lib/storybook/fixtures/scheduler"
import "./builtins"
import { listBackupDestinations, withBackupDestination } from "./registry"
import * as registry from "./registry"

it("re-evaluates built-ins without replacing destinations or cancelling an active backup", async () => {
  const before = listBackupDestinations()
  const revision = registry.getBackupDestinationRevision()
  let finish!: () => void
  let active!: AbortSignal
  const pending = withBackupDestination("webdav", undefined, async (_entry, signal) => {
    active = signal
    await new Promise<void>((resolve) => {
      finish = resolve
    })
    return "uploaded"
  })
  try {
    // Fast Refresh can re-evaluate the initializer while retaining its registry.
    jest.doMock("./registry", () => registry)
    expect(() => {
      jest.isolateModules(() => jest.requireActual("./builtins"))
    }).not.toThrow()
    expect(listBackupDestinations()).toHaveLength(before.length)
    for (const entry of before) expect(registry.getBackupDestination(entry.id)).toBe(entry)
    expect(registry.getBackupDestinationRevision()).toBe(revision)
    expect(active.aborted).toBe(false)
  } finally {
    jest.dontMock("./registry")
    finish()
    await expect(pending).resolves.toBe("uploaded")
  }
})

it("registers all three built-ins through the public descriptor with cancellable calls", async () => {
  const builtins = listBackupDestinations().filter((entry) => !entry.pluginId)
  expect(builtins.map((entry) => entry.id)).toEqual(["webdav", "github", "googledrive"])
  for (const entry of builtins) {
    expect(typeof entry.readiness).toBe("function")
    expect(typeof entry.upload).toBe("function")
    const controller = new AbortController()
    controller.abort()
    const invoke = jest.fn()
    await expect(withBackupDestination(entry.id, controller.signal, invoke)).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(invoke).not.toHaveBeenCalled()
  }
})

jest.mock("./config", () => ({
  ...jest.requireActual("./config"),
  getBackupDestinationsSettings: jest.fn(),
}))
jest.mock("./google-oauth", () => ({ resolveGoogleDriveConnection: jest.fn() }))
jest.mock("@/lib/auth-providers/google/state", () => ({ googleState: jest.fn() }))
jest.mock("./google-drive", () => ({ uploadSnapshotToGoogleDrive: jest.fn() }))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => "headless",
}))
jest.mock("@/lib/webdav/passphrase-cache", () => ({
  ...jest.requireActual("@/lib/webdav/passphrase-cache"),
  getSyncPassphrase: () => "test-sync-passphrase",
}))
jest.mock("@/lib/rag/profile-dek-store", () => ({
  ...jest.requireActual("@/lib/rag/profile-dek-store"),
  createProfileDekStore: () => ({ listProfileIds: async () => [] }),
}))
import { getBackupDestinationsSettings } from "./config"
import { resolveGoogleDriveConnection } from "./google-oauth"
import { googleState } from "@/lib/auth-providers/google/state"
import { uploadSnapshotToGoogleDrive } from "./google-drive"

it.each([
  [undefined, false, false, "needs-setup"],
  ["backup", false, false, "needs-setup"],
  ["backup", true, false, "needs-auth"],
  ["backup", true, true, "ready"],
] as const)(
  "Drive readiness uses client secret metadata and its bound connection: %s %s %s",
  async (clientId, secret, bound, state) => {
    jest
      .mocked(getBackupDestinationsSettings)
      .mockResolvedValue({ googleDrive: { enabled: true, clientId } })
    jest
      .mocked(resolveGoogleDriveConnection)
      .mockResolvedValue(bound ? ({ id: "private-reference" } as never) : null)
    jest
      .mocked(googleState)
      .mockResolvedValue({ clients: [{ clientId: "backup", hasClientSecret: secret }] } as never)
    const entry = listBackupDestinations().find((value) => value.id === "googledrive")!
    const result = await entry.readiness(new AbortController().signal)
    expect(result).toEqual(state === "ready" ? { state } : { state, reasonKey: "googledrive" })
    expect(JSON.stringify(result)).not.toContain("private-reference")
    expect(entry.list).toBeDefined()
    expect(entry.download).toBeDefined()
  }
)

function readyDrive() {
  jest
    .mocked(getBackupDestinationsSettings)
    .mockResolvedValue({ googleDrive: { enabled: true, clientId: "backup" } })
  jest.mocked(resolveGoogleDriveConnection).mockResolvedValue({ id: "bound" } as never)
  jest.mocked(googleState).mockResolvedValue({
    clients: [{ clientId: "backup", hasClientSecret: true }],
    lineages: [],
    pending: [],
  })
}

it("forwards direct Settings identity to Drive readiness without changing reload ownership", async () => {
  const actingAuthority = await import("@/lib/execution/acting-authority")
  const context: PersonalCredentialContext = {
    localAuthorization: actingAuthority.LOCAL_PERSON_RUN,
  }
  readyDrive()
  const entry = listBackupDestinations().find((value) => value.id === "googledrive")!
  await expect(entry.readiness(new AbortController().signal, context)).resolves.toEqual({
    state: "ready",
  })
  expect(resolveGoogleDriveConnection).toHaveBeenLastCalledWith(context)
  expect(googleState).toHaveBeenLastCalledWith({ action: "snapshot" }, context)
})

describe("scheduled Drive uploads", () => {
  const fixture = createRecreatedDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it.each([
    { uncertain: true, status: "upload-uncertain" },
    { uncertain: false, status: "failed" },
  ])(
    "uses the $status receipt to decide whether to upload again after restart",
    async ({ uncertain, status }) => {
      readyDrive()
      await saveSettings(
        { backupDestinations: { googleDrive: { enabled: true, clientId: "backup" } } },
        { mirrorToHost: false }
      )
      const upload = jest.mocked(uploadSnapshotToGoogleDrive)
      upload
        .mockReset()
        .mockResolvedValueOnce({
          ok: false,
          error: "upload failed",
          ...(uncertain && { uploadUncertain: true as const }),
        })
        .mockResolvedValue({ ok: true, fileId: "file-1", remotePath: "backup" })
      const task = makeScheduledTask({
        type: "backup",
        payload: { destination: "googledrive", backupType: "settings" },
        config: makeExecutionConfig({ maxRetries: 1 }),
      })
      const run = makeTaskExecution({ taskId: task.id, taskType: task.type, status: "running" })
      await schedulerDb.createTask(task)
      await schedulerDb.createExecution(run)
      const signal = new AbortController().signal
      const first = await executeBackupTask(task, run, signal)
      expect(first).toMatchObject({
        success: false,
        error: "upload failed",
        output: { googledrive: { status } },
      })
      expect(first.retryable ?? true).toBe(!uncertain)
      expect(upload).toHaveBeenCalledTimes(1)
      expect(await listBackupHistory()).toMatchObject([
        { destination: "googledrive", success: false, result: { status } },
      ])

      await getDb().scheduledTaskRuns.clear()
      await getDb().scheduledTasks.update(task.id, { recentRunReceipts: undefined })
      const retry = { ...run, id: "retry", originExecutionId: run.id, retryAttempt: 1 }
      await schedulerDb.createExecution(retry)
      const next = await executeBackupTask(task, retry, signal)
      const finalStatus = uncertain ? "upload-uncertain" : "success"
      expect(next).toMatchObject({
        success: !uncertain,
        ...(uncertain && { retryable: false }),
        output: { googledrive: { status: finalStatus } },
      })
      expect(upload).toHaveBeenCalledTimes(uncertain ? 1 : 2)
      expect(await listBackupHistory()).toMatchObject([
        { destination: "googledrive", success: !uncertain, result: { status: finalStatus } },
      ])
    }
  )
})
