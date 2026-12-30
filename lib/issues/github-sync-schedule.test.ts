import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { reconcileIssueSyncRegistrations } from "./sync/runtime"

const mockGetTask = jest.fn()
jest.mock("./sync/runtime", () => ({
  reconcileIssueSyncRegistrations: jest.fn(async () => ({
    mirror: await mockResolveBindings(),
    imported: await mockResolveSyncBindings(),
  })),
}))
const mockCreateTask = jest.fn()
const mockDeleteTask = jest.fn()
const mockUpdateTask = jest.fn()

jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: () => ({
    createTask: mockCreateTask,
    updateTask: mockUpdateTask,
    deleteTask: mockDeleteTask,
  }),
}))

jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    getTask: (...args: Parameters<typeof mockGetTask>) => mockGetTask(...args),
    createTask: (...args: Parameters<typeof mockCreateTask>) => mockCreateTask(...args),
    deleteTask: (...args: Parameters<typeof mockDeleteTask>) => mockDeleteTask(...args),
    updateTask: (...args: Parameters<typeof mockUpdateTask>) => mockUpdateTask(...args),
  },
}))

const mockResolveBindings = jest.fn()
const mockResolveSyncBindings = jest.fn(async (): Promise<unknown[]> => [])
const mockListProjects = jest.fn(async (): Promise<unknown[]> => [])
jest.mock("@/lib/db/issue-projects", () => ({ listIssueProjects: () => mockListProjects() }))

import {
  GITHUB_ISSUE_SYNC_INTERVAL_MS,
  GITHUB_ISSUE_SYNC_TASK_ID,
  syncGithubIssueSchedule,
} from "./github-sync-schedule"

const oneBinding = [{ repoFullName: "acme/one", issueProjectId: "p1" }]

beforeEach(() => {
  jest.clearAllMocks()
  mockListProjects.mockResolvedValue([])
  mockGetTask.mockResolvedValue(null)
  mockDeleteTask.mockResolvedValue(true)
  mockUpdateTask.mockResolvedValue(github)
})

const github = {
  id: GITHUB_ISSUE_SYNC_TASK_ID,
  type: "github-issue-sync",
  createdAt: new Date(1),
  updatedAt: new Date(2),
  definitionRevision: "github",
}

const target = {
  expectedCreatedAt: github.createdAt.toISOString(),
  expectedUpdatedAt: github.updatedAt.toISOString(),
  expectedDefinitionRevision: github.definitionRevision,
}

it.each(["create", "delete"] as const)("T006 T033 stops a stale GitHub %s", async (kind) => {
  mockResolveBindings.mockResolvedValue(kind === "create" ? oneBinding : [])
  mockGetTask.mockImplementationOnce(async () => {
    activateAccountDatabase("other-sync-owner")
    clearAccountDatabaseSelection()
    return kind === "create" ? null : github
  })
  await expect(syncGithubIssueSchedule()).rejects.toMatchObject({ code: "database_scope_changed" })
  expect(mockDeleteTask).not.toHaveBeenCalled()
  expect(mockCreateTask).not.toHaveBeenCalled()
})

it("T033 leaves a different task that occupies the issue sync ID untouched", async () => {
  mockResolveBindings.mockResolvedValue([])
  mockGetTask.mockResolvedValue({ ...github, type: "chat" })
  await expect(syncGithubIssueSchedule()).rejects.toMatchObject({
    code: "MAINTENANCE_IDENTITY_COLLISION",
  })
  expect(mockDeleteTask).not.toHaveBeenCalled()
})

it("T006 uses one binding snapshot and repairs only the reviewed definition", async () => {
  mockResolveBindings.mockResolvedValue(oneBinding)
  mockGetTask.mockResolvedValue({ ...github, notification: {} })
  await expect(syncGithubIssueSchedule()).resolves.toEqual({ action: "kept", bindingCount: 1 })
  expect(mockResolveBindings).toHaveBeenCalledTimes(1)
  expect(mockResolveSyncBindings).toHaveBeenCalledTimes(1)
  expect(mockUpdateTask).toHaveBeenCalledWith(
    github.id,
    { notification: expect.objectContaining({ dueReminder: false }) },
    target
  )
})

it("keeps plugin cadence before activation and does not double-count after registration", async () => {
  mockResolveBindings.mockResolvedValue([])
  mockResolveSyncBindings.mockResolvedValue([])
  mockListProjects.mockResolvedValue([
    {
      resources: [
        {
          kind: "plugin",
          providerId: "plugin:acme/tracker",
          schemaVersion: 1,
          config: { project: "remote" },
        },
      ],
    },
  ])
  await expect(syncGithubIssueSchedule()).resolves.toEqual({ action: "created", bindingCount: 1 })
  expect(reconcileIssueSyncRegistrations).toHaveBeenCalledTimes(1)
  mockGetTask.mockResolvedValue({
    ...github,
    notification: { channels: ["none"], dueReminder: false },
  })
  mockResolveSyncBindings.mockResolvedValue([{ providerId: "plugin:acme/tracker" }])
  await expect(syncGithubIssueSchedule()).resolves.toEqual({ action: "kept", bindingCount: 1 })
  mockResolveSyncBindings.mockResolvedValue([])
  await expect(syncGithubIssueSchedule()).resolves.toEqual({ action: "kept", bindingCount: 1 })
  expect(mockDeleteTask).not.toHaveBeenCalled()
  mockListProjects.mockResolvedValue([])
  await expect(syncGithubIssueSchedule()).resolves.toEqual({ action: "deleted", bindingCount: 0 })
})

it("creates the singleton row once a repo is bound", async () => {
  mockResolveBindings.mockResolvedValue(oneBinding)

  await expect(syncGithubIssueSchedule()).resolves.toEqual({
    action: "created",
    bindingCount: 1,
  })

  const task = mockCreateTask.mock.calls[0][0]
  expect(task.id).toBe(GITHUB_ISSUE_SYNC_TASK_ID)
  expect(task.type).toBe("github-issue-sync")
  // The live scheduler assigns the active status.
  expect(task.trigger).toMatchObject({
    type: "interval",
    intervalMs: GITHUB_ISSUE_SYNC_INTERVAL_MS,
  })
})

it("sweeps every workspace — the row carries no projectId", async () => {
  mockResolveBindings.mockResolvedValue(oneBinding)
  await syncGithubIssueSchedule()

  expect(mockResolveBindings).toHaveBeenCalledWith()
  expect(mockCreateTask.mock.calls[0][0].payload).toEqual({})
})

it("jitters the fire time so installs don't hit GitHub in lockstep", async () => {
  mockResolveBindings.mockResolvedValue(oneBinding)
  await syncGithubIssueSchedule()

  expect(mockCreateTask.mock.calls[0][0].trigger.jitterMs).toBeGreaterThan(0)
})

it("does not replay missed windows — the watermark already covers them", async () => {
  mockResolveBindings.mockResolvedValue(oneBinding)
  await syncGithubIssueSchedule()

  expect(mockCreateTask.mock.calls[0][0].config.runMissedOnStartup).toBe(false)
})

it("defaults background sync to silence, including failures", async () => {
  mockResolveBindings.mockResolvedValue(oneBinding)
  await syncGithubIssueSchedule()

  expect(mockCreateTask.mock.calls[0][0].notification).toEqual({
    onStart: false,
    onComplete: false,
    onError: false,
    onProgress: false,
    dueReminder: false,
    channels: ["none"],
  })
})

it("keeps an existing row untouched rather than resetting a retuned cadence", async () => {
  mockResolveBindings.mockResolvedValue(oneBinding)
  mockGetTask.mockResolvedValue({
    ...github,
    runCount: 9,
    notification: { channels: ["none"], dueReminder: false },
  })

  await expect(syncGithubIssueSchedule()).resolves.toEqual({
    action: "kept",
    bindingCount: 1,
  })
  expect(mockCreateTask).not.toHaveBeenCalled()
  expect(mockUpdateTask).not.toHaveBeenCalled()
})

it("deletes the row when the last binding goes away", async () => {
  mockResolveBindings.mockResolvedValue([])
  mockGetTask.mockResolvedValue({
    ...github,
    notification: { channels: ["none"], dueReminder: false },
  })

  await expect(syncGithubIssueSchedule()).resolves.toEqual({
    action: "deleted",
    bindingCount: 0,
  })
  expect(mockDeleteTask).toHaveBeenCalledWith(GITHUB_ISSUE_SYNC_TASK_ID, target)
})

it("creates nothing on an install that never touches GitHub", async () => {
  mockResolveBindings.mockResolvedValue([])

  await expect(syncGithubIssueSchedule()).resolves.toEqual({
    action: "skipped",
    bindingCount: 0,
  })
  expect(mockCreateTask).not.toHaveBeenCalled()
  expect(mockDeleteTask).not.toHaveBeenCalled()
})

it("is idempotent across repeated calls", async () => {
  mockResolveBindings.mockResolvedValue(oneBinding)
  await syncGithubIssueSchedule()
  mockGetTask.mockResolvedValue({
    ...github,
    notification: { channels: ["none"], dueReminder: false },
  })
  await syncGithubIssueSchedule()

  expect(mockCreateTask).toHaveBeenCalledTimes(1)
})
