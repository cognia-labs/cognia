/** @jest-environment jsdom */

import "@/components/interactions/test-pointer-polyfill"
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { requestJoinInvite } from "@/lib/chat/join-invite-request"
import { joinSharedSession } from "@/lib/collab/open-shared-session"
import { JoinInviteHost } from "./join-invite-host"

let mockAvailability: Record<string, unknown> = { state: "available" }
const mockAccept = jest.fn()
const toastInfo = jest.fn()
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/hooks/collab/use-shared-chat-enabled", () => ({
  useSharedChatAvailability: () => mockAvailability,
  useSharedChatEnabled: () => mockAvailability.state === "available",
}))
jest.mock("@/components/shell/use-shell-nav", () => ({
  useShellNav: () => ({ switchToDm: jest.fn() }),
}))
jest.mock("@/lib/collab/runtime-client", () => ({
  resolveCurrentCollabContext: async () => ({
    orgId: "org",
    client: { acceptSessionInvite: mockAccept },
  }),
}))
jest.mock("@/lib/collab/open-shared-session", () => ({
  ...jest.requireActual("@/lib/collab/open-shared-session"),
  joinSharedSession: jest.fn(async ({ accept }: { accept: () => Promise<unknown> }) => {
    await accept()
  }),
}))
jest.mock("@/hooks/collab/use-joined-shared-rooms", () => ({
  useJoinedSharedRooms: () => ({ rooms: [], loading: null, load: jest.fn() }),
}))
jest.mock("sonner", () => ({
  toast: {
    error: jest.fn(),
    success: jest.fn(),
    info: (...args: unknown[]) => toastInfo(...args),
  },
}))

beforeEach(() => {
  jest.clearAllMocks()
  mockAvailability = { state: "available" }
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true })
  mockAccept.mockResolvedValue({ invite: { sessionId: "shared" } })
})

describe("JoinInviteHost", () => {
  it("draws nothing until it is asked", () => {
    const { container } = render(<JoinInviteHost />)
    expect(container).toBeEmptyDOMElement()
  })

  it("opens the invitation dialog when ⌘K or the File menu asks, and joins from it", async () => {
    const user = userEvent.setup()
    render(<JoinInviteHost />)
    act(() => requestJoinInvite())
    expect(screen.getByRole("dialog", { name: "acceptInvite" })).toBeInTheDocument()
    await user.type(screen.getByRole("textbox", { name: "inviteToken" }), " cit_example ")
    await user.click(screen.getByRole("button", { name: "acceptInvite" }))
    await waitFor(() =>
      expect(joinSharedSession).toHaveBeenCalledWith(expect.objectContaining({ orgId: "org" }))
    )
    expect(mockAccept).toHaveBeenCalledWith("org", "cit_example")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
  })

  it("opens again after it was closed", async () => {
    const user = userEvent.setup()
    render(<JoinInviteHost />)
    act(() => requestJoinInvite())
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    act(() => requestJoinInvite())
    expect(screen.getByRole("dialog", { name: "acceptInvite" })).toBeInTheDocument()
  })

  it.each([
    [
      { state: "unavailable", reason: "no_server", accountId: "a", checkedAt: 0 },
      "unavailable.no_server",
    ],
    [{ state: "checking" }, "availability.checking"],
  ])("says why instead of opening a dialog that could only fail (%#)", (availability, reason) => {
    mockAvailability = availability
    render(<JoinInviteHost />)
    act(() => requestJoinInvite())
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(toastInfo).toHaveBeenCalledWith("joinViaInvite", { description: reason })
  })
})
