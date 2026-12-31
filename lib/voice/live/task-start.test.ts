/** @jest-environment jsdom */
import type { ChatSession } from "@cognia/agent-config-types"
import type { AgentTaskGestureOutcome } from "@/lib/agent-tasks/dispatch"
import { getAgentTask, listAgentTasksStartedFrom } from "@/lib/db/agent-tasks"
import { persistMessages } from "@/lib/db/messages"
import { getDb } from "@/lib/db/schema"
import { createSession, getSession, updateSession } from "@/lib/db/sessions"
import { createDbTestFixture } from "@/lib/db/test-fixture"

let mockCopy = false
jest.mock("@/lib/execution/dispatch-transport", () => ({ isHostCopy: () => mockCopy }))
let mockRunsTasks = true
jest.mock("@/lib/scheduler/host-support", () => ({
  getTaskTypeHostSupport: () => ({ supported: mockRunsTasks }),
}))
const gesture = jest.fn(async (_input: unknown): Promise<AgentTaskGestureOutcome> => ({
  ok: true,
  start: "running",
}))
jest.mock("@/lib/agent-tasks/dispatch", () => ({
  performAssistantGesture: (input: unknown) => gesture(input),
}))
jest.mock("@/lib/agent-tasks/runtime", () => ({
  agentTaskScheduleId: (id: string) => `schedule:${id}`,
}))
const isRepo = jest.fn(async (_path: string) => true)
jest.mock("@/lib/git/commands", () => ({ gitIsRepo: (path: string) => isRepo(path) }))
const mockProjects: object[] = []
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: {
    getState: () => ({ loaded: true, projects: mockProjects, load: async () => undefined }),
  },
}))
const startNewSession = jest.fn()
jest.mock("@/lib/chat/start-session", () => ({
  startNewSession: (input: object) => startNewSession(input),
}))

const desktopSettings = jest.fn()
jest.mock("./desktop-task", () => ({
  desktopTaskSettings: (chat: ChatSession) => desktopSettings(chat),
}))

import { useAgentRuntimeStore } from "@/stores/agent/agent-runtime-store"
import type { VoiceTaskRefusal } from "./task-refusal"
import { startVoiceTask, type VoiceTaskRequest } from "./task-start"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
beforeEach(async () => {
  await fixture.restore()
  jest.clearAllMocks()
  mockCopy = false
  mockRunsTasks = true
  mockProjects.splice(0, Infinity, {
    id: "project-1",
    roots: [{ id: "root-1", path: "/repo", isPrimary: true }],
  })
  startNewSession.mockImplementation(async ({ title, projectId }: ChatSession) =>
    createSession({ title, projectId, executionContext: { location: "managedWorktree" } as never })
  )
})

const openChat = async (patch: Partial<ChatSession> = {}) => {
  const { id } = await createSession({ title: "Chat", projectId: "project-1" })
  await updateSession(id, patch)
  return id
}
const request = (chatId: string, over: Partial<VoiceTaskRequest> = {}): VoiceTaskRequest => ({
  chatId,
  callId: "call-1",
  requestId: "tool-1",
  title: "Fix the header",
  instructions: "Make the header blue",
  ...over,
})
const conversationOf = async (taskId: string) =>
  (await getSession((await getAgentTask(taskId))!.conversationId!))!

it("gives the work a card and a conversation with the chat's settings", async () => {
  const chatId = await openChat({
    characterId: "writer",
    model: "big",
    providerOverride: "anthropic",
    effort: "high",
    permissionMode: "acceptEdits",
    sandboxEnabled: true,
    runtimeRef: { kind: "external", agentId: "codex" },
    workingDir: "/repo/",
  })
  const { task, start } = await startVoiceTask(request(chatId))

  expect(start).toEqual({ ok: true, start: "running" })
  expect(task).toMatchObject({
    agentId: "writer",
    projectId: "project-1",
    title: "Fix the header",
    description: "Make the header blue",
    dispatchedBy: { sessionId: chatId, callId: "call-1" },
  })
  expect(startNewSession).toHaveBeenCalledWith(
    expect.objectContaining({
      activate: false,
      rememberChoice: false,
      projectId: "project-1",
      rootId: "root-1",
      executionLocation: "managedWorktree",
      executionBase: { kind: "localHead" },
      worktreeName: expect.stringMatching(/^thread\/fix-the-header-/),
    })
  )
  const conversation = await conversationOf(task.id)
  expect(conversation).toMatchObject({
    model: "big",
    providerOverride: "anthropic",
    effort: "high",
    permissionMode: "acceptEdits",
    sandboxEnabled: true,
    runtimeRef: { kind: "external", agentId: "codex" },
    parentSessionId: chatId,
    origin: { kind: "scheduled-task", taskId: `schedule:${task.id}` },
    // Where it works is its own, not the chat's.
    executionContext: { location: "managedWorktree" },
  })
  expect(conversation.workingDir).toBeUndefined()
  expect(gesture).toHaveBeenCalledWith({
    taskId: task.id,
    gesture: { kind: "start" },
    by: { kind: "human" },
    confirmed: true,
  })
})

it("runs on what the chat runs on, also when the chat's row does not say", async () => {
  useAgentRuntimeStore.setState({ runtimeRef: { kind: "external", agentId: "codex" } })
  try {
    const { task } = await startVoiceTask(request(await openChat()))
    expect((await conversationOf(task.id)).runtimeRef).toEqual({
      kind: "external",
      agentId: "codex",
    })
  } finally {
    useAgentRuntimeStore.setState(useAgentRuntimeStore.getInitialState())
  }
})

it("works in the folder of a chat that belongs to no workspace", async () => {
  const { id } = await createSession({ title: "Chat" })
  await updateSession(id, { projectId: undefined, workingDir: "/notes" })
  startNewSession.mockImplementation(async ({ title }: ChatSession) => createSession({ title }))
  const { task } = await startVoiceTask(request(id))
  expect((await conversationOf(task.id)).workingDir).toBe("/notes")
})

it("runs as the plain assistant in a chat without an agent", async () => {
  const { task } = await startVoiceTask(request(await openChat()))
  expect(task.agentId).toBe("assistant")
})

it("takes along what was said last, without what is private in it", async () => {
  const chatId = await openChat()
  await persistMessages(
    chatId,
    Array.from({ length: 10 }, (_, index) => ({
      id: `m${index}`,
      role: "user" as const,
      parts: [
        { type: "text" as const, text: index === 9 ? "Mail bob@example.com" : `Turn ${index}` },
      ],
    }))
  )
  const { task } = await startVoiceTask(request(chatId))
  const { content } = (await conversationOf(task.id)).branchSeed!
  expect(content).toContain("Turn 8")
  expect(content).not.toContain("Turn 1\n")
  expect(content).not.toContain("bob@example.com")
})

it("makes one task of the same request, and another of a new one", async () => {
  const chatId = await openChat()
  const first = await startVoiceTask(request(chatId))
  await expect(startVoiceTask(request(chatId))).resolves.toEqual({
    task: expect.objectContaining({ id: first.task.id }),
  })
  expect(gesture).toHaveBeenCalledTimes(1)
  await startVoiceTask(request(chatId, { requestId: "tool-2" }))
  await expect(listAgentTasksStartedFrom(chatId)).resolves.toHaveLength(2)
})

describe("refuses, and makes nothing", () => {
  const refused = async (
    chatId: string,
    reason: VoiceTaskRefusal,
    says: string,
    over: Partial<VoiceTaskRequest> = {}
  ) => {
    const before = await getDb().sessions.count()
    // The reason is for the screen, the words are for the voice model.
    await expect(startVoiceTask(request(chatId, over))).rejects.toMatchObject({
      reason,
      message: expect.stringContaining(says),
    })
    await expect(getDb().sessions.count()).resolves.toBe(before)
    await expect(getDb().agentTasks.count()).resolves.toBe(0)
  }

  it("a task without words", async () => {
    await refused(await openChat(), "empty", "is empty", { instructions: " " })
  })

  it("a call in a browser, where no task can run", async () => {
    mockRunsTasks = false
    await refused(await openChat(), "needs-app", "desktop app")
  })

  it("a chat that works on another computer", async () => {
    const here = await openChat()
    mockCopy = true
    await refused(here, "other-computer", "another computer")
    mockCopy = false
    await refused(
      await openChat({ hostBinding: { origin: { kind: "remote", hostId: "h" } } }),
      "other-computer",
      "another computer"
    )
    await refused(
      await openChat({
        executionContext: {
          workspaceBinding: { kind: "ssh", profileId: "p", remoteRoot: "/srv" },
        } as never,
      }),
      "ssh-folder",
      "SSH"
    )
  })

  it("a chat several answer in", async () => {
    await refused(await openChat({ squadId: "squad-1" }), "team-chat", "one agent")
    await refused(await openChat({ kind: "team", teamId: "team-1" }), "team-chat", "one agent")
  })

  it("a folder typed for the chat that its workspace does not have", async () => {
    await refused(await openChat({ workingDir: "/elsewhere" }), "other-folder", "/elsewhere")
  })

  it("a workspace that is not on this computer", async () => {
    const chatId = await openChat()
    mockProjects.length = 0
    await refused(chatId, "folder-gone", "not on this computer")
  })

  it("a folder that is gone, instead of taking another one", async () => {
    await refused(
      await openChat({ executionContext: { rootId: "gone" } as never }),
      "folder-gone",
      "no longer in this workspace"
    )
  })

  it("a folder nobody can look into, instead of working in it directly", async () => {
    isRepo.mockRejectedValueOnce(new Error("disk asleep"))
    await refused(await openChat(), "folder-unreadable", "disk asleep")
  })
})

it("refuses a task for a chat that was deleted", async () => {
  await expect(startVoiceTask(request("no-such-chat"))).rejects.toMatchObject({
    reason: "chat-gone",
  })
})

it("starts nothing when the call takes the request back first", async () => {
  const chatId = await openChat()
  const abort = new AbortController()
  startNewSession.mockImplementationOnce(async ({ title }: ChatSession) => {
    const made = await createSession({ title })
    abort.abort(new Error("taken back"))
    return made
  })
  await expect(startVoiceTask(request(chatId, { signal: abort.signal }))).rejects.toThrow(
    "taken back"
  )
  expect(gesture).not.toHaveBeenCalled()
  await expect(getDb().sessions.count()).resolves.toBe(1)
})

it("leaves no conversation behind when the card cannot be made", async () => {
  const chatId = await openChat()
  jest.spyOn(getDb().agentTasks, "add").mockImplementationOnce(() => {
    throw new Error("quota")
  })
  await expect(startVoiceTask(request(chatId))).rejects.toThrow("quota")
  await expect(getDb().sessions.count()).resolves.toBe(1)
})

describe("the desktop", () => {
  const window = { processId: 1, windowId: 2, appName: "Notes", title: "" }

  it("is closed to work that was not started for it", async () => {
    const { task } = await startVoiceTask(request(await openChat()))
    expect(await conversationOf(task.id)).toHaveProperty("desktopWindow", null)
    expect(desktopSettings).not.toHaveBeenCalled()
  })

  it("is one window for work that needs it, on the model that was set for that", async () => {
    desktopSettings.mockResolvedValue({
      desktopWindow: window,
      model: "seer",
      providerOverride: "openai",
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      accountId: undefined,
    })
    const chatId = await openChat({
      model: "big",
      providerOverride: "anthropic",
      accountId: "mine",
      runtimeRef: { kind: "external", agentId: "codex" },
    })
    const { task } = await startVoiceTask(request(chatId, { desktop: true }))
    const conversation = await conversationOf(task.id)
    expect(conversation).toMatchObject({
      desktopWindow: window,
      model: "seer",
      providerOverride: "openai",
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
    })
    expect(conversation.accountId).toBeUndefined()
  })

  it("makes nothing when no window may be used", async () => {
    desktopSettings.mockRejectedValue(new Error("no window"))
    const chatId = await openChat()
    await expect(startVoiceTask(request(chatId, { desktop: true }))).rejects.toThrow("no window")
    expect(startNewSession).not.toHaveBeenCalled()
    expect(await listAgentTasksStartedFrom(chatId)).toEqual([])
  })
})
