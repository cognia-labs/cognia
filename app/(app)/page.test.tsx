// app/page.tsx is a thin wrapper that picks between <DesktopChatWorkspace /> and
// <AppShellMobile />. We mock both so this test stays focused on page composition
// without pulling in their transitive dependencies (Tauri APIs, ESM-only chat
// libraries, etc).

jest.mock("@/components/desktop/desktop-chat-workspace", () => ({
  DesktopChatWorkspace: () => <div data-testid="desktop-chat-workspace" />,
}))

jest.mock("@/components/app-shell-mobile", () => ({
  AppShellMobile: () => <div data-testid="app-shell-mobile" />,
}))

let mockSearch = ""
const mockReplace = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(mockSearch),
}))

jest.mock("@/components/chat/targeted-invite-accept", () => ({
  TargetedInviteAccept: (props: { inviteId: string; orgId: string; onSettled: () => void }) => (
    <button
      type="button"
      data-testid="targeted-invite-accept"
      data-invite={props.inviteId}
      data-org={props.orgId}
      onClick={props.onSettled}
    />
  ),
}))

const mockSwitchToDm = jest.fn()
jest.mock("@/components/shell/use-shell-nav", () => ({
  useShellNav: () => ({ switchToDm: mockSwitchToDm }),
}))

const mockUseSessionLink = jest.fn()
jest.mock("@/hooks/chat/use-session-link", () => ({
  useSessionLink: (options: unknown) => mockUseSessionLink(options),
}))

const mockUseMessagePermalink = jest.fn()
jest.mock("@/hooks/chat/use-message-permalink", () => ({
  useMessagePermalink: (options: unknown) => mockUseMessagePermalink(options),
}))

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import {
  __resetStartupContentForTesting,
  markStartupShellReady,
  whenStartupContentShown,
} from "@/lib/boot/startup-content"
import { useProjectStore } from "@/stores/project/project-store"
import { publishUnlockStage } from "@/lib/accounts/unlock-progress"
import Home from "./page"

beforeEach(() => {
  useProjectStore.setState({ loaded: true })
  mockSearch = ""
  mockReplace.mockClear()
  mockUseSessionLink.mockClear()
  mockUseMessagePermalink.mockClear()
})

describe("Home", () => {
  it("renders the desktop chat workspace", async () => {
    render(<Home />)
    expect(await screen.findByTestId("desktop-chat-workspace")).toBeInTheDocument()
  })

  it.each(["", "session=", "message=m1", "acceptInvite=inv_1&org=org_1"])(
    "keeps conversation subscriptions out of visits without a session (%s)",
    async (query) => {
      mockSearch = query
      render(<Home />)
      await screen.findByTestId("desktop-chat-workspace")
      expect(mockUseSessionLink).not.toHaveBeenCalled()
      expect(mockUseMessagePermalink).not.toHaveBeenCalled()
    }
  )

  it("handles a message link on navigation and re-arms the same link after cleanup", async () => {
    const { rerender } = render(<Home />)
    await screen.findByTestId("desktop-chat-workspace")
    for (let i = 0; i < 2; i++) {
      mockSearch = "session=s1&message=m1"
      rerender(<Home />)
      await waitFor(() => expect(mockUseMessagePermalink).toHaveBeenCalled())
      const { params, onConsumed } = mockUseMessagePermalink.mock.calls.at(-1)![0]
      expect(params.get("session")).toBe("s1")
      expect(params.get("message")).toBe("m1")
      expect(mockUseSessionLink).not.toHaveBeenCalled()
      onConsumed()
      expect(mockReplace).toHaveBeenCalledWith("/", { scroll: false })
      mockSearch = ""
      mockUseMessagePermalink.mockClear()
      mockReplace.mockClear()
      rerender(<Home />)
      expect(mockUseMessagePermalink).not.toHaveBeenCalled()
    }
  })

  it("follows a link only once the workspaces are read", async () => {
    useProjectStore.setState({ loaded: false })
    mockSearch = "session=s1"
    render(<Home />)
    await screen.findByTestId("desktop-chat-workspace")
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(mockUseSessionLink).not.toHaveBeenCalled()
    act(() => useProjectStore.setState({ loaded: true }))
    await waitFor(() => expect(mockUseSessionLink).toHaveBeenCalled())
  })

  it("holds background start-up work until the link is followed", async () => {
    __resetStartupContentForTesting()
    markStartupShellReady()
    mockSearch = "session=s1"
    const { rerender } = render(<Home />)
    const shown = jest.fn()
    void whenStartupContentShown().then(shown)
    await waitFor(() => expect(mockUseSessionLink).toHaveBeenCalled())
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(shown).not.toHaveBeenCalled()
    mockSearch = ""
    rerender(<Home />)
    await waitFor(() => expect(shown).toHaveBeenCalled())
  })

  it.each([
    ["/?session=s1&message=m1", 1],
    ["/", 0],
  ])(
    "fetches the link handler while the password is checked, only at a link (%s)",
    async (url, times) => {
      const load = jest.fn()
      jest.resetModules()
      jest.doMock("./page.session-links", () => {
        load()
        return {}
      })
      // The page's own script is evaluated before the check can begin.
      const loadStore = jest.fn()
      jest.doMock("@/stores/project/project-store", () => {
        loadStore()
        return {}
      })
      window.history.replaceState(null, "", url)
      try {
        await import("./page")
        await new Promise((resolve) => setTimeout(resolve, 0))
        // Sooner would hold up the check.
        expect(load).not.toHaveBeenCalled()
        expect(loadStore).not.toHaveBeenCalled()
        publishUnlockStage("account-a", "verifying")
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(load).toHaveBeenCalledTimes(times)
      } finally {
        window.history.replaceState(null, "", "/")
        jest.dontMock("./page.session-links")
        jest.dontMock("@/stores/project/project-store")
        jest.resetModules()
      }
    }
  )

  it("does not load the invite dialog without an invite link", async () => {
    render(<Home />)
    await screen.findByTestId("desktop-chat-workspace")
    expect(screen.queryByTestId("targeted-invite-accept")).not.toBeInTheDocument()
  })

  it("mounts the invite dialog for a chat.invited link on the conversation route", async () => {
    mockSearch = "acceptInvite=inv_1&org=org_1"
    render(<Home />)
    const dialog = await screen.findByTestId("targeted-invite-accept")
    expect(dialog).toHaveAttribute("data-invite", "inv_1")
    expect(dialog).toHaveAttribute("data-org", "org_1")
  })

  it("drops only the invite params once the link is spent", async () => {
    mockSearch = "acceptInvite=inv_1&org=org_1&session=s1"
    render(<Home />)
    fireEvent.click(await screen.findByTestId("targeted-invite-accept"))
    expect(mockReplace).toHaveBeenCalledWith("/?session=s1", { scroll: false })
  })

  it("ignores half a link", async () => {
    mockSearch = "acceptInvite=inv_1"
    render(<Home />)
    await screen.findByTestId("desktop-chat-workspace")
    expect(screen.queryByTestId("targeted-invite-accept")).not.toBeInTheDocument()
  })

  it("opens a session-only link and drops only the session param", async () => {
    mockSearch = "session=s1&tab=notes"
    render(<Home />)
    await screen.findByTestId("desktop-chat-workspace")
    await waitFor(() => expect(mockUseSessionLink).toHaveBeenCalled())
    expect(mockUseMessagePermalink).not.toHaveBeenCalled()
    const options = mockUseSessionLink.mock.calls.at(-1)![0] as {
      params: URLSearchParams
      onConsumed: () => void
      onOpened: () => void
    }
    expect(options.params.get("session")).toBe("s1")
    expect(options.onOpened).toBe(mockSwitchToDm)
    options.onConsumed()
    expect(mockReplace).toHaveBeenCalledWith("/?tab=notes", { scroll: false })
  })

  it("drops a conversation files link's params with the session, keeping the rest", async () => {
    mockSearch = "session=s1&view=files&path=%2Fworkspace%2Fa.ts&line=2&tab=notes"
    render(<Home />)
    await screen.findByTestId("desktop-chat-workspace")
    await waitFor(() => expect(mockUseSessionLink).toHaveBeenCalled())
    const options = mockUseSessionLink.mock.calls.at(-1)![0] as {
      onConsumed: () => void
      onFilesUnresolved: (result: string) => void
    }
    expect(typeof options.onFilesUnresolved).toBe("function")
    options.onConsumed()
    expect(mockReplace).toHaveBeenCalledWith("/?tab=notes", { scroll: false })
  })
})
