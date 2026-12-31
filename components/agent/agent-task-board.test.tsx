import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { AgentTask } from "@/types/agent/agent-task"

const useLiveQueryMock = jest.fn()
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (...args: unknown[]) => useLiveQueryMock(...args),
}))

// The shared KanbanBoard owns the DndContext; capture its handlers so a test
// can play a drag through it.
type DndProps = {
  children?: React.ReactNode
  onDragStart?: (event: { active: { id: string } }) => void
  onDragOver?: (event: { over: { id: string } | null }) => void
  onDragEnd?: (event: { active: { id: string }; over: { id: string } | null }) => void
}
let dndProps: DndProps = {}
jest.mock("@dnd-kit/core", () => ({
  DndContext: (props: DndProps) => {
    dndProps = props
    return <div>{props.children}</div>
  },
  DragOverlay: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="dnd-drag-overlay">{children}</div>
  ),
  KeyboardSensor: function KeyboardSensor() {},
  PointerSensor: function PointerSensor() {},
  closestCorners: jest.fn(),
  defaultDropAnimationSideEffects: jest.fn(() => jest.fn()),
  useSensor: jest.fn(() => ({})),
  useSensors: jest.fn(() => []),
  useDroppable: jest.fn(() => ({ setNodeRef: jest.fn(), isOver: false })),
}))
jest.mock("@dnd-kit/sortable", () => ({
  SortableContext: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  sortableKeyboardCoordinates: jest.fn(),
  verticalListSortingStrategy: jest.fn(),
  useSortable: jest.fn(() => ({
    attributes: {},
    listeners: {},
    setNodeRef: jest.fn(),
    transform: null,
    transition: undefined,
    isDragging: false,
  })),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

const createAgentTaskMock = jest.fn()
const reorderAgentTasksMock = jest.fn()
const removeDependencyMock = jest.fn()
let mockTaskIds = 0
jest.mock("@/lib/db/agent-tasks", () => ({
  listAgentTasks: jest.fn(),
  listAgentTaskAttempts: jest.fn(),
  agentTaskAttemptRunId: (attemptId: string) => `execution:${attemptId}`,
  newAgentTaskId: () => `agent-task:${(mockTaskIds += 1)}`,
  createAgentTask: (...args: unknown[]) => createAgentTaskMock(...args),
  reorderAgentTasks: (...args: unknown[]) => reorderAgentTasksMock(...args),
  removeAgentTaskDependency: (...args: unknown[]) => removeDependencyMock(...args),
}))
const runNowMock = jest.fn()
const reviewRunMock = jest.fn()
const ensureScheduleMock = jest.fn()
const withdrawMock = jest.fn()
jest.mock("@/lib/agent-tasks/runtime", () => ({
  AgentTaskIssueOwnedError: class extends Error {},
  AgentTaskRunChangedError: class extends Error {},
  reviewAgentTaskRun: (...args: unknown[]) => reviewRunMock(...args),
  runAgentTaskNow: (...args: unknown[]) => runNowMock(...args),
  ensureAgentTaskSchedule: (...args: unknown[]) => ensureScheduleMock(...args),
  withdrawAgentTaskStart: (...args: unknown[]) => withdrawMock(...args),
}))
const sendMock = jest.fn()
let mockRemote = false
jest.mock("@/hooks/agents/use-agent-task-gesture", () => ({
  useAgentTaskGesture: () => ({
    send: sendMock,
    remote: mockRemote,
    hostName: "Studio",
    hostLabel: "Studio",
  }),
}))
const placementMock = jest.fn((..._args: unknown[]) => ({
  device: "This computer",
  model: "Claude Sonnet",
  modelSource: "agent",
}))
let mockWaiting: string[] = []
jest.mock("@/hooks/agents/use-waiting-agent-tasks", () => ({
  useWaitingAgentTasks: () => new Set(mockWaiting),
}))
jest.mock("@/hooks/agents/use-agent-task-placement", () => ({
  useAgentTaskPlacement: (...args: unknown[]) => placementMock(...args),
}))
let mockProjects: { id: string; name: string; kind?: string }[] = []
let mockActiveProjectId: string | null = null
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: (select: (state: unknown) => unknown) =>
    select({ projects: mockProjects, activeProjectId: mockActiveProjectId }),
}))
jest.mock("@/lib/workspace/workspace-removal", () => ({ acceptsWorkspaceMove: () => true }))
type PanelProps = {
  task: AgentTask
  attemptId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
}
let mockPanelMounts = 0
jest.mock("./agent-task-result-panel", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  return {
    AgentTaskResultPanel: ({ task, attemptId, open, onOpenChange }: PanelProps) => {
      const [mount] = React.useState(() => ++mockPanelMounts)
      return open ? (
        <div data-testid="result-panel" data-mount={mount}>
          {task.id}:{attemptId ?? "latest"}
          <button onClick={() => onOpenChange(false)}>close panel</button>
        </div>
      ) : null
    },
  }
})
jest.mock("./result-panel", () => ({
  VerdictLine: () => <p data-testid="verdict-line" />,
  ReviewLine: ({ review }: { review: { reasons: string[] } }) => (
    <p data-testid="review-line">{review.reasons.join()}</p>
  ),
}))

import { act } from "react"
import { toast } from "sonner"
import { AgentTaskDesktopError } from "@/lib/agent-tasks/desktop"
import { AgentTaskIssueOwnedError, AgentTaskRunChangedError } from "@/lib/agent-tasks/runtime"
import { AgentTaskBoard, AgentTaskCreateForm } from "./agent-task-board"

const baseTask: AgentTask = {
  id: "task-1",
  agentId: "agent-1",
  title: "Research",
  description: "Find sources",
  status: "pending",
  priority: "high",
  dependencies: [],
  tags: [],
  order: 0,
  approvalPolicy: "manual",
  latestAttemptNo: 0,
  comments: [],
  createdAt: 1,
  updatedAt: 1,
  revision: 1,
}

beforeEach(() => {
  dndProps = {}
  jest.mocked(toast.error).mockClear()
  useLiveQueryMock.mockReset().mockReturnValue([])
  createAgentTaskMock.mockReset().mockResolvedValue(baseTask)
  reorderAgentTasksMock.mockReset().mockResolvedValue(undefined)
  removeDependencyMock.mockReset().mockResolvedValue(undefined)
  sendMock.mockReset().mockResolvedValue({ ok: true })
  mockRemote = false
  mockWaiting = []
  withdrawMock.mockReset().mockResolvedValue(undefined)
  mockProjects = []
  mockActiveProjectId = null
  mockTaskIds = 0
  runNowMock.mockReset().mockResolvedValue(undefined)
  reviewRunMock.mockReset()
  ensureScheduleMock.mockReset().mockResolvedValue("scheduled-1")
  placementMock.mockClear()
})

it("shows a started task that waits for a slot, and lets it leave the queue", async () => {
  mockWaiting = ["task-1"]
  useLiveQueryMock.mockReturnValue([baseTask])
  render(<AgentTaskBoard agentId="agent-1" />)
  expect(screen.getByTestId("agent-task-waiting")).toHaveTextContent("Waiting for a free slot")
  // It was started already. Pressing again would only ask for the same thing.
  expect(screen.queryByRole("button", { name: "Start" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Leave the queue" }))
  await waitFor(() => expect(withdrawMock).toHaveBeenCalledWith("task-1"))
})

it("says of a task that it was handed over in a call", () => {
  useLiveQueryMock.mockReturnValue([
    { ...baseTask, dispatchedBy: { sessionId: "chat-1", callId: "call-1" } },
  ])
  const view = render(<AgentTaskBoard agentId="agent-1" />)
  expect(screen.getByTestId("agent-task-from-call")).toHaveTextContent(
    "Handed over in a voice call"
  )
  useLiveQueryMock.mockReturnValue([{ ...baseTask, dispatchedBy: { sessionId: "chat-1" } }])
  view.rerender(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  expect(screen.queryByTestId("agent-task-from-call")).not.toBeInTheDocument()
})

it("says what a priority does", () => {
  render(<AgentTaskCreateForm agentId="agent-1" onCreated={jest.fn()} />)
  expect(screen.getByText(/the more urgent one starts first/)).toBeInTheDocument()
})

it("creates an immediate durable task from the board form", async () => {
  render(<AgentTaskBoard agentId="agent-1" />)
  fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "Research" } })
  fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "Find sources" } })
  fireEvent.click(screen.getByRole("button", { name: "Add task" }))

  await waitFor(() =>
    expect(createAgentTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        title: "Research",
        description: "Find sources",
      })
    )
  )
  expect(ensureScheduleMock).not.toHaveBeenCalled()
})

it("starts a pending card once for two presses, and frees the card when the task moves on", async () => {
  serveTasks([baseTask])
  sendMock.mockReturnValue(new Promise(() => {}))
  const view = render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  const start = screen.getByRole("button", { name: "Start" })
  fireEvent.click(start)
  await waitFor(() => expect(start).toBeDisabled())
  fireEvent.click(start)
  expect(sendMock).toHaveBeenCalledTimes(1)
  expect(sendMock).toHaveBeenCalledWith(baseTask, { kind: "start" })
  expect(reviewRunMock).not.toHaveBeenCalled()

  serveTasks([{ ...baseTask, status: "in_progress", revision: 2 }])
  view.rerender(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled()
})

/** Serve `tasks` to the board's live query and nothing to each card's attempts. */
function serveTasks(tasks: AgentTask[]) {
  useLiveQueryMock.mockImplementation((_query: unknown, deps: unknown[]) =>
    deps[0] === "agent-1" ? tasks : []
  )
}

it("T130 confirms a retry against the bound schedule and discards a stale approval", async () => {
  const row = {
    ...baseTask,
    status: "failed" as const,
    scheduledFor: 1,
    scheduledTaskId: "s1",
  }
  serveTasks([row])
  const review = {
    task: row,
    schedule: { id: "s1", name: "Research report" },
    exception: { limit: true, once: true },
  }
  reviewRunMock.mockResolvedValue(review)
  const view = render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  const dialog = await screen.findByRole("alertdialog")
  expect(dialog).toHaveTextContent("Research report")
  expect(dialog).toHaveTextContent("Task s1.")
  expect(dialog).toHaveTextContent("automatic run limit has been reached")
  expect(dialog).toHaveTextContent("counts toward the total, even if it fails")
  expect(runNowMock).not.toHaveBeenCalled()

  serveTasks([{ ...row, revision: 2 }])
  view.rerender(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  expect(runNowMock).not.toHaveBeenCalled()
  serveTasks([row])
  view.rerender(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  fireEvent.click(await screen.findByRole("button", { name: "Run once" }))
  await waitFor(() => expect(runNowMock).toHaveBeenCalledWith(review))
  expect(runNowMock).toHaveBeenCalledTimes(1)
})

it("T130 uses the bound schedule rather than inferring expiry from the board date", async () => {
  const row = { ...baseTask, scheduledTaskId: "s1", scheduledFor: 1 }
  const review = { task: row, schedule: { id: "s1" } }
  serveTasks([row])
  reviewRunMock.mockResolvedValue(review)
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  fireEvent.click(screen.getByRole("button", { name: "Start" }))
  await waitFor(() => expect(runNowMock).toHaveBeenCalledWith(review))
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
})

it("leaves it to the gesture to say why the desktop cannot be used", async () => {
  const row = { ...baseTask, scheduledTaskId: "s1", scheduledFor: 1 }
  serveTasks([row])
  reviewRunMock.mockResolvedValue({ task: row, schedule: { id: "s1" } })
  runNowMock.mockRejectedValue(new AgentTaskDesktopError("window-gone", "Notes"))
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  fireEvent.click(screen.getByRole("button", { name: "Start" }))
  await waitFor(() => expect(sendMock).toHaveBeenCalledWith(row, { kind: "start" }))
  expect(toast.error).not.toHaveBeenCalled()
})

it("T130 asks for another review when the bound schedule changed", async () => {
  serveTasks([{ ...baseTask, scheduledTaskId: "s1", scheduledFor: 1 }])
  reviewRunMock.mockRejectedValue(new AgentTaskRunChangedError())
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  fireEvent.click(screen.getByRole("button", { name: "Start" }))
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("The task or schedule changed. Review it again.")
  )
  expect(runNowMock).not.toHaveBeenCalled()
})

it("sends the retry of an issue's finished work back to the issue", async () => {
  serveTasks([{ ...baseTask, status: "failed", scheduledTaskId: "s1", scheduledFor: 1 }])
  reviewRunMock.mockRejectedValue(new AgentTaskIssueOwnedError())
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/issue/i)))
  expect(runNowMock).not.toHaveBeenCalled()
})

it("moves a dropped card, with the place it landed", () => {
  const running = { ...baseTask, status: "in_progress" as const }
  serveTasks([running])
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  act(() => dndProps.onDragEnd?.({ active: { id: "task-1" }, over: { id: "col:paused" } }))
  expect(sendMock).toHaveBeenCalledWith(running, { kind: "move", to: "paused", targetIndex: 0 })
})

it.each<[AgentTask["status"], string, AgentTask["status"]]>([
  ["in_progress", "Pause", "paused"],
  // Paused before tasks kept their attempts' ids: ready to start, as before.
  ["paused", "Continue", "pending"],
  ["blocked", "Cancel", "cancelled"],
])("moves a %s card with its %s button", async (status, name, to) => {
  serveTasks([{ ...baseTask, status }])
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  fireEvent.click(screen.getByRole("button", { name }))
  await waitFor(() =>
    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ id: "task-1" }), {
      kind: "move",
      to,
    })
  )
})

describe("work that stopped", () => {
  const stopped = { ...baseTask, latestAttemptNo: 2, latestAttemptId: "attempt-2" }

  it.each<[string, Partial<AgentTask>]>([
    ["paused", { status: "paused" }],
    ["cut off", { status: "failed", lastErrorCode: "agent_execution_timeout" }],
  ])("goes on from the last attempt of a %s task", async (_, over) => {
    const row = { ...stopped, ...over }
    serveTasks([row])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    await waitFor(() =>
      expect(sendMock).toHaveBeenCalledWith(row, {
        kind: "continue",
        as: "continue",
        attemptId: "attempt-2",
      })
    )
  })

  it("says why it stopped, and still offers to start over", () => {
    serveTasks([{ ...stopped, status: "failed", lastErrorCode: "agent_turn_incomplete" }])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    expect(screen.getByTestId("agent-task-ending")).toHaveTextContent(
      "The Agent stopped before it finished."
    )
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument()
  })

  it.each<[string, Partial<AgentTask>]>([
    ["failed by itself", { lastErrorCode: "agent_execution_failed" }],
    ["finished without keeping its result", { lastErrorCode: "agent_result_not_saved" }],
    ["a person ended", {}],
  ])("only starts over one that %s", (_, over) => {
    serveTasks([{ ...stopped, status: "failed", ...over }])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument()
    expect(screen.queryByTestId("agent-task-only-unfinished")).not.toBeInTheDocument()
  })

  it("shows only the unfinished ones when asked", () => {
    serveTasks([
      { ...baseTask, id: "other", title: "Other" },
      { ...stopped, status: "failed", lastErrorCode: "agent_execution_interrupted" },
    ])
    const view = render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    const toggle = screen.getByRole("button", { name: "Unfinished (1)" })
    expect(toggle).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(toggle)
    expect(screen.queryByTestId("agent-task-other")).not.toBeInTheDocument()
    expect(screen.getByTestId("agent-task-task-1")).toBeInTheDocument()

    // The last one went on: the filter stays until the person takes it off.
    serveTasks([{ ...baseTask, id: "other", title: "Other" }])
    view.rerender(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    expect(screen.getByText("No unfinished tasks")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Unfinished (0)" }))
    expect(screen.getByTestId("agent-task-other")).toBeInTheDocument()
  })

  it("says a pause is on its way, not that the task is paused", () => {
    serveTasks([
      { ...stopped, status: "in_progress", activeAttemptId: "attempt-2", pauseRequestedAt: 5 },
    ])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    expect(screen.getByTestId("agent-task-stopping")).toHaveTextContent(
      "Stopping. The Agent is still running."
    )
  })

  it("says what the next attempt is for, and starts it even when the task has a schedule", async () => {
    const row: AgentTask = {
      ...stopped,
      status: "pending",
      scheduledTaskId: "s1",
      nextAttempt: {
        attemptId: "attempt-2",
        kind: "rework",
        by: { kind: "human" },
        at: 1,
        reason: "Add the sources",
      },
    }
    serveTasks([row])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    expect(screen.getByTestId("agent-task-next-attempt")).toHaveTextContent("Add the sources")
    fireEvent.click(screen.getByRole("button", { name: "Start" }))
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith(row, { kind: "start" }))
    expect(reviewRunMock).not.toHaveBeenCalled()
  })
})

it("opens the result of a completed task, where it can be opened again", async () => {
  serveTasks([{ ...baseTask, status: "completed", latestAttemptNo: 1 }])
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  fireEvent.click(screen.getByRole("button", { name: "View" }))
  expect(await screen.findByTestId("result-panel")).toHaveTextContent("task-1:latest")
})

describe("why a person was asked, or not", () => {
  const card = (over: Partial<AgentTask>) => {
    serveTasks([{ ...baseTask, latestAttemptNo: 1, ...over }])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  }

  it("is on a card that waits, and on one that passed by itself", () => {
    card({ status: "review", review: { asked: true, reasons: ["files-changed"] } })
    expect(screen.getByTestId("review-line")).toHaveTextContent("files-changed")
    cleanup()
    card({ status: "completed", review: { asked: false, reasons: ["no-risk"] } })
    expect(screen.getByTestId("review-line")).toHaveTextContent("no-risk")
  })

  it("is gone once somebody decided or the work goes on", () => {
    const review = { asked: true, reasons: ["files-changed"] } as const
    card({ status: "completed", review })
    expect(screen.queryByTestId("review-line")).toBeNull()
    cleanup()
    card({ status: "in_progress", review })
    expect(screen.queryByTestId("review-line")).toBeNull()
  })

  it("is kept for an earlier attempt that nobody was asked about", () => {
    const review = { asked: false, reasons: ["no-risk"] }
    useLiveQueryMock.mockImplementation((_query: unknown, deps: unknown[]) =>
      deps[0] === "agent-1"
        ? [{ ...baseTask, latestAttemptNo: 2 }]
        : [
            { id: "one", attemptNo: 1, status: "completed", result: "x", review },
            { id: "two", attemptNo: 2, status: "completed", result: "y", review },
          ]
    )
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    fireEvent.click(screen.getByRole("button", { name: "2 attempts · 0 notes" }))
    expect(screen.getAllByTestId("review-line")).toHaveLength(1)
  })
})

describe("a result that waits for a person", () => {
  const waiting = {
    ...baseTask,
    status: "review" as const,
    latestAttemptNo: 2,
    resultPreview: "Three sources, two agree",
  }

  it("shows the start of the result and opens the rest, with no verdict on the card", async () => {
    serveTasks([waiting])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    expect(screen.getByTestId("agent-task-result-preview")).toHaveTextContent(
      "Three sources, two agree"
    )
    expect(screen.queryByRole("button", { name: /accept|approve|reject/i })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Review result" }))
    expect(await screen.findByTestId("result-panel")).toHaveTextContent("task-1:latest")
    expect(sendMock).not.toHaveBeenCalled()
  })

  it("opens anew each time, so a chosen earlier attempt does not stay selected", async () => {
    serveTasks([waiting])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    fireEvent.click(screen.getByRole("button", { name: "Review result" }))
    const first = (await screen.findByTestId("result-panel")).dataset.mount
    fireEvent.click(screen.getByRole("button", { name: "close panel" }))
    expect(screen.queryByTestId("result-panel")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "Review result" }))
    expect((await screen.findByTestId("result-panel")).dataset.mount).not.toBe(first)
  })

  it.each(["completed", "failed"])("opens the result when dropped on %s", async (column) => {
    serveTasks([waiting])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    act(() => dndProps.onDragStart?.({ active: { id: "task-1" } }))
    expect(screen.getByTestId(`agent-task-column-${column}`)).not.toHaveAttribute("data-dimmed")
    act(() => dndProps.onDragEnd?.({ active: { id: "task-1" }, over: { id: `col:${column}` } }))
    expect(await screen.findByTestId("result-panel")).toBeInTheDocument()
    expect(sendMock).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("opens from a link once the tasks are read, and does not open again", async () => {
    serveTasks([])
    const board = <AgentTaskBoard agentId="agent-1" showCreateForm={false} focusTaskId="task-1" />
    const view = render(board)
    expect(screen.queryByTestId("result-panel")).toBeNull()
    serveTasks([waiting])
    view.rerender(<AgentTaskBoard agentId="agent-1" showCreateForm={false} focusTaskId="task-1" />)
    expect(await screen.findByTestId("result-panel")).toBeInTheDocument()
  })
})

it("only brings a linked card into view when it has no result to judge", () => {
  const scroll = jest.fn()
  Element.prototype.scrollIntoView = scroll
  serveTasks([baseTask])
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} focusTaskId="task-1" />)
  expect(scroll).toHaveBeenCalled()
  expect(screen.queryByTestId("result-panel")).toBeNull()
})

describe("a blocked card", () => {
  const blocked = (id: string) => ({
    ...baseTask,
    status: "blocked" as const,
    dependencies: [id, "done"],
  })
  const done = { ...baseTask, id: "done", title: "Outline", status: "completed" as const }

  it("names what it waits for", () => {
    serveTasks([blocked("dep"), done, { ...baseTask, id: "dep", title: "Interviews" }])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    const list = screen.getByTestId("agent-task-waits-for")
    expect(list).toHaveTextContent('Waits for "Interviews" (Pending)')
    expect(list).not.toHaveTextContent("Outline")
    expect(screen.queryByRole("button", { name: "Remove dependency" })).toBeNull()
  })

  it.each([
    ["was cancelled", [{ ...baseTask, id: "dep", status: "cancelled" as const }]],
    ["is gone", []],
  ])("offers a way out when what it waits for %s", async (_name, dependency) => {
    serveTasks([blocked("dep"), done, ...dependency])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    fireEvent.click(screen.getByRole("button", { name: "Remove dependency" }))
    await waitFor(() => expect(removeDependencyMock).toHaveBeenCalledWith("task-1", "dep"))
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument()
  })
})

it("refuses a drop the guard denies, naming why, without writing", () => {
  serveTasks([baseTask])
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  act(() => dndProps.onDragEnd?.({ active: { id: "task-1" }, over: { id: "col:in_progress" } }))
  expect(toast.error).toHaveBeenCalledWith(
    "Only the running Agent can start a task or send it to review."
  )
  expect(sendMock).not.toHaveBeenCalled()
})

it("persists a reorder within a column", async () => {
  serveTasks([
    { ...baseTask, id: "a", order: 0 },
    { ...baseTask, id: "b", order: 1 },
  ])
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  act(() => dndProps.onDragEnd?.({ active: { id: "b" }, over: { id: "a" } }))
  await waitFor(() =>
    expect(reorderAgentTasksMock).toHaveBeenCalledWith([
      { id: "b", order: 0 },
      { id: "a", order: 1 },
    ])
  )
})

it("greys out columns the dragged card may not enter and marks where it would land", () => {
  serveTasks([{ ...baseTask, status: "in_progress" }])
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  act(() => dndProps.onDragStart?.({ active: { id: "task-1" } }))
  act(() => dndProps.onDragOver?.({ over: { id: "col:paused" } }))
  expect(screen.getByTestId("agent-task-column-review")).toHaveAttribute("data-dimmed", "true")
  expect(screen.getByTestId("agent-task-column-paused")).not.toHaveAttribute("data-dimmed")
  expect(screen.getByTestId("agent-task-drop-indicator-paused")).toBeInTheDocument()
  expect(screen.getByTestId("agent-task-overlay")).toHaveTextContent("Research")
})

it("opens the run of the attempt that works now, by the id the attempt gives it", () => {
  serveTasks([{ ...baseTask, status: "in_progress", activeAttemptId: "attempt-1" }])
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  expect(screen.getByRole("link", { name: "Open run" })).toHaveAttribute(
    "href",
    "/agent-runs?run=execution%3Aattempt-1"
  )
})

it("reads attempts only for the card a person unfolds", () => {
  const cards = Array.from({ length: 150 }, (_, index) => ({
    ...baseTask,
    id: `task-${index}`,
    status: "completed" as const,
    latestAttemptNo: 4,
    resultPreview: "Done",
  }))
  serveTasks(cards)
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  const reads = () =>
    useLiveQueryMock.mock.calls.filter(([, deps]) => String(deps[0]).startsWith("task-"))
  expect(reads()).toHaveLength(0)
  fireEvent.click(screen.getAllByRole("button", { name: "4 attempts · 0 notes" })[0]!)
  expect(new Set(reads().map(([, deps]) => deps[0]))).toEqual(new Set(["task-0"]))
})

it("opens the result of any earlier attempt, and shows what was decided", async () => {
  useLiveQueryMock.mockImplementation((_query: unknown, deps: unknown[]) =>
    deps[0] === "agent-1"
      ? [{ ...baseTask, latestAttemptNo: 2 }]
      : [
          { id: "one", attemptNo: 1, status: "failed", result: "x", verdict: { outcome: "ended" } },
          { id: "two", attemptNo: 2, status: "cancelled" },
        ]
  )
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  fireEvent.click(screen.getByRole("button", { name: "2 attempts · 0 notes" }))
  expect(screen.getByTestId("verdict-line")).toBeInTheDocument()
  // The second one left nothing to look at.
  expect(screen.queryByRole("button", { name: "View the result of attempt 2" })).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "View the result of attempt 1" }))
  expect(await screen.findByTestId("result-panel")).toHaveTextContent("task-1:one")
})

describe("where a start would run", () => {
  it("names the computer, workspace and model beside Start, and what decides each", () => {
    mockProjects = [{ id: "ws-1", name: "Atlas" }]
    serveTasks([
      { ...baseTask, projectId: "ws-1" },
      { ...baseTask, id: "none" },
      { ...baseTask, id: "running", status: "in_progress" },
    ])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    const lineOf = (id: string) =>
      within(screen.getByTestId(`agent-task-${id}`)).queryByTestId("agent-task-placement")
    const first = lineOf("task-1")
    expect(first).toHaveTextContent("This computer · Atlas · Claude Sonnet")
    expect(first).toHaveTextContent("Chosen when the task was created.")
    expect(first).toHaveTextContent("Set in this Agent's settings.")
    expect(lineOf("none")).toHaveTextContent("This computer · No workspace · Claude Sonnet")
    expect(lineOf("running")).toBeNull()
    expect(placementMock).toHaveBeenCalledWith("agent-1", undefined)
  })

  it("says when a delivery set the workspace, and when the workspace is unknown", () => {
    serveTasks([{ ...baseTask, executionContext: { projectId: "gone" } as never }])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    const line = screen.getByTestId("agent-task-placement")
    expect(line).toHaveTextContent("Unknown workspace")
    expect(line).toHaveTextContent("Set by the delivery this task belongs to.")
  })
})

describe("on a device that holds a copy of the board", () => {
  beforeEach(() => {
    mockRemote = true
  })

  it("starts through the Host even when the task has a schedule", async () => {
    const row = { ...baseTask, scheduledTaskId: "s1", scheduledFor: 1 }
    serveTasks([row])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    fireEvent.click(screen.getByRole("button", { name: "Start" }))
    await waitFor(() => expect(sendMock).toHaveBeenCalledWith(row, { kind: "start" }))
    expect(reviewRunMock).not.toHaveBeenCalled()
    expect(placementMock).toHaveBeenCalledWith("agent-1", "Studio")
  })

  it("writes nothing here: no new task, no order, no dependency change", () => {
    serveTasks([
      { ...baseTask, id: "a", order: 0 },
      { ...baseTask, id: "b", order: 1 },
      { ...baseTask, id: "c", status: "blocked", dependencies: ["gone"], scheduledFor: 5 },
    ])
    render(<AgentTaskBoard agentId="agent-1" />)
    expect(screen.getByTestId("agent-task-create-elsewhere")).toHaveTextContent("Studio")
    expect(screen.queryByRole("button", { name: "Add task" })).toBeNull()
    act(() => dndProps.onDragEnd?.({ active: { id: "b" }, over: { id: "a" } }))
    expect(reorderAgentTasksMock).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith("Change the order on Studio.")
    expect(screen.queryByRole("button", { name: "Remove dependency" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Schedule again" })).toBeNull()
  })
})

it("says what counts as a risk where the policy is chosen", () => {
  render(<AgentTaskCreateForm agentId="agent-1" />)
  const hint = screen.getByText(/^Asks when files changed/)
  expect(hint.id).not.toBe("")
  expect(document.querySelector(`[aria-describedby="${hint.id}"]`)).toHaveTextContent(
    "Ask me about risky results"
  )
})

describe("creating a task", () => {
  const fill = (title = "Research") =>
    fireEvent.change(screen.getByLabelText("Task title"), { target: { value: title } })
  const add = () => screen.getByRole("button", { name: "Add task" })

  it("makes one task of two presses and of a retry after a failure", async () => {
    createAgentTaskMock.mockRejectedValueOnce(new Error("disk full"))
    render(<AgentTaskCreateForm agentId="agent-1" />)
    fill()
    fireEvent.click(add())
    fireEvent.click(add())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Task action failed: disk full"))
    expect(createAgentTaskMock).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText("Task title")).toHaveValue("Research")

    fireEvent.click(add())
    await waitFor(() => expect(screen.getByLabelText("Task title")).toHaveValue(""))
    fill("Another")
    fireEvent.click(add())
    await waitFor(() => expect(createAgentTaskMock).toHaveBeenCalledTimes(3))
    const [first, retry, next] = createAgentTaskMock.mock.calls.map(([input]) => input.id)
    expect(retry).toBe(first)
    expect(next).not.toBe(first)
  })

  it("keeps the created task when its time was not set, and says so", async () => {
    const onCreated = jest.fn()
    createAgentTaskMock.mockResolvedValue({ ...baseTask, scheduledFor: 5 })
    ensureScheduleMock.mockRejectedValueOnce(new Error("scheduler down"))
    render(<AgentTaskCreateForm agentId="agent-1" onCreated={onCreated} />)
    fill()
    fireEvent.click(add())
    await waitFor(() => expect(onCreated).toHaveBeenCalled())
    expect(toast.error).toHaveBeenCalledWith(
      '"Research" was created, but its time was not scheduled. Schedule it again from the card.'
    )
  })

  it("offers to set the missing time again from the card", async () => {
    serveTasks([{ ...baseTask, scheduledFor: 5 }])
    render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
    expect(screen.getByTestId("agent-task-unscheduled")).toHaveTextContent("will not start")
    fireEvent.click(screen.getByRole("button", { name: "Schedule again" }))
    await waitFor(() => expect(ensureScheduleMock).toHaveBeenCalledWith("task-1"))
  })

  it("uses the current workspace until the person picks another, or none", async () => {
    mockProjects = [
      { id: "ws-1", name: "Atlas" },
      { id: "ws-2", name: "Borealis" },
    ]
    mockActiveProjectId = "ws-1"
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    render(<AgentTaskCreateForm agentId="agent-1" />)
    expect(screen.getByLabelText("Workspace")).toHaveTextContent("Atlas")
    fill()
    fireEvent.click(add())
    await waitFor(() =>
      expect(createAgentTaskMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ projectId: "ws-1" })
      )
    )
    await waitFor(() => expect(screen.getByLabelText("Task title")).toHaveValue(""))

    await user.click(screen.getByLabelText("Workspace"))
    await user.click(await screen.findByRole("option", { name: "No workspace" }))
    fill("No project")
    fireEvent.click(add())
    await waitFor(() => expect(createAgentTaskMock).toHaveBeenCalledTimes(2))
    expect(createAgentTaskMock.mock.calls[1]![0]).not.toHaveProperty("projectId")
  })

  it("does not offer a cancelled task as something to wait for", () => {
    serveTasks([
      { ...baseTask, title: "Interviews" },
      { ...baseTask, id: "gone", title: "Abandoned", status: "cancelled" },
    ])
    render(<AgentTaskCreateForm agentId="agent-1" />)
    expect(screen.getByLabelText("Interviews")).toBeInTheDocument()
    expect(screen.queryByLabelText("Abandoned")).toBeNull()
  })
})

it("hands the created task to the host of the standalone form", async () => {
  const onCreated = jest.fn()
  render(<AgentTaskCreateForm agentId="agent-1" onCreated={onCreated} />)
  fireEvent.change(screen.getByLabelText("Task title"), { target: { value: "Research" } })
  fireEvent.click(screen.getByRole("button", { name: "Add task" }))
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith(baseTask))
})

it("leaves the form out when the host opens it elsewhere", () => {
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  expect(screen.queryByTestId("agent-task-create-form")).not.toBeInTheDocument()
})

it("shows the host's empty state instead of its own panel when there are no tasks", () => {
  render(
    <AgentTaskBoard
      agentId="agent-1"
      showCreateForm={false}
      emptyState={<p data-testid="host-empty">nothing yet</p>}
    />
  )
  expect(screen.getByTestId("host-empty")).toBeInTheDocument()
  expect(screen.queryByText("No tasks yet")).not.toBeInTheDocument()
})

it("draws a dense card: priority glyph, title, schedule and dependencies, run counters", () => {
  useLiveQueryMock.mockImplementation((_query: unknown, deps: unknown[]) =>
    deps[0] === "agent-1"
      ? [{ ...baseTask, scheduledFor: Date.UTC(2026, 0, 2), dependencies: ["task-0"] }]
      : []
  )
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  const card = screen.getByTestId("agent-task-task-1")
  expect(
    card.querySelector('[title="High"] [data-testid="issue-priority-icon-high"]')
  ).not.toBeNull()
  expect(card).toHaveTextContent("Research")
  expect(card).toHaveTextContent("Find sources")
  expect(card).toHaveTextContent("1 dependencies")
  const details = screen.getByRole("button", { name: "0 attempts · 0 notes" })
  expect(details).toHaveAttribute("aria-expanded", "false")
  fireEvent.click(details)
  expect(details).toHaveAttribute("aria-expanded", "true")
})

it("heads each column with the tracker's status glyph and lets a host bound its height", () => {
  useLiveQueryMock.mockImplementation((_query: unknown, deps: unknown[]) =>
    deps[0] === "agent-1" ? [baseTask] : []
  )
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} className="flex-1" />)
  expect(screen.getByTestId("agent-task-board")).toHaveClass("flex-1", "min-h-0")
  const pending = screen.getByTestId("agent-task-column-pending")
  expect(pending.querySelector('[data-testid="issue-status-icon-backlog"]')).not.toBeNull()
  expect(screen.getByTestId("agent-task-column-review")).toHaveTextContent("No tasks")
})

it("reports any other write failure with the generic error toast", async () => {
  reorderAgentTasksMock.mockRejectedValueOnce(new Error("disk full"))
  serveTasks([
    { ...baseTask, id: "a", order: 0 },
    { ...baseTask, id: "b", order: 1 },
  ])
  render(<AgentTaskBoard agentId="agent-1" showCreateForm={false} />)
  act(() => dndProps.onDragEnd?.({ active: { id: "b" }, over: { id: "a" } }))
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Task action failed: disk full"))
})

it("shows its own empty panel when the host gives none", () => {
  render(<AgentTaskBoard agentId="agent-1" />)
  expect(screen.getByText("No tasks yet")).toBeInTheDocument()
  expect(screen.getByText("Add a task above to build this Agent's queue.")).toBeInTheDocument()
  expect(screen.queryByTestId("agent-task-columns")).not.toBeInTheDocument()
})
