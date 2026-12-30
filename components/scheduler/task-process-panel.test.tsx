/** @jest-environment jsdom */
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import scheduler from "@/i18n/messages/en/scheduler.json"

import { TaskProcessPanel } from "./task-process-panel"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import type { TaskProcesses } from "@/lib/scheduler/task-processes"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }))

beforeEach(() => {
  jest.clearAllMocks()
})

const messages = { scheduler }

function renderPanel(props: Partial<React.ComponentProps<typeof TaskProcessPanel>> = {}) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TaskProcessPanel
        taskId="task-1"
        taskType="background-command"
        createdAt={new Date(1)}
        loadProcesses={async () => ({ supported: true, jobs: [], monitors: [] })}
        {...props}
      />
    </NextIntlClientProvider>
  )
}

const job = (overrides: Record<string, unknown> = {}) => ({
  id: "job-1",
  command: "pnpm build",
  cwd: "/repo",
  owner: { kind: "scheduledTask", taskId: "task-1" },
  status: "running",
  pid: 4242,
  startedAtMs: 1,
  totalOutputBytes: 0,
  droppedOutputBytes: 0,
  ...overrides,
})

const monitor = (overrides: Record<string, unknown> = {}) => ({
  id: "mon-1",
  condition: { kind: "jobExit", jobId: "job-1" },
  owner: { kind: "scheduledTask", taskId: "task-1" },
  status: "waiting",
  createdAtMs: 1,
  ...overrides,
})

// An empty "Processes" heading under every chat task would be noise, and worse,
// it would imply the question had been asked and answered for a task type that
// can never have one.
it("renders nothing for a task type that cannot spawn a process", async () => {
  const loadProcesses = jest.fn()
  renderPanel({ taskType: "chat", loadProcesses })

  await waitFor(() => expect(screen.queryByTestId("task-process-panel")).not.toBeInTheDocument())
  expect(loadProcesses).not.toHaveBeenCalled()
})

it("lists a running job with its PID and a stop button", async () => {
  renderPanel({
    loadProcesses: async () => ({ supported: true, jobs: [job()], monitors: [] }) as TaskProcesses,
  })

  expect(await screen.findByTestId("task-process-job")).toBeInTheDocument()
  expect(screen.getByText("pnpm build")).toBeInTheDocument()
  // The PID is the reason to render this at all: it is what a user needs to
  // find the process outside the app.
  expect(screen.getByText(/PID 4242/)).toBeInTheDocument()
  expect(screen.getByTestId("task-process-kill")).toBeInTheDocument()
})

it("offers no stop button on a job that already exited", async () => {
  renderPanel({
    loadProcesses: async () =>
      ({
        supported: true,
        jobs: [job({ status: "exited", exitCode: 0 })],
        monitors: [],
      }) as TaskProcesses,
  })

  expect(await screen.findByTestId("task-process-job")).toBeInTheDocument()
  expect(screen.queryByTestId("task-process-kill")).not.toBeInTheDocument()
  expect(screen.getByText(/exit 0/)).toBeInTheDocument()
})

it("kills the job it names when Stop is pressed", async () => {
  const onKillJob = jest
    .fn()
    .mockResolvedValue({ id: "job-1", status: "killed", stopInitiated: true })
  renderPanel({
    loadProcesses: async () => ({ supported: true, jobs: [job()], monitors: [] }) as TaskProcesses,
    onKillJob,
  })

  await userEvent.click(await screen.findByTestId("task-process-kill"))
  expect(onKillJob).toHaveBeenCalledWith("job-1")
  expect(toast.success).toHaveBeenCalledWith("Stopped")
})

it("T044 reports a job stopped by a different request as already finished", async () => {
  renderPanel({
    loadProcesses: jest.fn().mockResolvedValue({ supported: true, jobs: [job()], monitors: [] }),
    onKillJob: jest.fn().mockResolvedValue({ status: "killed", stopInitiated: false }),
  })
  await userEvent.click(await screen.findByRole("button", { name: "Stop" }))
  expect(toast.info).toHaveBeenCalledWith(messages.scheduler.processes.alreadyFinished)
  expect(toast.success).not.toHaveBeenCalled()
})

it("T044 acknowledges an older host's terminal status without claiming the stop", async () => {
  renderPanel({
    loadProcesses: jest.fn().mockResolvedValue({ supported: true, jobs: [job()], monitors: [] }),
    onKillJob: jest.fn().mockResolvedValue({ status: "killed" }),
  })
  await userEvent.click(await screen.findByRole("button", { name: "Stop" }))
  expect(toast.info).toHaveBeenCalledWith(messages.scheduler.processes.stopSourceUnknown)
  expect(toast.success).not.toHaveBeenCalled()
})

it("T044 distinguishes an earlier monitor cancellation from this request", async () => {
  renderPanel({
    taskType: "monitor",
    loadProcesses: jest
      .fn()
      .mockResolvedValue({ supported: true, jobs: [], monitors: [monitor()] }),
    onCancelMonitor: jest.fn().mockResolvedValue({ status: "cancelled", stopInitiated: false }),
  })
  await userEvent.click(await screen.findByRole("button", { name: "Stop" }))
  expect(toast.info).toHaveBeenCalledWith(messages.scheduler.processes.alreadyFinished)
  expect(toast.success).not.toHaveBeenCalled()
})

it("reports a monitor that fired before cancellation as already finished", async () => {
  renderPanel({
    taskType: "monitor",
    loadProcesses: jest
      .fn()
      .mockResolvedValue({ supported: true, jobs: [], monitors: [monitor()] }),
    onCancelMonitor: jest.fn().mockResolvedValue({ status: "fired" }),
  })
  await userEvent.click(await screen.findByRole("button", { name: "Stop" }))
  expect(toast.info).toHaveBeenCalledWith(messages.scheduler.processes.alreadyFinished)
  expect(toast.success).not.toHaveBeenCalled()
})

it("leaves an unconfirmed stop visible for a retry", async () => {
  renderPanel({
    loadProcesses: jest.fn().mockResolvedValue({ supported: true, jobs: [job()], monitors: [] }),
    onKillJob: jest.fn().mockResolvedValue({ status: "running" }),
  })
  await userEvent.click(await screen.findByRole("button", { name: "Stop" }))
  expect(toast.error).toHaveBeenCalledWith(messages.scheduler.processes.stopUnconfirmed)
  expect(toast.success).not.toHaveBeenCalled()
  expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled()
})

it("does not report a failed refresh as a failed stop", async () => {
  const loadProcesses = jest
    .fn()
    .mockResolvedValueOnce({ supported: true, jobs: [job()], monitors: [] })
    .mockRejectedValue(new Error("offline"))
  renderPanel({
    loadProcesses,
    onKillJob: jest.fn().mockResolvedValue({ status: "killed", stopInitiated: true }),
  })
  await userEvent.click(await screen.findByRole("button", { name: "Stop" }))
  await waitFor(() => expect(loadProcesses).toHaveBeenCalledTimes(2))
  expect(toast.success).toHaveBeenCalledWith("Stopped")
  expect(toast.error).not.toHaveBeenCalled()
})

it("discards a failed stop from the previous account", async () => {
  let reject!: (error: Error) => void
  const pending = new Promise((_, fail) => {
    reject = fail
  })
  renderPanel({
    loadProcesses: jest.fn().mockResolvedValue({ supported: true, jobs: [job()], monitors: [] }),
    onKillJob: jest.fn().mockReturnValue(pending),
  })
  await userEvent.click(await screen.findByRole("button", { name: "Stop" }))
  try {
    await act(async () => {
      activateAccountDatabase("other-account")
      reject(new Error("old account"))
    })
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  } finally {
    await act(async () => clearAccountDatabaseSelection())
  }
})

it.each([{ createdAt: new Date(2) }, { createdAt: new Date(1), processRevision: "new-owner" }])(
  "hides obsolete process controls immediately when a task ID is reused with %o",
  async (next) => {
    const loadProcesses = jest
      .fn()
      .mockResolvedValueOnce({ supported: true, jobs: [job()], monitors: [] })
      .mockImplementation(() => new Promise(() => {}))
    const { rerender } = renderPanel({ loadProcesses })
    expect(await screen.findByTestId("task-process-kill")).toBeInTheDocument()
    rerender(
      <NextIntlClientProvider locale="en" messages={messages}>
        <TaskProcessPanel
          taskId="task-1"
          taskType="background-command"
          {...next}
          loadProcesses={loadProcesses}
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByTestId("task-process-kill")).not.toBeInTheDocument()
    expect(loadProcesses).toHaveBeenLastCalledWith({
      id: "task-1",
      type: "background-command",
      ...next,
    })
  }
)

it("drops the previous account's process controls before the next supervisor poll resolves", async () => {
  const loadProcesses = jest
    .fn()
    .mockResolvedValueOnce({ supported: true, jobs: [job()], monitors: [] })
    .mockImplementation(() => new Promise(() => {}))
  const { unmount } = renderPanel({ loadProcesses })
  try {
    expect(await screen.findByTestId("task-process-kill")).toBeInTheDocument()
    act(() => activateAccountDatabase("account-next"))
    expect(screen.queryByTestId("task-process-kill")).not.toBeInTheDocument()
    expect(loadProcesses).toHaveBeenCalledTimes(2)
  } finally {
    unmount()
    clearAccountDatabaseSelection()
  }
})

it("cancels a waiting monitor without touching the job it watches", async () => {
  const onCancelMonitor = jest
    .fn()
    .mockResolvedValue({ id: "mon-1", status: "cancelled", stopInitiated: true })
  const onKillJob = jest.fn()
  renderPanel({
    loadProcesses: async () =>
      ({ supported: true, jobs: [], monitors: [monitor()] }) as TaskProcesses,
    onCancelMonitor,
    onKillJob,
  })

  await userEvent.click(await screen.findByTestId("task-process-cancel-monitor"))
  expect(onCancelMonitor).toHaveBeenCalledWith("mon-1")
  expect(onKillJob).not.toHaveBeenCalled()
})

// The distinction the panel exists to preserve. On a phone, an empty list
// would read as "the desktop's command finished".
it("says a host cannot answer instead of showing an empty list", async () => {
  renderPanel({
    loadProcesses: async () => ({ supported: false, reason: "No supervisor on this host." }),
  })

  expect(await screen.findByTestId("task-process-unsupported")).toHaveTextContent(
    "No supervisor on this host."
  )
  expect(screen.queryByTestId("task-process-empty")).not.toBeInTheDocument()
})

it("says nothing is running when the host answered with an empty list", async () => {
  renderPanel()

  expect(await screen.findByTestId("task-process-empty")).toBeInTheDocument()
  expect(screen.queryByTestId("task-process-unsupported")).not.toBeInTheDocument()
})

it("keeps rendering when the loader throws", async () => {
  renderPanel({
    loadProcesses: jest.fn().mockRejectedValue(new Error("boom")),
  })

  // No crash, and no half-rendered list. The detail view around it survives.
  await waitFor(() => expect(screen.queryByTestId("task-process-job")).not.toBeInTheDocument())
})
