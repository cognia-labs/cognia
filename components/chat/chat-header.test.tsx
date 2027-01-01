// Summary internals have dedicated suites; keep the header test on opening,
// settings delegation and title-bar projection without runtime providers.
jest.mock("@/components/agent/composition/composition-chip", () => ({
  CompositionChip: () => null,
}))
jest.mock("@/components/agent/mode/runtime-selector", () => ({ AgentRuntimeSelector: () => null }))
jest.mock("@/components/context-workbench/session-capabilities-section", () => ({
  SessionCapabilitiesSection: () => null,
}))
jest.mock("@/components/context-workbench/session-results-section", () => ({
  SessionResultsSection: () => null,
}))

// Coverage for chat-header after the data-hooks refactor — verifies that the
// header reads presets / character / skills via DataAdapter and that the
// settings popover's Save button calls `updateSession` through the adapter.

// `@tauri-apps/plugin-dialog`'s `open()` is only meaningful inside Tauri; the
// header's working-dir picker calls it conditionally on `isTauri()`. Stubbed
// so the import resolves under jsdom.
import { WebStatusProvider } from "@/components/shell/web-status"

jest.mock("@/components/shell/use-bar-layout", () => ({
  useBarLayout: () => ({
    resolved: {
      zones: {
        start: [{ id: "connectivity" }],
        center: [{ id: "runStatus" }],
        end: [],
      },
    },
  }),
}))
jest.mock("@/components/desktop/status-bar-zone", () => ({
  StatusBarZone: ({ items }: { items: { id: string }[] }) =>
    items.map(({ id }) => <span key={id} data-testid={`segment-${id}`} />),
}))
jest.mock("@tauri-apps/plugin-dialog", () => ({
  open: jest.fn(async () => null),
}))

// The header reads credential status (api key OR subscription bearer) + the
// active subscription tier through `useCredentialStatus`. Mock it so the
// No-API-key / tier badge cases are driven directly; the hook's own probe
// logic is covered in use-credential-status.test.ts.
jest.mock("@/hooks/chat/use-credential-status", () => ({
  useCredentialStatus: jest.fn(() => ({ keyOk: true, plan: null })),
}))

// closeSession is a Tauri IPC call the header imports for its close button.
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: jest.fn(async () => undefined),
}))

// The clear-conversation trigger pulls in the chat store + data adapter; the
// header's logic tests don't need its internals (it has its own suite).
jest.mock("@/components/chat/dialogs/clear-conversation-trigger", () => ({
  ClearConversationTrigger: () => null,
}))

// isTauri() gates the key probe (and the working-dir picker). Default false
// (jsdom); the badge tests flip it to true per-case.
jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: jest.fn(() => false),
}))

jest.mock("@/components/inbox/platform-conversation-context", () => ({
  PlatformConversationIdentity: () => <span>SnowLuma QQ</span>,
  PlatformConversationHeader: ({ session }: { session: { id: string } }) => (
    <div data-testid="platform-controls" data-session={session.id} />
  ),
}))

const mockRouterPush = jest.fn()
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: mockRouterPush, replace: jest.fn(), prefetch: jest.fn() }),
}))

const mockDispatchSessionToCodexApp = jest.fn()
jest.mock("@/lib/chat/dispatch-to-codex-app", () => ({
  dispatchSessionToCodexApp: (session: unknown) => mockDispatchSessionToCodexApp(session),
}))

const mockToastSuccess = jest.fn()
const mockToastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (message: unknown) => mockToastSuccess(message),
    error: (message: unknown) => mockToastError(message),
  },
}))

// The header account switcher talks to the subscription transport when
// isTauri() is true — irrelevant to header logic tests. Stubbed like the
// other heavy children below.
jest.mock("./header-account-switcher", () => ({
  HeaderAccountSwitcher: () => null,
}))

// Single-export dialog pulls in multiple renderers/html-formatter. Logic test
// of the header only needs to verify that choosing Share/Export opens it for
// the active session.
jest.mock("@/components/data/export/single-export-dialog", () => ({
  SingleExportDialog: ({ session, open }: { session: { id: string }; open?: boolean }) =>
    open ? <div data-testid="single-export-dialog" data-share-session={session.id} /> : null,
}))

// The live cost badge subscribes to the chat store + a Dexie liveQuery; the
// header's logic tests don't need it. Stubbed to keep the store/Dexie out.
jest.mock("@/components/chat/session-cost-badge-live", () => ({
  SessionCostBadgeLive: () => null,
}))

// The slot renders null without registered extensions; a marker carrying the
// real component's own attribute keeps the tests about *where the slot
// mounts* honest without standing up the plugin manager — and without a
// `data-testid`, which `countControls` would count as a chrome stub.
jest.mock("@/components/plugins/plugin-extension-slot", () => ({
  PluginExtensionSlot: ({ point }: { point: string }) => (
    <span data-plugin-extension-slot={point} />
  ),
}))

import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ReactNode } from "react"
import { useChatStore } from "@/stores/chat"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { useUIStore } from "@/stores/ui/ui-store"
import { ChatHeader } from "./chat-header"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useCredentialStatus } from "@/hooks/chat/use-credential-status"
import { isTauri } from "@/lib/tauri"

const mockCredentialStatus = useCredentialStatus as unknown as jest.Mock
const mockIsTauri = isTauri as unknown as jest.Mock
import { DataAdapterProvider } from "@/lib/data-hooks/context"
import { CHROME_BUDGET, countControls } from "@/lib/ui/chrome-budget"
import type { DataAdapter } from "@/lib/data-hooks/types"
import type { ChatSession, Character, SystemPromptPreset, Skill } from "@cognia/agent-config-types"
import {
  TitleBarOutletsProvider,
  TitleBarProjectionScope,
  useTitleBarOutletRef,
} from "@/components/shell/title-bar-outlets"

// Stable empty references — chat-header has `useMemo(() => presetsRaw ?? [],
// [presetsRaw])` and similar memoised derivations that infinite-loop if the
// mock returns a fresh `[]` on every render.
const STABLE_EMPTY_CHARACTERS: Character[] = []
const STABLE_EMPTY_SKILLS: Skill[] = []
const STABLE_EMPTY_PRESETS: SystemPromptPreset[] = []

function makeAdapter(overrides: Partial<DataAdapter> = {}): DataAdapter {
  return {
    useCharacters: () => STABLE_EMPTY_CHARACTERS,
    useCharacter: () => undefined,
    useSkillsByIds: () => STABLE_EMPTY_SKILLS,
    usePresets: () => STABLE_EMPTY_PRESETS,
    clearMessages: jest.fn(async () => undefined),
    updateSession: jest.fn(async () => undefined),
    recordPresetUsage: jest.fn(async () => undefined),
    ...overrides,
  }
}

function withAdapter(adapter: DataAdapter) {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <DataAdapterProvider adapter={adapter}>{children}</DataAdapterProvider>
  )
  Wrapper.displayName = "ChatHeaderTestWrapper"
  return Wrapper
}

const mkSession = (overrides: Partial<ChatSession> = {}): ChatSession => ({
  id: "ses_1",
  title: "Untitled",
  kind: "direct",
  characterId: undefined,
  permissionMode: undefined,
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
})

const mkCharacter = (overrides: Partial<Character> = {}): Character => ({
  id: "c1",
  name: "Char",
  avatarColor: "#3b82f6",
  systemPrompt: "...",
  createdAt: 0,
  updatedAt: 0,
  ...overrides,
})

describe("ChatHeader", () => {
  it("opens the share/export dialog for the current conversation and closes it on session switch", async () => {
    const user = userEvent.setup()
    const Wrapper = withAdapter(makeAdapter())
    const { rerender } = render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    expect(screen.getByTestId("chat-header-session-menu")).toHaveAttribute(
      "data-session-id",
      "ses_1"
    )
    await user.click(screen.getByTestId("chat-header-session-menu"))
    await user.click(await screen.findByTestId("chat-header-action-export"))
    await waitFor(() =>
      expect(screen.getByTestId("single-export-dialog")).toHaveAttribute(
        "data-share-session",
        "ses_1"
      )
    )

    // Switching sessions must not carry the open export dialog over to the new session.
    rerender(
      <Wrapper>
        <ChatHeader session={mkSession({ id: "ses_2" })} />
      </Wrapper>
    )
    expect(screen.getByTestId("chat-header-session-menu")).toHaveAttribute(
      "data-session-id",
      "ses_2"
    )
    expect(screen.queryByTestId("single-export-dialog")).toBeNull()
  })
  beforeEach(() => {
    mockIsTauri.mockReturnValue(false)
    mockCredentialStatus.mockReturnValue({ keyOk: true, plan: null })
    useUIStore.setState({ sidebarCollapsed: false, focusMode: null, webTitleBarEnabled: false })
    mockDispatchSessionToCodexApp.mockReset()
    mockDispatchSessionToCodexApp.mockResolvedValue({ threadId: "thread-1" })
    mockToastSuccess.mockClear()
    mockToastError.mockClear()
  })

  describe("while the conversation list is folded", () => {
    const draw = (scope = true) => {
      const Wrapper = withAdapter(makeAdapter())
      const { container } = render(
        <Wrapper>
          <TitleBarProjectionScope enabled={scope}>
            <ChatHeader session={mkSession()} />
          </TitleBarProjectionScope>
        </Wrapper>
      )
      return container.querySelector("header")!
    }
    afterEach(() => useSettingsStore.setState({ settings: undefined as never }))

    it("draws no toggle while the list is open: the list has its own", () => {
      draw()
      expect(screen.queryByTestId("collapsed-list-controls")).toBeNull()
      expect(screen.queryByTestId("chat-sidebar-toggle")).toBeNull()
    })

    it("heads the row with the controls that stand in for it", () => {
      useUIStore.setState({ sidebarCollapsed: true })
      const header = draw()
      expect(header.firstElementChild).toBe(screen.getByTestId("collapsed-list-controls"))
      // The same inset as the list's own first row, so the toggle stays put.
      expect(header).toHaveClass("pl-2")
      fireEvent.click(screen.getByRole("button", { name: "Expand conversation list" }))
      expect(useUIStore.getState().sidebarCollapsed).toBe(false)
    })

    it("ends the row with them for a list on the right", () => {
      useSettingsStore.setState({ settings: { sidebarSide: "right" } as never })
      useUIStore.setState({ sidebarCollapsed: true })
      const header = draw()
      expect(header.lastElementChild).toBe(screen.getByTestId("collapsed-list-controls"))
      expect(header).toHaveClass("pr-2")
    })

    it("draws none for a chat outside the chat workspace, which has no list to open", () => {
      useUIStore.setState({ sidebarCollapsed: true })
      draw(false)
      expect(screen.queryByTestId("collapsed-list-controls")).toBeNull()
    })
  })

  it("enters and leaves focus mode from the conversation menu of a shell with no title bar", async () => {
    const user = userEvent.setup()
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <TitleBarProjectionScope enabled>
          <ChatHeader session={mkSession()} />
        </TitleBarProjectionScope>
      </Wrapper>
    )
    await user.click(screen.getByTestId("chat-header-session-menu"))
    const enter = await screen.findByTestId("chat-header-action-focus")
    expect(enter).toHaveTextContent("Focus mode")
    await user.click(enter)
    expect(useUIStore.getState().focusMode).not.toBeNull()
    await user.click(screen.getByTestId("chat-header-session-menu"))
    const leave = await screen.findByTestId("chat-header-action-focus")
    expect(leave).toHaveTextContent("Leave focus mode")
    await user.click(leave)
    expect(useUIStore.getState().focusMode).toBeNull()
  })

  it.each([
    ["a title bar, whose layout menu has it", true, true],
    ["a chat outside the chat workspace", false, false],
  ])("offers no focus mode in %s", async (_, scope, webTitleBarEnabled) => {
    useUIStore.setState({ webTitleBarEnabled })
    const user = userEvent.setup()
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <TitleBarProjectionScope enabled={scope}>
          <ChatHeader session={mkSession()} />
        </TitleBarProjectionScope>
      </Wrapper>
    )
    await user.click(screen.getByTestId("chat-header-session-menu"))
    expect(await screen.findByTestId("chat-header-action-export")).toBeInTheDocument()
    expect(screen.queryByTestId("chat-header-action-focus")).toBeNull()
  })

  it("keeps the right artifacts-dock toggle", () => {
    act(() => useArtifactDockLayoutStore.setState({ dockCollapsed: true }))
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    const toggle = screen.getByTestId("chat-artifact-dock-toggle")
    expect(toggle).toHaveAttribute("aria-label", "Show artifacts panel")
    expect(toggle).toHaveAttribute("aria-pressed", "false")
  })

  it("clicking the artifacts-dock toggle drives the dock collapse action", () => {
    act(() => useArtifactDockLayoutStore.setState({ dockCollapsed: true }))
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    fireEvent.click(screen.getByTestId("chat-artifact-dock-toggle"))
    expect(useArtifactDockLayoutStore.getState().dockCollapsed).toBe(false)
  })

  it("shows exit-split action inside the session menu only for the secondary split pane", async () => {
    const user = userEvent.setup()
    const onExitSplit = jest.fn()
    const Wrapper = withAdapter(makeAdapter())
    const { rerender } = render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    await user.click(screen.getByTestId("chat-header-session-menu"))
    expect(screen.queryByTestId("chat-header-action-exit-split")).not.toBeInTheDocument()
    await user.keyboard("{Escape}")

    rerender(
      <Wrapper>
        <ChatHeader session={mkSession()} onExitSplit={onExitSplit} />
      </Wrapper>
    )
    await user.click(screen.getByTestId("chat-header-session-menu"))
    await user.click(await screen.findByTestId("chat-header-action-exit-split"))
    expect(onExitSplit).toHaveBeenCalledTimes(1)
  })

  it("shows split-view action inside the session menu when another conversation is open", async () => {
    const user = userEvent.setup()
    const onSplitView = jest.fn()
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession()} onSplitView={onSplitView} />
      </Wrapper>
    )
    await user.click(screen.getByTestId("chat-header-session-menu"))
    await user.click(await screen.findByTestId("chat-header-action-split"))
    expect(onSplitView).toHaveBeenCalledTimes(1)
  })

  it("dispatches the conversation to Codex App from the desktop session menu", async () => {
    const user = userEvent.setup()
    mockIsTauri.mockReturnValue(true)
    let finish!: (value: { threadId: string }) => void
    mockDispatchSessionToCodexApp.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve))
    )
    const currentSession = mkSession({ title: "Codex handoff" })
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={currentSession} />
      </Wrapper>
    )

    await user.click(screen.getByTestId("chat-header-session-menu"))
    await user.click(await screen.findByTestId("chat-header-action-codex"))
    expect(mockDispatchSessionToCodexApp).toHaveBeenCalledWith(currentSession)

    finish({ threadId: "thread-1" })
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled())
  })

  it("renders platform identity and controls in the common chat header", () => {
    const Wrapper = withAdapter(makeAdapter())
    const { rerender } = render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    expect(screen.queryByTestId("chat-header-open-in-inbox")).not.toBeInTheDocument()
    rerender(
      <Wrapper>
        <ChatHeader
          session={mkSession({
            platformBinding: {
              adapterId: "a1",
              platform: "telegram",
              conversationKey: "telegram:a1:1001",
              conversationRef: { platform: "telegram", adapterId: "a1" },
            },
          })}
        />
      </Wrapper>
    )
    expect(screen.getByTestId("platform-controls")).toBeInTheDocument()
    const identity = screen.getByText("SnowLuma QQ")
    expect(identity.closest(".flex-1")).not.toContainElement(
      screen.getByTestId("platform-controls")
    )
    expect(screen.getByRole("img", { name: "Telegram" })).toBeInTheDocument()
    expect(screen.queryByTestId("chat-header-open-in-inbox")).not.toBeInTheDocument()
  })

  it("hides the Codex App dispatch action outside Tauri", async () => {
    const user = userEvent.setup()
    mockIsTauri.mockReturnValue(false)
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    await user.click(screen.getByTestId("chat-header-session-menu"))
    await screen.findByTestId("chat-header-action-export")
    expect(screen.queryByTestId("chat-header-action-codex")).not.toBeInTheDocument()
  })

  it("surfaces a Codex App dispatch failure", async () => {
    const user = userEvent.setup()
    mockIsTauri.mockReturnValue(true)
    mockDispatchSessionToCodexApp.mockRejectedValueOnce(new Error("app too old"))
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )

    await user.click(screen.getByTestId("chat-header-session-menu"))
    await user.click(await screen.findByTestId("chat-header-action-codex"))
    await waitFor(() => expect(mockToastError).toHaveBeenCalled())
  })

  it("shows an unread dot + hint when an artifact arrived while the dock is dismissed", () => {
    act(() => useArtifactDockLayoutStore.setState({ dockCollapsed: true, unreadArtifact: true }))
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    expect(screen.getByTestId("chat-artifact-dock-unread")).toBeInTheDocument()
    expect(screen.getByTestId("chat-artifact-dock-toggle")).toHaveAttribute(
      "aria-label",
      "New artifacts — open panel"
    )
  })

  it("hides the unread dot once the dock is open", () => {
    act(() => useArtifactDockLayoutStore.setState({ dockCollapsed: false, unreadArtifact: true }))
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    expect(screen.queryByTestId("chat-artifact-dock-unread")).not.toBeInTheDocument()
  })

  // Three buttons left the header for surfaces that already owned their
  // concern. Their behaviour is covered where they landed:
  //   browser opener  → title-bar-layout-controls.test.tsx (Views menu)
  //   agent-flow      → session-settings-sheet.test.tsx (already had a copy)
  //   insights        → session-settings-sheet.test.tsx (new row)
  it("no longer carries the browser, agent-flow or insights buttons", () => {
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    expect(screen.queryByTestId("chat-browser-dock-open")).not.toBeInTheDocument()
    expect(screen.queryByTestId("agent-flow-display-toggle")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /insights/i })).not.toBeInTheDocument()
  })

  // The No-API-key badge, the live cost badge and the system-prompt preset
  // pill moved down to the composer's status line (`composer/credential-badge`,
  // `session-cost-badge-live`, `composer/preset-chip`) when this header became
  // title-bar chrome; their coverage lives beside them.

  // The subscription tier badge and the skills badge moved into
  // SessionSettingsSheet (control-surface consolidation); their coverage now
  // lives in session-settings-sheet.test.tsx.

  it("renders the session title (no character)", () => {
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession({ title: "My Chat" })} />
      </Wrapper>
    )
    expect(screen.getByText("My Chat")).toBeInTheDocument()
  })

  it("keeps the character on one line, as the title's tooltip", () => {
    // The name + description used to be a permanent second row. The avatar
    // already signals which character is bound; the words are on hover now.
    const c = mkCharacter({ id: "c-zed", name: "Zed", description: "the helper" })
    const adapter = makeAdapter({ useCharacter: () => c })
    render(
      <DataAdapterProvider adapter={adapter}>
        <ChatHeader session={mkSession({ characterId: "c-zed", title: "T" })} />
      </DataAdapterProvider>
    )
    const title = screen.getByText("T")
    expect(title).toBeInTheDocument()
    expect(title).toHaveAttribute("title", "T — Zed · the helper")
    // No second text row.
    expect(screen.queryByText(/the helper/)).not.toBeInTheDocument()
  })

  it("falls back to the character name alone when it has no description", () => {
    const c = mkCharacter({ id: "c-zed", name: "Zed", description: undefined })
    const adapter = makeAdapter({ useCharacter: () => c })
    render(
      <DataAdapterProvider adapter={adapter}>
        <ChatHeader session={mkSession({ characterId: "c-zed", title: "T" })} />
      </DataAdapterProvider>
    )
    expect(screen.getByText("T")).toHaveAttribute("title", "T — Zed")
  })

  it("uses the bare session title when no character is bound", () => {
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession({ title: "T" })} />
      </Wrapper>
    )
    expect(screen.getByText("T")).toHaveAttribute("title", "T")
  })

  it("Save button calls adapter.updateSession with form values", async () => {
    const updateSession = jest.fn(async () => undefined)
    const adapter = makeAdapter({ updateSession })
    const session = mkSession({ id: "ses_42", title: "S" })
    render(
      <DataAdapterProvider adapter={adapter}>
        <ChatHeader session={session} />
      </DataAdapterProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Task summary" }))
    fireEvent.click(screen.getByRole("button", { name: "Manage task" }))
    const save = await screen.findByRole("button", { name: /save/i })
    await act(async () => {
      fireEvent.click(save)
    })

    await waitFor(() => expect(updateSession).toHaveBeenCalledTimes(1))
    const firstCall = updateSession.mock.calls[0] as unknown
    if (!Array.isArray(firstCall) || firstCall.length === 0) {
      throw new Error("updateSession was not called")
    }
    expect(firstCall[0]).toBe("ses_42")
  })

  it("typed working dir survives a background session refresh (touchSession bumping updatedAt while popover open)", async () => {
    // Regression: hydration effect previously had `[open, session, presets]`
    // deps and re-fired on every parent re-render with a fresh session
    // reference (every send bumps updatedAt via touchSession). That wiped
    // the user's in-progress edits — they'd save the OLD value and see it
    // on the next reopen.
    const adapter = makeAdapter()
    let session = mkSession({ id: "ses_42", workingDir: "/old" })

    const { rerender } = render(
      <DataAdapterProvider adapter={adapter}>
        <ChatHeader session={session} />
      </DataAdapterProvider>
    )

    fireEvent.click(screen.getByRole("button", { name: "Task summary" }))
    fireEvent.click(screen.getByRole("button", { name: "Manage task" }))
    const input = (await screen.findByLabelText(/working/i)) as HTMLInputElement
    fireEvent.change(input, { target: { value: "/new" } })
    expect(input.value).toBe("/new")

    // Simulate touchSession firing during a parallel send: same session, new
    // updatedAt — Dexie liveQuery hands the parent a fresh array, the
    // `find()` returns a new object, ChatHeader's `session` prop changes ref.
    session = { ...session, updatedAt: Date.now() }
    await act(async () => {
      rerender(
        <DataAdapterProvider adapter={adapter}>
          <ChatHeader session={session} />
        </DataAdapterProvider>
      )
    })

    const inputAfter = (await screen.findByLabelText(/working/i)) as HTMLInputElement
    expect(inputAfter.value).toBe("/new")
  })

  it("forwards usePresets() return into the popover preset list", async () => {
    const presets: SystemPromptPreset[] = [
      {
        id: "p1",
        name: "p-one-unique-name",
        content: "hello",
        isBuiltIn: false,
        isDefault: false,
        isFavorite: false,
        sortOrder: 0,
        usageCount: 0,
        createdAt: 0,
        updatedAt: 0,
      },
    ]
    const adapter = makeAdapter({ usePresets: () => presets })
    render(
      <DataAdapterProvider adapter={adapter}>
        <ChatHeader session={mkSession()} />
      </DataAdapterProvider>
    )
    fireEvent.click(screen.getByRole("button", { name: "Task summary" }))
    fireEvent.click(screen.getByRole("button", { name: "Manage task" }))
    // Preset section renders only when usePresets() resolves to at least one row.
    // Look for the Select trigger — it carries a stable id.
    await waitFor(() => {
      expect(document.getElementById("session-preset")).not.toBeNull()
    })
  })

  // Regression: the bar hardcoded `bg-background/80` and never opted into the
  // tonality system, so it stayed an opaque slab over an active wallpaper while
  // the message area directly below it showed the image.
  it("opts the bar into the wallpaper-aware translucent tonality", () => {
    const Wrapper = withAdapter(makeAdapter())
    const { container } = render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    const header = container.querySelector("header")
    expect(header).toHaveAttribute("data-tonality", "translucent")
    // The Tailwind class stays as the no-wallpaper fallback — the tonality
    // rules only fire under `body[data-bg-enabled="true"]`.
    expect(header).toHaveClass("bg-background/80")
  })

  it("stays within the chat-header chrome control budget", () => {
    // Plain direct session, no character, credentials fine — the header a user
    // sees for most of the day. Ratchet, not a target (lib/ui/chrome-budget.ts).
    const Wrapper = withAdapter(makeAdapter())
    const { container } = render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    expect(countControls(container.querySelector("header"))).toBeLessThanOrEqual(
      CHROME_BUDGET.chatHeader
    )
  })
})

describe("ChatHeader — title-bar projection", () => {
  function CenterOutlet() {
    const ref = useTitleBarOutletRef("center")
    const actionsRef = useTitleBarOutletRef("actions")
    const sessionActionsRef = useTitleBarOutletRef("sessionActions")
    return (
      <>
        <div ref={ref} data-testid="center-outlet" />
        <div ref={actionsRef} data-testid="actions-outlet" />
        <div ref={sessionActionsRef} data-testid="session-actions-outlet" />
      </>
    )
  }

  beforeEach(() => {
    mockIsTauri.mockReturnValue(false)
    mockCredentialStatus.mockReturnValue({ keyOk: true, plan: null })
    useUIStore.setState({ sidebarCollapsed: false, focusMode: null, webTitleBarEnabled: false })
  })

  it("renders into the title bar's centre outlet inside the chat workspace's scope", () => {
    const Wrapper = withAdapter(makeAdapter())
    const { container } = render(
      <Wrapper>
        <TitleBarOutletsProvider>
          <CenterOutlet />
          <TitleBarProjectionScope enabled>
            <ChatHeader session={mkSession({ title: "Projected" })} onSplitView={jest.fn()} />
          </TitleBarProjectionScope>
        </TitleBarOutletsProvider>
      </Wrapper>
    )
    // No row of its own — the bar is the row.
    expect(container.querySelector("header")).toBeNull()
    const outlet = screen.getByTestId("center-outlet")
    expect(outlet).toContainElement(screen.getByTestId("chat-header"))
    expect(outlet).toHaveTextContent("Projected")
    // The summary opener sits in the title bar's actions slot with the other
    // pane actions, never in the centre with the title.
    const summary = screen.getByRole("button", { name: "Task summary" })
    expect(screen.getByTestId("actions-outlet")).toContainElement(summary)
    expect(outlet).not.toContainElement(summary)
    const sessionMenu = screen.getByTestId("chat-header-session-menu")
    expect(screen.getByTestId("session-actions-outlet")).toContainElement(sessionMenu)
    expect(outlet).not.toContainElement(sessionMenu)
    expect(screen.getByText("Projected").closest("button")).toBeNull()
    // The bar keeps its own `primarySidebarToggle` / `secondarySidebarToggle`
    // segments on every route, so the projected row drops its duplicates of
    // both rather than parking two controls for one action side by side.
    expect(screen.queryByTestId("chat-sidebar-toggle")).toBeNull()
    expect(screen.queryByTestId("chat-artifact-dock-toggle")).toBeNull()
  })

  it("keeps the consolidated session menu outside the resizing conversation-title capture", async () => {
    const user = userEvent.setup()
    mockIsTauri.mockReturnValue(true)
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <TitleBarOutletsProvider>
          <CenterOutlet />
          <TitleBarProjectionScope enabled>
            <ChatHeader session={mkSession({ title: "Projected" })} />
          </TitleBarProjectionScope>
        </TitleBarOutletsProvider>
      </Wrapper>
    )
    const menuTrigger = screen.getByTestId("chat-header-session-menu")
    const actions = screen.getByTestId("session-actions-outlet")
    expect(actions).toContainElement(menuTrigger)
    expect(screen.getByTestId("center-outlet")).not.toContainElement(menuTrigger)
    await user.click(menuTrigger)
    expect(await screen.findByTestId("chat-header-action-codex")).toBeInTheDocument()
    expect(screen.getByTestId("chat-header-action-export")).toBeInTheDocument()
  })

  it("projects only the focused pane's actions into the global right toolbar", async () => {
    const user = userEvent.setup()
    const Wrapper = withAdapter(makeAdapter())
    useChatStore.setState({ activeSessionId: "first" })
    const { unmount } = render(
      <Wrapper>
        <TitleBarOutletsProvider>
          <CenterOutlet />
          <TitleBarProjectionScope enabled>
            <ChatHeader
              session={mkSession({ id: "first", title: "First" })}
              onSplitView={jest.fn()}
            />
            <ChatHeader
              session={mkSession({ id: "second", title: "Second" })}
              onExitSplit={jest.fn()}
            />
          </TitleBarProjectionScope>
        </TitleBarOutletsProvider>
      </Wrapper>
    )
    const sessionActions = screen.getByTestId("session-actions-outlet")
    const menus = sessionActions.querySelectorAll('[data-testid="chat-header-session-menu"]')
    expect(menus).toHaveLength(1)
    expect(menus[0]).toHaveAttribute("data-session-id", "first")
    // One summary opener in the bar: the focused pane's.
    expect(screen.getAllByRole("button", { name: "Task summary" })).toHaveLength(1)
    await user.click(menus[0] as HTMLElement)
    expect(await screen.findByTestId("chat-header-action-split")).toBeInTheDocument()
    expect(screen.queryByTestId("chat-header-action-exit-split")).not.toBeInTheDocument()
    await user.keyboard("{Escape}")

    act(() => useChatStore.setState({ activeSessionId: "second" }))
    const nextMenus = sessionActions.querySelectorAll('[data-testid="chat-header-session-menu"]')
    expect(nextMenus).toHaveLength(1)
    expect(nextMenus[0]).toHaveAttribute("data-session-id", "second")
    await user.click(nextMenus[0] as HTMLElement)
    expect(await screen.findByTestId("chat-header-action-exit-split")).toBeInTheDocument()
    expect(screen.queryByTestId("chat-header-action-split")).not.toBeInTheDocument()
    unmount()
    useChatStore.setState({ activeSessionId: null })
  })

  it("draws its own row when the outlet exists but nothing enabled projection", () => {
    const Wrapper = withAdapter(makeAdapter())
    const { container } = render(
      <Wrapper>
        <TitleBarOutletsProvider>
          <CenterOutlet />
          <ChatHeader session={mkSession()} />
        </TitleBarOutletsProvider>
      </Wrapper>
    )
    expect(container.querySelector("header")).not.toBeNull()
    expect(screen.getByTestId("center-outlet")).toBeEmptyDOMElement()
  })

  /** The marker the PluginExtensionSlot mock stamps, by extension point. */
  const slot = (point: string) => document.querySelector(`[data-plugin-extension-slot="${point}"]`)

  it("hosts the toolbar.* plugin slots inline inside the scope when no bar exists", () => {
    // The web shell's default (`webTitleBarEnabled` off): the provider is up
    // but no bar registered its outlets, so the header draws its own row —
    // and becomes the host for the slots the bar carried.
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <TitleBarOutletsProvider>
          <TitleBarProjectionScope enabled>
            <ChatHeader session={mkSession()} />
          </TitleBarProjectionScope>
        </TitleBarOutletsProvider>
      </Wrapper>
    )
    const header = screen.getByTestId("chat-header")
    for (const point of ["toolbar.left", "toolbar.center", "toolbar.right"]) {
      expect(header.querySelector(`[data-plugin-extension-slot="${point}"]`)).not.toBeNull()
    }
  })

  it("leaves the toolbar.* slots to the bar while projected", () => {
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <TitleBarOutletsProvider>
          <CenterOutlet />
          <TitleBarProjectionScope enabled>
            <ChatHeader session={mkSession()} />
          </TitleBarProjectionScope>
        </TitleBarOutletsProvider>
      </Wrapper>
    )
    expect(slot("toolbar.left")).toBeNull()
    expect(slot("toolbar.center")).toBeNull()
    expect(slot("toolbar.right")).toBeNull()
  })

  it("does not host the toolbar.* slots outside the projection scope", () => {
    // Inbox detail / Canvas sidechat / the mobile Sheet: the header there is
    // plain content chrome, not the shell's — the slots stay the bar's.
    const Wrapper = withAdapter(makeAdapter())
    render(
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    )
    expect(slot("toolbar.left")).toBeNull()
    expect(slot("toolbar.center")).toBeNull()
    expect(slot("toolbar.right")).toBeNull()
    // The chat-local slot is unaffected either way.
    expect(slot("chat.header")).not.toBeNull()
  })
})

it("mounts the last session fallback at the header's right end", () => {
  const Wrapper = withAdapter(makeAdapter())
  render(
    <WebStatusProvider enabled>
      <Wrapper>
        <ChatHeader session={mkSession()} />
      </Wrapper>
    </WebStatusProvider>
  )
  expect(screen.getByTestId("chat-header")).toContainElement(
    screen.getByTestId("segment-connectivity")
  )
  expect(screen.queryByTestId("segment-runStatus")).toBeNull()
})
