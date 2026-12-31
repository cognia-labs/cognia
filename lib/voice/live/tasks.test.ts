/** @jest-environment jsdom */
import type { RunEvent } from "@cognia/plugin-contract/types/execution/run"
import type { AgentTaskGestureOutcome } from "@/lib/agent-tasks/dispatch"
import {
  agentTaskAttemptRunId,
  beginAgentTaskAttempt,
  createAgentTask,
  getAgentTask,
  settleAgentTaskAttempt,
  type CreateAgentTaskInput,
} from "@/lib/db/agent-tasks"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

const startVoiceTask = jest.fn()
jest.mock("./task-start", () => ({
  ...jest.requireActual<object>("./task-start"),
  startVoiceTask: (...args: unknown[]) => startVoiceTask(...args),
}))
const gesture = jest.fn(async (_input: unknown): Promise<AgentTaskGestureOutcome> => ({ ok: true }))
jest.mock("@/lib/agent-tasks/dispatch", () => ({
  performAssistantGesture: (input: unknown) => gesture(input),
}))
let mockQueued: string[] = []
jest.mock("@/lib/agent-tasks/runtime", () => ({
  hasOutstandingStart: async ({ id }: { id: string }) => mockQueued.includes(id),
}))
let mockCopy = false
jest.mock("@/lib/execution/dispatch-transport", () => ({ isHostCopy: () => mockCopy }))

const renewWindow = jest.fn(async (_task: unknown) => undefined)
jest.mock("./desktop-task", () => ({
  renewDesktopWindow: (task: unknown) => renewWindow(task),
}))

import {
  keepOffDesktop,
  listCallTasks,
  matchTasks,
  type NumberedTask,
  runVoiceTaskTool,
  stopCallTask,
  taskAtWorkIn,
  tasksOfCall,
  VOICE_TASK_TOOLS,
  type VoiceTaskCall,
} from "./tasks"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(async () => {
  await fixture.restore()
  jest.clearAllMocks()
  mockQueued = []
  mockCopy = false
})
afterAll(fixture.dispose)

let chat: string | undefined = "chat-1"
const call: VoiceTaskCall = {
  callId: "call-1",
  chatId: () => chat,
  ensureChat: async () => (chat ??= "chat-new"),
}
beforeEach(() => (chat = "chat-1"))

let clock = 0
const make = (title: string, over: Partial<CreateAgentTaskInput> = {}) =>
  createAgentTask({
    id: title,
    agentId: "a",
    title,
    description: title,
    dispatchedBy: { sessionId: "chat-1", callId: "call-1" },
    now: ++clock,
    ...over,
  })
const attempt = (taskId: string) => beginAgentTaskAttempt(taskId, { schedulerExecutionId: "e" })
/** A task whose agent works. */
const working = async (title: string) => {
  await make(title)
  await attempt(title)
}
/** Its agent asks a person something. */
const asks = async (title: string, toolName: string) => {
  const task = await getAgentTask(title)
  await getDb().executionRunInterrupts.add({
    id: `ask-${title}`,
    runId: agentTaskAttemptRunId(task!.activeAttemptId!),
    type: "tool_approval",
    status: "pending",
    title: `Approve ${toolName}`,
    toolName,
    createdAt: ++clock,
    expiresAt: Date.now() + 60_000,
  })
}
/** Its agent has used a tool. */
const used = async (title: string, toolName: string, seq = 1) => {
  const task = await getAgentTask(title)
  const runId = agentTaskAttemptRunId(task!.activeAttemptId!)
  await getDb().executionRunEvents.add({
    id: `event-${title}-${seq}`,
    runId,
    seq,
    ts: 1,
    type: "step.started",
    visibility: "summary",
    payload: { toolName },
  } as RunEvent)
}
const finished = async (title: string, output: object, status: "completed" | "failed") => {
  await make(title)
  const { id } = await attempt(title)
  await settleAgentTaskAttempt(id, {
    status,
    result: JSON.stringify(output),
    ...(status === "failed" ? { errorCode: "x", errorMessage: "No such file" } : {}),
  })
}

const run = (name: string, args: Record<string, unknown> = {}) =>
  runVoiceTaskTool(call, {
    sessionId: "chat-1",
    callId: "tool-1",
    name,
    args,
    signal: new AbortController().signal,
  })
const use = async (name: string, args: Record<string, unknown> = {}) => {
  const { result, error } = await run(name, args)
  if (error) throw new Error(error)
  return result as Record<string, never>
}

it("offers four tools the provider takes", () => {
  expect(VOICE_TASK_TOOLS.map(({ name }) => name)).toEqual([
    "start_task",
    "check_tasks",
    "tell_task",
    "stop_task",
  ])
})

describe("starting", () => {
  it("starts in the call's chat, and says the number people call it by", async () => {
    await make("Earlier")
    startVoiceTask.mockImplementation(async ({ title }: { title: string }) => ({
      task: await make(title),
      start: { ok: true, start: "running" },
    }))
    await expect(
      use("start_task", { title: "Fix the header", task: "Make it blue" })
    ).resolves.toEqual({ number: 2, title: "Fix the header", status: "started" })
    expect(startVoiceTask).toHaveBeenCalledWith({
      chatId: "chat-1",
      callId: "call-1",
      requestId: "tool-1",
      title: "Fix the header",
      instructions: "Make it blue",
      signal: expect.any(AbortSignal),
    })
  })

  it("makes the chat first when the call has none", async () => {
    chat = undefined
    startVoiceTask.mockResolvedValue({ task: { id: "x", title: "X" }, start: { ok: true } })
    await use("start_task", { title: "X", task: "do" })
    expect(startVoiceTask).toHaveBeenCalledWith(expect.objectContaining({ chatId: "chat-new" }))
  })

  it("does not call a task started that waits or was refused", async () => {
    const task = await make("X")
    startVoiceTask.mockResolvedValueOnce({ task, start: { ok: true, start: "queued" } })
    await expect(use("start_task", { title: "X", task: "do" })).resolves.toMatchObject({
      status: "waits for a free slot",
    })
    startVoiceTask.mockResolvedValueOnce({ task, start: { ok: false, reason: "did-not-start" } })
    await expect(use("start_task", { title: "X", task: "do" })).resolves.toMatchObject({
      status: "not-done",
      say: expect.stringContaining("did not start"),
    })
  })
})

describe("what the history keeps of a call to a task tool", () => {
  const effect = async (name: string, args?: Record<string, unknown>) =>
    (await run(name, args)).effect

  it("says that work was started, stopped or told something", async () => {
    await working("Fix the header")
    await expect(effect("stop_task")).resolves.toEqual({ done: true, what: "stopped", task: 1 })
    await expect(effect("tell_task", { message: "Use blue" })).resolves.toEqual({
      done: true,
      what: "delivered",
      task: 1,
    })
  })

  it("does not take an answer for the work", async () => {
    await expect(effect("stop_task")).resolves.toEqual({ done: false, what: "no-tasks" })
    await working("Fix the header")
    await working("Fix the footer")
    await expect(effect("stop_task", { task: "fix" })).resolves.toEqual({
      done: false,
      what: "which-task",
    })
    gesture.mockResolvedValueOnce({ ok: false, reason: "still-running" })
    await expect(effect("stop_task", { task: "1" })).resolves.toEqual({
      done: false,
      what: "still-running",
      task: 1,
    })
  })

  it("has nothing to say about a look", async () => {
    await expect(effect("check_tasks")).resolves.toBeUndefined()
  })
})

it("tells apart what matters during a call from what was over before it", () => {
  const entry = (id: string, status: string, updatedAt: number) =>
    ({ number: 1, approvals: [], task: { id, status, updatedAt } }) as never
  const kept = tasksOfCall(
    [
      entry("old", "completed", 5),
      entry("works", "in_progress", 5),
      entry("waits", "pending", 5),
      entry("new", "completed", 15),
    ],
    10,
    new Set(["waits"])
  )
  expect(kept.map(({ task }) => task.id)).toEqual(["works", "waits", "new"])
})

it("knows the task that works in a conversation now", () => {
  const entry = (id: string, status: string, conversationId?: string) =>
    ({ number: 1, task: { id, status, conversationId } }) as NumberedTask
  const tasks = [
    entry("over", "review", "work"),
    entry("now", "in_progress", "work"),
    entry("bare", "in_progress"),
  ]
  expect(taskAtWorkIn(tasks, "work")?.task.id).toBe("now")
  for (const none of ["elsewhere", undefined, null]) {
    expect(taskAtWorkIn(tasks, none)).toBeUndefined()
  }
})

it("takes work that never began off the open work, and only stops what did", () => {
  expect(stopCallTask({ task: { latestAttemptNo: 0 }, queued: true })).toEqual({
    kind: "move",
    to: "cancelled",
  })
  expect(stopCallTask({ task: { latestAttemptNo: 1 }, queued: true })).toBe("withdraw")
  expect(stopCallTask({ task: { latestAttemptNo: 1 }, queued: false })).toEqual({
    kind: "move",
    to: "paused",
  })
})

describe("which task is meant", () => {
  const tasks = ["Fix the header", "Fix the footer", "Write notes"].map((title, index) => ({
    number: index + 1,
    task: { title } as never,
    approvals: [],
  }))
  const numbers = (reference?: string) => matchTasks(tasks, reference).map(({ number }) => number)

  it("takes a number, the title or a part of it", () => {
    expect(numbers("2")).toEqual([2])
    expect(numbers("#3")).toEqual([3])
    expect(numbers("fix the  HEADER")).toEqual([1])
    expect(numbers("footer")).toEqual([2])
    expect(numbers("the notes task: write notes")).toEqual([3])
    expect(numbers("fix")).toEqual([1, 2])
    expect(numbers()).toEqual([1, 2, 3])
    expect(numbers("9")).toEqual([])
  })

  it("asks which one when several fit, and never guesses", async () => {
    await working("Fix the header")
    await working("Fix the footer")
    await expect(use("stop_task", { task: "fix" })).resolves.toMatchObject({
      status: "which-task",
      tasks: [
        { number: 1, title: "Fix the header", state: "working" },
        { number: 2, title: "Fix the footer" },
      ],
    })
    expect(gesture).not.toHaveBeenCalled()
  })

  it("takes the only one that can be stopped", async () => {
    await finished("Fix the header", { text: "ok" }, "completed")
    await working("Fix the footer")
    await expect(use("stop_task")).resolves.toMatchObject({ number: 2, status: "stopped" })
  })

  it("says what there is when nothing fits", async () => {
    await expect(use("stop_task", { task: "x" })).resolves.toMatchObject({ status: "no-tasks" })
    await working("Fix the header")
    await expect(use("stop_task", { task: "sidebar" })).resolves.toMatchObject({
      status: "no-such-task",
      tasks: [{ number: 1 }],
    })
  })

  it("knows nothing of another chat's tasks", async () => {
    await make("Theirs", { dispatchedBy: { sessionId: "chat-2" } })
    await expect(use("check_tasks")).resolves.toEqual({ tasks: [] })
  })
})

describe("looking", () => {
  it("says how each stands", async () => {
    await working("One")
    await make("Two")
    mockQueued = ["Two"]
    await expect(use("check_tasks")).resolves.toEqual({
      tasks: [
        { number: 1, title: "One", state: "working" },
        { number: 2, title: "Two", state: "waits for a free slot" },
      ],
    })
    await asks("One", "Bash")
    await expect(use("check_tasks", { task: 1 })).resolves.toMatchObject({
      state: "waits for the user's permission",
      permission: "Approve Bash",
    })
  })

  it("reads the result, and why it failed", async () => {
    await finished("One", { text: "a".repeat(2_000) }, "completed")
    await finished("Two", {}, "failed")
    const one = await use("check_tasks", { task: "1" })
    expect(one.result).toHaveLength(1_500)
    expect(one.more).toBeDefined()
    await expect(use("check_tasks", { task: "2" })).resolves.toMatchObject({
      state: "failed",
      error: "No such file",
    })
  })
})

describe("work on the desktop", () => {
  it("is marked as that, and other work is not", async () => {
    await make("Fix it")
    startVoiceTask.mockResolvedValue({ task: await getAgentTask("Fix it"), start: { ok: true } })
    await run("start_task", { title: "Fix it", task: "Fix it", desktop: true })
    expect(startVoiceTask).toHaveBeenLastCalledWith(expect.objectContaining({ desktop: true }))
    await run("start_task", { title: "Fix it", task: "Fix it", desktop: "yes" })
    expect(startVoiceTask.mock.calls.at(-1)![0]).not.toHaveProperty("desktop")
  })

  it("has its window looked for before it goes on, not while it works", async () => {
    await working("Fill the form")
    await use("tell_task", { task: "1", message: "Use the short name" })
    expect(renewWindow).not.toHaveBeenCalled()

    await finished("Book it", { text: "" }, "failed")
    await use("tell_task", { task: "2" })
    expect(renewWindow).toHaveBeenCalledWith(expect.objectContaining({ id: "Book it" }))

    gesture.mockClear()
    renewWindow.mockRejectedValueOnce(new Error("The window that was chosen is closed."))
    await expect(run("tell_task", { task: "2" })).rejects.toThrow("is closed")
    expect(gesture).not.toHaveBeenCalled()
  })

  it("says that another task has the desktop", async () => {
    await finished("Book it", { text: "" }, "failed")
    gesture.mockResolvedValueOnce({ ok: false, reason: "desktop-busy", message: "Fill the form" })
    expect(await use("tell_task", { task: "1" })).toMatchObject({
      say: expect.stringContaining("Another task uses the desktop"),
    })
  })
})

describe("telling", () => {
  const by = { kind: "agent", label: "Live voice" }

  it("reaches the agent that works", async () => {
    await working("One")
    await expect(use("tell_task", { message: "Use blue" })).resolves.toMatchObject({
      status: "delivered",
    })
    expect(gesture).toHaveBeenCalledWith({
      taskId: "One",
      gesture: { kind: "comment", text: "Use blue", sendTo: "agent" },
      by,
    })
    gesture.mockResolvedValueOnce({ ok: false, reason: "not-delivered" })
    await expect(use("tell_task", { message: "Use blue" })).resolves.toMatchObject({
      status: "not-done",
      say: expect.stringContaining("did not get this"),
    })
  })

  it("lets one that failed go on, with or without a word", async () => {
    await finished("One", {}, "failed")
    await expect(use("tell_task", { task: "one" })).resolves.toMatchObject({
      status: "works on it again",
    })
    expect(gesture).toHaveBeenCalledWith({
      taskId: "One",
      gesture: { kind: "continue", as: "continue", attemptId: expect.any(String) },
      by,
    })
  })

  it("does not pass on what is private in it", async () => {
    await working("Mail")
    gesture.mockClear()
    await use("tell_task", { task: "Mail", message: "Send it to bob@example.com" })
    expect(gesture).toHaveBeenCalledWith(
      expect.objectContaining({
        gesture: expect.objectContaining({ text: expect.not.stringContaining("bob@example.com") }),
      })
    )
  })

  it("sends a finished one back only with what has to change", async () => {
    await finished("One", { text: "Done" }, "completed")
    await expect(use("tell_task", { task: "1" })).resolves.toMatchObject({ status: "not-done" })
    expect(gesture).not.toHaveBeenCalled()
    await use("tell_task", { task: "1", message: "Shorter" })
    expect(gesture).toHaveBeenCalledWith(
      expect.objectContaining({
        gesture: expect.objectContaining({ as: "rework", reason: "Shorter" }),
      })
    )
  })

  it("starts one that never did", async () => {
    await make("One")
    await use("tell_task", { task: "1" })
    expect(gesture).toHaveBeenCalledWith(expect.objectContaining({ gesture: { kind: "start" } }))
  })
})

describe("stopping", () => {
  it("says that it stopped only when it did", async () => {
    await working("One")
    gesture.mockResolvedValueOnce({ ok: false, reason: "still-running" })
    await expect(use("stop_task", { task: "1" })).resolves.toMatchObject({
      status: "not-done",
      say: expect.stringContaining("Do not say that it stopped"),
    })
    await expect(use("stop_task", { task: "1" })).resolves.toMatchObject({ status: "stopped" })
    expect(gesture).toHaveBeenLastCalledWith(
      expect.objectContaining({ gesture: { kind: "move", to: "paused" } })
    )
  })

  it("takes one that never began off the board", async () => {
    await make("One")
    mockQueued = ["One"]
    await use("stop_task")
    expect(gesture).toHaveBeenCalledWith(
      expect.objectContaining({ gesture: { kind: "move", to: "cancelled" } })
    )
  })

  it("says that one was not running", async () => {
    await finished("One", { text: "ok" }, "completed")
    await expect(use("stop_task", { task: "1" })).resolves.toMatchObject({
      status: "was not running",
    })
    expect(gesture).not.toHaveBeenCalled()
  })

  it("leaves tasks of another computer to the buttons", async () => {
    await working("One")
    mockCopy = true
    await expect(use("stop_task")).rejects.toThrow("another computer")
    expect(gesture).not.toHaveBeenCalled()
  })
})

it("does not take a failing read for an empty list", async () => {
  await working("One")
  jest.spyOn(getDb().agentTaskAttempts, "where").mockImplementationOnce(() => {
    throw new Error("closed")
  })
  await expect(use("check_tasks")).rejects.toThrow("closed")
})

describe("what waits for a person", () => {
  it("is on the task whose attempt asks", async () => {
    await working("One")
    await working("Two")
    await asks("Two", "Bash")
    const [one, two] = await listCallTasks("chat-1")
    expect(one!.approvals).toEqual([])
    expect(two!.approvals.map(({ id }) => id)).toEqual(["ask-Two"])

    await getDb().executionRunInterrupts.update("ask-Two", { status: "approved" })
    expect((await listCallTasks("chat-1"))[1]!.approvals).toEqual([])
  })
})

describe("a lone stop", () => {
  const tell = jest.fn()
  const paused = () =>
    gesture.mock.calls.map(([input]) => (input as { taskId: string }).taskId).sort()
  /** Long enough for a live query to have looked again. */
  const looked = () => new Promise((resolve) => setTimeout(resolve, 60))
  // The holds of a test end with its tasks.
  afterEach(async () => {
    await getDb().agentTasks.clear()
    await looked()
  })

  it("stops only the tasks that operate the desktop, or ask to", async () => {
    await working("Write")
    await used("Write", "Edit")
    await working("Click")
    await used("Click", "perform_action")
    await working("Look")
    await asks("Look", "mcp__cognia-plugin-tools__get_app_state")
    await make("Waits")

    await keepOffDesktop("chat-1", tell)
    await looked()

    expect(paused()).toEqual(["Click", "Look"])
    expect(gesture).toHaveBeenCalledWith({
      taskId: "Click",
      gesture: { kind: "move", to: "paused" },
      by: { kind: "human" },
      confirmed: true,
    })
    // They hear nothing: the person has just asked for quiet, and it worked.
    expect(tell).not.toHaveBeenCalled()
  })

  it("holds back what reaches for the desktop later, and says so", async () => {
    await working("Write")
    await make("Queued")
    mockQueued = ["Queued"]
    await keepOffDesktop("chat-1", tell)
    await looked()
    expect(gesture).not.toHaveBeenCalled()

    await attempt("Queued")
    await used("Queued", "Edit")
    await used("Write", "perform_action")
    await looked()
    expect(paused()).toEqual(["Write"])
    await used("Queued", "perform_action", 2)
    await looked()
    expect(paused()).toEqual(["Queued", "Write"])
    expect(tell).toHaveBeenLastCalledWith(
      expect.objectContaining({ number: 2 }),
      expect.stringContaining("was stopped, because the user had said stop")
    )
  })

  it("does not hold a task started after it, or one the person told to go on", async () => {
    await working("Write")
    await keepOffDesktop("chat-1", tell)
    await working("New")
    await use("tell_task", { task: "Write", message: "Now click the button" })
    gesture.mockClear()

    await used("New", "perform_action")
    await used("Write", "perform_action")
    await looked()
    expect(gesture).not.toHaveBeenCalled()
  })

  it.each([
    ["still runs", async () => ({ ok: false, reason: "still-running" }), "has not stopped yet"],
    ["fails", async () => Promise.reject(new Error("no board")), "has to stop it on the screen"],
  ] as const)("says when it %s", async (_name, outcome, fact) => {
    gesture.mockImplementationOnce(outcome as () => Promise<AgentTaskGestureOutcome>)
    await working("Click")
    await used("Click", "perform_action")
    await keepOffDesktop("chat-1", tell)
    await looked()
    expect(tell).toHaveBeenCalledWith(
      expect.objectContaining({ number: 1 }),
      expect.stringContaining(fact)
    )
  })
})
