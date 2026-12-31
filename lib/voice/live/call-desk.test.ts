/** @jest-environment jsdom */
import type { PermissionRequestEvent } from "@cognia/agent-config-types"
import type { ExecutionRunInterrupt } from "@cognia/plugin-contract/types/execution/run"
import type { PendingConsent } from "@/lib/automation/consent-stream"
import type { Takeover } from "@/lib/agent-tasks/takeover"
import type { AgentTask } from "@/types/agent/agent-task"
import type { AnnouncementEnd, AnnouncementOutcome, HeardUtterance } from "./controller"
import type { NumberedTask } from "./tasks"

let emit: (tasks: NumberedTask[] | null) => void = () => {}
const unsubscribe = jest.fn()
jest.mock("dexie", () => ({
  __esModule: true,
  default: {
    liveQuery: () => ({
      subscribe: (next: typeof emit) => {
        emit = next
        return { unsubscribe }
      },
    }),
  },
}))
type Tell = (entry: NumberedTask, fact: string) => void
const pauseDesktop = jest.fn(async (_chatId: string, _tell: Tell) => {})
let mockListed: NumberedTask[] = []
jest.mock("./tasks", () => ({
  taskAtWorkIn: (tasks: NumberedTask[], conversation: string) =>
    tasks.find(({ task }) => task.conversationId === conversation),
  listCallTasks: async () => mockListed,
  keepOffDesktop: (chatId: string, tell: Tell) => pauseDesktop(chatId, tell),
}))
const notifyUntold = jest.fn(async (_taskId: string, _attempt: number) => {})
jest.mock("@/lib/scheduler/notification-integration", () => ({
  notifyUntoldAttempt: (taskId: string, attempt: number) => notifyUntold(taskId, attempt),
}))
const requests = new Map<string, Partial<PermissionRequestEvent>>()
jest.mock("@/lib/execution/parked-requests", () => ({
  parkedRequest: (id: string) => requests.get(id),
}))
const dispatch = jest.fn()
jest.mock("@/lib/execution/run-control-dispatch", () => ({
  dispatchInterruptApproval: (input: unknown) => dispatch(input),
}))
const lowRisk = jest.fn(async (..._args: unknown[]) => true)
jest.mock("@/lib/ai/agent/execution/permissions/session-review", () => ({
  isLowRiskCommand: (...args: unknown[]) => lowRisk(...args),
}))
jest.mock("@/lib/db/sessions", () => ({ getSession: async (id: string) => ({ id }) }))
jest.mock("@/lib/db/settings", () => ({ getSettings: async () => ({}) }))
jest.mock("@/lib/chat/session-effective-cwd", () => ({
  resolveEffectiveCwdForSession: async () => "/repo",
}))
/** The desktop's own questions, and its events. */
type DesktopQuestions = {
  onQueue(queue: Partial<PendingConsent>[]): void
  onExpired(prompt: Partial<PendingConsent>): void
}
let mockDesktop: (DesktopQuestions & { close: jest.Mock }) | undefined
const answerDesktop = jest.fn(async (..._args: unknown[]) => "answered")
jest.mock("@/lib/automation/consent-stream", () => ({
  openConsentStream: ({ onQueue, onExpired }: DesktopQuestions) => {
    mockDesktop = { onQueue, onExpired, close: jest.fn() }
    return { respond: (...args: unknown[]) => answerDesktop(...args), close: mockDesktop.close }
  },
}))
jest.mock("@/lib/automation/client", () => ({ localComputerUseToolSupport: jest.fn() }))
let mockTakenOver: ((taken: Omit<Takeover, "task">) => void) | undefined
jest.mock("@/lib/agent-tasks/takeover", () => ({
  onTakeover: (listener: typeof mockTakenOver) => {
    mockTakenOver = listener
    return () => (mockTakenOver = undefined)
  },
}))
let mockIsDesktop = false
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockIsDesktop, transport: {} }))
let attempts: { errorMessage?: string }[] = []
jest.mock("@/lib/db/agent-tasks", () => ({ listAgentTaskAttempts: async () => attempts }))

import { isOnLiveVoiceCall } from "@/lib/runtime/live-voice-call"
import { openCallDesk, type CallDesk } from "./call-desk"
import { useDesktopChoice } from "./desktop-choice"

/** What is waiting to be said, or was, with the way it ends. */
let lines: { id: string; text: string; end(end: AnnouncementEnd, said?: string): Promise<void> }[] =
  []
const voice = {
  announce: jest.fn((id: string, text: string) => {
    return new Promise<AnnouncementOutcome>((resolve) => {
      lines.push({
        id,
        text,
        // A voice that does as it is told reads it out.
        end: async (end, said = text) => {
          resolve({ end, said })
          await settled()
        },
      })
    })
  }),
  withdrawAnnouncement: jest.fn(),
  skipReply: jest.fn(),
  silence: jest.fn(),
}
const settled = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
}
const lastLine = () => lines.at(-1)!

const row = (id: string, over: Partial<ExecutionRunInterrupt> = {}): ExecutionRunInterrupt => ({
  id,
  runId: `run-${id}`,
  type: "tool_approval",
  status: "pending",
  title: "Approve Bash",
  toolName: "Bash",
  createdAt: 1,
  expiresAt: 2,
  ...over,
})
const task = (
  number: number,
  over: Partial<AgentTask> = {},
  approvals: ExecutionRunInterrupt[] = []
): NumberedTask => ({
  number,
  task: {
    id: `task-${number}`,
    title: `Title ${number}`,
    status: "in_progress",
    latestAttemptNo: 1,
    ...over,
  } as AgentTask,
  approvals,
})
/** A task that asks to run a command. */
const asking = (number: number, command: string, more: object = {}) => {
  const id = `ask-${number}`
  requests.set(id, { sessionId: "s", requestId: id, toolName: "Bash", input: { command, ...more } })
  return task(number, {}, [row(id)])
}
const show = async (...tasks: NumberedTask[]) => {
  emit(tasks)
  await settled()
}
const hears = async (
  command: HeardUtterance["command"],
  over: Partial<HeardUtterance> = {}
): Promise<void> => {
  desk.heard({ text: "x", overVoice: false, ...(command ? { command } : {}), ...over })
  await settled()
}

let desk: CallDesk
const onTasks = jest.fn()
beforeEach(() => {
  mockIsDesktop = false
  mockDesktop = undefined
  jest.clearAllMocks()
  lines = []
  attempts = []
  mockListed = []
  requests.clear()
  lowRisk.mockResolvedValue(true)
  dispatch.mockResolvedValue({ accepted: true })
  answerDesktop.mockResolvedValue("answered")
  desk = openCallDesk({ voice, answerAt: "in the list", onTasks })
  desk.at("chat-1")
})
afterEach(() => desk.close())

describe("a result", () => {
  it("is told once, when the task ends during the call", async () => {
    await show(task(1, { status: "completed" }), task(2))
    expect(lines).toEqual([])

    await show(
      task(1, { status: "completed" }),
      task(2, { status: "review", resultPreview: 'It is "blue" now' })
    )
    expect(lines).toHaveLength(1)
    expect(lastLine().text).toContain('Task 2 "Title 2" is finished.')
    expect(lastLine().text).toContain(JSON.stringify('It is "blue" now'))
    expect(lastLine().text).toContain("check the result on the screen")

    // The person accepted it.
    await show(task(1, { status: "completed" }), task(2, { status: "completed" }))
    expect(lines).toHaveLength(1)
  })

  it("is told again for another attempt", async () => {
    await show(task(1, { status: "failed" }))
    await show(task(1, { latestAttemptNo: 2 }))
    await show(task(1, { status: "completed", latestAttemptNo: 2 }))
    expect(lines).toHaveLength(1)
  })

  it.each([
    [{ lastErrorCode: "agent_execution_timeout" }, "ran out of time"],
    [{ lastErrorCode: "agent_execution_failed" }, 'The error was: "No such file"'],
  ])("says why a task failed: %o", async (over, why) => {
    attempts = [{ errorMessage: "No such file" }]
    await show(task(1))
    await show(task(1, { status: "failed", ...over }))
    expect(lastLine().text).toContain(why)
  })

  it("is not told of a task somebody stopped", async () => {
    await show(task(1), task(2))
    await show(task(1, { status: "paused" }), task(2, { status: "cancelled" }))
    expect(lines).toEqual([])
  })

  it("is told again when nobody could hear it, but not for ever", async () => {
    await show(task(1))
    await show(task(1, { status: "completed" }))
    for (let time = 0; time < 5; time++) await lastLine().end("unsaid")
    expect(lines).toHaveLength(3)
  })

  it("is notified after the call when the voice did not get to it", async () => {
    await show(task(1), task(2), task(3), task(4))
    const ended = [1, 2, 3].map((number) => task(number, { status: "completed", updatedAt: 1 }))
    await show(...ended, task(4))
    await lines[0].end("told")
    await lines[1].end("interrupted")
    // The last one ends in the moment of the hang-up, and another one after it.
    mockListed = [
      ...ended,
      task(4, { status: "failed", updatedAt: Date.now() }),
      task(5, { status: "completed", updatedAt: Date.now() + 60_000 }),
    ]
    desk.close()
    await settled()
    expect(notifyUntold.mock.calls).toEqual([
      ["task-3", 1],
      ["task-4", 1],
    ])
  })

  it("does not take a list that could not be read for an empty one", async () => {
    await show(task(1))
    emit(null)
    await show(task(1, { status: "completed" }))
    expect(lines).toHaveLength(1)
  })
})

describe("one permission", () => {
  it("is read out, and the yes to it allows it", async () => {
    await show(asking(1, "npm test"))
    expect(lastLine().text).toContain('"Bash: npm test"')
    await lastLine().end("told")

    await hears("yes", { answers: "approval:ask-1" })

    expect(voice.skipReply).toHaveBeenCalled()
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-ask-1",
        interruptId: "ask-1",
        action: "approve",
        surface: "live-voice",
      })
    )
    expect(lastLine()).toMatchObject({
      id: "answer:ask-1",
      text: expect.stringContaining("The user allowed it"),
    })
  })

  it("is refused by a no", async () => {
    await show(asking(1, "npm test"))
    await lastLine().end("told")
    await hears("no", { answers: "approval:ask-1" })
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ action: "deny" }))
  })

  it("is not allowed by a yes to something else", async () => {
    await show(asking(1, "npm test"))
    await lastLine().end("told")
    await hears("yes")
    await hears(undefined, { answers: "approval:ask-1" })
    expect(dispatch).not.toHaveBeenCalled()
    expect(voice.skipReply).not.toHaveBeenCalled()
  })

  it("is asked again when the word that allows it may be about something said since", async () => {
    await show(asking(1, "npm test"))
    await lastLine().end("told")
    await hears("approve")
    expect(dispatch).not.toHaveBeenCalled()
    expect(lines).toHaveLength(2)
    await lastLine().end("told")
    await hears("approve", { answers: "approval:ask-1" })
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ action: "approve" }))
  })

  it("is not allowed when the voice did not say what it is", async () => {
    await show(asking(1, "npm test"))
    await lastLine().end("told", "Task 1 needs your permission. Is that okay?")
    await hears("yes", { answers: "approval:ask-1" })
    expect(dispatch).not.toHaveBeenCalled()
    expect(lines).toHaveLength(2)
  })

  it("goes to the screen when nobody ever hears it", async () => {
    await show(asking(1, "npm test"))
    for (let time = 0; time < 3; time++) await lastLine().end("unsaid")
    expect(lines).toHaveLength(4)
    expect(lastLine().text).toContain("only be given on the screen, in the list")
  })

  it("names the folder a command runs in when that is another one", async () => {
    await show(asking(1, "npm test", { cwd: "/repo/web" }))
    expect(lastLine().text).toContain("npm test (in the folder /repo/web)")
    expect(lowRisk).toHaveBeenCalledWith(
      "npm test",
      expect.objectContaining({ cwd: "/repo/web" }),
      {}
    )
    await show(asking(2, "npm test", { cwd: "/repo" }))
    expect(lastLine().text).not.toContain("in the folder")
  })

  it.each([
    ["over the voice", async () => hears("yes", { answers: "approval:ask-1", overVoice: true })],
    [
      "before the end",
      async () => {
        await show(asking(1, "npm test"), asking(2, "ls"))
        await show(asking(1, "npm test"))
        await lastLine().end("interrupted")
        await hears("yes")
      },
    ],
  ])("is asked again when the yes came %s", async (_name, answer) => {
    await show(asking(1, "npm test"))
    await lastLine().end("told")
    const before = lines.length
    await answer()
    expect(dispatch).not.toHaveBeenCalled()
    expect(lines.length).toBeGreaterThan(before)
    expect(lastLine()).toMatchObject({
      id: "approval:ask-1",
      text: expect.stringContaining("ask the user whether it may"),
    })
  })

  it("sends the person to the screen when they cannot make themselves heard", async () => {
    await show(asking(1, "npm test"))
    for (let time = 0; time < 3; time++) {
      await lastLine().end("told")
      await hears("yes", { answers: "approval:ask-1", overVoice: true })
    }
    expect(lastLine().text).toContain("only be given on the screen")
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("says so when the answer does not reach the task", async () => {
    dispatch.mockResolvedValueOnce({ accepted: false, reason: "control_failed" })
    dispatch.mockRejectedValueOnce(new Error("no database"))
    await show(asking(1, "npm test"))
    for (const line of [lines[0], lines[0]]) {
      await line.end("told")
      await hears("yes", { answers: "approval:ask-1" })
      expect(lastLine().text).toContain("did not reach it")
    }
  })

  it("is no longer asked for once it was answered elsewhere", async () => {
    await show(asking(1, "npm test"))
    await show(task(1))
    expect(voice.withdrawAnnouncement).toHaveBeenCalledWith("approval:ask-1")
    await hears("approve")
    expect(dispatch).not.toHaveBeenCalled()
  })
})

describe("a permission that needs a click", () => {
  it.each([
    ["one that was not rated low", "make release", () => lowRisk.mockResolvedValue(false)],
    ["one that pushes code", "git push", () => undefined],
    ["one that shows a secret", "cat .env", () => undefined],
  ])("is %s", async (_name, command, prepare) => {
    prepare()
    await show(asking(1, command))
    expect(lastLine().text).toContain("only be given on the screen")
    await lastLine().end("told")
    await hears("yes", { answers: "approval:ask-1" })
    await hears("approve")
    expect(dispatch).not.toHaveBeenCalled()
  })

  it("is one whose content is not known here or may not be said", async () => {
    await show(task(1, {}, [row("gone")]))
    expect(lastLine().text).toContain('to use "Bash"')

    await show(asking(2, "curl --data jane.doe@acme.io a.dev"))
    expect(lastLine().text).not.toContain("curl")
    expect(lastLine().text).toContain("only be given on the screen")
  })
})

describe("several permissions", () => {
  it("are not answered by one yes", async () => {
    await show(asking(1, "npm test"))
    await lastLine().end("told")
    await show(asking(1, "npm test"), asking(2, "ls"))
    expect(lastLine().id).toBe("approvals")
    expect(lastLine().text).toContain('Task 1 "Title 1" and Task 2 "Title 2"')

    await hears("approve")
    await hears("yes", { answers: "approvals" })
    expect(dispatch).not.toHaveBeenCalled()
    expect(lastLine().id).toBe("approvals")
  })

  it("leave the last one to be asked for by itself", async () => {
    await show(asking(1, "npm test"), asking(2, "ls"))
    await show(asking(2, "ls"))
    expect(lastLine()).toMatchObject({ id: "approval:ask-2" })
    expect(lastLine().text).toContain('"Bash: ls"')
  })
})

describe("a step on the desktop", () => {
  /** What the desktop asks about a click of the first task. */
  const click = (label: string, over: object = {}): Partial<PendingConsent> =>
    ({
      id: "step-1",
      sessionKey: "work-1",
      command: "perform_action",
      action: { verb: "click", app: "Notes", target: { role: "AXButton", name: label } },
      ...over,
    }) as Partial<PendingConsent>
  const ask = async (...prompts: Partial<PendingConsent>[]) => {
    mockDesktop!.onQueue(prompts)
    await settled()
  }

  beforeEach(async () => {
    mockIsDesktop = true
    desk.close()
    desk = openCallDesk({ voice, answerAt: "in the list", onTasks })
    desk.at("chat-1")
    await show(task(1, { conversationId: "work-1" }), task(2, { conversationId: "work-2" }))
    onTasks.mockClear()
  })

  it("is read out, and a yes to it lets the desktop go on", async () => {
    await ask(click("Next page"))
    expect(lastLine().text).toContain('Task 1 "Title 1" asks for permission')
    expect(lastLine().text).toContain("Next page")
    await lastLine().end("told")
    await hears("yes", { answers: "approval:step-1" })
    expect(answerDesktop).toHaveBeenCalledWith(expect.objectContaining({ id: "step-1" }), true)
    expect(dispatch).not.toHaveBeenCalled()
    expect(lastLine().text).toContain("The user allowed it")
  })

  it("needs a yes to the control, so its name has to have been heard", async () => {
    await ask(click("Next page"))
    await lastLine().end("told", "Task 1 wants to click something. May it?")
    await hears("yes", { answers: "approval:step-1" })
    expect(answerDesktop).not.toHaveBeenCalled()
  })

  it("is not allowed by hearing the application, which is called the same", async () => {
    await ask(click("Notes"))
    await lastLine().end("told", "Task 1 wants to click something in Notes. May it?")
    await hears("yes", { answers: "approval:step-1" })
    expect(answerDesktop).not.toHaveBeenCalled()
  })

  it("is told once when nobody answered it in time", async () => {
    await ask(click("Next page"))
    await ask()
    mockDesktop!.onExpired(click("Next page"))
    expect(lastLine()).toMatchObject({ id: "expired:task-1" })
    expect(lastLine().text).toContain("so that step was not made")
    const said = lines.length
    mockDesktop!.onExpired(click("Next page", { sessionKey: "elsewhere" }))
    expect(lines).toHaveLength(said)
  })

  it.each(["Send", "删除", ""])("is left for a click on the card: %j", async (label) => {
    await ask(click(label))
    expect(lastLine().text).toContain("in the corner of the Cognia window")
    await lastLine().end("told")
    await hears("yes", { answers: "approval:step-1" })
    expect(answerDesktop).not.toHaveBeenCalled()
  })

  it("can always be refused aloud", async () => {
    await ask(click("Send"))
    await lastLine().end("told")
    await hears("no", { answers: "approval:step-1" })
    expect(answerDesktop).toHaveBeenCalledWith(expect.anything(), false)
  })

  it("says so when the answer came too late, or did not arrive", async () => {
    answerDesktop.mockResolvedValueOnce("gone").mockResolvedValueOnce("failed")
    for (const [id, told] of [
      ["step-1", "too late"],
      ["step-2", "did not reach it"],
    ]) {
      await ask(click("Next page", { id }))
      await lastLine().end("told")
      await hears("yes", { answers: `approval:${id}` })
      expect(lastLine().text).toContain(told)
    }
  })

  it("is not asked again once the desktop has its answer from elsewhere", async () => {
    await ask(click("Next page"))
    await ask()
    expect(voice.withdrawAnnouncement).toHaveBeenCalledWith("approval:step-1")
    await hears("yes", { answers: "approval:step-1" })
    expect(answerDesktop).not.toHaveBeenCalled()
  })

  it("of other work is none of this call's business", async () => {
    await ask(click("Next page", { sessionKey: "elsewhere" }))
    expect(lines).toEqual([])
    expect(onTasks).toHaveBeenLastCalledWith(expect.anything(), new Set())
  })

  it("counts for the task it belongs to", async () => {
    await ask(click("Next page"))
    expect(onTasks).toHaveBeenLastCalledWith(expect.anything(), new Set(["task-1"]))
  })

  it.each([
    ["paused", " and is paused. It goes on when they say so."],
    ["stopping", ". Its agent has not stopped yet"],
    ["not-paused", ". It could not be paused"],
  ] as const)("says that a task is %s after the person took over", (now, how) => {
    mockTakenOver!({ conversationId: "work-2", cause: "escape", now })
    expect(lastLine().text).toContain(
      `The user pressed Escape twice, so Task 2 "Title 2" took its hands off the desktop${how}`
    )
  })

  it("says nothing of a task that had ended, or of other work", () => {
    const said = lines.length
    mockTakenOver!({ conversationId: "work-2", cause: "pointer", now: "ended" })
    mockTakenOver!({ conversationId: "elsewhere", cause: "pointer", now: "paused" })
    mockTakenOver!({ conversationId: "chat-1", cause: "pointer" })
    expect(lines).toHaveLength(said)
  })

  it("is no longer followed after the call, and the window is chosen anew for the next", () => {
    useDesktopChoice.getState().choose({ processId: 1, windowId: 2, appName: "Notes", title: "" })
    const { close } = mockDesktop!
    desk.close()
    expect(close).toHaveBeenCalled()
    expect(mockTakenOver).toBeUndefined()
    expect(useDesktopChoice.getState().window).toBeNull()
  })
})

describe("stop", () => {
  it("takes the hands off the desktop, spoken or pressed", async () => {
    await hears("stop")
    expect(pauseDesktop).toHaveBeenCalledWith("chat-1", expect.any(Function))
    // The controller ended the voice when it heard the word.
    expect(voice.silence).not.toHaveBeenCalled()

    desk.stop()
    expect(voice.silence).toHaveBeenCalledTimes(1)
    expect(pauseDesktop).toHaveBeenCalledTimes(2)
  })

  it("says of a task that it did not stop", async () => {
    await hears("stop")
    pauseDesktop.mock.calls[0][1](task(2), "It has not stopped yet.")
    expect(lastLine().text).toContain('Task 2 "Title 2": It has not stopped yet.')

    pauseDesktop.mockRejectedValueOnce(new Error("no database"))
    await hears("stop")
    expect(lastLine().text).toContain("did not reach the tasks")
  })

  it("leaves the work alone when only the voice should be quiet", async () => {
    await hears("quiet")
    expect(pauseDesktop).not.toHaveBeenCalled()
  })
})

describe("the call", () => {
  it("is known to the work it handed over, until it ends", () => {
    expect(isOnLiveVoiceCall("chat-1")).toBe(true)
    desk.at("chat-1")
    expect(unsubscribe).not.toHaveBeenCalled()

    desk.close()
    expect(isOnLiveVoiceCall("chat-1")).toBe(false)
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })

  it("can be without a chat", async () => {
    const blank = openCallDesk({ voice, answerAt: "in the list" })
    blank.stop()
    blank.heard({ text: "ok", command: "yes", overVoice: false })
    blank.close()
    expect(pauseDesktop).not.toHaveBeenCalled()
  })
})
