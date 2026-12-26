/**
 * @jest-environment jsdom
 */

import { waitFor } from "@testing-library/react"
import type { ChatSession } from "@cognia/agent-config-types"

const projectState = {
  activeProjectId: "p1",
  projects: [] as Array<{ id: string; name: string; isArchived?: boolean }>,
  setActiveProject: jest.fn((_id: string) => true),
}
const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: async () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
const requestWorkspaceDialog = jest.fn()
jest.mock("@/lib/workspace/workspace-dialog-request", () => ({
  requestWorkspaceDialog: (...args: unknown[]) => requestWorkspaceDialog(...args),
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => projectState },
}))
const uiState = { setSelectedGuild: jest.fn(), requestConversationReveal: jest.fn() }
jest.mock("@/stores/ui", () => ({ useUIStore: { getState: () => uiState } }))
const setActiveSession = jest.fn()
jest.mock("@/stores/chat", () => ({ useChatStore: { getState: () => ({ setActiveSession }) } }))
const getSession = jest.fn()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => getSession(id) }))

import {
  focusSession,
  focusSessionInItsWorkspace,
  followSessionWorkspace,
  isOnChatRoute,
} from "./focus-session"

const teamSession = { id: "s2", projectId: "p2", kind: "team", teamId: "t1" } as ChatSession

beforeEach(() => {
  jest.clearAllMocks()
  projectState.activeProjectId = "p1"
  projectState.projects = []
})

describe("a conversation whose workspace cannot be opened (sidebar audit 05)", () => {
  beforeEach(() => {
    projectState.projects = [{ id: "p2", name: "Other", isArchived: true }]
    projectState.setActiveProject.mockReturnValueOnce(false)
  })

  it("focuses nothing and says the workspace is archived, with the way to restore it", async () => {
    const select = jest.fn()
    expect(focusSession(teamSession, "s2", select)).toBe(false)
    expect(select).not.toHaveBeenCalled()
    expect(uiState.setSelectedGuild).not.toHaveBeenCalled()
    expect(uiState.requestConversationReveal).not.toHaveBeenCalled()
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))
    const [message, options] = toastError.mock.calls[0]!
    expect(message).toBe('followArchived:{"name":"Other"}')
    options.action.onClick()
    expect(requestWorkspaceDialog).toHaveBeenCalledWith("manage", { workspaceId: "p2" })
  })

  it("offers no restore for a workspace that is being removed", async () => {
    projectState.projects = [{ id: "p2", name: "Other" }]
    expect(followSessionWorkspace(teamSession)).toBe(false)
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('followRemoved:{"name":"Other"}'))
  })

  it("tells a caller holding only the id", async () => {
    getSession.mockResolvedValueOnce(teamSession)
    await expect(focusSessionInItsWorkspace("s2")).resolves.toBe(false)
    expect(setActiveSession).not.toHaveBeenCalled()
  })
})

describe("focusSession", () => {
  it("follows the workspace and the team before selecting, then asks for the row", () => {
    const select = jest.fn()
    focusSession(teamSession, "s2", select)
    expect(projectState.setActiveProject).toHaveBeenCalledWith("p2")
    expect(uiState.setSelectedGuild).toHaveBeenCalledWith({ kind: "team", teamId: "t1" })
    expect(select).toHaveBeenCalledWith("s2")
    expect(uiState.requestConversationReveal).toHaveBeenCalledWith("s2")
    expect(projectState.setActiveProject.mock.invocationCallOrder[0]).toBeLessThan(
      select.mock.invocationCallOrder[0]
    )
  })

  it("opens a direct conversation under Direct Messages and stays in its own workspace", () => {
    const select = jest.fn()
    focusSession({ projectId: "p1", kind: "direct" } as ChatSession, "s1", select)
    expect(projectState.setActiveProject).not.toHaveBeenCalled()
    expect(uiState.setSelectedGuild).toHaveBeenCalledWith({ kind: "dm" })
  })

  it("still focuses an id whose row is unknown, with nothing to follow", () => {
    const select = jest.fn()
    focusSession(undefined, "ghost", select)
    expect(projectState.setActiveProject).not.toHaveBeenCalled()
    expect(uiState.setSelectedGuild).not.toHaveBeenCalled()
    expect(select).toHaveBeenCalledWith("ghost")
    expect(uiState.requestConversationReveal).toHaveBeenCalledWith("ghost")
  })
})

describe("focusSessionInItsWorkspace", () => {
  it("reads the row, follows it, and focuses it in the chat store", async () => {
    getSession.mockResolvedValueOnce(teamSession)
    await focusSessionInItsWorkspace("s2")
    expect(projectState.setActiveProject).toHaveBeenCalledWith("p2")
    expect(uiState.setSelectedGuild).toHaveBeenCalledWith({ kind: "team", teamId: "t1" })
    expect(setActiveSession).toHaveBeenCalledWith("s2")
  })

  it("still focuses a conversation it could not load", async () => {
    getSession.mockRejectedValueOnce(new Error("gone"))
    await focusSessionInItsWorkspace("s-x")
    expect(projectState.setActiveProject).not.toHaveBeenCalled()
    expect(setActiveSession).toHaveBeenCalledWith("s-x")
  })
})

describe("isOnChatRoute", () => {
  it("is the root route only", () => {
    expect(isOnChatRoute("/")).toBe(true)
    expect(isOnChatRoute("/conversations")).toBe(false)
    expect(isOnChatRoute("/settings")).toBe(false)
  })
})
