/**
 * @jest-environment jsdom
 */
import React from "react"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { CallTask } from "@/hooks/voice/use-call-tasks"
import { rememberParkedRequest } from "@/lib/execution/parked-requests"
import { LiveVoiceTaskList } from "./live-voice-task-list"

const send = jest.fn(async (..._args: unknown[]) => ({ ok: true }))
jest.mock("@/hooks/agents/use-agent-task-gesture", () => ({
  useAgentTaskGesture: () => ({ send, remote: false, hostName: "Studio" }),
}))
const withdraw = jest.fn(async (_id: string) => ({ ok: true }))
jest.mock("@/lib/agent-tasks/runtime", () => ({
  withdrawAgentTaskStart: (id: string) => withdraw(id),
}))
const answer = jest.fn(async (..._args: unknown[]) => ({ accepted: true }) as object)
jest.mock("@/lib/execution/run-control-dispatch", () => ({
  dispatchInterruptApproval: (...args: unknown[]) => answer(...args),
}))
jest.mock("@/hooks/use-host-profile", () => ({ useHostProfile: () => "tauri-desktop" }))
const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (text: string) => toastError(text) } }))
jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) =>
    Object.assign(
      (key: string, values?: object) =>
        `${namespace}.${key}${values ? `:${JSON.stringify(values)}` : ""}`,
      { has: () => true }
    ),
}))

const t = (key: string, values?: object) => (values ? `${key}:${JSON.stringify(values)}` : key)

const entry = (task: object = {}, over: Partial<CallTask> = {}): CallTask =>
  ({
    number: 1,
    approvals: [],
    queued: false,
    ...over,
    task: { id: "t1", title: "Tidy the docs", status: "in_progress", latestAttemptNo: 1, ...task },
  }) as CallTask

function show(...tasks: CallTask[]) {
  const onOpen = jest.fn()
  const onLeave = jest.fn()
  const answerStep = jest.fn(async () => "answered" as const)
  const list = (shown: CallTask[]) => (
    <LiveVoiceTaskList
      answerStep={answerStep}
      onLeave={onLeave}
      onOpen={onOpen}
      t={t}
      tasks={shown}
      unread={false}
    />
  )
  const { rerender } = render(list(tasks))
  return { onOpen, onLeave, answerStep, showNow: (...next: CallTask[]) => rerender(list(next)) }
}
const row = (number: number) => within(screen.getByTestId(`live-voice-task-${number}`))

beforeEach(() => {
  jest.clearAllMocks()
})

it("says that it does not know instead of showing none", () => {
  render(<LiveVoiceTaskList answerStep={jest.fn()} onOpen={jest.fn()} t={t} tasks={[]} unread />)
  expect(screen.getByRole("status")).toHaveTextContent("tasks.unread")
  expect(screen.queryByTestId("live-voice-tasks")).not.toBeInTheDocument()
})

it.each<[string, CallTask, string]>([
  ["works", entry(), "agentTaskBoard.status.in_progress"],
  ["was told to stop", entry({ pauseRequestedAt: 1 }), "agentTaskBoard.pauseRequested"],
  [
    "waits for a slot",
    entry({ status: "pending" }, { queued: true }),
    "agentTaskBoard.waitingForSlot",
  ],
  [
    "failed for a known reason",
    entry({ status: "failed", lastErrorCode: "agent_execution_timeout" }),
    "agentTaskBoard.attemptError.timedOut",
  ],
  ["failed otherwise", entry({ status: "failed" }), "agentTaskBoard.status.failed"],
])("says how a task stands that %s, in the board's words", (_name, task, text) => {
  show(task)
  expect(row(1).getByText("#1 Tidy the docs")).toBeInTheDocument()
  expect(row(1).getByRole("status")).toHaveTextContent(text)
})

describe("a step the desktop asks about", () => {
  const step = (id: string, over: object = {}) =>
    ({
      id,
      command: "perform_action",
      surface: "computerUse",
      action: {
        verb: "click",
        app: "Notes",
        windowTitle: "Groceries",
        target: { role: "AXButton", name: "Next page" },
      },
      ...over,
    }) as unknown as CallTask["step"]

  it("is answered in the row of its task, also from the keyboard", async () => {
    const user = userEvent.setup()
    const { answerStep } = show(
      entry(),
      entry({ id: "t2", title: "Fill the form" }, { number: 2, step: step("one") })
    )
    expect(row(1).queryByTestId("live-voice-task-step")).not.toBeInTheDocument()
    expect(row(2).getAllByRole("status")[0]).toHaveTextContent("tasks.needsPermission")
    expect(row(2).getByTestId("consent-target")).toHaveTextContent("Next page")
    row(2).getByRole("button", { name: "tasks.allow tasks.asksStep" }).focus()
    await user.keyboard("{Enter}")
    expect(answerStep).toHaveBeenCalledWith(step("one"), true)
    await user.click(row(2).getByRole("button", { name: "tasks.deny tasks.asksStep" }))
    expect(answerStep).toHaveBeenLastCalledWith(step("one"), false)
  })

  it("takes no second answer while the first is on its way, and says when it failed", () => {
    const { showNow } = show(entry({}, { step: step("one", { answer: { state: "sending" } }) }))
    expect(row(1).getByRole("button", { name: "tasks.allow tasks.asksStep" })).toBeDisabled()
    showNow(entry({}, { step: step("one", { answer: { state: "failed", error: "closed" } }) }))
    expect(row(1).getByRole("button", { name: "tasks.allow tasks.asksStep" })).toBeEnabled()
    expect(row(1).getByRole("alert")).toHaveTextContent("closed")
  })

  it("does not take the click meant for the one before", async () => {
    const user = userEvent.setup()
    const { showNow } = show(entry({}, { step: step("one") }))
    showNow(entry({}, { step: step("two") }))
    expect(row(1).getByRole("button", { name: "tasks.allow tasks.asksStep" })).toBeDisabled()
    await user.click(row(1).getByTestId("consent-review"))
    expect(row(1).getByRole("button", { name: "tasks.allow tasks.asksStep" })).toBeEnabled()
  })
})

it("stops one task and leaves the others", async () => {
  const user = userEvent.setup()
  const first = entry()
  show(first, entry({ id: "t2", title: "Build" }, { number: 2 }))
  expect(row(2).getByRole("button", { name: "tasks.stop #2 Build" })).toBeInTheDocument()
  await user.click(row(1).getByRole("button", { name: "tasks.stop #1 Tidy the docs" }))
  expect(send).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledWith(first.task, expect.objectContaining({ kind: "move" }))
})

it("takes a waiting start back, keeping what an earlier attempt did", async () => {
  const user = userEvent.setup()
  show(entry({ status: "failed" }, { queued: true }))
  await user.click(row(1).getByRole("button", { name: "tasks.stop #1 Tidy the docs" }))
  expect(withdraw).toHaveBeenCalledWith("t1")
  expect(send).not.toHaveBeenCalled()
})

it("offers a second start to a task that did not begin", async () => {
  const user = userEvent.setup()
  const task = entry({ status: "pending", latestAttemptNo: 0 })
  show(task)
  expect(
    row(1).queryByRole("button", { name: "tasks.stop #1 Tidy the docs" })
  ).not.toBeInTheDocument()
  // Nothing has been tried, so there is nothing to look at.
  expect(
    row(1).queryByRole("button", { name: "tasks.open #1 Tidy the docs" })
  ).not.toBeInTheDocument()
  await user.click(row(1).getByRole("button", { name: "agentTaskBoard.start #1 Tidy the docs" }))
  expect(send).toHaveBeenCalledWith(task.task, { kind: "start" })
})

it("shows the start of a result and opens the rest", async () => {
  const user = userEvent.setup()
  const { onOpen } = show(entry({ status: "review", resultPreview: "Three files changed" }))
  expect(row(1).getByText("Three files changed")).toBeInTheDocument()
  await user.click(row(1).getByRole("button", { name: "tasks.open #1 Tidy the docs" }))
  expect(onOpen).toHaveBeenCalledWith("t1")
})

describe("a permission a task waits for", () => {
  const permission = {
    id: "tool-interrupt:execution:a1:r1",
    runId: "execution:a1",
    type: "tool_approval",
    title: "Bash",
    toolName: "Bash",
  } as never
  const waiting = entry({}, { approvals: [permission] })
  let forget = () => {}
  const remember = (input: object = { command: "git push origin dev" }) => {
    forget = rememberParkedRequest("tool-interrupt:execution:a1:r1", {
      requestId: "r1",
      sessionId: "child",
      toolName: "Bash",
      input,
    } as never)
  }
  afterEach(() => forget())

  it("shows the whole of what it wants, and takes the click", async () => {
    remember()
    const user = userEvent.setup()
    show(waiting)
    expect(row(1).getByRole("status")).toHaveTextContent("tasks.needsPermission")
    expect(row(1).getByText('tasks.asks:{"tool":"Bash"}')).toBeInTheDocument()
    expect(row(1).getByText("git push origin dev")).toBeInTheDocument()

    await user.click(row(1).getByRole("button", { name: 'tasks.allow tasks.asks:{"tool":"Bash"}' }))
    expect(answer).toHaveBeenCalledWith({
      runId: "execution:a1",
      interruptId: "tool-interrupt:execution:a1:r1",
      action: "approve",
      surface: "live-voice",
      hostProfile: "tauri-desktop",
    })
    await user.click(row(1).getByRole("button", { name: 'tasks.deny tasks.asks:{"tool":"Bash"}' }))
    expect(answer).toHaveBeenLastCalledWith(expect.objectContaining({ action: "deny" }))
  })

  it("shows the folder a command asks to run in", () => {
    remember({ command: "pnpm test", cwd: "/work/other" })
    show(waiting)
    expect(row(1).getByText('tasks.inFolder:{"folder":"/work/other"}')).toBeInTheDocument()
  })

  it("names the tool where its content is not at hand, and says why an answer did not count", async () => {
    answer.mockResolvedValueOnce({ accepted: false, reason: "interrupt_resolved" })
    const user = userEvent.setup()
    show(waiting)
    expect(row(1).getByText("Bash")).toBeInTheDocument()
    await user.click(row(1).getByRole("button", { name: "tasks.allow Bash" }))
    expect(toastError).toHaveBeenCalledWith("agentRuns.outcome.interrupt_resolved")
  })

  it("leaves a question that is not a permission to its run", async () => {
    const user = userEvent.setup()
    const { onLeave } = show(
      entry(
        {},
        { approvals: [{ ...(permission as object), type: "review", title: "Plan" }] as never }
      )
    )
    expect(row(1).queryByRole("button", { name: /tasks\.allow/ })).not.toBeInTheDocument()
    const link = row(1).getByRole("link", { name: "tasks.openRun Plan" })
    expect(link).toHaveAttribute("href", "/agent-runs?run=execution%3Aa1")
    link.addEventListener("click", (event) => event.preventDefault())
    await user.click(link)
    expect(onLeave).toHaveBeenCalled()
  })
})
