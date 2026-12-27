import { HOME_COMPOSER_DRAFT_KEY } from "@/lib/db/chat-drafts"

let composerSession: string | null | undefined
jest.mock("@/lib/chat/composer-destinations", () => ({
  resolveComposerDestination: () => (composerSession === undefined ? undefined : {}),
  composerDestinationSession: () => composerSession ?? null,
}))

const getSessionMock = jest.fn()
jest.mock("@/lib/db/sessions", () => ({
  getSession: (id: string) => getSessionMock(id),
}))

const chat = { activeSessionId: null as string | null, setActiveSession: jest.fn() }
jest.mock("@/stores/chat", () => ({ useChatStore: { getState: () => chat } }))

const sessions = { sessions: [] as Array<Record<string, unknown>> }
jest.mock("@/stores/chat/session-store", () => ({
  useSessionStore: { getState: () => sessions },
}))

const ui = {
  selectedGuild: { kind: "dm" } as { kind: string; teamId?: string },
  setSelectedGuild: jest.fn(),
  requestChatHome: jest.fn(),
}
jest.mock("@/stores/ui", () => ({ useUIStore: { getState: () => ui } }))

import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import { chooseChatDraft, deliverToChatDraft } from "./deliver-to-chat"

const INTENT = { candidateId: "c1", prompt: "Explain", mode: "append" as const }
const staged = (key: string) => useComposerIntentStore.getState().pendingBySession[key]

beforeEach(() => {
  jest.clearAllMocks()
  composerSession = undefined
  chat.activeSessionId = null
  sessions.sessions = []
  ui.selectedGuild = { kind: "dm" }
  getSessionMock.mockResolvedValue(undefined)
  useComposerIntentStore.setState({ pendingBySession: {}, queuedBySession: {} })
})

it("drafts in the conversation whose composer the user is in", async () => {
  composerSession = "side"
  chat.activeSessionId = "main"
  sessions.sessions = [{ id: "side", kind: "direct" }]
  const target = await chooseChatDraft()
  expect(deliverToChatDraft(target, INTENT)).toEqual({ opened: true })
  expect(staged("side")).toEqual(INTENT)
  expect(chat.setActiveSession).toHaveBeenCalledWith("side")
})

it("leaves a team welcome page and everything picked on it alone", async () => {
  composerSession = null
  ui.selectedGuild = { kind: "team", teamId: "t1" }
  const target = await chooseChatDraft()
  expect(deliverToChatDraft(target, INTENT)).toEqual({ opened: true })
  expect(staged(HOME_COMPOSER_DRAFT_KEY)).toEqual(INTENT)
  // No guild argument: the team stays selected and its first send creates the conversation.
  expect(ui.requestChatHome).toHaveBeenCalledWith(undefined)
  expect(chat.setActiveSession).not.toHaveBeenCalled()
})

it.each([
  ["a sub-agent's thread", { id: "s", kind: "subagent" }],
  ["one another device holds", { id: "s", kind: "direct", handoffLock: { by: "phone" } }],
  ["one that was deleted", undefined],
])("goes to the new-chat page instead of %s", async (_name, record) => {
  chat.activeSessionId = "s"
  getSessionMock.mockResolvedValue(record)
  const target = await chooseChatDraft()
  expect(target).toEqual({ session: null, chosenFrom: "s" })
  deliverToChatDraft(target, INTENT)
  expect(staged("s")).toBeUndefined()
  expect(staged(HOME_COMPOSER_DRAFT_KEY)).toEqual(INTENT)
})

it("refuses to guess when the conversation cannot be looked up", async () => {
  chat.activeSessionId = "s"
  getSessionMock.mockRejectedValue(new Error("database is closed"))
  await expect(chooseChatDraft()).rejects.toThrow("database is closed")
})

it("leaves the user where they went while the handoff was on its way", async () => {
  chat.activeSessionId = "a"
  sessions.sessions = [
    { id: "a", kind: "direct" },
    { id: "b", kind: "direct" },
  ]
  const target = await chooseChatDraft()
  chat.activeSessionId = "b"
  expect(deliverToChatDraft(target, INTENT)).toEqual({ opened: false })
  expect(staged("a")).toEqual(INTENT)
  expect(chat.setActiveSession).not.toHaveBeenCalled()
})

it("shows the conversation's own team, and leaves pages that are not chats", async () => {
  chat.activeSessionId = "team-chat"
  sessions.sessions = [{ id: "team-chat", kind: "team", teamId: "t2" }]
  deliverToChatDraft(await chooseChatDraft(), INTENT)
  expect(ui.setSelectedGuild).toHaveBeenCalledWith({ kind: "team", teamId: "t2" })

  chat.activeSessionId = null
  ui.selectedGuild = { kind: "canvas" }
  deliverToChatDraft(await chooseChatDraft(), INTENT)
  expect(ui.requestChatHome).toHaveBeenCalledWith({ kind: "dm" })
})
