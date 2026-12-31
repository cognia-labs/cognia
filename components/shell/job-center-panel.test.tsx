/**
 * @jest-environment jsdom
 */
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { BackgroundTaskJournalRecord } from "@/lib/background-tasks/registry-core"

const useClientLiveQuery = jest.fn()
jest.mock("@/hooks/data", () => ({
  useClientLiveQuery: (...args: unknown[]) => useClientLiveQuery(...args),
}))

const collectRendererBackgroundResult = jest.fn()
jest.mock("@/lib/background-tasks/renderer-subagent-registry", () => ({
  collectRendererBackgroundResult: (runId: string) => collectRendererBackgroundResult(runId),
}))

const clearSettledBackgroundTasks = jest.fn()
jest.mock("@/lib/db/background-tasks", () => ({
  listBackgroundTaskRecords: jest.fn(),
  clearSettledBackgroundTasks: (...args: unknown[]) => clearSettledBackgroundTasks(...args),
}))

const redispatchBackgroundRun = jest.fn()
jest.mock("@/lib/background-tasks/redispatch", () => ({
  redispatchBackgroundRun: (...args: unknown[]) => redispatchBackgroundRun(...args),
}))
// Every row cancels through the one stop (`cancel-subagent.ts`): a subagent
// through `cancelSubagentRun`, any other child through `cancelChildRun`.
const cancelSubagentRun = jest.fn()
const cancelChildRun = jest.fn()
jest.mock("@/lib/ai/agent/execution/delegation/cancel-subagent", () => ({
  cancelSubagentRun: (...args: unknown[]) => cancelSubagentRun(...args),
  cancelChildRun: (...args: unknown[]) => cancelChildRun(...args),
}))
let liveSubAgent: Record<string, unknown> | undefined
jest.mock("@/stores/agent/subagent-runtime-store", () => ({
  useSubagentRuntimeStore: (selector: (s: unknown) => unknown) =>
    selector({ subAgents: liveSubAgent ? { "run-live": liveSubAgent } : {} }),
}))

let runningCount = 0
jest.mock("@/components/execution/use-execution-monitor", () => ({
  useExecutionMonitor: () => ({ rows: [], runningCount, isLoading: false }),
}))
jest.mock("@/components/execution/execution-monitor-panel", () => ({
  ExecutionMonitorPanel: () => <div data-testid="execution-monitor-panel">monitor</div>,
}))

const listBackgroundJobs = jest.fn()
const listBackgroundMonitors = jest.fn()
const readBackgroundJobTail = jest.fn()
const killBackgroundJob = jest.fn()
const extendBackgroundJob = jest.fn()
const cancelBackgroundMonitor = jest.fn()
jest.mock("@/lib/jobs/background-jobs", () => ({
  ...jest.requireActual("@/lib/jobs/background-jobs"),
  listBackgroundJobs: (...args: unknown[]) => listBackgroundJobs(...args),
  listBackgroundMonitors: (...args: unknown[]) => listBackgroundMonitors(...args),
  readBackgroundJobTail: (...args: unknown[]) => readBackgroundJobTail(...args),
  killBackgroundJob: (...args: unknown[]) => killBackgroundJob(...args),
  extendBackgroundJob: (...args: unknown[]) => extendBackgroundJob(...args),
  cancelBackgroundMonitor: (...args: unknown[]) => cancelBackgroundMonitor(...args),
}))

// `!` lines on SSH workspace hosts: this desktop's registry, listed only on a desktop.
let tauriDesktop = false
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: () => tauriDesktop,
}))
const listSshExecJobs = jest.fn()
const readSshExecJobTail = jest.fn()
const cancelSshExec = jest.fn()
const listUnconfirmedProcesses = jest.fn()
const controlManagedProcess = jest.fn()
jest.mock("@/lib/perf/backend/commands", () => ({
  listUnconfirmedProcesses: () => listUnconfirmedProcesses(),
  controlManagedProcess: (...args: unknown[]) => controlManagedProcess(...args),
}))
jest.mock("@/lib/terminal/ssh-exec-jobs", () => ({
  listSshExecJobs: (...args: unknown[]) => listSshExecJobs(...args),
  readSshExecJobTail: (...args: unknown[]) => readSshExecJobTail(...args),
  cancelSshExec: (...args: unknown[]) => cancelSshExec(...args),
}))

const toastSuccess = jest.fn()
const toastError = jest.fn()
const toastInfo = jest.fn()
const pushMock = jest.fn()
const selectTask = jest.fn()
jest.mock("@/stores/scheduler/scheduler-store", () => ({
  useSchedulerStore: { getState: () => ({ selectTask }) },
}))

const resolveScheduledTaskNames = jest.fn(async () => new Map())
jest.mock("@/lib/scheduler/task-processes", () => ({
  ...jest.requireActual("@/lib/scheduler/task-processes"),
  resolveScheduledTaskNames: (...args: unknown[]) => resolveScheduledTaskNames(...(args as [])),
}))

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}))

jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    info: (...args: unknown[]) => toastInfo(...args),
  },
}))

const refreshPersistentProcesses = jest.fn(async () => [])
jest.mock("@/lib/plugin/persistent-processes/store", () => ({
  ...jest.requireActual("@/lib/plugin/persistent-processes/store"),
  refreshPersistentProcesses: () => refreshPersistentProcesses(),
}))

import { usePersistentProcessStore } from "@/lib/plugin/persistent-processes/store"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"
import { dismissTopmostOverlayOnBack } from "@/hooks/ui/use-back-dismiss"

import { JobCenterPanel } from "./job-center-panel"

const row = (overrides: Partial<BackgroundTaskJournalRecord>): BackgroundTaskJournalRecord => ({
  runId: "run-1",
  kind: "subagent",
  subagentId: "reviewer",
  prompt: "Review this patch",
  sessionId: "session-1",
  host: "renderer",
  status: "running",
  startedAt: Date.now() - 30_000,
  ...overrides,
})

beforeEach(() => {
  pushMock.mockReset()
  useClientLiveQuery.mockReset()
  collectRendererBackgroundResult.mockReset()
  clearSettledBackgroundTasks.mockReset()
  toastSuccess.mockReset()
  toastError.mockReset()
  toastInfo.mockReset()
  useClientLiveQuery.mockReturnValue([
    row({ runId: "run-live", subagentId: "reviewer", status: "running" }),
    row({
      runId: "run-done",
      subagentId: "writer",
      status: "done",
      settledAt: Date.now() - 10_000,
      resultText: "Final summary text",
    }),
    row({
      runId: "run-interrupted",
      subagentId: "qa",
      status: "interrupted",
      settledAt: Date.now() - 5_000,
      error: "Process exited",
    }),
  ])
  collectRendererBackgroundResult.mockResolvedValue({
    text: "Collected result",
    channel: "text",
    toolsAvailable: false,
    runId: "run-done",
  })
  clearSettledBackgroundTasks.mockResolvedValue(undefined)
  redispatchBackgroundRun.mockReset()
  redispatchBackgroundRun.mockResolvedValue({ ok: true, runId: "new-run" })
  cancelSubagentRun.mockReset()
  cancelSubagentRun.mockResolvedValue(true)
  cancelChildRun.mockReset()
  cancelChildRun.mockResolvedValue(true)
  liveSubAgent = undefined
  runningCount = 0
  selectTask.mockReset()
  resolveScheduledTaskNames.mockReset().mockResolvedValue(new Map())
  listBackgroundJobs.mockReset()
  listBackgroundMonitors.mockReset()
  readBackgroundJobTail.mockReset()
  killBackgroundJob.mockReset()
  cancelBackgroundMonitor.mockReset()
  listBackgroundJobs.mockResolvedValue([])
  listBackgroundMonitors.mockResolvedValue([])
  readBackgroundJobTail.mockResolvedValue({ data: "build ready" })
  killBackgroundJob.mockResolvedValue({ status: "killed", stopInitiated: true })
  cancelBackgroundMonitor.mockResolvedValue({ status: "cancelled", stopInitiated: true })
  tauriDesktop = false
  listUnconfirmedProcesses.mockReset().mockResolvedValue([])
  controlManagedProcess.mockReset().mockResolvedValue(undefined)
  listSshExecJobs.mockReset().mockResolvedValue([])
  readSshExecJobTail.mockReset().mockResolvedValue({ data: "tick-1\n" })
  cancelSshExec.mockReset().mockResolvedValue(true)
})

afterEach(() => {
  cleanup()
})

it("opens from the trigger and separates active runs from history", async () => {
  const user = userEvent.setup()
  render(<JobCenterPanel />)

  await user.click(screen.getByTestId("status-job-center"))

  expect(screen.getByRole("heading", { name: "Job Center" })).toBeInTheDocument()
  expect(screen.getByText("reviewer")).toBeInTheDocument()
  expect(screen.getAllByText("Review this patch")).toHaveLength(2)

  await user.click(screen.getByRole("tab", { name: /History/ }))

  expect(screen.getByText("writer")).toBeInTheDocument()
  expect(screen.getByText("Final summary text")).toBeInTheDocument()
  expect(screen.getByText("qa")).toBeInTheDocument()
})

it("leaves a shell's or monitor's outbox entry to the supervisor sections", async () => {
  const user = userEvent.setup()
  useClientLiveQuery.mockReturnValue([
    row({
      runId: "shell-job:job-1",
      kind: "shell-job",
      subagentId: "",
      prompt: "sleep 5 && echo done",
      status: "done",
      settledAt: Date.now() - 1_000,
    }),
  ])
  render(<JobCenterPanel />)
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("tab", { name: /History/ }))
  expect(screen.queryByText("sleep 5 && echo done")).not.toBeInTheDocument()
})

it("lists no Squad hand-off's end: its Squad run is listed with the runs", async () => {
  const user = userEvent.setup()
  useClientLiveQuery.mockReturnValue([
    row({
      runId: "squad-handoff:execution:team:r1",
      kind: "squad-handoff",
      subagentId: "squad-1",
      prompt: "Write the hello script",
      status: "done",
      settledAt: Date.now() - 1_000,
    }),
  ])
  render(<JobCenterPanel />)
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("tab", { name: /History/ }))
  expect(screen.queryByText("Write the hello script")).not.toBeInTheDocument()
})

// Compact sits among the mobile app bar's ghost icon buttons, so it takes their
// tone and box; only the status-bar trigger stays muted.
it("compact trigger matches the app bar's icon buttons", () => {
  const { unmount } = render(<JobCenterPanel compact />)
  const compact = screen.getByTestId("status-job-center")
  expect(compact).toHaveClass("touch-target", "justify-center")
  expect(compact).not.toHaveClass("text-muted-foreground")
  unmount()
  render(<JobCenterPanel />)
  expect(screen.getByTestId("status-job-center")).toHaveClass("text-muted-foreground")
})

// The mobile app bar drops an idle briefcase and opens the sheet from its ⋮
// menu instead, so the trigger comes and goes with the work it counts.
describe("hideIdleTrigger", () => {
  it("drops the trigger while nothing is counted and reports idle", async () => {
    useClientLiveQuery.mockReturnValue([])
    const onIdleChange = jest.fn()
    render(<JobCenterPanel compact hideIdleTrigger onIdleChange={onIdleChange} />)
    expect(screen.queryByTestId("status-job-center")).not.toBeInTheDocument()
    await waitFor(() => expect(listBackgroundJobs).toHaveBeenCalled())
    expect(onIdleChange).toHaveBeenLastCalledWith(true)
  })

  it("keeps the trigger while there is work and reports busy", () => {
    const onIdleChange = jest.fn()
    render(<JobCenterPanel compact hideIdleTrigger onIdleChange={onIdleChange} />)
    expect(screen.getByTestId("status-job-center")).toBeInTheDocument()
    expect(onIdleChange).toHaveBeenLastCalledWith(false)
  })

  it("still shows an idle trigger without the flag", () => {
    useClientLiveQuery.mockReturnValue([])
    render(<JobCenterPanel compact />)
    expect(screen.getByTestId("status-job-center")).toBeInTheDocument()
  })

  it("opens from its host while the trigger is away, and reports closing", async () => {
    useClientLiveQuery.mockReturnValue([])
    const onOpenChange = jest.fn()
    const user = userEvent.setup()
    const { rerender } = render(
      <JobCenterPanel compact hideIdleTrigger open={false} onOpenChange={onOpenChange} />
    )
    expect(screen.queryByRole("heading", { name: "Job Center" })).not.toBeInTheDocument()
    rerender(<JobCenterPanel compact hideIdleTrigger open onOpenChange={onOpenChange} />)
    expect(screen.getByRole("heading", { name: "Job Center" })).toBeInTheDocument()
    await user.keyboard("{Escape}")
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })
})

// On a phone the panel is a side sheet in the app bar: no swipe-to-dismiss, so
// its close button, Escape and the Android back button are the ways out.
it("closes from its close button, from Escape and from the Android back button", async () => {
  const user = userEvent.setup()
  render(<JobCenterPanel compact />)

  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("button", { name: "Close" }))
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())

  await user.click(screen.getByTestId("status-job-center"))
  await user.keyboard("{Escape}")
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())

  await user.click(screen.getByTestId("status-job-center"))
  let consumed = false
  act(() => {
    consumed = dismissTopmostOverlayOnBack()
  })
  expect(consumed).toBe(true)
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
})

it("collects, cancels, and clears settled renderer tasks", async () => {
  const user = userEvent.setup()
  render(<JobCenterPanel />)

  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByTestId("job-cancel-run-live"))
  expect(cancelSubagentRun).toHaveBeenCalledWith("run-live", { backgrounded: true })
  expect(toastSuccess).toHaveBeenCalled()

  await user.click(screen.getByRole("tab", { name: /History/ }))
  await user.click(screen.getByTestId("job-collect-run-done"))
  await waitFor(() => expect(collectRendererBackgroundResult).toHaveBeenCalledWith("run-done"))

  await user.click(screen.getByRole("button", { name: "Clear settled" }))
  expect(clearSettledBackgroundTasks).toHaveBeenCalledWith({ host: "renderer" })
})

it("shows empty states when no renderer tasks are journaled", async () => {
  const user = userEvent.setup()
  useClientLiveQuery.mockReturnValue([])

  render(<JobCenterPanel />)

  await user.click(screen.getByTestId("status-job-center"))

  expect(screen.getByText("No active background jobs")).toBeInTheDocument()

  await user.click(screen.getByRole("tab", { name: /History/ }))

  expect(screen.getByText("No background history")).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Clear settled" })).toBeDisabled()
})

it("surfaces collect and cancel failure states", async () => {
  const user = userEvent.setup()
  useClientLiveQuery.mockReturnValue([
    row({ runId: "run-live", subagentId: "reviewer", status: "running" }),
    row({ runId: "run-missing", subagentId: "writer", status: "done", resultText: "done" }),
    row({ runId: "run-error", subagentId: "qa", status: "error", error: "stored error" }),
    row({ runId: "run-throw", subagentId: "ops", status: "done", resultText: "throws" }),
  ])
  cancelSubagentRun.mockResolvedValueOnce(false)
  collectRendererBackgroundResult
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({
      text: "Collected failure",
      channel: "text",
      toolsAvailable: false,
      runId: "run-error",
      finishReason: "error",
    })
    .mockRejectedValueOnce(new Error("network down"))

  render(<JobCenterPanel />)

  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByTestId("job-cancel-run-live"))
  expect(toastError).toHaveBeenCalledWith("This background run is no longer cancellable.")

  await user.click(screen.getByRole("tab", { name: /History/ }))
  await user.click(screen.getByTestId("job-collect-run-missing"))
  await user.click(screen.getByTestId("job-collect-run-error"))
  await user.click(screen.getByTestId("job-collect-run-throw"))

  await waitFor(() => expect(collectRendererBackgroundResult).toHaveBeenCalledTimes(3))
  expect(toastError).toHaveBeenCalledWith("That background run is no longer available.")
  expect(toastError).toHaveBeenCalledWith("Collected failure")
  expect(toastError).toHaveBeenCalledWith("Could not collect background result: network down")
})

it("says that a paused run has no result to collect yet", async () => {
  const user = userEvent.setup()
  collectRendererBackgroundResult.mockResolvedValueOnce({
    text: "which branch?",
    channel: "external",
    toolsAvailable: false,
    runId: "run-live",
    finishReason: "waiting",
  })
  render(<JobCenterPanel />)
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByTestId("job-collect-run-live"))
  await waitFor(() =>
    expect(toastInfo).toHaveBeenCalledWith(
      "This run is waiting for your answer. Its result comes after that."
    )
  )
  expect(toastSuccess).not.toHaveBeenCalled()
})

it("shows live executions under the Running tab and counts them in the badge", async () => {
  const user = userEvent.setup()
  runningCount = 2

  render(<JobCenterPanel />)

  // Badge = 3 journal records + 2 live runs.
  expect(screen.getByTestId("status-job-center")).toHaveTextContent("5")

  await user.click(screen.getByTestId("status-job-center"))

  // Running is the default tab when live activity exists → monitor is visible.
  expect(screen.getByTestId("execution-monitor-panel")).toBeInTheDocument()
  expect(screen.getByRole("tab", { name: /Running/ })).toBeInTheDocument()
})

function supervisedJob(status = "running") {
  return {
    id: "job-1",
    command: "pnpm build",
    cwd: "/workspace",
    owner: { kind: "session", sessionId: "session-1" },
    status,
    startedAtMs: Date.now() - 2_000,
    totalOutputBytes: 42,
    droppedOutputBytes: 0,
  }
}

async function openSupervisorControls(user = userEvent.setup()) {
  listBackgroundJobs.mockResolvedValue([supervisedJob()])
  listBackgroundMonitors.mockResolvedValue([
    {
      id: "monitor-1",
      condition: { kind: "jobExit", jobId: "job-1" },
      owner: { kind: "app" },
      status: "waiting",
      createdAtMs: Date.now(),
    },
  ])

  render(<JobCenterPanel />)
  await waitFor(() => expect(listBackgroundJobs).toHaveBeenCalled())
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("tab", { name: /Processes/ }))

  return user
}

it("shows supervised jobs and monitors with log and cancellation controls", async () => {
  const user = await openSupervisorControls()
  expect(screen.getByText("pnpm build")).toBeInTheDocument()
  expect(screen.getByText("jobExit")).toBeInTheDocument()

  await user.click(screen.getByRole("button", { name: "Log" }))
  await waitFor(() => expect(screen.getByText("build ready")).toBeInTheDocument())

  await user.click(screen.getByRole("button", { name: "Stop" }))
  expect(killBackgroundJob).toHaveBeenCalledWith("job-1")
  expect(toastSuccess).toHaveBeenCalledWith("Background job stopped.")

  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(cancelBackgroundMonitor).toHaveBeenCalledWith("monitor-1")
  expect(toastSuccess).toHaveBeenCalledWith("Monitor cancelled.")
})

it("shows when a detached job is stopped and lets the user extend it", async () => {
  const user = userEvent.setup()
  const [first, extended] = [Date.UTC(2027, 0, 1, 8), Date.UTC(2027, 0, 2, 8)]
  const detached = { ...supervisedJob(), owner: { kind: "app" }, expiresAtMs: first }
  listBackgroundJobs.mockResolvedValue([detached, { ...supervisedJob(), id: "job-2" }])
  render(<JobCenterPanel />)
  await waitFor(() => expect(listBackgroundJobs).toHaveBeenCalled())
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("tab", { name: /Processes/ }))
  // The job of a conversation has no time limit.
  expect(screen.getAllByText(/^Stops:/)).toHaveLength(1)
  expect(screen.getByText(`Stops: ${new Date(first).toISOString()}`)).toBeInTheDocument()

  extendBackgroundJob.mockRejectedValueOnce(new Error("not running"))
  await user.click(screen.getByRole("button", { name: "Extend 24 hours" }))
  expect(toastError).toHaveBeenCalledWith("Could not extend the job: not running")

  extendBackgroundJob.mockResolvedValueOnce(extended)
  listBackgroundJobs.mockResolvedValue([{ ...detached, expiresAtMs: extended }])
  await user.click(screen.getByRole("button", { name: "Extend 24 hours" }))
  expect(extendBackgroundJob).toHaveBeenLastCalledWith("job-1")
  expect(toastSuccess).toHaveBeenCalledWith(
    `The job can run until ${new Date(extended).toISOString()}.`
  )
  expect(await screen.findByText(`Stops: ${new Date(extended).toISOString()}`)).toBeInTheDocument()
})

it("does not announce a stop after a natural exit or unconfirmed cancellation", async () => {
  const user = await openSupervisorControls()
  killBackgroundJob.mockResolvedValueOnce({ status: "exited" })
  cancelBackgroundMonitor.mockResolvedValueOnce({ status: "waiting" })
  await user.click(screen.getByRole("button", { name: "Stop" }))
  expect(toastInfo).toHaveBeenCalledWith("It had already finished before the stop request.")
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(toastError).toHaveBeenCalledWith(
    "The host has not confirmed the stop. Check the latest status."
  )
  expect(toastSuccess).not.toHaveBeenCalled()
})

function sshJob(overrides: Record<string, unknown> = {}) {
  return {
    id: "ssh-job-1",
    sessionId: "session-1",
    command: "make test",
    cwd: "/srv/app",
    label: "Chat command",
    host: "me@10.0.0.5",
    status: "running",
    exitCode: null,
    signal: null,
    startedAtMs: Date.now() - 2_000,
    endedAtMs: null,
    totalOutputBytes: 7,
    firstRetainedOffset: 0,
    stopping: false,
    stopConfirmed: null,
    detail: null,
    hostKeyFingerprint: "SHA256:x",
    transport: "russh",
    ...overrides,
  }
}

describe("commands on SSH hosts", () => {
  it("lists a running one with its host, shows its tail, and stops it through the registry", async () => {
    tauriDesktop = true
    listSshExecJobs.mockResolvedValue([sshJob()])
    const user = userEvent.setup()
    render(<JobCenterPanel />)
    await waitFor(() => expect(listSshExecJobs).toHaveBeenCalledWith())
    // It counts like any process (three journaled tasks plus this one), and
    // opens the sheet on the Processes tab.
    await waitFor(() => expect(screen.getByTestId("status-job-center")).toHaveTextContent("4"))
    await user.click(screen.getByTestId("status-job-center"))
    expect(screen.getByRole("tab", { name: /Processes/ })).toHaveAttribute("aria-selected", "true")

    const row = screen.getByTestId("ssh-job-row")
    expect(row).toHaveTextContent("Chat command")
    expect(row).toHaveTextContent("make test")
    expect(row).toHaveTextContent("SSH · me@10.0.0.5")
    expect(row).toHaveTextContent("/srv/app")
    expect(screen.getByRole("heading", { name: "Commands on SSH hosts" })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Log" }))
    expect(readSshExecJobTail).toHaveBeenCalledWith(expect.objectContaining({ id: "ssh-job-1" }))
    await waitFor(() => expect(row).toHaveTextContent("tick-1"))

    await user.click(screen.getByRole("button", { name: "Stop" }))
    expect(cancelSshExec).toHaveBeenCalledWith("ssh-job-1")
    expect(killBackgroundJob).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith("Stopping the command on me@10.0.0.5.")
    )
  })

  it("says so when the command had already ended, and shows a stop the host never confirmed", async () => {
    tauriDesktop = true
    listSshExecJobs.mockResolvedValue([
      sshJob(),
      sshJob({
        id: "ssh-job-2",
        label: null,
        command: "tail -f log",
        status: "killed",
        endedAtMs: Date.now(),
        stopConfirmed: false,
      }),
      sshJob({
        id: "ssh-job-3",
        label: null,
        command: "deploy",
        status: "failed",
        endedAtMs: Date.now(),
        detail: "the server refused the command",
      }),
    ])
    cancelSshExec.mockResolvedValue(false)
    const user = userEvent.setup()
    render(<JobCenterPanel />)
    await waitFor(() => expect(listSshExecJobs).toHaveBeenCalled())
    await user.click(screen.getByTestId("status-job-center"))

    const rows = screen.getAllByTestId("ssh-job-row")
    expect(rows).toHaveLength(3)
    expect(rows[1]).toHaveTextContent(
      "me@10.0.0.5 did not confirm that it ended. Without a terminal it can keep running until it next writes output."
    )
    expect(rows[2]).toHaveTextContent("the server refused the command")
    // Only the running one can be stopped.
    expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1)
    await user.click(screen.getByRole("button", { name: "Stop" }))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("That command is no longer running.")
    )
  })

  it("shows Stopping, and no second Stop, while a stop is under way", async () => {
    tauriDesktop = true
    listSshExecJobs.mockResolvedValue([sshJob({ stopping: true })])
    const user = userEvent.setup()
    render(<JobCenterPanel />)
    await waitFor(() => expect(listSshExecJobs).toHaveBeenCalled())
    await user.click(screen.getByTestId("status-job-center"))
    expect(screen.getByTestId("ssh-job-row")).toHaveTextContent("Stopping")
    expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled()
  })

  it("asks no registry off the desktop, and keeps the Host's rows when the registry fails", async () => {
    render(<JobCenterPanel />)
    await waitFor(() => expect(listBackgroundJobs).toHaveBeenCalled())
    expect(listSshExecJobs).not.toHaveBeenCalled()
    cleanup()

    tauriDesktop = true
    listSshExecJobs.mockRejectedValue(new Error("ipc down"))
    listBackgroundJobs.mockResolvedValue([
      {
        id: "job-1",
        command: "pnpm build",
        cwd: "/workspace",
        owner: { kind: "session", sessionId: "session-1" },
        status: "running",
        startedAtMs: Date.now() - 2_000,
        totalOutputBytes: 42,
        droppedOutputBytes: 0,
      },
    ])
    const user = userEvent.setup()
    render(<JobCenterPanel />)
    await waitFor(() => expect(listSshExecJobs).toHaveBeenCalled())
    await user.click(screen.getByTestId("status-job-center"))
    expect(screen.getByText("pnpm build")).toBeInTheDocument()
    expect(screen.queryByTestId("ssh-job-row")).not.toBeInTheDocument()
  })
})

// The Job Center is the only surface that can stop these processes, and its
// owner label was a bare task id. "scheduledTask xR9k2…" is not something a
// user can act on, and there was no way back to the schedule that started it.
describe("processes that did not stop", () => {
  const left = {
    subsystem: "codeServer",
    id: "left:4242",
    name: "code-server 127.0.0.1:43117",
    pid: 4242,
    status: "unconfirmed",
    canKill: true,
    canRestart: false,
    detail: "/work/proj",
  }

  it("lists one of the last run and stops it", async () => {
    const user = userEvent.setup()
    tauriDesktop = true
    listUnconfirmedProcesses.mockResolvedValue([left])
    render(<JobCenterPanel />)
    // Counted with the three runs while the sheet is shut.
    await waitFor(() => expect(screen.getByTestId("status-job-center")).toHaveTextContent("4"))
    await user.click(screen.getByTestId("status-job-center"))
    const section = screen.getByRole("region", { name: "Processes that may still run" })
    expect(section).toHaveTextContent("code-server 127.0.0.1:43117")
    expect(section).toHaveTextContent("Pro IDE (code-server)")
    expect(section).toHaveTextContent("/work/proj")
    expect(section).toHaveTextContent("Process ID: 4242")

    listUnconfirmedProcesses.mockResolvedValue([])
    await user.click(within(section).getByRole("button", { name: "Stop" }))
    expect(controlManagedProcess).toHaveBeenCalledWith("codeServer", "left:4242", "kill")
    expect(toastSuccess).toHaveBeenCalledWith('"code-server 127.0.0.1:43117" has ended.')
    await waitFor(() => expect(screen.queryByTestId("left-process-row")).not.toBeInTheDocument())
  })

  it("keeps one that still runs, and says so", async () => {
    const user = userEvent.setup()
    tauriDesktop = true
    listUnconfirmedProcesses.mockResolvedValue([left])
    controlManagedProcess.mockRejectedValue(new Error("process 4242 still runs"))
    render(<JobCenterPanel />)
    await user.click(screen.getByTestId("status-job-center"))
    const row = await screen.findByTestId("left-process-row")
    await user.click(within(row).getByRole("button", { name: "Stop" }))
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("still runs"))
    expect(screen.getByTestId("left-process-row")).toBeInTheDocument()
    expect(within(row).getByRole("button", { name: "Stop" })).toBeEnabled()
  })

  it("leaves the other rows alone when they cannot be read", async () => {
    tauriDesktop = true
    listUnconfirmedProcesses.mockRejectedValue(new Error("no registry"))
    listSshExecJobs.mockResolvedValue([])
    render(<JobCenterPanel />)
    await waitFor(() => expect(listUnconfirmedProcesses).toHaveBeenCalled())
    expect(screen.getByTestId("status-job-center")).toHaveTextContent("3")
  })
})

it("names a scheduled task that owns a job, and links back to its schedule", async () => {
  const user = userEvent.setup()
  resolveScheduledTaskNames.mockResolvedValue(
    new Map([["owner-key", { id: "task-7", name: "Nightly build" }]])
  )
  listBackgroundJobs.mockResolvedValue([
    {
      id: "job-1",
      command: "pnpm build",
      cwd: "/workspace",
      owner: { kind: "scheduledTask", taskId: "owner-key" },
      status: "running",
      startedAtMs: Date.now() - 2_000,
      totalOutputBytes: 0,
      droppedOutputBytes: 0,
    },
  ])

  render(<JobCenterPanel />)
  await waitFor(() => expect(listBackgroundJobs).toHaveBeenCalled())
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("tab", { name: /Processes/ }))

  const owner = await screen.findByTestId("job-owner-scheduled-task")
  await waitFor(() => expect(owner).toHaveTextContent("Nightly build"))

  resolveScheduledTaskNames.mockResolvedValueOnce(new Map())
  await user.click(owner)
  expect(selectTask).not.toHaveBeenCalled()
  await user.click(owner)
  // Selection is store state on /scheduler rather than a URL param, so it has
  // to be set before the navigation, not after.
  await waitFor(() => expect(selectTask).toHaveBeenCalledWith("task-7"))
  expect(pushMock).toHaveBeenCalledWith("/scheduler")
})

it("falls back to the task id when the schedule is gone", async () => {
  const user = userEvent.setup()
  // An orphan process outliving its schedule is exactly when this list earns
  // its keep, so the row must not disappear with the name.
  resolveScheduledTaskNames.mockResolvedValue(new Map())
  listBackgroundJobs.mockResolvedValue([
    {
      id: "job-1",
      command: "pnpm build",
      cwd: "/workspace",
      owner: { kind: "scheduledTask", taskId: "task-gone" },
      status: "running",
      startedAtMs: Date.now(),
      totalOutputBytes: 0,
      droppedOutputBytes: 0,
    },
  ])

  render(<JobCenterPanel />)
  await waitFor(() => expect(listBackgroundJobs).toHaveBeenCalled())
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("tab", { name: /Processes/ }))

  expect(await screen.findByTestId("job-owner-scheduled-task")).toHaveTextContent("task-gone")
  expect(screen.getByTestId("job-owner-scheduled-task")).toBeDisabled()
  await user.click(screen.getByTestId("job-owner-scheduled-task"))
  expect(selectTask).not.toHaveBeenCalled()
  expect(pushMock).not.toHaveBeenCalled()
})

it("defaults to the Active tab and reaches Running on demand when nothing is live", async () => {
  const user = userEvent.setup()
  runningCount = 0

  render(<JobCenterPanel />)

  await user.click(screen.getByTestId("status-job-center"))

  // No live runs → Active is default, monitor not mounted until its tab is opened.
  expect(screen.queryByTestId("execution-monitor-panel")).not.toBeInTheDocument()

  await user.click(screen.getByRole("tab", { name: /Running/ }))
  expect(screen.getByTestId("execution-monitor-panel")).toBeInTheDocument()
})

it("reports clear-settled failures", async () => {
  const user = userEvent.setup()
  clearSettledBackgroundTasks.mockRejectedValueOnce(new Error("locked"))

  render(<JobCenterPanel />)

  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("button", { name: "Clear settled" }))

  await waitFor(() =>
    expect(toastError).toHaveBeenCalledWith("Could not clear settled jobs: locked")
  )
})

it("routes cancellation by kind and mode", async () => {
  const user = userEvent.setup()
  useClientLiveQuery.mockReturnValue([
    row({ runId: "run-fg", mode: "foreground", status: "running" }),
    row({ runId: "run-plugin", kind: "plugin-agent", status: "running", pluginId: "p1" }),
  ])
  render(<JobCenterPanel />)
  await user.click(screen.getByTestId("status-job-center"))

  await user.click(screen.getByTestId("job-cancel-run-fg"))
  expect(cancelSubagentRun).toHaveBeenCalledWith("run-fg", { backgrounded: false })
  expect(cancelChildRun).not.toHaveBeenCalled()

  await user.click(screen.getByTestId("job-cancel-run-plugin"))
  expect(cancelChildRun).toHaveBeenCalledWith("run-plugin")
})

it("hides Collect for foreground rows and shows kind/mode badges", async () => {
  const user = userEvent.setup()
  useClientLiveQuery.mockReturnValue([
    row({
      runId: "run-fg-done",
      mode: "foreground",
      status: "done",
      settledAt: Date.now(),
      resultText: "ok",
    }),
  ])
  render(<JobCenterPanel />)
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("tab", { name: /History/ }))

  expect(screen.queryByTestId("job-collect-run-fg-done")).toBeNull()
  expect(screen.getByText("Foreground")).toBeInTheDocument()
  expect(screen.getByText("Subagent")).toBeInTheDocument()
})

it("re-runs an interrupted row and shows a pending-delivery chip", async () => {
  const user = userEvent.setup()
  useClientLiveQuery.mockReturnValue([
    row({
      runId: "run-int",
      status: "interrupted",
      settledAt: Date.now(),
      error: "crashed",
    }),
    row({
      runId: "run-pending",
      status: "done",
      settledAt: Date.now(),
      resultText: "done",
      deliveryState: "pending",
    }),
  ])
  render(<JobCenterPanel />)
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("tab", { name: /History/ }))

  expect(screen.getByTestId("job-pending-delivery-run-pending")).toBeInTheDocument()
  await user.click(screen.getByTestId("job-rerun-run-int"))
  await waitFor(() =>
    expect(redispatchBackgroundRun).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-int" }),
      { kind: "manual" }
    )
  )
  expect(toastSuccess).toHaveBeenCalled()
})

it("shows live token + tool telemetry for a running subagent row", async () => {
  const user = userEvent.setup()
  liveSubAgent = { tokenUsage: { totalTokens: 1234 }, toolUses: 7 }
  render(<JobCenterPanel />)
  await user.click(screen.getByTestId("status-job-center"))

  expect(screen.getByTestId("job-tokens-run-live").textContent).toMatch(/1234/)
  expect(screen.getByTestId("job-tools-run-live").textContent).toMatch(/7/)
})

/**
 * The job bridge already projects this row onto `kind: "job"` in the run
 * journal, so its timeline, changes, tests and approvals live in the cockpit.
 * This link is what keeps the sheet from growing a second, thinner copy.
 */
it("deep-links a task into the cockpit under its projected run id", async () => {
  const user = userEvent.setup()
  render(<JobCenterPanel />)
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(await screen.findByTestId("job-open-run-run-live"))
  expect(pushMock).toHaveBeenCalledWith("/agent-runs?run=execution%3Ajob%3Arun-live")
})

/**
 * This panel is mounted in the status bar and the mobile shell for the whole
 * life of the app, and its sheet is shut for nearly all of it. The supervisor
 * refresh is two native IPC calls; at the open-panel cadence it used to fire
 * every two seconds, forever, for a number in a status bar.
 */
describe("polling is scoped to the sheet", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })
  afterEach(() => {
    cleanup()
    jest.runOnlyPendingTimers()
    jest.useRealTimers()
  })

  it.each([false, true])(
    "pauses hidden supervisor reads and resumes immediately (open=%s)",
    async (open) => {
      tauriDesktop = true
      const visibility = jest.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
      // jsdom does not derive one from the other, and the two timers read one each.
      const hidden = jest
        .spyOn(document, "hidden", "get")
        .mockImplementation(() => document.visibilityState === "hidden")
      const { unmount } = render(<JobCenterPanel open={open} />)
      try {
        await act(async () => jest.advanceTimersByTimeAsync(0))
        expect(listSshExecJobs).toHaveBeenCalledTimes(1)
        const elapsed = open ? screen.getByText(/^Elapsed:/).textContent : null
        act(() => {
          visibility.mockReturnValue("hidden")
          document.dispatchEvent(new Event("visibilitychange"))
        })
        await act(async () => jest.advanceTimersByTimeAsync(90_000))
        if (open) expect(screen.getByText(/^Elapsed:/).textContent).toBe(elapsed)
        for (const read of [listBackgroundJobs, listBackgroundMonitors, listSshExecJobs]) {
          expect(read).toHaveBeenCalledTimes(1)
        }
        act(() => {
          visibility.mockReturnValue("visible")
          document.dispatchEvent(new Event("visibilitychange"))
        })
        await act(async () => jest.advanceTimersByTimeAsync(1_000))
        expect(listSshExecJobs).toHaveBeenCalledTimes(2)
        if (open) expect(screen.getByText(/^Elapsed:/).textContent).not.toBe(elapsed)
      } finally {
        unmount()
        hidden.mockRestore()
        visibility.mockRestore()
      }
    }
  )

  it.each([
    ["supervisor", "success"],
    ["supervisor", "failure"],
    ["SSH", "success"],
    ["SSH", "failure"],
  ])("T044 ignores a stale %s poll (%s) after a confirmed stop", async (source, outcome) => {
    tauriDesktop = true
    const user = await openSupervisorControls(
      userEvent.setup({ advanceTimers: jest.advanceTimersByTime })
    )
    const read = source === "SSH" ? listSshExecJobs : listBackgroundJobs
    const before = read.mock.calls.length
    let finish!: () => void
    read.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        finish = () => {
          if (outcome === "failure") reject(new Error("older request failed"))
          else resolve(source === "SSH" ? [] : [supervisedJob()])
        }
      })
    )
    await act(async () => jest.advanceTimersByTimeAsync(2_000))
    expect(read).toHaveBeenCalledTimes(before + 1)
    listBackgroundJobs.mockResolvedValue([supervisedJob("killed")])
    listBackgroundMonitors.mockResolvedValue([])
    listSshExecJobs.mockResolvedValue([sshJob({ status: "killed" })])
    await user.click(screen.getByRole("button", { name: "Stop" }))
    await act(async () => jest.advanceTimersByTimeAsync(0))
    expect(killBackgroundJob).toHaveBeenCalledWith("job-1")
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument()
    expect(screen.getByTestId("ssh-job-row")).toBeInTheDocument()
    const readsAfterStop = listSshExecJobs.mock.calls.length
    await act(async () => finish())
    expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument()
    expect(screen.getByText("pnpm build")).toBeInTheDocument()
    expect(screen.getByTestId("ssh-job-row")).toBeInTheDocument()
    expect(listSshExecJobs).toHaveBeenCalledTimes(readsAfterStop)
  })

  it("drops a late supervisor read before it can start a stale SSH lookup", async () => {
    tauriDesktop = true
    let finish!: () => void
    listBackgroundJobs.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve([])
      })
    )
    const visibility = jest.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    const { unmount } = render(<JobCenterPanel open />)
    try {
      await act(async () => jest.advanceTimersByTimeAsync(6_000))
      expect(listBackgroundJobs).toHaveBeenCalledTimes(1)
      expect(listSshExecJobs).not.toHaveBeenCalled()
      for (const state of ["hidden", "visible"] as const) {
        act(() => {
          visibility.mockReturnValue(state)
          document.dispatchEvent(new Event("visibilitychange"))
        })
      }
      await act(async () => jest.advanceTimersByTimeAsync(0))
      expect(listSshExecJobs).toHaveBeenCalledTimes(1)
      await act(async () => finish())
      expect(listSshExecJobs).toHaveBeenCalledTimes(1)
    } finally {
      unmount()
      visibility.mockRestore()
    }
  })

  it("falls back to a slow heartbeat while the sheet is shut", async () => {
    render(<JobCenterPanel />)
    // The mount pass still runs: the trigger's badge counts supervisor rows.
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    const afterMount = listBackgroundJobs.mock.calls.length
    expect(afterMount).toBe(1)

    // Ten seconds of a closed panel — five passes at the old cadence.
    await act(async () => {
      jest.advanceTimersByTime(10_000)
    })
    expect(listBackgroundJobs.mock.calls.length).toBe(afterMount)

    await act(async () => {
      jest.advanceTimersByTime(25_000)
    })
    expect(listBackgroundJobs.mock.calls.length).toBeGreaterThan(afterMount)
  })

  it("polls at the watching cadence once the sheet is open", async () => {
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime })
    render(<JobCenterPanel />)
    await act(async () => {
      jest.advanceTimersByTime(0)
    })

    await user.click(screen.getByTestId("status-job-center"))
    // Opening re-arms the effect, so a pass fires immediately.
    await act(async () => {
      jest.advanceTimersByTime(0)
    })
    const afterOpen = listBackgroundJobs.mock.calls.length

    // Let each native read settle before advancing to the next poll.
    await act(async () => jest.advanceTimersByTimeAsync(4_000))
    expect(listBackgroundJobs.mock.calls.length).toBeGreaterThanOrEqual(afterOpen + 2)
  })
})

it("waits for durable cancellation before showing a success toast", async () => {
  let resolve!: (value: boolean) => void
  cancelSubagentRun.mockReturnValueOnce(
    new Promise<boolean>((done) => {
      resolve = done
    })
  )
  const user = userEvent.setup()
  render(<JobCenterPanel />)
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByTestId("job-cancel-run-live"))
  expect(toastSuccess).not.toHaveBeenCalled()
  await act(async () => {
    resolve(false)
  })
  expect(toastSuccess).not.toHaveBeenCalled()
  expect(toastError).toHaveBeenCalled()
})

it("shows and stops what an ended background job left running", async () => {
  const user = userEvent.setup()
  useClientLiveQuery.mockReturnValue([])
  const job = {
    id: "job-1",
    command: "pnpm dev",
    cwd: "/work",
    owner: { kind: "app" },
    status: "exited",
    exitCode: 0,
    startedAtMs: 1_000,
    endedAtMs: 2_000,
    totalOutputBytes: 0,
    droppedOutputBytes: 0,
  }
  listBackgroundJobs.mockResolvedValue([
    { ...job, processGroupRunning: true },
    { ...job, id: "job-2", command: "make", processGroupRunning: false },
  ])
  listBackgroundMonitors.mockResolvedValue([])
  killBackgroundJob.mockResolvedValue({ ...job, stopInitiated: true })
  render(<JobCenterPanel />)
  await waitFor(() => expect(screen.getByTestId("status-job-center")).toHaveTextContent("2"))
  await user.click(screen.getByTestId("status-job-center"))
  await user.click(screen.getByRole("tab", { name: /Processes/ }))
  expect(screen.getAllByText("Child processes still running")).toHaveLength(1)
  // Only the first has something to stop.
  await user.click(screen.getByRole("button", { name: "Stop" }))
  expect(killBackgroundJob).toHaveBeenCalledWith("job-1")
})

describe("persistent processes of plugins", () => {
  afterEach(() => {
    usePersistentProcessStore.setState({ records: {} })
    tauriDesktop = false
  })
  const put = (...records: ReturnType<typeof processRecord>[]) =>
    usePersistentProcessStore.setState({
      records: Object.fromEntries(records.map((record) => [record.instanceId, record])),
    })

  it("are counted while they run, and listed first", async () => {
    const user = userEvent.setup()
    useClientLiveQuery.mockReturnValue([])
    put(processRecord({ startedAt: Date.now() - 5_000 }))
    render(<JobCenterPanel />)
    const trigger = screen.getByTestId("status-job-center")
    expect(trigger).toHaveTextContent("1")
    await user.click(trigger)
    // A process that runs is what the user most likely came for.
    expect(screen.getByRole("tab", { name: /Processes/ })).toHaveAttribute("data-state", "active")
    expect(screen.getByRole("article", { name: "API" })).toBeInTheDocument()
  })

  it("stay listed and counted while their stop is unconfirmed", async () => {
    const user = userEvent.setup()
    useClientLiveQuery.mockReturnValue([])
    put(
      processRecord({
        state: "failed",
        reason: "stop_unconfirmed",
        endedAt: Date.now() - 25 * 60 * 60_000,
      })
    )
    render(<JobCenterPanel />)
    const trigger = screen.getByTestId("status-job-center")
    expect(trigger).toHaveTextContent("1")
    await user.click(trigger)
    expect(screen.getByRole("button", { name: "Stop again: API" })).toBeInTheDocument()
  })

  it("stay for a day after their end, without a count", async () => {
    const user = userEvent.setup()
    useClientLiveQuery.mockReturnValue([])
    const hour = 60 * 60_000
    const ended = (instanceId: string, label: string, ago: number) =>
      processRecord({ instanceId, label, state: "exited", endedAt: Date.now() - ago })
    put(ended("i1", "Recent", hour), ended("i2", "Long ago", 25 * hour))
    const idle = jest.fn()
    render(<JobCenterPanel onIdleChange={idle} />)
    expect(idle).toHaveBeenLastCalledWith(true)
    await user.click(screen.getByTestId("status-job-center"))
    await user.click(screen.getByRole("tab", { name: /Processes/ }))
    expect(screen.getByRole("article", { name: "Recent" })).toBeInTheDocument()
    expect(screen.queryByRole("article", { name: "Long ago" })).not.toBeInTheDocument()
  })

  it("are read again with the other rows on a desktop, because a removed one raises no event", async () => {
    tauriDesktop = true
    listSshExecJobs.mockResolvedValue([])
    render(<JobCenterPanel />)
    await waitFor(() => expect(listSshExecJobs).toHaveBeenCalled())
    // Once when it was mounted, and once with the poll.
    expect(refreshPersistentProcesses.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})
