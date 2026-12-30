import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import {
  activeDatabaseName,
  activateAccountDatabase,
  clearAccountDatabaseSelection,
} from "@/lib/db/schema"
import { scheduledProcessOwner } from "../process-reaper"
import { detectPlatform, isTauri } from "@/lib/platform/detect"
import {
  registerScheduledBackgroundMonitor,
  spawnScheduledBackgroundJob,
} from "@/lib/jobs/background-jobs"
import { executeBackgroundCommandTask, executeMonitorTask } from "./background-job-executor"

jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "tauri"),
  isTauri: jest.fn(() => true),
}))

jest.mock("@/lib/jobs/background-jobs", () => ({
  spawnScheduledBackgroundJob: jest.fn(),
  registerScheduledBackgroundMonitor: jest.fn(),
}))

const spawn = jest.mocked(spawnScheduledBackgroundJob)
const register = jest.mocked(registerScheduledBackgroundMonitor)
const task = (type: ScheduledTask["type"], payload: ScheduledTask["payload"]) =>
  ({ id: "task-1", name: "Nightly", type, payload, createdAt: new Date(1) }) as ScheduledTask
const execution = {} as TaskExecution

beforeEach(() => {
  jest.mocked(detectPlatform).mockReturnValue("tauri")
  jest.mocked(isTauri).mockReturnValue(true)
  spawn.mockReset()
  register.mockReset()
})

it("assigns different native owners to same-ID tasks in different accounts or lifetimes", async () => {
  const draft = task("background-command", { command: "test", cwd: "/workspace" })
  const monitor = task("monitor", { condition: { kind: "jobExit", jobId: "user-selected-job" } })
  spawn.mockResolvedValue({ id: "test", status: "running" } as Awaited<
    ReturnType<typeof spawnScheduledBackgroundJob>
  >)
  register.mockResolvedValue({ id: "test-monitor", status: "waiting" } as Awaited<
    ReturnType<typeof registerScheduledBackgroundMonitor>
  >)
  const signal = new AbortController().signal
  try {
    activateAccountDatabase("scheduler-owner-a")
    await executeBackgroundCommandTask(draft, execution, signal)
    await executeMonitorTask(monitor, execution, signal)
    activateAccountDatabase("scheduler-owner-b")
    await executeBackgroundCommandTask(draft, execution, signal)
    await executeMonitorTask(monitor, execution, signal)
    activateAccountDatabase("scheduler-owner-a")
    await executeBackgroundCommandTask({ ...draft, createdAt: new Date(2) }, execution, signal)
    await executeBackgroundCommandTask(draft, execution, signal)
    await executeBackgroundCommandTask(
      { ...draft, processRevision: "reimported" },
      execution,
      signal
    )
    await executeMonitorTask({ ...monitor, processRevision: "reimported" }, execution, signal)
    const [original, foreign, recreated, again, reimported] = spawn.mock.calls.map(
      ([args]) => args.taskId
    )
    expect(original).not.toBe(foreign)
    expect(original).not.toBe(recreated)
    expect(original).toBe(again)
    expect(original).not.toBe(reimported)
    expect(original).not.toContain("scheduler-owner-a")
    expect(register.mock.calls[0][0].taskId).not.toBe(register.mock.calls[1][0].taskId)
    expect(register.mock.calls[0][0].taskId).not.toBe(register.mock.calls[2][0].taskId)
    expect(register.mock.calls[1][0].condition).toEqual({
      kind: "jobExit",
      jobId: "user-selected-job",
    })
  } finally {
    clearAccountDatabaseSelection()
  }
})

it("starts a scheduled-task-owned background command", async () => {
  spawn.mockResolvedValue({
    id: "job-1",
    status: "running",
    owner: { kind: "scheduledTask", taskId: "task-1" },
  } as Awaited<ReturnType<typeof spawnScheduledBackgroundJob>>)

  await expect(
    executeBackgroundCommandTask(
      task("background-command", { command: "pnpm build", cwd: "/workspace" }),
      execution,
      new AbortController().signal
    )
  ).resolves.toEqual(
    expect.objectContaining({ success: true, output: expect.objectContaining({ jobId: "job-1" }) })
  )
  expect(spawn).toHaveBeenCalledWith({
    taskId: scheduledProcessOwner({ id: "task-1", createdAt: new Date(1) }, activeDatabaseName()),
    command: "pnpm build",
    cwd: "/workspace",
    label: "Nightly",
  })
})

it("registers a durable monitor and validates inputs before invoking", async () => {
  register.mockResolvedValue({
    id: "monitor-1",
    status: "waiting",
    owner: { kind: "scheduledTask", taskId: "task-1" },
  } as Awaited<ReturnType<typeof registerScheduledBackgroundMonitor>>)

  await expect(
    executeMonitorTask(
      task("monitor", {
        condition: { kind: "jobExit", jobId: "job-1" },
        expiresAt: "2030-01-01T00:00:00.000Z",
      }),
      execution,
      new AbortController().signal
    )
  ).resolves.toEqual(
    expect.objectContaining({
      success: true,
      output: expect.objectContaining({ monitorId: "monitor-1" }),
    })
  )

  await expect(
    executeBackgroundCommandTask(
      task("background-command", { command: "", cwd: "" }),
      execution,
      new AbortController().signal
    )
  ).resolves.toEqual(expect.objectContaining({ success: false }))
  await expect(
    executeMonitorTask(
      task("monitor", { condition: { kind: "jobExit", jobId: "job-1" }, expiresAt: "bad" }),
      execution,
      new AbortController().signal
    )
  ).resolves.toEqual(expect.objectContaining({ success: false }))
  expect(spawn).not.toHaveBeenCalled()
  expect(register).toHaveBeenCalledTimes(1)
})

it("refuses both job types on a host with no shell", async () => {
  jest.mocked(detectPlatform).mockReturnValue("web")
  jest.mocked(isTauri).mockReturnValue(false)
  const command = await executeBackgroundCommandTask(
    task("background-command", { command: "pnpm build", cwd: "/repo" }),
    execution,
    new AbortController().signal
  )
  const monitor = await executeMonitorTask(
    task("monitor", { condition: { kind: "file-exists", path: "/tmp/x" } }),
    execution,
    new AbortController().signal
  )
  expect(command.terminalReason).toBe("unsupported-on-host")
  expect(monitor.terminalReason).toBe("unsupported-on-host")
  expect(spawn).not.toHaveBeenCalled()
  expect(register).not.toHaveBeenCalled()
})
