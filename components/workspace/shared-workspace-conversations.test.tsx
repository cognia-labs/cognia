/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ dateTime: (date: Date) => `date(${date.getTime()})` }),
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn(), success: jest.fn() } }))
const push = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn() }),
}))
const setSelectedGuild = jest.fn()
jest.mock("@/stores/ui", () => ({
  useUIStore: { getState: () => ({ setSelectedGuild }) },
}))
let mockAvailability: { state: string } = { state: "available" }
jest.mock("@/hooks/collab/use-shared-chat-enabled", () => ({
  useSharedChatAvailability: () => mockAvailability,
}))
const resolveContext = jest.fn()
jest.mock("@/lib/collab/runtime-client", () => ({
  resolveCurrentCollabContext: () => resolveContext(),
}))
const listSessions = jest.fn()
jest.mock("@/lib/collab/shared-chat-sync", () => ({
  listAndCacheSharedSessions: (...args: unknown[]) => listSessions(...args),
}))
const openShared = jest.fn()
jest.mock("@/lib/collab/open-shared-session", () => ({
  openAcceptedSharedSession: (input: unknown) => openShared(input),
}))

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { toast } from "sonner"

import { SharedWorkspaceConversations } from "./shared-workspace-conversations"

const client = { name: "client" }

function session(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    orgId: "org_a",
    workspaceId: "ws-1",
    title: `Talk ${id}`,
    status: "active",
    createdBy: { kind: "human", id: "usr_a" },
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    policyRevision: 1,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockAvailability = { state: "available" }
  resolveContext.mockResolvedValue({ orgId: "org_a", userId: "usr_a", client })
  listSessions.mockResolvedValue([])
  openShared.mockResolvedValue({})
})

describe("SharedWorkspaceConversations (F30)", () => {
  it("asks the server for the workspace's conversations and lists them newest first", async () => {
    listSessions.mockResolvedValue([
      session("s1", { updatedAt: 5 }),
      session("s2", { updatedAt: 9, title: "" }),
      session("s3", { status: "archived", updatedAt: 1 }),
      session("s4", { status: "deleting" }),
    ])
    render(<SharedWorkspaceConversations orgId="org_a" workspaceId="ws-1" />)

    const list = await screen.findByTestId("shared-workspace-conversations")
    expect(listSessions).toHaveBeenCalledWith(client, "org_a", "ws-1", {
      signal: expect.any(AbortSignal),
    })
    const rows = within(list).getAllByRole("listitem")
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
      "shared-workspace-conversation-s2",
      "shared-workspace-conversation-s1",
      "shared-workspace-conversation-s3",
    ])
    expect(rows[0]).toHaveTextContent("untitledConversation")
    expect(rows[2]).toHaveTextContent("conversationStatus.archived")
  })

  it("opens one the way an accepted invitation opens", async () => {
    listSessions.mockResolvedValue([session("s1")])
    render(<SharedWorkspaceConversations orgId="org_a" workspaceId="ws-1" />)
    fireEvent.click(await screen.findByTestId("shared-workspace-conversation-open-s1"))
    await waitFor(() =>
      expect(openShared).toHaveBeenCalledWith({
        client,
        orgId: "org_a",
        sharedSessionId: "s1",
        switchToDm: expect.any(Function),
      })
    )
    expect(toast.error).not.toHaveBeenCalled()
    // Its focus step lands on the chat workspace.
    const [{ switchToDm }] = openShared.mock.calls[0] as [{ switchToDm: () => void }]
    switchToDm()
    expect(setSelectedGuild).toHaveBeenCalledWith({ kind: "dm" })
    expect(push).toHaveBeenCalledWith("/")
  })

  it("says so when opening fails", async () => {
    listSessions.mockResolvedValue([session("s1")])
    openShared.mockRejectedValue(new Error("revoked"))
    render(<SharedWorkspaceConversations orgId="org_a" workspaceId="ws-1" />)
    fireEvent.click(await screen.findByTestId("shared-workspace-conversation-open-s1"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("conversationOpenFailed"))
  })

  it("offers nothing while shared chat is not offered", async () => {
    mockAvailability = { state: "unavailable" }
    render(<SharedWorkspaceConversations orgId="org_a" workspaceId="ws-1" />)
    expect(screen.getByTestId("shared-workspace-conversations-unavailable")).toBeInTheDocument()
    expect(listSessions).not.toHaveBeenCalled()
  })

  it("refuses to list under this workspace once the org changed, and retries on refresh", async () => {
    resolveContext.mockResolvedValueOnce({ orgId: "org_b", userId: "usr_a", client })
    render(<SharedWorkspaceConversations orgId="org_a" workspaceId="ws-1" />)
    expect(await screen.findByTestId("shared-workspace-conversations-failed")).toBeInTheDocument()
    expect(listSessions).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId("shared-workspace-conversations-refresh"))
    expect(await screen.findByTestId("shared-workspace-conversations-empty")).toBeInTheDocument()
    expect(listSessions).toHaveBeenCalledTimes(1)
  })

  it("says so when the listing fails", async () => {
    listSessions.mockRejectedValue(new Error("offline"))
    render(<SharedWorkspaceConversations orgId="org_a" workspaceId="ws-1" />)
    expect(await screen.findByTestId("shared-workspace-conversations-failed")).toBeInTheDocument()
  })
})
