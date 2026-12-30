import { render, screen } from "@testing-library/react"

import userEvent from "@testing-library/user-event"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
const focusSession = jest.fn(async (_sessionId: string) => true)
jest.mock("@/lib/chat/focus-session", () => ({
  focusSessionInItsWorkspace: (id: string) => focusSession(id),
}))

const updateTask = jest.fn(async (..._args: unknown[]): Promise<unknown> => ({}))
jest.mock("@/stores/scheduler/scheduler-store", () => ({
  useSchedulerStore: (selector: (state: unknown) => unknown) => selector({ updateTask }),
}))
let agents: Record<string, unknown> = {}
jest.mock("@/stores/agent/external-agent-store", () => ({
  useExternalAgentStore: (selector: (state: unknown) => unknown) => selector({ agents }),
}))
const toast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toast.success(...args),
    error: (...args: unknown[]) => toast.error(...args),
  },
}))

import { OriginSection } from "./origin-section"
import type { ScheduledTask } from "@/types/scheduler"
import type { UnifiedScheduledItem } from "@/types/scheduler/unified"

function item(overrides: Partial<UnifiedScheduledItem> = {}): UnifiedScheduledItem {
  return {
    unifiedId: "app:t1",
    kind: "app",
    sourceId: "t1",
    name: "Nightly",
    status: "active",
    triggerSummary: { type: "cron" },
    origin: { tableName: "scheduledTasks", deepLinkHref: "/scheduler?taskId=t1" },
    capabilities: { runNow: true, pause: true, edit: true, delete: true },
    ...overrides,
  }
}

describe("OriginSection", () => {
  it("names the storage, the creator and the identifier, and never links to itself", () => {
    const task = {
      createdBy: { kind: "agent" },
      createdAt: new Date(2026, 0, 1),
      updatedAt: new Date(2026, 0, 2),
    } as unknown as ScheduledTask
    render(<OriginSection item={item({ createdBySource: "agent" })} task={task} />)
    expect(screen.getByText("scheduledTasks")).toBeInTheDocument()
    expect(screen.getByText("Agent")).toBeInTheDocument()
    expect(screen.getByText("t1")).toBeInTheDocument()
    expect(screen.queryByTestId("origin-open-source")).not.toBeInTheDocument()
  })

  it("links to the source editor for a kind that lives elsewhere", () => {
    render(
      <OriginSection
        item={item({
          kind: "workflow",
          origin: { deepLinkHref: "/workflows/editor?id=w1" },
        })}
      />
    )
    const link = screen.getByTestId("origin-open-source")
    expect(link).toHaveAttribute("href", "/workflows/editor?id=w1")
    expect(link).toHaveTextContent("Open in workflow editor")
  })

  it("says the user created it when the task has a user creator", () => {
    render(
      <OriginSection
        item={item()}
        task={{ createdBy: { kind: "user" } } as unknown as ScheduledTask}
      />
    )
    expect(screen.getByText("You")).toBeInTheDocument()
  })
})

describe("OriginSection · the conversation that created it", () => {
  it("opens the agent's conversation, in its own workspace", async () => {
    const user = userEvent.setup()
    const task = {
      createdBy: { kind: "agent", sessionId: "sess-7" },
      createdAt: new Date(2026, 0, 1),
    } as unknown as ScheduledTask
    render(<OriginSection item={item({ createdBySource: "agent" })} task={task} />)
    await user.click(screen.getByTestId("origin-open-conversation"))
    expect(focusSession).toHaveBeenCalledWith("sess-7")
    expect(push).toHaveBeenCalledWith("/")
  })

  it("has no such link for a task a person or a plugin set up", () => {
    const task = { createdBy: { kind: "user" } } as unknown as ScheduledTask
    render(<OriginSection item={item()} task={task} />)
    expect(screen.queryByTestId("origin-open-conversation")).not.toBeInTheDocument()
  })
})

describe("OriginSection · whose sign-in the agent uses", () => {
  const at = new Date("2026-01-01T00:00:00.000Z")
  const task = (over: Partial<ScheduledTask> = {}) =>
    ({
      id: "t1",
      type: "external-agent",
      payload: { agentId: "codex", prompt: "Fix it" },
      createdBy: { kind: "user" },
      createdAt: at,
      updatedAt: at,
      ...over,
    }) as unknown as ScheduledTask
  const section = () => screen.queryByTestId("origin-agent-sign-in")

  beforeEach(() => {
    agents = { codex: { process: { command: "codex" } } }
    updateTask.mockClear()
    toast.success.mockClear()
    toast.error.mockClear()
  })

  it("lets the person confirm a task nobody proved is theirs, changing nothing in it", async () => {
    const user = userEvent.setup()
    render(<OriginSection item={item()} task={task()} />)
    expect(screen.getByText("None (isolated)")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Use my sign-in" }))
    expect(updateTask).toHaveBeenCalledWith("t1", {}, expect.objectContaining({ source: "user" }))
    expect(toast.success).toHaveBeenCalledWith("The next runs use your sign-in.")
  })

  it("says so when the task could not be changed", async () => {
    const user = userEvent.setup()
    render(<OriginSection item={item()} task={task()} />)
    updateTask.mockResolvedValueOnce(null)
    await user.click(screen.getByRole("button", { name: "Use my sign-in" }))
    updateTask.mockRejectedValueOnce(new Error("offline"))
    await user.click(screen.getByRole("button", { name: "Use my sign-in" }))
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error.mock.calls).toEqual([
      ["Could not change how this task runs."],
      ["Could not change how this task runs.", { description: "offline" }],
    ])
  })

  it("asks nothing once the task is the person's", () => {
    render(<OriginSection item={item()} task={task({ authorizedBy: { kind: "local-person" } })} />)
    expect(screen.getByText("Yours")).toBeInTheDocument()
    expect(section()).not.toBeInTheDocument()
  })

  it("says nothing for a network agent or another kind of task", () => {
    agents = { codex: { network: { endpoint: "https://agent.example" } } }
    const { rerender } = render(<OriginSection item={item()} task={task()} />)
    expect(section()).not.toBeInTheDocument()
    rerender(<OriginSection item={item()} task={task({ type: "chat" })} />)
    expect(screen.queryByText("Agent sign-in")).not.toBeInTheDocument()
  })
})
