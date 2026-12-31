import type { Character, ChatSession } from "@cognia/agent-config-types"

let mockPossible = true
jest.mock("./desktop-choice", () => {
  const actual = jest.requireActual("./desktop-choice")
  return { ...actual, desktopTasksPossible: async () => mockPossible }
})
let mockEnabled = true
jest.mock("@/lib/automation/client", () => ({
  desktop: { settingsGet: async () => ({ enabled: mockEnabled }) },
  localComputerUseToolSupport: jest.fn(),
}))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
const openWindows = jest.fn()
jest.mock("@/lib/skills/recording/recorder-client", () => ({
  recordListCaptureTargets: () => openWindows(),
}))
const holding = jest.fn()
jest.mock("@/lib/agent-tasks/desktop", () => ({
  taskHoldingDesktop: (taskId?: string) => holding(taskId),
}))
jest.mock("@/lib/db/agent-tasks", () => ({
  getAgentTask: async (id: string) => ({ id, conversationId: "work" }),
}))
let agent: Partial<Character> | undefined
jest.mock("@/lib/db/characters", () => ({ resolveCharacterById: async () => agent }))
let mockLive: object | undefined
jest.mock("@/lib/speech/settings", () => ({
  speechSettingsView: { get: () => ({ liveVoice: mockLive }) },
}))
const getSession = jest.fn()
const updateSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({
  getSession: (id: string) => getSession(id),
  updateSession: (...args: unknown[]) => updateSession(...args),
}))

import { useWindowQuestion } from "@/lib/automation/window-choice"
import { acquireLiveVoiceFocus } from "@/lib/runtime/audio-focus"
import { useDesktopChoice } from "./desktop-choice"
import { desktopTaskSettings, renewDesktopWindow } from "./desktop-task"

const notes = { processId: 1, windowId: 2, appName: "Notes", title: "Groceries" }
const mail = { processId: 3, windowId: 4, appName: "Mail", title: "Inbox" }
const listed = (window: typeof notes) => ({ ...window, focused: false, minimized: false })
const chat = (over: Partial<ChatSession> = {}) => ({ id: "chat", ...over }) as ChatSession
const choice = () => useDesktopChoice.getState()
const listIsOpen = () => useWindowQuestion.getState().question !== null

let hangUp: () => void
beforeEach(() => {
  mockPossible = true
  mockEnabled = true
  agent = undefined
  mockLive = undefined
  openWindows.mockReset().mockResolvedValue([listed(notes)])
  holding.mockReset().mockResolvedValue(undefined)
  getSession.mockReset()
  updateSession.mockReset()
  choice().reset()
  choice().choose(notes)
  hangUp = acquireLiveVoiceFocus("call")
})
afterEach(() => hangUp())

describe("a desktop task", () => {
  it("starts in the chosen window with the chat's own model", async () => {
    await expect(desktopTaskSettings(chat())).resolves.toEqual({ desktopWindow: notes })
  })

  it("runs on the model chosen for desktop work, without what belongs to the chat's", async () => {
    mockLive = { desktopModel: { providerId: "anthropic", modelId: "claude-opus-5-6" } }
    const settings = await desktopTaskSettings(
      chat({ runtimeRef: { kind: "external", runtimeId: "codex" } as never, accountId: "work" })
    )
    expect(settings).toMatchObject({
      desktopWindow: notes,
      model: "claude-opus-5-6",
      providerOverride: "anthropic",
      runtimeRef: { kind: "builtin" },
    })
    expect(settings).toHaveProperty("accountId", undefined)
    expect(settings).toHaveProperty("engineMode", undefined)
  })

  it("has the person choose a window first, and says what they have to do", async () => {
    choice().reset()
    const refused = desktopTaskSettings(chat())
    await expect(refused).rejects.toMatchObject({ reason: "no-window" })
    await expect(refused).rejects.toThrow("Ask the user to choose one")
    expect(listIsOpen()).toBe(true)
  })

  it("opens no list once the call is over", async () => {
    choice().reset()
    hangUp()
    await expect(desktopTaskSettings(chat())).rejects.toMatchObject({ reason: "no-window" })
    expect(listIsOpen()).toBe(false)
  })

  it("does not take another window for one that was closed", async () => {
    openWindows.mockResolvedValue([listed(mail)])
    await expect(desktopTaskSettings(chat())).rejects.toThrow('"Notes" that was chosen is closed')
    expect(choice().window).toBeNull()
    expect(listIsOpen()).toBe(true)
  })

  it("waits for the one that has the desktop", async () => {
    holding.mockResolvedValue({ id: "other", title: "Fill the form" })
    await expect(desktopTaskSettings(chat())).rejects.toMatchObject({ reason: "desktop-busy" })
    await expect(desktopTaskSettings(chat())).rejects.toThrow('"Fill the form"')
  })

  it("needs a desktop that may be used", async () => {
    mockEnabled = false
    await expect(desktopTaskSettings(chat())).rejects.toThrow("switched off")
    mockPossible = false
    await expect(desktopTaskSettings(chat())).rejects.toMatchObject({ reason: "no-desktop" })
  })

  it.each<[string, Partial<Character>, string, string]>([
    [
      "may not use the computer",
      { enableComputerUse: false },
      "may not use the computer",
      "agent-without-desktop",
    ],
    [
      "works out of sight",
      { enableComputerUse: true, computerUseSettings: { screenOffMode: true } as never },
      "a display of its own",
      "agent-without-desktop",
    ],
    [
      "works on another machine",
      {
        enableComputerUse: true,
        computerUseTarget: { kind: "remote", connectionId: "box" } as never,
      },
      "another machine",
      "other-desktop",
    ],
  ])("is refused for an agent that %s", async (_name, over, why, reason) => {
    agent = { id: "ada", name: "Ada", ...over }
    const refused = desktopTaskSettings(chat({ characterId: "ada" }))
    await expect(refused).rejects.toMatchObject({ reason })
    await expect(refused).rejects.toThrow(why)
  })

  it("is refused for an agent that brings its own tools, unless a model is set", async () => {
    const refused = desktopTaskSettings(
      chat({ runtimeRef: { kind: "external", runtimeId: "codex" } as never })
    )
    await expect(refused).rejects.toMatchObject({ reason: "agent-needs-model" })
    await expect(refused).rejects.toThrow("choose a model for desktop tasks")
  })
})

describe("a desktop task that goes on", () => {
  const task = { id: "t1", conversationId: "work" }

  it("keeps its own window, whatever is chosen now", async () => {
    getSession.mockResolvedValue({ id: "work", desktopWindow: mail })
    openWindows.mockResolvedValue([listed(notes), listed(mail)])
    await renewDesktopWindow(task)
    expect(holding).toHaveBeenCalledWith("t1")
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("moves to the window that is chosen now when its own was closed", async () => {
    getSession.mockResolvedValue({ id: "work", desktopWindow: mail })
    await renewDesktopWindow(task)
    expect(updateSession).toHaveBeenCalledWith("work", { desktopWindow: notes })
  })

  it("stays as it is when no window is left for it", async () => {
    getSession.mockResolvedValue({ id: "work", desktopWindow: mail })
    choice().reset()
    await expect(renewDesktopWindow(task)).rejects.toMatchObject({ reason: "no-window" })
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("is not asked for a window when it never had one", async () => {
    for (const none of [null, undefined]) {
      getSession.mockResolvedValue({ id: "work", desktopWindow: none })
      await renewDesktopWindow(task)
    }
    await renewDesktopWindow({ id: "t2" })
    expect(openWindows).not.toHaveBeenCalled()
  })
})
