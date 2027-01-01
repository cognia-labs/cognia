import { fireEvent, render, screen, waitFor } from "@testing-library/react"
const mockResolve = jest.fn()
const mockAccept = jest.fn()
const mockSync = jest.fn()
const mockActivate = jest.fn()
const mockWorkspace = jest.fn()
const mockError = jest.fn()
const mockWarning = jest.fn()
const mockNavigate = jest.fn()
const mockOpenChange = jest.fn()
jest.mock("@/components/shell/use-shell-nav", () => ({
  useShellNav: () => ({ switchToDm: mockNavigate }),
}))
let mockEnabled = true
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockError(...args),
    warning: (...args: unknown[]) => mockWarning(...args),
    success: jest.fn(),
  },
}))
jest.mock("@/lib/collab/runtime-client", () => ({
  resolveCurrentCollabContext: () => mockResolve(),
}))
jest.mock("@/lib/collab/shared-chat-sync", () => ({
  syncSharedSession: (...args: unknown[]) => mockSync(...args),
}))
jest.mock("@/hooks/collab/use-shared-chat-enabled", () => ({
  useSharedChatEnabled: () => mockEnabled,
}))
jest.mock("@/stores/chat", () => ({
  useChatStore: { getState: () => ({ setActiveSession: mockActivate }) },
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => ({ setActiveProject: mockWorkspace }) },
}))
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { SharedSessionJoin } from "./shared-session-join"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

beforeEach(() => {
  jest.clearAllMocks()
  mockEnabled = true
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true })
  mockResolve.mockResolvedValue({ orgId: "org", client: { acceptSessionInvite: mockAccept } })
  mockAccept.mockResolvedValue({ invite: { id: "invite", sessionId: "shared" } })
  mockSync.mockResolvedValue({ localSessionId: "local", session: { workspaceId: "workspace" } })
})
function fillInvite() {
  fireEvent.change(screen.getByLabelText("inviteToken"), { target: { value: " token " } })
  fireEvent.click(screen.getAllByRole("button", { name: "acceptInvite" }).at(-1)!)
}
it("accepts an invitation without an existing session and opens the discovered conversation", async () => {
  render(<SharedSessionJoin open onOpenChange={mockOpenChange} />)
  fillInvite()
  await waitFor(() => expect(mockActivate).toHaveBeenCalledWith("local"))
  expect(mockAccept).toHaveBeenCalledWith("org", "token")
  // Through the shared post-accept helper: the mirror pull names the session
  // the accepted invite points at.
  expect(mockSync).toHaveBeenCalledWith(
    expect.objectContaining({ acceptSessionInvite: mockAccept }),
    "org",
    "shared"
  )
  expect(mockWorkspace).toHaveBeenCalledWith("workspace")
  expect(mockNavigate).toHaveBeenCalled()
  expect(mockOpenChange).toHaveBeenCalledWith(false)
})
it("retains input on expired or rejected invitations", async () => {
  mockAccept.mockRejectedValue(new Error("expired"))
  render(<SharedSessionJoin open onOpenChange={mockOpenChange} />)
  fillInvite()
  await waitFor(() => expect(mockError).toHaveBeenCalledWith("inviteAcceptFailed"))
  expect(screen.getByLabelText("inviteToken")).toHaveValue(" token ")
  expect(mockActivate).not.toHaveBeenCalled()
})
it("loads a joined conversation again without accepting its spent invite twice (C08)", async () => {
  mockSync.mockRejectedValueOnce(new TypeError("Failed to fetch"))
  const { unmount } = render(<SharedSessionJoin open onOpenChange={mockOpenChange} />)
  fillInvite()
  await waitFor(() => expect(mockWarning).toHaveBeenCalledWith("joinedNotLoaded"))
  expect(mockError).not.toHaveBeenCalled()
  expect(mockOpenChange).not.toHaveBeenCalled()
  expect(screen.getByLabelText("inviteToken")).toHaveValue("")
  unmount()

  // Opened again later, only the missing half is left to do.
  render(<SharedSessionJoin open onOpenChange={mockOpenChange} />)
  fireEvent.click(await screen.findByRole("button", { name: "loadJoined" }))
  await waitFor(() => expect(mockOpenChange).toHaveBeenCalledWith(false))
  expect(mockAccept).toHaveBeenCalledTimes(1)
  expect(mockSync).toHaveBeenCalledTimes(2)
  expect(mockActivate).toHaveBeenCalledWith("local")
})
it("tries even when the browser says offline, and explains a failure that way", async () => {
  Object.defineProperty(navigator, "onLine", { configurable: true, value: false })
  mockAccept.mockRejectedValueOnce(new TypeError("Failed to fetch"))
  render(<SharedSessionJoin open onOpenChange={mockOpenChange} />)
  fillInvite()
  await waitFor(() => expect(mockError).toHaveBeenCalledWith("offlineConversion"))
  expect(mockAccept).toHaveBeenCalledTimes(1)
  expect(mockOpenChange).not.toHaveBeenCalled()

  // A server on the local network answers all the same.
  fireEvent.click(screen.getByRole("button", { name: "acceptInvite" }))
  await waitFor(() => expect(mockOpenChange).toHaveBeenCalledWith(false))
})
it("explains missing configuration", async () => {
  mockResolve.mockResolvedValue(null)
  render(<SharedSessionJoin open onOpenChange={mockOpenChange} />)
  fillInvite()
  await waitFor(() => expect(mockError).toHaveBeenCalledWith("notConfigured"))
})
it("leaves the trigger to its host and opens only when requested", () => {
  const { rerender } = render(<SharedSessionJoin open={false} onOpenChange={mockOpenChange} />)
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
  rerender(<SharedSessionJoin open onOpenChange={mockOpenChange} />)
  expect(screen.getByRole("dialog", { name: "acceptInvite" })).toBeInTheDocument()
})
it("renders nothing once shared chat stops being offered", () => {
  mockEnabled = false
  const { container } = render(<SharedSessionJoin open onOpenChange={mockOpenChange} />)
  expect(container).toBeEmptyDOMElement()
})
