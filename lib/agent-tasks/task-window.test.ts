const openWindows = jest.fn()
jest.mock("@/lib/skills/recording/recorder-client", () => ({
  recordListCaptureTargets: () => openWindows(),
}))
const sessions = new Map<string, object>()
const updateSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({
  getSession: async (id: string) => sessions.get(id),
  updateSession: (...args: unknown[]) => updateSession(...args),
}))
jest.mock("@/lib/db/agent-tasks", () => ({
  getAgentTask: async (id: string) =>
    id === "gone"
      ? undefined
      : { id, title: `Title ${id}`, conversationId: id === "plain" ? undefined : `work-${id}` },
}))
jest.mock("./desktop", () => ({
  AgentTaskDesktopError: class extends Error {
    constructor(
      readonly reason: string,
      readonly what: string
    ) {
      super(reason)
    }
  },
}))

import { useWindowQuestion } from "@/lib/automation/window-choice"
import {
  askForTaskWindow,
  assertTaskWindowOpen,
  giveTaskWindow,
  isWindowOpen,
  windowOfTask,
} from "./task-window"

const notes = { processId: 1, windowId: 2, appName: "Notes", title: "Groceries" }
const listed = { ...notes, focused: false, minimized: false }
const task = { conversationId: "work" }

beforeEach(() => {
  jest.clearAllMocks()
  openWindows.mockResolvedValue([listed])
  sessions.clear()
  sessions.set("work", { id: "work", desktopWindow: notes })
})

it("knows its window again under another title", async () => {
  openWindows.mockResolvedValue([{ ...listed, title: "Packing" }])
  await expect(assertTaskWindowOpen(task)).resolves.toBeUndefined()
})

it.each([
  ["was closed", []],
  ["is another one of the application", [{ ...listed, windowId: 3 }]],
  // After a restart the same numbers name something else.
  ["has its numbers used by another application", [{ ...listed, appName: "Mail" }]],
])("does not start a task whose window %s", async (_name, open) => {
  openWindows.mockResolvedValue(open)
  await expect(isWindowOpen(notes)).resolves.toBe(false)
  await expect(assertTaskWindowOpen(task)).rejects.toMatchObject({
    reason: "window-gone",
    what: "Notes",
  })
})

it("looks at no window for a task without one", async () => {
  sessions.set("none", { id: "none", desktopWindow: null })
  for (const conversationId of [undefined, "none", "deleted"]) {
    await expect(windowOfTask({ conversationId })).resolves.toBeUndefined()
    await assertTaskWindowOpen({ conversationId })
  }
  expect(openWindows).not.toHaveBeenCalled()
})

it("gives a task the window the person chose now", async () => {
  await giveTaskWindow("one", notes)
  expect(updateSession).toHaveBeenCalledWith("work-one", { desktopWindow: notes })
  updateSession.mockClear()
  await giveTaskWindow("gone", notes)
  await giveTaskWindow("plain", notes)
  expect(updateSession).not.toHaveBeenCalled()
})

describe("another window for a task", () => {
  const question = () => useWindowQuestion.getState().question
  const asked = async () => {
    const chosen = askForTaskWindow("one")
    while (!question()) await Promise.resolve()
    return { chosen, question: question()! }
  }
  beforeEach(() => sessions.set("work-one", { id: "work-one", desktopWindow: notes }))

  it("is the one the person chooses", async () => {
    const { chosen, question } = await asked()
    expect(question.purpose).toEqual({ kind: "task", title: "Title one", appName: "Notes" })
    const mail = { ...notes, windowId: 4, appName: "Mail" }
    question.answer(mail)
    await expect(chosen).resolves.toBe(true)
    expect(updateSession).toHaveBeenCalledWith("work-one", { desktopWindow: mail })
  })

  it("is none when they close the list, or when the task has no window", async () => {
    const { chosen, question } = await asked()
    question.answer(undefined)
    await expect(chosen).resolves.toBe(false)
    await expect(askForTaskWindow("plain")).resolves.toBe(false)
    await expect(askForTaskWindow("gone")).resolves.toBe(false)
    expect(updateSession).not.toHaveBeenCalled()
  })
})
