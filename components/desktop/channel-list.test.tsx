/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ConversationAttention } from "@/lib/chat/conversation-attention"
import type { ActiveConversationView } from "@/lib/chat/conversation-views"
import { EMPTY_CONVERSATION_FILTERS } from "@/lib/chat/conversation-filters"
import userEvent from "@testing-library/user-event"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import type { Character, ChatSession, SessionFolder, Team } from "@cognia/agent-config-types"
import type { SelectedGuild } from "@/stores/ui"
import { HOVER_REVEAL_REQUIRED_VARIANTS } from "@/lib/ui/hover-reveal"
import { getAppRegistration, __resetAppRuntimeForTesting } from "@/lib/shortcuts/app-runtime"

const logInfo = jest.fn()
const logWarn = jest.fn()
let mockDragStart: ((event: unknown) => void) | undefined
let mockDragEnd: ((event: unknown) => void) | undefined
// Nested contexts address themselves by id — the team accordion's drag wraps
// the whole rail, the session list's sits inside it.
const mockDragEndById = new Map<string, (event: unknown) => void>()
let mockDragOver: ((event: unknown) => void) | undefined
let mockDragCancel: (() => void) | undefined
const mockSensorOptions: unknown[] = []
const mockSortableItems: string[][] = []
const mockDroppableNodes = new Map<string, HTMLElement | null>()

jest.mock("@dnd-kit/core", () => {
  const actual = jest.requireActual<typeof import("@dnd-kit/core")>("@dnd-kit/core")
  return {
    ...actual,
    DndContext: ({
      children,
      id,
      onDragStart,
      onDragEnd,
      onDragOver,
      onDragCancel,
    }: {
      children: React.ReactNode
      id?: string
      onDragStart?: (event: unknown) => void
      onDragEnd: (event: unknown) => void
      onDragOver?: (event: unknown) => void
      onDragCancel?: () => void
    }) => {
      if (id) mockDragEndById.set(id, onDragEnd)
      else {
        mockDragStart = onDragStart
        mockDragEnd = onDragEnd
        mockDragOver = onDragOver
        mockDragCancel = onDragCancel
      }
      return <>{children}</>
    },
    // The real overlay reads the active draggable from a real DndContext; the
    // stub renders whatever the component decided to put in it.
    DragOverlay: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    useSensor: (sensor: unknown, options: unknown) => {
      mockSensorOptions.push(options)
      return actual.useSensor(sensor as never, options as never)
    },
    useDroppable: ({ id }: { id: string }) => ({
      setNodeRef: (node: HTMLElement | null) => mockDroppableNodes.set(id, node),
      isOver: false,
    }),
  }
})

jest.mock("@dnd-kit/sortable", () => {
  const actual = jest.requireActual<typeof import("@dnd-kit/sortable")>("@dnd-kit/sortable")
  return {
    ...actual,
    SortableContext: ({ items, ...props }: React.ComponentProps<typeof actual.SortableContext>) => {
      mockSortableItems.push(items.map((item) => String(typeof item === "object" ? item.id : item)))
      return <actual.SortableContext items={items} {...props} />
    },
  }
})

jest.mock("@/lib/telemetry/conversation-list-events", () => ({
  trackConversationCreated: jest.fn(() => Promise.resolve(true)),
  trackConversationFiltered: jest.fn(() => Promise.resolve(true)),
  trackConversationLayoutChanged: jest.fn(() => Promise.resolve([true])),
  trackConversationOpened: jest.fn(() => Promise.resolve(true)),
  trackConversationReordered: jest.fn(() => Promise.resolve(true)),
  trackConversationRowAction: jest.fn(() => Promise.resolve(true)),
  trackConversationSearched: jest.fn(() => Promise.resolve(true)),
  trackConversationSectionToggled: jest.fn(() => Promise.resolve(true)),
  trackConversationViewChanged: jest.fn(() => Promise.resolve(true)),
}))

const mockRouterPush = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({
    push: mockRouterPush,
    replace: jest.fn(),
    prefetch: jest.fn(),
    back: jest.fn(),
  }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key}:${JSON.stringify(vars)}` : key,
  // Rows format their own activity timestamp; a fixed formatter keeps these
  // assertions locale- and clock-independent.
  useFormatter: () => ({
    dateTime: (value: Date) => `dt(${value.getTime()})`,
  }),
  useNow: () => new Date(0),
  useTimeZone: () => "UTC",
}))

// The real title component, wrapped to count renders per row: a row that
// re-renders re-renders its title, so this is how a test sees the rows' memo.
const mockTitleRenders = jest.fn<void, [string]>()
jest.mock("@/components/chat/ui/hover-scroll-text", () => {
  const actual = jest.requireActual<typeof import("@/components/chat/ui/hover-scroll-text")>(
    "@/components/chat/ui/hover-scroll-text"
  )
  return {
    HoverScrollText: (props: Parameters<typeof actual.HoverScrollText>[0]) => {
      mockTitleRenders(props.text)
      return <actual.HoverScrollText {...props} />
    },
  }
})

// Complete logger mock: the import chain (plugin-view-container-panel →
// plugin-sdk → lsp-registry) reads `loggers.plugin.child(...)`, so the mock
// must answer any namespace with a logger that has a `.child` method. A Proxy
// keeps it exhaustive without enumerating every namespace.
jest.mock("@cognia/logging", () => {
  const makeLogger = (): Record<string, unknown> => ({
    info: (...args: unknown[]) => logInfo(...args),
    warn: (...args: unknown[]) => logWarn(...args),
    error: jest.fn(),
    debug: jest.fn(),
    trace: jest.fn(),
    child: () => makeLogger(),
  })
  return {
    loggers: new Proxy({}, { get: () => makeLogger() }),
    // The plugin-view import chain reaches lib/execution/broker, which calls
    // createLogger() at module load; provide it so the suite can import.
    createLogger: () => makeLogger(),
  }
})

const liveQueryUndefined = Symbol("live-query-undefined")
const callQueue: Array<unknown> = []

// The scope-tree headers' unread pills — an aggregate of its own, not a row
// the shared live-query queue serves. Mocked per-test so a value can be set.
let mockGuildUnread: { dm: number; teams: ReadonlyMap<string, number>; total: number } = {
  dm: 0,
  teams: new Map<string, number>(),
  total: 0,
}
// Partial: the compact band's `useGuildUnread` is stubbed so a test can set
// its counts (the real one reads the window's shared unread store), while the
// scope tree aggregates through the real pure `aggregateGuildUnread` over the
// list's own unread read.
// The real hook reads `"web"` in jsdom; a test flips it to `"tauri"` to see the
// desktop-only accelerator hint on New chat.
let mockPlatform: "web" | "tauri" = "web"
jest.mock("@/hooks/use-platform", () => ({
  usePlatform: () => mockPlatform,
}))

jest.mock("@/hooks/shell/use-guild-unread", () => ({
  ...jest.requireActual<typeof import("@/hooks/shell/use-guild-unread")>(
    "@/hooks/shell/use-guild-unread"
  ),
  useGuildUnread: () => mockGuildUnread,
  markGuildRead: jest.fn(async () => 0),
}))
import { listUnreadSessionStates } from "@/lib/db/session-state"
const mockLiveQuerySource = jest.fn()
// `NeedsYouElsewhere` reads the rows this list does not hold.
const elsewhereRows: ChatSession[] = []
jest.mock("@/lib/db/sessions", () => ({
  ...jest.requireActual("@/lib/db/sessions"),
  getSessionsByIds: (ids: readonly string[]) => elsewhereRows.filter((row) => ids.includes(row.id)),
}))
jest.mock("@/hooks/data/use-client-live-query", () => ({
  useClientLiveQuery: (query: () => unknown, _deps: unknown[], initial: unknown) => {
    const value = query()
    return value instanceof Promise ? initial : value
  },
}))
jest.mock("@/hooks/data", () => ({
  useClientLiveQuery: <T,>(_q: () => Promise<T> | T, _d: unknown[], _i: T): T | undefined => {
    mockLiveQuerySource(_q)
    const value = callQueue.shift()
    return value === liveQueryUndefined ? undefined : ((value ?? _i) as T)
  },
}))

let selectedGuild: SelectedGuild = { kind: "dm" }
let collapsedFolderIds: string[] = []
const uiListeners = new Set<() => void>()
const emitUiChange = () => uiListeners.forEach((listener) => listener())
let sidebarCollapsed = false
// Both default to the pre-existing behaviour so the assertions written before
// either preference existed keep describing what they were written for.
let sidebarPeekEnabled = false
let sidebarSearchCollapsible = false
// Whether the shell draws a title bar, which then carries the list's toggle.
// `renderProjected` turns it on; its off-state is what the "web shell without
// the title bar" describe exercises.
let shellHasTitleBar = false
jest.mock("@/hooks/shell/use-shell-has-title-bar", () => ({
  useShellHasTitleBar: () => shellHasTitleBar,
}))
const setSidebarCollapsed = jest.fn()
const setSidebarWidth = jest.fn()
const setGroupCollapsed = jest.fn()
// Quick filters live in the UI store; default to unfiltered so the existing
// assertions hold, and let individual tests seed a narrowed list.
let conversationFilters: Record<string, unknown> = {
  unread: false,
  pinned: false,
  branched: false,
  kind: "all",
}
const setConversationFilters = jest.fn()
const resetConversationFilters = jest.fn()
let activeConversationView: ActiveConversationView | null = null
let channelListView: "active" | "archived" = "active"
let pendingConversationReveal: string | null = null
/** The live band's state, snooze-free unless a test says otherwise. */
function attentionOf(over: Partial<ConversationAttention> = {}): ConversationAttention {
  return { needsYou: new Map(), working: new Set(), snoozed: new Set(), wakeAt: null, ...over }
}
let mockAttention: ConversationAttention = attentionOf()
jest.mock("@/hooks/chat/use-conversation-attention", () => ({
  useConversationAttention: () => mockAttention,
}))

jest.mock("@/stores/ui", () => ({
  // A tiny reactive store, not a plain snapshot: folder collapse is read
  // straight from the store now (no local mirror), so a toggle has to
  // re-render the list the way zustand would.
  useUIStore: <T,>(selector: (s: Record<string, unknown>) => T): T => {
    const react = jest.requireActual<typeof import("react")>("react")
    const [, force] = react.useReducer((n: number) => n + 1, 0)
    react.useEffect(() => {
      uiListeners.add(force)
      return () => {
        uiListeners.delete(force)
      }
    }, [force])
    return selector({
      selectedGuild,
      // Also read straight from the store now — the archived toggle used to
      // keep a local mirror, which meant another writer (the mobile list, the
      // reveal ladder) could not move it.
      channelListView,
      setChannelListView: (next: "active" | "archived") => {
        channelListView = next
        emitUiChange()
      },
      pendingConversationReveal,
      clearConversationReveal: () => {
        pendingConversationReveal = null
        emitUiChange()
      },
      collapsedFolderIds,
      setCollapsedFolders: (ids: string[]) => {
        collapsedFolderIds = ids
        emitUiChange()
      },
      toggleCollapsedFolder: (id: string) => {
        collapsedFolderIds = collapsedFolderIds.includes(id)
          ? collapsedFolderIds.filter((f) => f !== id)
          : [...collapsedFolderIds, id]
        emitUiChange()
      },
      groupCollapseOverrides: {},
      setGroupCollapsed,
      conversationFilters,
      setConversationFilters,
      resetConversationFilters,
      activeConversationView,
      setActiveConversationView: (next: ActiveConversationView | null) => {
        activeConversationView = next
        emitUiChange()
      },
      sidebarWidth: 256,
      setSidebarWidth,
      sidebarCollapsed,
      setSidebarCollapsed,
      sidebarPeekEnabled,
      sidebarSearchCollapsible,
    })
  },
  SIDEBAR_WIDTH_DEFAULT: 256,
  SIDEBAR_WIDTH_MIN: 220,
  SIDEBAR_WIDTH_MAX: 420,
}))

// Behavior settings default to today's behavior (comfortable, date grouping on,
// unread badges on, title-only search) so existing assertions hold. Individual
// tests can override `conversationSidebar` to exercise the settings-driven paths.
let conversationSidebar: Record<string, unknown> | null = null
// Which window edge the sidebar takes (`settings.sidebarSide`). Default left,
// the shipped default; individual tests flip it.
let sidebarSide: "left" | "right" = "left"
const saveSettings = jest.fn()
// A provider that can run, so an unpinned row has a model to name.
const mockProviderSettings = { anthropic: { enabled: true, apiKey: "sk-ant" } }
jest.mock("@/stores/settings", () => ({
  useSettingsStore: <T,>(selector: (s: { settings: unknown; save: typeof saveSettings }) => T): T =>
    selector({
      settings:
        conversationSidebar || sidebarSide !== "left"
          ? {
              conversationSidebar: conversationSidebar ?? undefined,
              sidebarSide,
              providerSettings: mockProviderSettings,
            }
          : null,
      save: saveSettings,
    }),
}))

const useChatHistorySearch = jest.fn()
let historySearchState = {
  results: [] as Array<{
    sessionId: string
    messageId?: string
    snippet?: { text: string; positions: number[] }
  }>,
  moreOlderHistory: false,
  indexIncomplete: false,
  loading: false,
  error: null as Error | null,
}
jest.mock("@/hooks/chat/use-chat-history-search", () => ({
  useChatHistorySearch: (...args: unknown[]) => useChatHistorySearch(...args),
}))

const mockJumpToSessionMessage = jest.fn(async (..._args: unknown[]) => true)
jest.mock("@/lib/chat/cross-session-jump", () => ({
  jumpToSessionMessageOutcome: (...args: unknown[]) => mockJumpToSessionMessage(...args),
}))

let isNarrow = false
// jsdom's `matchMedia` stub answers "no" to everything, which would read as a
// touch-only device and disarm the edge peek in every test. Answer the hover
// query from a flag instead so both pointer worlds are reachable.
let hasHover = true
jest.mock("@/hooks/ui", () => {
  const actual = jest.requireActual("@/hooks/ui") as Record<string, unknown>
  return {
    ...actual,
    useIsNarrow: () => isNarrow,
    useMediaQuery: (query: string) => (query.includes("hover") ? hasHover : false),
  }
})

// The expanded rail hosts the guild accordion headers; they have their own
// suite under `components/shell/`, so here they are stubs that record what
// they were given.
jest.mock("@/components/shell/sidebar-guild-sections", () => {
  const actual = jest.requireActual("@/components/shell/sidebar-guild-sections") as {
    guildSectionRows: unknown
    activeGuildKey: unknown
    GuildScopeMenuItems: unknown
    GuildMutedGlyph: unknown
    TEAM_SETTINGS_ROUTE: unknown
  }
  return {
    guildSectionRows: actual.guildSectionRows,
    activeGuildKey: actual.activeGuildKey,
    TEAM_SETTINGS_ROUTE: actual.TEAM_SETTINGS_ROUTE,
    // The scope-tree headers serve the real shared menu and unread pill —
    // they are what the headers are *for*, so stubbing them would test a
    // different component than the one that ships.
    GuildScopeMenuItems: actual.GuildScopeMenuItems,
    GuildMutedGlyph: actual.GuildMutedGlyph,
    SidebarGuildSectionRows: ({
      rows,
      activeKey,
      testId,
    }: {
      rows: Array<{ key: string }>
      activeKey: string | null
      testId?: string
    }) =>
      rows.length === 0 ? null : (
        <div data-testid={testId} data-active={activeKey ?? undefined}>
          {rows.map((row) => (
            <span key={row.key} data-testid={`guild-row-${row.key}`} />
          ))}
        </div>
      ),
    SidebarCreateTeamRow: () => <div data-testid="sidebar-guild-create-team" />,
  }
})
jest.mock("@/components/shell/workspace-switcher", () => ({
  WorkspaceSwitcher: ({ variant }: { variant?: string }) => (
    <div data-testid="workspace-switcher" data-variant={variant} />
  ),
}))

// Its own tests cover which links it offers; the delete dialogs here only mount it.
jest.mock("@/components/share/revoke-share-links-option", () => ({
  RevokeShareLinksOption: () => null,
  useRevokeShareLinksAfterDelete: () => () => {},
}))

import { ChannelList } from "./channel-list"
// The team order is read and written through the real settings store — the
// barrel mocked above only covers this component's own display settings.
import { useSettingsStore as teamOrderSettingsStore } from "@/stores/settings/settings-store"
import * as listTelemetry from "@/lib/telemetry/conversation-list-events"
import {
  TitleBarOutletsProvider,
  TitleBarProjectionScope,
  useTitleBarOutletRef,
} from "@/components/shell/title-bar-outlets"
import { useShellColumnsStore } from "@/stores/ui/shell-columns-store"
import { useSidebarPeekStore } from "@/stores/ui/sidebar-peek-store"
import { PEEK_OPEN_DELAY_MS } from "@/hooks/shell/use-sidebar-peek"
import { useProjectStore } from "@/stores/project/project-store"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable"

const characters: Character[] = [
  { id: "c-1", name: "Alice", createdAt: 0, updatedAt: 0 } as unknown as Character,
]
const team: Team = {
  id: "t-1",
  name: "Squad",
  members: [],
  orchestration: "round_robin",
  createdAt: 0,
  updatedAt: 0,
} as unknown as Team

const dmSession: ChatSession = {
  id: "s-1",
  title: "Hi Alice",
  kind: "direct",
  characterId: "c-1",
  createdAt: 0,
  updatedAt: 0,
} as unknown as ChatSession
const teamSession: ChatSession = {
  id: "s-2",
  title: "Squad meeting",
  kind: "team",
  teamId: "t-1",
  createdAt: 0,
  updatedAt: 0,
} as unknown as ChatSession

function baseSession(id: string, overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    id,
    title: id,
    kind: "direct",
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  } as unknown as ChatSession
}

// The workspace store is real here, and several tests point it at their own
// workspaces; the list browses the active one, so a leftover choice would
// hide the next test's rows.
const initialProjectState = useProjectStore.getState()

beforeEach(() => {
  useProjectStore.setState({
    projects: initialProjectState.projects,
    activeProjectId: initialProjectState.activeProjectId,
    loaded: initialProjectState.loaded,
  })
  logInfo.mockReset()
  logWarn.mockReset()
  jest.mocked(listTelemetry.trackConversationCreated).mockClear()
  jest.mocked(listTelemetry.trackConversationLayoutChanged).mockClear()
  jest.mocked(listTelemetry.trackConversationOpened).mockClear()
  jest.mocked(listTelemetry.trackConversationReordered).mockClear()
  jest.mocked(listTelemetry.trackConversationRowAction).mockClear()
  jest.mocked(listTelemetry.trackConversationSearched).mockClear()
  jest.mocked(listTelemetry.trackConversationSectionToggled).mockClear()
  jest.mocked(listTelemetry.trackConversationViewChanged).mockClear()
  mockDragStart = undefined
  mockDragEnd = undefined
  mockDragOver = undefined
  mockDragCancel = undefined
  mockSensorOptions.length = 0
  mockSortableItems.length = 0
  mockDroppableNodes.clear()
  callQueue.length = 0
  mockDragEndById.clear()
  mockGuildUnread = { dm: 0, teams: new Map<string, number>(), total: 0 }
  mockAttention = attentionOf()
  elsewhereRows.length = 0
  selectedGuild = { kind: "dm" }
  collapsedFolderIds = []
  channelListView = "active"
  pendingConversationReveal = null
  isNarrow = false
  sidebarCollapsed = false
  sidebarPeekEnabled = false
  sidebarSearchCollapsible = false
  shellHasTitleBar = false
  hasHover = true
  conversationSidebar = null
  sidebarSide = "left"
  conversationFilters = { unread: false, pinned: false, branched: false, kind: "all" }
  activeConversationView = null
  setSidebarCollapsed.mockReset()
  setSidebarWidth.mockReset()
  setGroupCollapsed.mockReset()
  __resetAppRuntimeForTesting()
  setConversationFilters.mockReset()
  resetConversationFilters.mockReset()
  saveSettings.mockReset()
  saveSettings.mockResolvedValue(undefined)
  historySearchState = {
    results: [],
    moreOlderHistory: false,
    indexIncomplete: false,
    loading: false,
    error: null,
  }
  useChatHistorySearch.mockReset()
  useChatHistorySearch.mockImplementation(() => historySearchState)
})

test("DM guild renders only direct sessions, under the team axis's own section", () => {
  // The rail's DM/Team split is the `"team"` grouping mode; the default
  // (`"workspace"`) deliberately stops filtering by guild.
  conversationSidebar = { groupBy: "team" }
  // queries: characters, sessionStates (none), teams (none)
  callQueue.push(characters, [], [])
  render(
    <ChannelList
      sessions={[dmSession, teamSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  expect(screen.getByText("directMessages")).toBeInTheDocument()
  expect(screen.getByText("Hi Alice")).toBeInTheDocument()
  expect(screen.queryByText("Squad meeting")).toBeNull()
  // Team is a real grouping axis now, not date buckets behind the rail's
  // filter: a conversation with no team lands in the axis's ungrouped bucket,
  // which this axis labels after direct chats rather than "leftovers".
  expect(screen.getByText("ungroupedTeam")).toBeInTheDocument()
  expect(screen.queryByText("bucketOlder")).toBeNull()
})

test("renders while team data is loading", () => {
  callQueue.push(characters, [], liveQueryUndefined)

  expect(() =>
    render(
      <ChannelList
        sessions={[dmSession]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
  ).not.toThrow()
})

test("renders a bound character's custom conversation icon", () => {
  callQueue.push([{ ...characters[0], avatarEmoji: "🐙", avatarColor: "#123456" }], [], undefined)

  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  expect(screen.getByText("🐙")).toBeInTheDocument()
})

test("persists a drag-end reorder for the section that contains both conversations", () => {
  conversationSidebar = { groupBy: "date" }
  callQueue.push(characters, [], undefined)
  const onReorderSessions = jest.fn()
  const now = Date.now()

  render(
    <ChannelList
      sessions={[
        baseSession("first", { updatedAt: now }),
        baseSession("second", { updatedAt: now - 1 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onReorderSessions={onReorderSessions}
    />
  )

  act(() => {
    mockDragEnd?.({
      active: { id: "second", data: { current: { type: "session", folderId: null } } },
      over: { id: "first", data: { current: { type: "session", folderId: null } } },
    })
  })

  expect(onReorderSessions).toHaveBeenCalledWith(["second", "first"], "date:today")
})

test("moves a conversation one place from its menu, the drag-free reorder (audit item 12)", async () => {
  conversationSidebar = { groupBy: "date" }
  for (let i = 0; i < 6; i++) callQueue.push(characters, [], undefined)
  const onReorderSessions = jest.fn(async () => true)
  const now = Date.now()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[
        baseSession("first", { title: "First", updatedAt: now }),
        baseSession("second", { title: "Second", updatedAt: now - 1 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onReorderSessions={onReorderSessions}
    />
  )
  // The top row has nowhere higher to go.
  await user.click(screen.getAllByRole("button", { name: "actionsMenu" })[0]!)
  expect(screen.queryByTestId("session-row-dropdown-move-up-first")).toBeNull()
  expect(await screen.findByTestId("session-row-dropdown-move-down-first")).toBeInTheDocument()
  await user.keyboard("{Escape}")
  await user.click(screen.getAllByRole("button", { name: "actionsMenu" })[1]!)
  expect(screen.queryByTestId("session-row-dropdown-move-down-second")).toBeNull()
  await user.click(await screen.findByTestId("session-row-dropdown-move-up-second"))
  expect(onReorderSessions).toHaveBeenCalledWith(["second", "first"], "date:today")
  expect(listTelemetry.trackConversationReordered).toHaveBeenCalledWith(
    expect.objectContaining({ via: "menu", sectionKey: "date:today" })
  )
})

test("moves a conversation straight to an end of its section from its menu", async () => {
  conversationSidebar = { groupBy: "date" }
  for (let i = 0; i < 12; i++) callQueue.push(characters, [], undefined)
  const onReorderSessions = jest.fn(async () => true)
  const now = Date.now()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={["a", "b", "c", "d"].map((id, index) =>
        baseSession(id, { title: id, updatedAt: now - index })
      )}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onReorderSessions={onReorderSessions}
    />
  )
  const openMenu = (index: number) =>
    user.click(screen.getAllByRole("button", { name: "actionsMenu" })[index]!)
  // One place from the top, "to top" would repeat "up".
  await openMenu(1)
  await screen.findByTestId("session-row-dropdown-move-up-b")
  expect(screen.queryByTestId("session-row-dropdown-move-to-top-b")).toBeNull()
  await user.click(screen.getByTestId("session-row-dropdown-move-to-bottom-b"))
  expect(onReorderSessions).toHaveBeenLastCalledWith(["a", "c", "d", "b"], "date:today")
  // The list now reads a, c, d, b.
  await waitFor(() =>
    expect(screen.getAllByRole("button", { name: "actionsMenu" })).toHaveLength(4)
  )
  await openMenu(2)
  await user.click(await screen.findByTestId("session-row-dropdown-move-to-top-d"))
  expect(onReorderSessions).toHaveBeenLastCalledWith(["d", "a", "c", "b"], "date:today")
})

test("a reorder under a quick filter keeps the hidden rows' places (audit item 10)", () => {
  conversationSidebar = { groupBy: "date" }
  conversationFilters = { unread: false, pinned: false, branched: true, kind: "all" }
  callQueue.push(characters, [], undefined)
  const onReorderSessions = jest.fn(async () => true)
  const now = Date.now()
  const ranked = (id: string, manualOrder: number, over: Partial<ChatSession> = {}) =>
    baseSession(id, {
      updatedAt: now - manualOrder,
      manualOrder,
      manualOrderSection: "date:today",
      ...over,
    })
  render(
    <ChannelList
      sessions={[
        ranked("A", 0),
        ranked("B", 1),
        ranked("C", 2),
        ranked("D", 3, { parentSessionId: "A" }),
        ranked("E", 4, { parentSessionId: "A" }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onReorderSessions={onReorderSessions}
    />
  )
  expect(screen.queryByText("C")).toBeNull()
  act(() => {
    mockDragEnd?.({
      active: { id: "E", data: { current: { type: "session", folderId: null } } },
      over: { id: "D", data: { current: { type: "session", folderId: null } } },
    })
  })
  expect(onReorderSessions).toHaveBeenCalledWith(["A", "B", "C", "E", "D"], "date:today")
})

test("a menu move shows at once while the pointer rests in the list", async () => {
  conversationSidebar = { groupBy: "date" }
  for (let i = 0; i < 8; i++) callQueue.push(characters, [], undefined)
  const now = Date.now()
  const user = userEvent.setup()
  const { container } = render(
    <ChannelList
      sessions={[
        baseSession("first", { title: "First", updatedAt: now }),
        baseSession("second", { title: "Second", updatedAt: now - 1 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onReorderSessions={jest.fn(async () => true)}
    />
  )
  fireEvent.mouseEnter(container.querySelector("[data-slot=scroll-area]")!)
  await user.click(screen.getAllByRole("button", { name: "actionsMenu" })[1]!)
  await user.click(await screen.findByTestId("session-row-dropdown-move-up-second"))
  await waitFor(() =>
    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-session-row-select]")).map(
        (row) => row.dataset.sessionRowSelect
      )
    ).toEqual(["second", "first"])
  )
})

test("offers no menu reorder where the order is not the user's", async () => {
  conversationSidebar = { groupBy: "date", sortBy: "title" }
  for (let i = 0; i < 6; i++) callQueue.push(characters, [], undefined)
  const now = Date.now()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[
        baseSession("first", { title: "First", updatedAt: now }),
        baseSession("second", { title: "Second", updatedAt: now - 1 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onReorderSessions={jest.fn()}
    />
  )
  await user.click(screen.getAllByRole("button", { name: "actionsMenu" })[1]!)
  await screen.findByTestId("session-row-dropdown-rename-second")
  expect(screen.queryByTestId("session-row-dropdown-move-up-second")).toBeNull()
})

test("dropping an unpinned conversation on the Pinned header pins it", async () => {
  conversationSidebar = { groupBy: "date" }
  callQueue.push(characters, [], undefined)
  const now = Date.now()
  const onTogglePinned = jest.fn().mockResolvedValue(undefined)
  render(
    <ChannelList
      sessions={[
        baseSession("kept", { title: "Kept", pinned: true, updatedAt: now }),
        baseSession("loose", { title: "Loose", updatedAt: now - 1 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onTogglePinned={onTogglePinned}
      onReorderSessions={jest.fn()}
    />
  )
  // The Pinned header is the drop target.
  expect(mockDroppableNodes.get("pin-drop:pinned")).toBe(
    screen.getByTestId("channel-list-pin-drop-heading")
  )
  act(() => {
    mockDragEnd?.({
      active: { id: "loose", data: { current: { type: "session", pinned: false } } },
      over: { id: "pin-drop:pinned", data: { current: { type: "pin" } } },
    })
  })
  await waitFor(() => expect(onTogglePinned).toHaveBeenCalledWith("loose", true))
  // A row already pinned dropped there again writes nothing.
  onTogglePinned.mockClear()
  act(() => {
    mockDragEnd?.({
      active: { id: "kept", data: { current: { type: "session", pinned: true } } },
      over: { id: "pin-drop:pinned", data: { current: { type: "pin" } } },
    })
  })
  expect(onTogglePinned).not.toHaveBeenCalled()
})

test("offers a pin drop zone for the length of a drag while nothing is pinned", () => {
  conversationSidebar = { groupBy: "date" }
  callQueue.push(characters, [], undefined)
  const now = Date.now()
  render(
    <ChannelList
      sessions={[
        baseSession("first", { updatedAt: now }),
        baseSession("second", { updatedAt: now - 1 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onTogglePinned={jest.fn()}
      onReorderSessions={jest.fn()}
    />
  )
  expect(screen.queryByTestId("channel-list-pin-drop-zone")).toBeNull()
  act(() => {
    mockDragStart?.({ active: { id: "second", data: { current: { type: "session" } } } })
  })
  const zone = screen.getByTestId("channel-list-pin-drop-zone")
  expect(zone).toHaveTextContent("pinDropZone")
  expect(mockDroppableNodes.get("pin-drop:pinned")).toBe(zone)
  // Not one of the list's own rows: inserted there it pushed them all down as
  // the drag began, and was scrolled out of sight by the correction.
  expect(zone.closest("[data-slot=scroll-area-viewport]")).toBeNull()
  expect(screen.getByTestId("channel-list-keyboard-root")).toContainElement(zone)
  act(() => mockDragCancel?.())
  expect(screen.queryByTestId("channel-list-pin-drop-zone")).toBeNull()
})

test("previews the pending insertion edge and clears it when the drag is cancelled", () => {
  conversationSidebar = { groupBy: "date" }
  callQueue.push(characters, [], undefined)
  const now = Date.now()

  const { container } = render(
    <ChannelList
      sessions={[
        baseSession("first", { updatedAt: now }),
        baseSession("second", { updatedAt: now - 1 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  act(() => {
    mockDragOver?.({
      active: { id: "second" },
      over: { id: "first" },
    })
  })
  expect(container.querySelector('[data-drop-position="before"]')).toBeInTheDocument()

  act(() => mockDragCancel?.())
  expect(container.querySelector("[data-drop-position]")).toBeNull()
})

test("registers each rendered conversation section as its own sortable list", () => {
  conversationSidebar = { groupBy: "date" }
  callQueue.push(characters, [], undefined)
  const now = Date.now()

  render(
    <ChannelList
      sessions={[
        baseSession("pinned", { pinned: true, updatedAt: now }),
        baseSession("first", { updatedAt: now - 1 }),
        baseSession("second", { updatedAt: now - 2 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  expect(mockSortableItems).toContainEqual(["pinned"])
  expect(mockSortableItems).toContainEqual(["first", "second"])
  expect(mockSortableItems).not.toContainEqual(["pinned", "first", "second"])
})

// ADR-0270 §4: the live band lifts what needs you and what is working.
test("lifts what needs you and what is working above Pinned, as rows a drag cannot reorder", () => {
  conversationSidebar = { groupBy: "date" }
  callQueue.push(characters, [], undefined)
  const now = Date.now()
  mockAttention = attentionOf({
    needsYou: new Map([["waiting", ["approval"]]]),
    working: new Set(["running"]),
  })

  render(
    <ChannelList
      sessions={[
        baseSession("pinned", { pinned: true, updatedAt: now }),
        baseSession("waiting", { pinned: true, updatedAt: now - 1 }),
        baseSession("running", { updatedAt: now - 2 }),
        baseSession("quiet", { updatedAt: now - 3 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  const needsYou = screen.getByTestId("channel-list-needs-you")
  expect(needsYou).toHaveAttribute("aria-label", "sectionNeedsYou")
  expect(within(needsYou).getByText("waiting")).toBeInTheDocument()
  const working = screen.getByTestId("channel-list-working")
  expect(within(working).getByText("running")).toBeInTheDocument()
  // Lifted, not copied: each row is listed once.
  expect(screen.getAllByText("waiting")).toHaveLength(1)
  expect(screen.getAllByText("running")).toHaveLength(1)
  // The band comes first, and its rows are only passing through.
  expect(
    needsYou.compareDocumentPosition(screen.getByText("pinned")) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy()
  expect(mockSortableItems).toContainEqual(["pinned"])
  expect(mockSortableItems).toContainEqual(["quiet"])
  expect(mockSortableItems.flat()).not.toContain("waiting")
  expect(mockSortableItems.flat()).not.toContain("running")
})

test("offers the band's rows Snooze, an errored one Mark handled, and a snoozed one End snooze", async () => {
  const user = userEvent.setup()
  conversationSidebar = { groupBy: "date" }
  callQueue.push(characters, [], undefined)
  const now = Date.now()
  mockAttention = attentionOf({
    needsYou: new Map([["failed", ["error"]]]),
    snoozed: new Set(["later"]),
  })

  render(
    <ChannelList
      sessions={[
        baseSession("failed", { updatedAt: now }),
        baseSession("later", { updatedAt: now - 1 }),
        baseSession("quiet", { updatedAt: now - 2 }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  const menuOf = (id: string) =>
    within(screen.getByText(id).closest("li")!).getByRole("button", { name: "actionsMenu" })
  await user.click(menuOf("failed"))
  expect(await screen.findByTestId("session-row-dropdown-snooze-failed")).toBeInTheDocument()
  expect(screen.getByTestId("session-row-dropdown-mark-handled-failed")).toBeInTheDocument()
  await user.keyboard("{Escape}")
  // A snoozed row has left the band but keeps the way back.
  await user.click(menuOf("later"))
  expect(await screen.findByTestId("session-row-dropdown-unsnooze-later")).toBeInTheDocument()
  expect(screen.queryByTestId("session-row-dropdown-snooze-later")).toBeNull()
  await user.keyboard("{Escape}")
  await user.click(menuOf("quiet"))
  await screen.findByTestId("session-row-dropdown-rename-quiet")
  expect(screen.queryByTestId("session-row-dropdown-snooze-quiet")).toBeNull()
  expect(screen.queryByTestId("session-row-dropdown-unsnooze-quiet")).toBeNull()
})

test("configures the keyboard sensor with sortable coordinates", () => {
  conversationSidebar = { groupBy: "date" }
  callQueue.push(characters, [], undefined)

  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  expect(mockSensorOptions).toContainEqual({
    coordinateGetter: sortableKeyboardCoordinates,
  })
})

test("constrains long session titles to the history rail width", () => {
  conversationSidebar = { groupBy: "team" }
  callQueue.push(characters, [], undefined)
  const longTitle =
    "lark:cai_mrkkmfi6_r07xcp:oc_5a1f_really_long_conversation_identifier_without_breaks"

  const { container } = render(
    <ChannelList
      sessions={[{ ...dmSession, title: longTitle }]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  expect(screen.getByText(longTitle)).toHaveClass("truncate")
  expect(container.querySelector('[data-slot="scroll-area"]')?.className).toContain(
    "[&_[data-slot=scroll-area-viewport]>div]:!block"
  )
  // A thin scrollbar that shows on hover / while scrolling — it used to be
  // hidden outright, leaving a long history with no sense of position.
  const scrollAreaClass = container.querySelector('[data-slot="scroll-area"]')?.className
  expect(scrollAreaClass).not.toContain("[&_[data-slot=scroll-area-scrollbar]]:hidden")
  expect(scrollAreaClass).toContain("[&_[data-slot=scroll-area-scrollbar]]:w-1.5")
})

test("shows configured agent, model, and provider details using session precedence", () => {
  conversationSidebar = {
    groupBy: "team",
    metadata: ["agent", "model", "provider"],
    titleMotion: "off",
  }
  callQueue.push(characters, [], undefined)

  render(
    <ChannelList
      sessions={[
        {
          ...dmSession,
          model: "claude-sonnet-4-6",
          providerOverride: "anthropic",
        },
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  const details = screen.getByTestId("session-row-metadata")
  expect(details).toHaveTextContent("Alice")
  expect(details).toHaveTextContent("Claude Sonnet 4.6")
  expect(details).toHaveTextContent("Anthropic")
  expect(screen.getByText("Hi Alice").closest('[data-slot="hover-scroll-text"]')).toHaveAttribute(
    "data-motion",
    "off"
  )
})

test("desktop history rail opts into the chat wallpaper with sidebar tonality", () => {
  callQueue.push(characters, [], undefined)
  const { container } = render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  const rail = container.querySelector("aside")
  expect(rail).toHaveAttribute("data-bg-target", "chat")
  // Exactly one tint owner. The rail used to ALSO carry
  // `data-slot="sidebar-inner"`, whose wallpaper rule stacks a second
  // `--sidebar`-based slab under this one, so the list read as opaque next to a
  // chat pane showing the wallpaper.
  expect(rail).not.toHaveAttribute("data-slot", "sidebar-inner")
  const surface = container.querySelector("[data-tonality='translucent']")
  expect(surface).toBeInTheDocument()
  // A `background-image` gradient would win over the tonality rules, which only
  // swap `background-color`.
  expect(surface?.className).not.toContain("bg-gradient-to-b")
  expect(surface).toHaveClass("bg-background/70")
})

test("narrow history sheet uses the same chat wallpaper surface", async () => {
  isNarrow = true
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  await user.click(screen.getByLabelText("openSessions"))
  const dialog = await screen.findByRole("dialog", { name: "conversationsTitle" })
  expect(dialog).toHaveClass("bg-transparent")
  const surface = dialog.querySelector('[data-slot="sidebar-inner"]')
  expect(surface).toHaveAttribute("data-bg-target", "chat")
})

test("embedded resource workbench sessions stay out of the ordinary conversation list", () => {
  const embedded = baseSession("embedded", {
    title: "Canvas assistant",
    kind: "resource-workbench",
    visibility: "embedded",
  })
  callQueue.push(characters, [], undefined)

  render(
    <ChannelList
      sessions={[dmSession, embedded]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  expect(screen.getByText("Hi Alice")).toBeInTheDocument()
  expect(screen.queryByText("Canvas assistant")).toBeNull()
})

describe("collapse (width animation)", () => {
  const rail = () => (
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  test("expanded rail keeps the resize handle and is not inert", () => {
    callQueue.push(characters, [], undefined)
    const { container } = render(rail())
    const aside = container.querySelector("aside")
    expect(aside).not.toHaveAttribute("data-collapsed")
    expect(aside).not.toHaveAttribute("inert")
    expect(screen.getByLabelText("resizeHandle")).toBeInTheDocument()
  })

  test("collapsed rail goes inert and drops the resize handle (no leftover column)", () => {
    sidebarCollapsed = true
    callQueue.push(characters, [], undefined)
    const { container } = render(rail())
    const aside = container.querySelector("aside")
    // Fully collapsed: marked, inert (not focusable), aria-hidden, and the
    // resize handle is gone — the column reclaims its space, no leftover strip.
    expect(aside).toHaveAttribute("data-collapsed")
    expect(aside).toHaveAttribute("inert")
    expect(aside).toHaveAttribute("aria-hidden", "true")
    expect(screen.queryByLabelText("resizeHandle")).toBeNull()
  })

  test("toggling collapse turns on the width transition, then clears it", async () => {
    callQueue.push(characters, [], undefined)
    const { container, rerender } = render(rail())
    // Idle (no collapse change yet) → no transition, so drag-resize stays snappy.
    expect(container.querySelector("aside")).not.toHaveClass("transition-[width]")
    // Flip collapsed + re-render: the mount-vs-now diff enables the transition
    // for the collapse/expand animation.
    sidebarCollapsed = true
    callQueue.push(characters, [], undefined)
    rerender(rail())
    expect(container.querySelector("aside")).toHaveClass("transition-[width]")
    // The transition is transient — it clears after the animation window so a
    // subsequent drag-resize isn't animated.
    await waitFor(() =>
      expect(container.querySelector("aside")).not.toHaveClass("transition-[width]")
    )
  })

  test("commits the width transition before collapsed or expanded widths can paint", () => {
    callQueue.push(characters, [], undefined)
    const host = document.createElement("div")
    document.body.appendChild(host)
    const root = createRoot(host)
    flushSync(() => root.render(rail()))

    sidebarCollapsed = true
    callQueue.push(characters, [], undefined)
    flushSync(() => root.render(rail()))

    const aside = host.querySelector("aside")
    expect(aside).toHaveStyle({ width: "0px" })
    expect(aside).toHaveClass("transition-[width]", "overflow-hidden")

    sidebarCollapsed = false
    callQueue.push(characters, [], undefined)
    flushSync(() => root.render(rail()))

    expect(aside).toHaveStyle({ width: "256px" })
    expect(aside).toHaveClass("transition-[width]", "overflow-hidden")

    act(() => root.unmount())
    host.remove()
  })
})

test("typing in the search box filters to a flat result list", async () => {
  const dmMatch = {
    ...dmSession,
    id: "s-match",
    title: "Trip budget",
  } as ChatSession
  const dmMiss = {
    ...dmSession,
    id: "s-miss",
    title: "Grocery list",
  } as ChatSession
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmMatch, dmMiss]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  await user.type(screen.getByLabelText("searchAria"), "trip")
  // Matching row stays, non-matching row drops (after the 150ms debounce), and
  // the date-bucket header is replaced by the flat search list.
  await waitFor(() => expect(screen.queryByText("Grocery list")).toBeNull())
  // The title is split across a <mark> and its siblings now that the matched
  // run is emphasized, so match on the row's accumulated text instead.
  expect(
    screen.getByText((_, element) => element?.textContent === "Trip budget", {
      selector: "[data-slot='hover-scroll-text'] > span",
    })
  ).toBeInTheDocument()
  expect(screen.queryByText("bucketOlder")).toBeNull()
})

test("emphasizes the matched run inside a result title", async () => {
  const dmMatch = { ...dmSession, id: "s-match", title: "Trip budget" } as ChatSession
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmMatch]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  await user.type(screen.getByLabelText("searchAria"), "budg")
  // Highlighting is what tells the user WHY a row survived the filter.
  await waitFor(() => {
    const mark = document.querySelector("mark")
    expect(mark).not.toBeNull()
    expect(mark?.textContent).toBe("budg")
  })
})

test("a search that matches nothing shows the empty-search state", async () => {
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  await user.type(screen.getByLabelText("searchAria"), "zzz")
  // The mocked translator echoes `key:{vars}` for parameterized messages.
  expect(await screen.findByText(/emptySearch/)).toBeInTheDocument()
  expect(screen.queryByText("Hi Alice")).toBeNull()
})

test("the clear button resets the search and restores the list", async () => {
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  await user.type(screen.getByLabelText("searchAria"), "zzz")
  expect(await screen.findByText(/emptySearch/)).toBeInTheDocument()
  await user.click(screen.getByLabelText("clearSearch"))
  expect(await screen.findByText("Hi Alice")).toBeInTheDocument()
})

test("composes search as one input group with one clear action", async () => {
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  const search = screen.getByLabelText("searchAria")
  expect(search.closest('[data-slot="input-group"]')).not.toBeNull()
  expect(search.className).toContain("[&::-webkit-search-cancel-button]:hidden")

  await user.type(search, "max")
  expect(screen.getAllByLabelText("clearSearch")).toHaveLength(1)
})

test("Escape clears an active search and restores the grouped list", async () => {
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  const search = screen.getByLabelText("searchAria")
  expect(screen.getByText("/")).toBeInTheDocument()
  await user.type(search, "zzz")
  expect(screen.queryByText("/")).toBeNull()
  expect(await screen.findByText(/emptySearch/)).toBeInTheDocument()
  await user.keyboard("{Escape}")

  expect(search).toHaveValue("")
  // Still focused after Escape, so the `/` hint stays out of the way; it
  // returns once focus leaves the field.
  expect(search).toHaveFocus()
  expect(screen.queryByText("/")).toBeNull()
  expect(await screen.findByText("Hi Alice")).toBeInTheDocument()
  // Past the "search everywhere" button, which is still the field.
  await user.tab()
  await user.tab()
  expect(search).not.toHaveFocus()
  expect(screen.getByText("/")).toBeInTheDocument()
})

test("the `/` shortcut hint is decorative: hidden from AT, explained on hover, and yields to focus", async () => {
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  const search = screen.getByLabelText("searchAria")
  // The real shortcut lives on the input for AT; the keycap is only a picture.
  expect(search).toHaveAttribute("aria-keyshortcuts", "/")
  const hint = screen.getByText("/")
  expect(hint).toHaveAttribute("aria-hidden", "true")
  expect(hint.closest("[title]")).toHaveAttribute("title", "searchShortcutHint")

  await user.click(search)
  expect(screen.queryByText("/")).toBeNull()
  // Past the "search everywhere" button, which is still the field.
  await user.tab()
  await user.tab()
  expect(screen.getByText("/")).toBeInTheDocument()
})

/**
 * Which submenu of the ⋯ / display menu a switch lives in. `searchMessageContent`
 * is absent on purpose: it widens what the search field reads, so it stayed at
 * the top level with the field.
 */
const MENU_SECTION_OF: Record<string, "display" | "metadata" | "group" | "sort" | undefined> = {
  compactDensity: "display",
  showPreview: "display",
  showCustomIcons: "display",
  showTimestamps: "display",
  showUnreadBadges: "display",
  titleMotion: "display",
  "metadata.provider": "metadata",
}

/**
 * Walk one level into the menu. A sub-trigger opens on click as well as on
 * hover, and click is the only gesture jsdom can drive: against zero-size rects
 * `user.hover` reads as the pointer leaving the menu, which closes it.
 */
async function openMenuSection(section: "display" | "metadata" | "group" | "sort" | undefined) {
  if (!section) return
  fireEvent.click(await screen.findByTestId(`channel-list-menu-${section}`))
}

/**
 * Activate an item inside a submenu. `user.click` moves the pointer off the
 * open sub-trigger first, which Radix reads as leaving the submenu; Radix wires
 * select onto `onClick`, so a bare click is both enough and safe. The flush is
 * the settings save queue: it writes on a microtask after the select.
 */
const pick = async (element: HTMLElement) => {
  fireEvent.click(element)
  await act(async () => {})
}

test.each([
  {
    label: "compactDensity",
    initial: { showPreview: true, density: "comfortable" },
    expected: { showPreview: true, density: "compact" },
  },
  {
    label: "compactDensity",
    initial: { density: "compact" },
    expected: { density: "comfortable" },
  },
  {
    label: "showPreview",
    initial: { showPreview: false },
    expected: { showPreview: true },
  },
  {
    label: "showCustomIcons",
    initial: { showCustomIcons: true },
    expected: { showCustomIcons: false },
  },
  {
    label: "showUnreadBadges",
    initial: { showUnreadBadges: true },
    expected: { showUnreadBadges: false },
  },
  {
    // The switch writes the resolved scope object, not the legacy enum: the
    // reach now has three axes and the other two must survive a toggle.
    label: "searchMessageContent",
    initial: { searchScope: "title" },
    expected: {
      searchScope: "title",
      search: { workspace: "current", includeArchived: false, content: true },
    },
  },
  {
    // Legacy blob with no `search` object: the enum seeds `content`, and
    // turning the switch off writes the object saying so — the stale enum is
    // left alone because the resolver already prefers the object.
    label: "searchMessageContent",
    initial: { searchScope: "titleAndContent" },
    expected: {
      searchScope: "titleAndContent",
      search: { workspace: "current", includeArchived: false, content: false },
    },
  },
  {
    label: "searchMessageContent",
    initial: { search: { workspace: "all", includeArchived: true, content: false } },
    expected: {
      search: { workspace: "all", includeArchived: true, content: true },
    },
  },
  {
    label: "metadata.provider",
    initial: { metadata: ["agent", "model"] },
    expected: { metadata: ["agent", "model", "provider"] },
  },
  {
    label: "titleMotion",
    initial: { titleMotion: "hover" },
    expected: { titleMotion: "off" },
  },
])("display option $label persists its preference without dropping siblings", async (testCase) => {
  conversationSidebar = testCase.initial
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  await openMenuSection(MENU_SECTION_OF[testCase.label])
  await pick(await screen.findByRole("menuitemcheckbox", { name: testCase.label }))

  expect(saveSettings).toHaveBeenCalledWith({ conversationSidebar: testCase.expected })
})

test("rapid display-option changes merge against the latest optimistic settings", async () => {
  conversationSidebar = { density: "comfortable", showPreview: false }
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  await openMenuSection("display")
  await pick(await screen.findByRole("menuitemcheckbox", { name: "compactDensity" }))
  await pick(await screen.findByRole("menuitemcheckbox", { name: "showPreview" }))

  expect(saveSettings).toHaveBeenLastCalledWith({
    conversationSidebar: { density: "compact", showPreview: true },
  })
})

test("an intermediate store write cannot roll back later optimistic display changes", async () => {
  conversationSidebar = { density: "comfortable", showPreview: false, groupBy: "date" }
  let resolveFirst!: () => void
  let resolveSecond!: () => void
  saveSettings
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveFirst = resolve
        })
    )
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSecond = resolve
        })
    )
    .mockResolvedValueOnce(undefined)
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  const renderList = () => (
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  const { rerender } = render(renderList())

  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  await openMenuSection("display")
  await pick(await screen.findByRole("menuitemcheckbox", { name: "compactDensity" }))
  await pick(await screen.findByRole("menuitemcheckbox", { name: "showPreview" }))

  // Simulate save A reaching the store while save B is still pending.
  conversationSidebar = { density: "compact", showPreview: false, groupBy: "date" }
  callQueue.push(characters, [], undefined)
  rerender(renderList())
  await openMenuSection("group")
  await pick(await screen.findByRole("menuitemradio", { name: "groupBy.options.none" }))

  resolveFirst()
  await waitFor(() => expect(saveSettings.mock.calls.length).toBeGreaterThanOrEqual(2))
  resolveSecond()
  await waitFor(() => expect(saveSettings.mock.calls.length).toBeGreaterThanOrEqual(3))
  expect(saveSettings).toHaveBeenLastCalledWith({
    conversationSidebar: { density: "compact", showPreview: true, groupBy: "none" },
  })
})

test("a failed display-option save does not block the next queued change", async () => {
  conversationSidebar = { density: "comfortable", showPreview: false }
  saveSettings.mockRejectedValueOnce(new Error("disk full")).mockResolvedValueOnce(undefined)
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[dmSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )

  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  await openMenuSection("display")
  await pick(await screen.findByRole("menuitemcheckbox", { name: "compactDensity" }))
  await pick(await screen.findByRole("menuitemcheckbox", { name: "showPreview" }))

  await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(2))
  expect(logWarn).toHaveBeenCalledWith(
    "channel-list display settings save failed",
    expect.objectContaining({ error: "Error: disk full" })
  )
  expect(saveSettings).toHaveBeenLastCalledWith({
    conversationSidebar: { density: "compact", showPreview: true },
  })
})

test("Team guild renders only that team's sessions", () => {
  conversationSidebar = { groupBy: "team" }
  selectedGuild = { kind: "team", teamId: "t-1" }
  callQueue.push(characters, [], [team])
  render(
    <ChannelList
      sessions={[dmSession, teamSession]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  // The team-axis section now carries the squad's own name (previously the
  // axis had no teams to name, so the bucket rendered as "Chats"). "Squad"
  // appears as the header title, the section label, and the row's agent
  // metadata — assert the scope is what the list shows, not a text count.
  const squadSection = screen.getByRole("region", { name: "Squad" })
  expect(within(squadSection).getByText("Squad meeting")).toBeInTheDocument()
  expect(within(squadSection).queryByText("Hi Alice")).toBeNull()
})

describe("workspace grouping", () => {
  // Only `id` and `name` are read by the grouping path.
  const projects = [
    { id: "w1", name: "Alpha" },
    { id: "w2", name: "Beta" },
  ] as unknown as Project[]

  const workspaceSessions = [
    baseSession("here", { projectId: "w1", title: "Here" }),
    baseSession("there", { projectId: "w2", title: "There" }),
    baseSession("nowhere", { title: "Nowhere" }),
  ]

  beforeEach(() => {
    conversationSidebar = { groupBy: "workspace" }
    useProjectStore.setState({ projects, activeProjectId: "w1", loaded: true })
  })

  afterEach(() => {
    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  })

  it("shows the active workspace expanded and the others folded", () => {
    callQueue.push(characters, [], undefined)
    render(
      <ChannelList
        sessions={workspaceSessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    // Headers for both workspaces plus the ungrouped bucket.
    expect(screen.getByRole("button", { name: "Alpha" })).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("button", { name: "Beta" })).toHaveAttribute("aria-expanded", "false")
    expect(screen.getByRole("button", { name: "ungroupedWorkspace" })).toBeInTheDocument()
    // Only the expanded sections render rows.
    expect(screen.getByText("Here")).toBeInTheDocument()
    expect(screen.queryByText("There")).toBeNull()
    expect(screen.getByText("Nowhere")).toBeInTheDocument()
    expect(screen.getByText("Here").closest('[data-slot="collapsible-content"]')).toHaveClass(
      "data-[state=open]:animate-collapsible-down",
      "motion-reduce:animate-none"
    )
    // One chevron that rotates in place (not an icon swap): open → rotated,
    // folded → upright. The whole header button is the hit target and carries
    // its own hover wash + a count pill.
    const alpha = screen.getByRole("button", { name: "Alpha" })
    const beta = screen.getByRole("button", { name: "Beta" })
    expect(within(alpha).getByTestId("section-chevron")).toHaveClass("rotate-90")
    expect(within(beta).getByTestId("section-chevron")).not.toHaveClass("rotate-90")
    expect(within(beta).getByTestId("section-chevron")).toHaveAttribute("data-collapsed")
    expect(alpha).toHaveClass("flex-1", "hover:bg-accent/60")
    expect(within(alpha).getByText("1")).toHaveClass("tabular-nums")
    expect(within(alpha).getByText("1")).not.toHaveClass("rounded-pill")
  })

  it("scopes the list to the selected guild on this axis too, and names the team on each row", () => {
    // The guild rows sit right under the list and one of them is visibly
    // selected, so the list follows them on *every* grouping axis — not only
    // under `groupBy: "team"`, which is what it used to do. Workspace grouping
    // still stacks the scoped set into its workspace sections.
    const otherTeam = { ...team, id: "t-2", name: "Platform" }
    selectedGuild = { kind: "team", teamId: team.id }
    callQueue.push(characters, [], [team, otherTeam])

    const sessions = [
      baseSession("squad", {
        kind: "team",
        teamId: team.id,
        projectId: "w1",
        title: "Squad planning",
      }),
      baseSession("platform", {
        kind: "team",
        teamId: otherTeam.id,
        projectId: "w1",
        title: "Platform planning",
      }),
      baseSession("dm", { projectId: "w1", title: "Just me" }),
    ]
    const { rerender } = render(
      <ChannelList
        sessions={sessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )

    expect(
      within(screen.getByText("Squad planning").closest("li")!).getByTestId("session-row-metadata")
    ).toHaveTextContent("Squad")
    // The other team's conversation and the direct one are out of scope.
    expect(screen.queryByText("Platform planning")).toBeNull()
    expect(screen.queryByText("Just me")).toBeNull()

    // Chats is the complement: every conversation that is not a team's.
    selectedGuild = { kind: "dm" }
    callQueue.push(characters, [], [team, otherTeam])
    rerender(
      <ChannelList
        sessions={sessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(screen.getByText("Just me")).toBeInTheDocument()
    expect(screen.queryByText("Squad planning")).toBeNull()
  })

  it("toggling a workspace header records an explicit collapse choice", async () => {
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={workspaceSessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.click(screen.getByRole("button", { name: "Beta" }))
    expect(setGroupCollapsed).toHaveBeenCalledWith("workspace:w2", false)
    await user.click(screen.getByRole("button", { name: "Alpha" }))
    expect(setGroupCollapsed).toHaveBeenCalledWith("workspace:w1", true)
  })

  it("labels an agent group by its character and the leftovers generically", () => {
    conversationSidebar = { groupBy: "agent" }
    callQueue.push(characters, [], undefined)
    render(
      <ChannelList
        sessions={[
          baseSession("bound", { characterId: "c-1", title: "Bound" }),
          baseSession("loose", { title: "Loose" }),
        ]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(screen.getByRole("button", { name: "Alice" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "ungroupedAgent" })).toBeInTheDocument()
    // Agent groups have no auto-collapse rule — both render their rows.
    expect(screen.getByText("Bound")).toBeInTheDocument()
    expect(screen.getByText("Loose")).toBeInTheDocument()
  })
})

// ADR-0270 §5: an empty list says one line; the list's own "+" is the door.
test("Empty DM bucket says one line and offers no second New button", () => {
  callQueue.push(characters, [], undefined)
  render(
    <ChannelList
      sessions={[]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  expect(screen.getByTestId("channel-list-empty-state")).toHaveTextContent("emptyLine.dm")
  expect(screen.getAllByRole("button", { name: "newChat" })).toHaveLength(1)
})

test("offers retry instead of showing a failed history read as an empty list", () => {
  callQueue.push(characters, [], undefined)
  const onRetryLoad = jest.fn()
  render(
    <ChannelList
      sessions={[]}
      onRetryLoad={onRetryLoad}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  expect(screen.getByRole("alert")).toHaveTextContent("loadFailed")
  expect(screen.queryByTestId("channel-list-empty-state")).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "retryLoad" }))
  expect(onRetryLoad).toHaveBeenCalledTimes(1)
})

test("shows the session-list skeleton while the first Dexie read is loading", () => {
  callQueue.push(characters, [], undefined)
  const { container } = render(
    <ChannelList
      sessions={[]}
      loading
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  // Skeleton placeholders render; the empty state must not flash during load.
  expect(container.querySelectorAll(".animate-pulse").length).toBeGreaterThan(0)
  expect(screen.queryByTestId("channel-list-empty-state")).toBeNull()
})

test("the header + starts a direct conversation straight away, with no menu", async () => {
  callQueue.push(characters, [], undefined)
  const onNewDirect = jest.fn()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={onNewDirect}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  await user.click(screen.getByTestId("channel-list-new"))
  expect(onNewDirect).toHaveBeenCalled()
  expect(logInfo).toHaveBeenCalledWith("channel-list new-direct")
  expect(screen.queryByTestId("conversation-create-join")).toBeNull()
})

test("in a group chat the header + opens that group chat's welcome", async () => {
  selectedGuild = { kind: "team", teamId: "t-1" }
  callQueue.push(characters, [], [team])
  const onNew = jest.fn()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={onNew}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  expect(screen.getByTestId("channel-list-empty-state")).toHaveTextContent("emptyLine.team")
  await user.click(screen.getByTestId("channel-list-new"))
  expect(onNew).toHaveBeenCalledWith("t-1")
})

describe("multi-select gestures", () => {
  const dmA: ChatSession = {
    id: "s-a",
    title: "Alpha",
    kind: "direct",
    characterId: "c-1",
    createdAt: 0,
    updatedAt: 30,
  } as unknown as ChatSession
  const dmB: ChatSession = {
    id: "s-b",
    title: "Bravo",
    kind: "direct",
    characterId: "c-1",
    createdAt: 0,
    updatedAt: 20,
  } as unknown as ChatSession
  const dmC: ChatSession = {
    id: "s-c",
    title: "Charlie",
    kind: "direct",
    characterId: "c-1",
    createdAt: 0,
    updatedAt: 10,
  } as unknown as ChatSession

  test("plain click activates the session via onSelect (current behavior preserved)", async () => {
    callQueue.push(characters, [], undefined)
    const onSelect = jest.fn()
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB, dmC]}
        activeSessionId={null}
        onSelect={onSelect}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    expect(onSelect).toHaveBeenCalledWith("s-a")
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  test("Ctrl-click toggles selection without activating the session", async () => {
    callQueue.push(characters, [], undefined)
    const onSelect = jest.fn()
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB, dmC]}
        activeSessionId={null}
        onSelect={onSelect}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.keyboard("{Control>}")
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    await user.click(screen.getByRole("button", { name: /Charlie/ }))
    await user.keyboard("{/Control}")
    expect(onSelect).not.toHaveBeenCalled()
    const toolbar = await screen.findByRole("toolbar")
    expect(toolbar.textContent).toContain(`{"count":2}`)
  })

  test("Shift-click after a plain anchor selects the range and skips activation", async () => {
    callQueue.push(characters, [], undefined)
    const onSelect = jest.fn()
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB, dmC]}
        activeSessionId={null}
        onSelect={onSelect}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    expect(onSelect).toHaveBeenCalledWith("s-a")
    await user.keyboard("{Shift>}")
    await user.click(screen.getByRole("button", { name: /Charlie/ }))
    await user.keyboard("{/Shift}")
    // The plain click counted once; Shift must NOT have added a second call.
    expect(onSelect).toHaveBeenCalledTimes(1)
    const toolbar = await screen.findByRole("toolbar")
    expect(toolbar.textContent).toContain(`{"count":3}`)
  })

  test("bulk Delete fires onBulkDelete with every selected id and dismisses the toolbar", async () => {
    callQueue.push(characters, [], undefined)
    const onBulkDelete = jest.fn()
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB, dmC]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        onBulkDelete={onBulkDelete}
      />
    )
    await user.keyboard("{Control>}")
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    await user.click(screen.getByRole("button", { name: /Bravo/ }))
    await user.keyboard("{/Control}")
    await user.click(screen.getByRole("button", { name: "delete" }))
    const dialog = await screen.findByRole("alertdialog")
    const dialogDelete = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "delete"
    )
    if (!dialogDelete) throw new Error("expected destructive button")
    await user.click(dialogDelete)
    expect(onBulkDelete).toHaveBeenCalledTimes(1)
    expect(onBulkDelete.mock.calls[0][0].sort()).toEqual(["s-a", "s-b"])
  })

  test("bulk Pin fires onBulkSetPinned(true, ids)", async () => {
    callQueue.push(characters, [], undefined)
    const onBulkSetPinned = jest.fn()
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB, dmC]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        onBulkSetPinned={onBulkSetPinned}
      />
    )
    await user.keyboard("{Control>}")
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    await user.click(screen.getByRole("button", { name: /Bravo/ }))
    await user.keyboard("{/Control}")
    await user.click(screen.getByRole("button", { name: "pin" }))
    expect(onBulkSetPinned).toHaveBeenCalledTimes(1)
    expect(onBulkSetPinned.mock.calls[0][0].sort()).toEqual(["s-a", "s-b"])
    expect(onBulkSetPinned.mock.calls[0][1]).toBe(true)
  })

  test("bulk Share opens the selected conversations in visible order", async () => {
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB, dmC]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.keyboard("{Control>}")
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    await user.click(screen.getByRole("button", { name: /Bravo/ }))
    await user.keyboard("{/Control}")

    await user.click(screen.getByRole("button", { name: "share" }))

    const dialog = await screen.findByRole("dialog")
    const summary = within(dialog).getByLabelText('summary:{"count":2}')
    expect(
      within(summary)
        .getAllByRole("listitem")
        .map((item) => item.textContent)
    ).toEqual(["Alpha", "Bravo"])

    await user.click(within(dialog).getByRole("button", { name: /close/i }))
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  test("row action menu starts selection without a keyboard modifier", async () => {
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )

    await user.click(screen.getAllByRole("button", { name: "actionsMenu" })[0])
    await user.click(await screen.findByText("select"))

    expect(await screen.findByRole("toolbar")).toHaveTextContent('selectedCount:{"count":1}')
  })

  test("Escape clears the active multi-selection", async () => {
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB, dmC]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.keyboard("{Control>}")
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    await user.click(screen.getByRole("button", { name: /Bravo/ }))
    await user.keyboard("{/Control}")
    expect(await screen.findByRole("toolbar")).toBeInTheDocument()
    // Press Escape on the container that mounted the keydown listener.
    await user.keyboard("{Escape}")
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  test("pinned-on-top sort places pinned sessions before unpinned in the DM group", () => {
    callQueue.push(characters, [], undefined)
    render(
      <ChannelList
        sessions={[
          { ...dmA, pinned: false } as ChatSession,
          { ...dmB, pinned: true } as ChatSession,
          { ...dmC, pinned: false } as ChatSession,
        ]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    const buttons = screen
      .getAllByRole("button")
      .filter((b) => /Alpha|Bravo|Charlie/.test(b.textContent ?? ""))
    // Bravo is pinned → must be first; the other two stay newest-first by updatedAt.
    expect(buttons[0].textContent).toMatch(/Bravo/)
    expect(buttons[1].textContent).toMatch(/Alpha/)
    expect(buttons[2].textContent).toMatch(/Charlie/)
  })
})

test("archive view toggle switches between active and archived sessions", async () => {
  const activeS = baseSession("act", { title: "Active one", updatedAt: 100 })
  const archivedS = baseSession("arc", { title: "Archived one", archivedAt: 50, updatedAt: 90 })
  // characters, sessionStates, team — consumed twice (toggle re-renders reuse memo).
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[activeS, archivedS]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onArchive={jest.fn()}
      onUnarchive={jest.fn()}
    />
  )
  // Active view: only the non-archived session shows.
  expect(screen.getByText("Active one")).toBeInTheDocument()
  expect(screen.queryByText("Archived one")).toBeNull()
  // Toggle into the archived view.
  await user.click(screen.getByRole("button", { name: "archivedToggle" }))
  expect(await screen.findByText("Archived one")).toBeInTheDocument()
  expect(screen.queryByText("Active one")).toBeNull()
})

describe("revealing a freshly created conversation", () => {
  it("leaves the list alone when the new row is already on screen", async () => {
    callQueue.push(characters, [], undefined)
    pendingConversationReveal = "new"
    render(
      <ChannelList
        sessions={[baseSession("new", { title: "New chat" })]}
        activeSessionId="new"
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    // Nothing was hiding it, so no narrowing is undone — the common case must
    // not cost the user their view, their search or their filters.
    // A fresh row keeps the machine placeholder, printed in the reader's words.
    expect(await screen.findByText("placeholderTitle")).toBeInTheDocument()
    expect(resetConversationFilters).not.toHaveBeenCalled()
    expect(channelListView).toBe("active")
  })

  it("drops a quick filter that is hiding the new conversation", async () => {
    callQueue.push(characters, [], undefined)
    // The new chat carries no unread messages, so this filter hides it.
    conversationFilters = { unread: true, pinned: false, branched: false, kind: "all" }
    pendingConversationReveal = "new"
    render(
      <ChannelList
        sessions={[baseSession("new", { title: "New chat" })]}
        activeSessionId="new"
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await waitFor(() => expect(resetConversationFilters).toHaveBeenCalled())
  })

  it("comes out of the archived view so the new conversation is visible", async () => {
    callQueue.push(characters, [], undefined)
    channelListView = "archived"
    pendingConversationReveal = "new"
    render(
      <ChannelList
        sessions={[
          baseSession("new", { title: "New chat" }),
          baseSession("old", { title: "Archived one", archivedAt: 50 }),
        ]}
        activeSessionId="new"
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        onArchive={jest.fn()}
        onUnarchive={jest.fn()}
      />
    )
    // A fresh row keeps the machine placeholder, printed in the reader's words.
    expect(await screen.findByText("placeholderTitle")).toBeInTheDocument()
    expect(channelListView).toBe("active")
  })

  it("goes to the archive for an archived conversation reached from elsewhere (audit item 8)", async () => {
    callQueue.push(characters, [], undefined)
    conversationFilters = { unread: false, pinned: true, branched: false, kind: "all" }
    pendingConversationReveal = "old"
    render(
      <ChannelList
        sessions={[
          baseSession("live", { title: "Live one", pinned: true }),
          baseSession("old", { title: "Archived one", archivedAt: 50 }),
        ]}
        activeSessionId="old"
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        onArchive={jest.fn()}
        onUnarchive={jest.fn()}
      />
    )
    // The archived view, not the active one: switching to active would only
    // have led the ladder on to drop filters that never hid it there.
    await waitFor(() => expect(channelListView).toBe("archived"))
  })

  it("unfolds the folder a conversation opened from ⌘K sits in", async () => {
    callQueue.push(characters, [], undefined)
    collapsedFolderIds = ["f-work"]
    pendingConversationReveal = "filed"
    const work = { id: "f-work", name: "Work", order: 0, createdAt: 0, updatedAt: 0 }
    render(
      <ChannelList
        sessions={[baseSession("filed", { title: "Filed one", folderId: "f-work" })]}
        folders={[work]}
        activeSessionId="filed"
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await waitFor(() => expect(collapsedFolderIds).toEqual([]))
  })

  it("clears a search that is hiding the new conversation", async () => {
    callQueue.push(characters, [], undefined)
    pendingConversationReveal = "new"
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[baseSession("new", { title: "New chat" })]}
        activeSessionId="new"
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    // Type a query that matches nothing, then let the reveal request land.
    await user.type(screen.getByPlaceholderText("searchPlaceholder"), "zzz")
    await screen.findByText(/emptySearch/)
    pendingConversationReveal = "new"
    act(() => emitUiChange())
    // A fresh row keeps the machine placeholder, printed in the reader's words.
    expect(await screen.findByText("placeholderTitle")).toBeInTheDocument()
    // The field itself is cleared too, not just the debounced query.
    expect(screen.getByPlaceholderText("searchPlaceholder")).toHaveValue("")
  })
})

test("an empty archived view says what is missing and offers the way back", async () => {
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("act", { title: "Active one" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onArchive={jest.fn()}
      onUnarchive={jest.fn()}
    />
  )
  await user.click(screen.getByRole("button", { name: "archivedToggle" }))
  expect(await screen.findByText("emptyArchivedTitle")).toBeInTheDocument()
  expect(screen.getByText("emptyArchivedHint")).toBeInTheDocument()
  // Nothing to create in the archive — the body's own exit goes back instead.
  await user.click(screen.getByTestId("channel-list-empty-show-active"))
  expect(await screen.findByText("Active one")).toBeInTheDocument()
  expect(screen.queryByTestId("channel-list-empty-state")).toBeNull()
})

test("per-row Archive action fires onArchive", async () => {
  callQueue.push(characters, [], undefined)
  const onArchive = jest.fn()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("act", { title: "Active one" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onArchive={onArchive}
      onUnarchive={jest.fn()}
    />
  )
  await user.click(screen.getByRole("button", { name: "actionsMenu" }))
  await user.click(await screen.findByText("archive"))
  expect(onArchive).toHaveBeenCalledWith("act")
})

const workFolder = {
  id: "f1",
  name: "Work",
  projectId: "p",
  order: 0,
  createdAt: 0,
  updatedAt: 0,
} as never

test("renders a collapsible folder section for foldered sessions", async () => {
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("in-folder", { title: "Inside work", folderId: "f1" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      folders={[workFolder]}
      onAssignToFolder={jest.fn()}
    />
  )
  // The folder header renders and its member shows under it.
  expect(screen.getAllByText("Work").length).toBeGreaterThan(0)
  expect(screen.getByText("Inside work")).toBeInTheDocument()
  // Collapsing the folder hides its rows.
  const folderTrigger = screen.getByRole("button", { name: "Work" })
  // Radix owns data-slot on an asChild trigger; the shadcn Button variant
  // metadata remains available and proves the primitive is composed here.
  expect(folderTrigger).toHaveAttribute("data-variant", "ghost")
  await user.click(folderTrigger)
  expect(screen.queryByText("Inside work")).toBeNull()
})

test("limits a folder drop target to its header so child rows remain sortable targets", () => {
  callQueue.push(characters, [], undefined)
  render(
    <ChannelList
      sessions={[baseSession("in-folder", { title: "Inside work", folderId: "f1" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      folders={[workFolder]}
      onAssignToFolder={jest.fn()}
    />
  )

  const folderDropTarget = mockDroppableNodes.get("folder:f1")
  expect(folderDropTarget).toBeInstanceOf(HTMLElement)
  expect(folderDropTarget).not.toContainElement(screen.getByText("Inside work"))
})

test("New folder stays in the display menu and invokes onCreateFolder", async () => {
  callQueue.push(characters, [], undefined)
  const onCreateFolder = jest.fn()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("a", { title: "A" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      folders={[]}
      onCreateFolder={onCreateFolder}
    />
  )
  expect(screen.queryByRole("button", { name: "newFolder" })).toBeNull()
  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  await user.click(screen.getByRole("menuitem", { name: "newFolder" }))
  await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith("newFolderName"))
})

// A menu gives the focus back when it unmounts, after its exit animation. A name
// field that was up by then lost it, and the blur ended the rename.
test("New folder waits for the display menu to close", async () => {
  callQueue.push(characters, [], undefined)
  const menuUp: boolean[] = []
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("a", { title: "A" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      folders={[]}
      onCreateFolder={jest.fn(() => {
        menuUp.push(screen.queryByRole("menu") !== null)
      })}
    />
  )
  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  await user.click(screen.getByRole("menuitem", { name: "newFolder" }))
  await waitFor(() => expect(menuUp).toEqual([false]))
})

test("the display menu carries the sort axis beside grouping", async () => {
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("a", { title: "A" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  // Grouping and sorting are siblings; the menu that offers one offers both —
  // now as two closed rows that already say which answer is in force.
  expect(screen.getByTestId("channel-list-menu-group")).toHaveTextContent("groupBy.label")
  const sortRow = screen.getByTestId("channel-list-menu-sort")
  expect(sortRow).toHaveTextContent("sortBy.label")
  expect(sortRow).toHaveTextContent("sortBy.options.recent")
  await openMenuSection("sort")
  expect(screen.getByTestId("channel-list-sort-recent")).toHaveAttribute("aria-checked", "true")
  await pick(screen.getByTestId("channel-list-sort-title"))
  expect(saveSettings).toHaveBeenCalledWith({ conversationSidebar: { sortBy: "title" } })
})

test("the display menu asks its four questions as four rows, not twenty-two", async () => {
  conversationSidebar = { metadata: ["agent", "model"], groupBy: "date", sortBy: "recent" }
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("a", { title: "A" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  await user.click(screen.getByRole("button", { name: "displayOptions" }))

  // Four folded rows, and each carries its answer on its face — the fold must
  // not cost the readout the flat list gave for free.
  const rows = screen.getAllByTestId(/^channel-list-menu-/)
  expect(rows.map((row) => row.textContent)).toEqual([
    "displayOptions",
    "metadata.labelmetadata.agent, metadata.model",
    "groupBy.labelgroupBy.options.date",
    "sortBy.labelsortBy.options.recent",
  ])
  // The switches themselves are one level in: nothing but the four rows, the
  // search reach and the folder action is on the first screen.
  expect(screen.queryByRole("menuitemcheckbox", { name: "compactDensity" })).toBeNull()
  expect(screen.queryByRole("menuitemradio", { name: "sortBy.options.title" })).toBeNull()
  expect(screen.getByRole("menuitemcheckbox", { name: "searchMessageContent" })).toBeInTheDocument()

  await openMenuSection("display")
  expect(
    await screen.findByRole("menuitemcheckbox", { name: "compactDensity" })
  ).toBeInTheDocument()
})

test("the row-details row says so when it is showing nothing", async () => {
  conversationSidebar = { metadata: [] }
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("a", { title: "A" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  // An empty readout would read as "unknown"; the row names the empty state.
  expect(screen.getByTestId("channel-list-menu-metadata")).toHaveTextContent(
    "metadata.labelmetadata.none"
  )
})

test("flipping one display switch leaves the menu open for the next", async () => {
  conversationSidebar = { density: "comfortable", showPreview: false }
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("a", { title: "A" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  await openMenuSection("display")
  await pick(await screen.findByRole("menuitemcheckbox", { name: "compactDensity" }))

  // Radix closes the whole menu on select, which two levels down means
  // re-opening and re-walking for every switch after the first.
  expect(screen.getByRole("menuitemcheckbox", { name: "showPreview" })).toBeInTheDocument()
})

test("a folder created from the list opens its name for editing straight away", async () => {
  const folder = {
    id: "f-new",
    projectId: "p1",
    name: "newFolderName",
    order: 0,
    createdAt: 0,
    updatedAt: 0,
  }
  // First render: no folders yet. After the create resolves the live query
  // re-emits with the new folder, the way Dexie does.
  callQueue.push(characters, [], [])
  const onCreateFolder = jest.fn(async () => folder)
  const onRenameFolder = jest.fn()
  const user = userEvent.setup()
  const props = {
    sessions: [baseSession("a", { title: "A", folderId: "f-new" })],
    activeSessionId: null,
    onSelect: jest.fn(),
    onNewDirect: jest.fn(),
    onNewTeamConversation: jest.fn(),
    onDelete: jest.fn(),
    onRename: jest.fn(),
    onCreateFolder,
    onRenameFolder,
  }
  const { rerender } = render(<ChannelList {...props} folders={[]} />)
  await user.click(screen.getByRole("button", { name: "displayOptions" }))
  await user.click(screen.getByRole("menuitem", { name: "newFolder" }))
  await waitFor(() => expect(onCreateFolder).toHaveBeenCalledWith("newFolderName"))
  await act(async () => {})
  rerender(<ChannelList {...props} folders={[folder]} />)

  // The editor is already open, with the placeholder there to be replaced.
  const input = screen.getByLabelText("renameFolder")
  expect(input).toHaveValue("newFolderName")
  await user.clear(input)
  await user.type(input, "Research{Enter}")
  expect(onRenameFolder).toHaveBeenCalledWith("f-new", "Research")
  // Settled: the editor closes and does not reopen on the next render.
  expect(screen.queryByLabelText("renameFolder")).toBeNull()
})

test("folder header menu moves a folder through the manual order", async () => {
  const folders = [
    { id: "f1", projectId: "p", name: "First", order: 0, createdAt: 0, updatedAt: 0 },
    { id: "f2", projectId: "p", name: "Second", order: 1, createdAt: 0, updatedAt: 0 },
    { id: "f3", projectId: "p", name: "Third", order: 2, createdAt: 0, updatedAt: 0 },
  ]
  callQueue.push(characters, [], undefined)
  const onReorderFolders = jest.fn()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[
        baseSession("a", { title: "A", folderId: "f1" }),
        baseSession("b", { title: "B", folderId: "f2" }),
        baseSession("c", { title: "C", folderId: "f3" }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      folders={folders}
      onReorderFolders={onReorderFolders}
    />
  )
  const menus = screen.getAllByRole("button", { name: "folderActions" })
  await user.click(menus[1])
  await user.click(screen.getByTestId("folder-move-up-f2"))
  expect(onReorderFolders).toHaveBeenCalledWith(["f2", "f1", "f3"])

  // The ends are inert rather than silently doing nothing.
  await user.click(screen.getAllByRole("button", { name: "folderActions" })[0])
  expect(screen.getByTestId("folder-move-up-f1")).toHaveAttribute("aria-disabled", "true")
  expect(screen.getByTestId("folder-move-down-f1")).not.toHaveAttribute("aria-disabled", "true")
})

test("folder actions menu is reachable without a hover", () => {
  const folders = [
    { id: "f1", projectId: "p", name: "First", order: 0, createdAt: 0, updatedAt: 0 },
    { id: "f2", projectId: "p", name: "Second", order: 1, createdAt: 0, updatedAt: 0 },
  ]
  callQueue.push(characters, [], undefined)
  render(
    <ChannelList
      sessions={[
        baseSession("a", { title: "A", folderId: "f1" }),
        baseSession("b", { title: "B", folderId: "f2" }),
      ]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      folders={folders}
      onReorderFolders={jest.fn()}
    />
  )
  const trigger = screen.getAllByRole("button", { name: "folderActions" })[1]
  // Folder hover stays the mouse path; focus, the open menu and touch reveal
  // it through the shared policy. It only ever fades.
  for (const variant of HOVER_REVEAL_REQUIRED_VARIANTS.controlBase) {
    expect(trigger).toHaveClass(variant)
  }
  expect(trigger).toHaveClass("opacity-0", "group-hover/folder:opacity-100")
  expect(trigger).not.toHaveClass("invisible", "hidden", "pointer-events-none")
  trigger.focus()
  expect(trigger).toHaveFocus()
  // A bare click, with no pointerover or pointerdown first, opens the menu.
  fireEvent.click(trigger)
  expect(screen.getByTestId("folder-move-up-f2")).toBeInTheDocument()
})

test("folder move items stay hidden without a reorder handler", async () => {
  callQueue.push(characters, [], undefined)
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("a", { title: "A", folderId: "f1" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      onRenameFolder={jest.fn()}
      folders={[
        { id: "f1", projectId: "p", name: "First", order: 0, createdAt: 0, updatedAt: 0 },
        { id: "f2", projectId: "p", name: "Second", order: 1, createdAt: 0, updatedAt: 0 },
      ]}
    />
  )
  await user.click(screen.getAllByRole("button", { name: "folderActions" })[0])
  expect(screen.queryByTestId("folder-move-up-f1")).toBeNull()
})

test("folder header menu deletes the folder after confirmation", async () => {
  callQueue.push(characters, [], undefined)
  const onDeleteFolder = jest.fn()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("in-folder", { title: "Inside", folderId: "f1" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      folders={[workFolder]}
      onAssignToFolder={jest.fn()}
      onDeleteFolder={onDeleteFolder}
    />
  )
  await user.click(screen.getByRole("button", { name: "folderActions" }))
  await user.click(await screen.findByText("deleteFolder"))
  const dialog = await screen.findByRole("alertdialog")
  const confirm = Array.from(dialog.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === "deleteFolder"
  )
  if (!confirm) throw new Error("expected destructive confirm button")
  await user.click(confirm)
  expect(onDeleteFolder).toHaveBeenCalledWith("f1")
})

test("folder rename uses an input outside the collapsible button", async () => {
  callQueue.push(characters, [], undefined)
  const onRenameFolder = jest.fn()
  const user = userEvent.setup()
  render(
    <ChannelList
      sessions={[baseSession("in-folder", { title: "Inside", folderId: "f1" })]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
      folders={[workFolder]}
      onAssignToFolder={jest.fn()}
      onRenameFolder={onRenameFolder}
    />
  )

  await user.click(screen.getByRole("button", { name: "folderActions" }))
  await user.click(await screen.findByRole("menuitem", { name: "renameFolder" }))
  const input = screen.getByRole("textbox", { name: "renameFolder" })
  expect(input.closest("button")).toBeNull()
  await user.clear(input)
  await user.type(input, "Renamed{Enter}")
  expect(onRenameFolder).toHaveBeenCalledWith("f1", "Renamed")
})

describe("interaction upgrades", () => {
  const dmA = baseSession("s-a", { title: "Alpha", updatedAt: 30 })
  const dmB = baseSession("s-b", { title: "Bravo", updatedAt: 20 })

  test("renders a keyboard-accessible resize separator with width bounds", () => {
    callQueue.push(characters, [], undefined)
    render(
      <ChannelList
        sessions={[dmA]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    const handle = screen.getByRole("separator", { name: "resizeHandle" })
    expect(handle).toHaveAttribute("aria-valuenow", "256")
    expect(handle).toHaveAttribute("aria-valuemin", "220")
    expect(handle).toHaveAttribute("aria-valuemax", "420")
  })

  test("arrow-down focuses a row and Enter opens it", async () => {
    callQueue.push(characters, [], undefined)
    const onSelect = jest.fn()
    const user = userEvent.setup()
    const { container } = render(
      <ChannelList
        sessions={[dmA, dmB]}
        activeSessionId={null}
        onSelect={onSelect}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    const list = screen.getByTestId("channel-list-keyboard-root")
    list.focus()
    await user.keyboard("{ArrowDown}")
    expect(container.querySelector("li[data-focused]")).toBeInTheDocument()
    await user.keyboard("{Enter}")
    expect(onSelect).toHaveBeenCalledWith("s-a")
  })

  test("the slash key focuses the search box", async () => {
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    const list = screen.getByTestId("channel-list-keyboard-root")
    list.focus()
    await user.keyboard("/")
    expect(screen.getByLabelText("searchAria")).toHaveFocus()
  })

  test("the app-wide focus-search shortcut expands a collapsed rail, then focuses the field", () => {
    sidebarCollapsed = true
    callQueue.push(characters, [], undefined)
    const { rerender } = render(
      <ChannelList
        sessions={[dmA]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    const registration = getAppRegistration("app.search.focus")
    expect(registration).toBeDefined()
    act(() => registration!.handler(new KeyboardEvent("keydown", { key: "/" })))
    // Collapsed: the field is inert, so the shortcut asks the store to expand
    // and defers the focus to the frame that renders the rail back.
    expect(setSidebarCollapsed).toHaveBeenCalledWith(false)
    expect(screen.getByLabelText("searchAria")).not.toHaveFocus()
    sidebarCollapsed = false
    rerender(
      <ChannelList
        sessions={[dmA]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(screen.getByLabelText("searchAria")).toHaveFocus()
    // Expanded: no store write, straight to the field.
    setSidebarCollapsed.mockClear()
    act(() => registration!.handler(new KeyboardEvent("keydown", { key: "/" })))
    expect(setSidebarCollapsed).not.toHaveBeenCalled()
    expect(screen.getByLabelText("searchAria")).toHaveFocus()

    // Answered: folding the rail away and back is not another request.
    screen.getByLabelText("searchAria").blur()
    for (const collapsed of [true, false]) {
      sidebarCollapsed = collapsed
      rerender(
        <ChannelList
          sessions={[dmA]}
          activeSessionId={null}
          onSelect={jest.fn()}
          onNewDirect={jest.fn()}
          onNewTeamConversation={jest.fn()}
          onDelete={jest.fn()}
          onRename={jest.fn()}
        />
      )
    }
    expect(screen.getByLabelText("searchAria")).not.toHaveFocus()
  })

  test("⌘⌥] / ⌘⌥[ step the active conversation through the visible order", () => {
    callQueue.push(characters, [], undefined)
    const onSelect = jest.fn()
    const props = {
      sessions: [dmA, dmB],
      onSelect,
      onNewDirect: jest.fn(),
      onNewTeamConversation: jest.fn(),
      onDelete: jest.fn(),
      onRename: jest.fn(),
    }
    const { rerender } = render(<ChannelList {...props} activeSessionId={null} />)
    const next = getAppRegistration("shell.conversation.next")
    const previous = getAppRegistration("shell.conversation.previous")
    expect(next).toBeDefined()
    expect(previous).toBeDefined()
    // Both fire from inside the composer — that is the point of the chords.
    expect(next?.allowInEditable).toBe(true)
    expect(previous?.allowInEditable).toBe(true)
    const press = (r: typeof next) =>
      act(() => r!.handler(new KeyboardEvent("keydown", { key: "]", ctrlKey: true, altKey: true })))

    // Nothing active: "next" starts at the top, "previous" at the bottom.
    press(next)
    expect(onSelect).toHaveBeenLastCalledWith("s-a")
    press(previous)
    expect(onSelect).toHaveBeenLastCalledWith("s-b")

    rerender(<ChannelList {...props} activeSessionId="s-a" />)
    press(next)
    expect(onSelect).toHaveBeenLastCalledWith("s-b")
    onSelect.mockClear()
    // Clamped at the ends: no wrap, no redundant re-select.
    press(previous)
    expect(onSelect).toHaveBeenCalledTimes(0)

    rerender(<ChannelList {...props} activeSessionId="s-b" />)
    press(next)
    expect(onSelect).toHaveBeenCalledTimes(0)
    press(previous)
    expect(onSelect).toHaveBeenLastCalledWith("s-a")
  })

  test("content-scope search surfaces sessions matched only by message body", async () => {
    conversationSidebar = { searchScope: "titleAndContent" }
    historySearchState = {
      ...historySearchState,
      results: [{ sessionId: "s-b" }],
    }
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    // "zzz" matches no title; only the content-search set contains s-b (Bravo).
    await user.type(screen.getByLabelText("searchAria"), "zzz")
    await waitFor(() =>
      expect(useChatHistorySearch).toHaveBeenLastCalledWith(
        "zzz",
        expect.objectContaining({ collapseBySession: true })
      )
    )
    expect(await screen.findByText("Bravo")).toBeInTheDocument()
    expect(screen.queryByText("Alpha")).toBeNull()
  })

  test("a body-only hit shows where it matched and opens at that message (audit item 6)", async () => {
    conversationSidebar = { search: { content: true } }
    historySearchState = {
      ...historySearchState,
      results: [
        {
          sessionId: "s-b",
          messageId: "m-9",
          snippet: { text: "…the zzz deploy", positions: [5, 6, 7] },
        },
      ],
    }
    mockJumpToSessionMessage.mockClear()
    callQueue.push(characters, [], undefined)
    const onSelect = jest.fn()
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB]}
        activeSessionId={null}
        onSelect={onSelect}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.type(screen.getByLabelText("searchAria"), "zzz")
    const line = await screen.findByTestId("session-row-content-match")
    expect(line).toHaveTextContent("…the zzz deploy")
    await user.click(screen.getByRole("button", { name: /Bravo/ }))
    expect(onSelect).toHaveBeenCalledWith("s-b")
    expect(mockJumpToSessionMessage).toHaveBeenCalledWith("s-b", "m-9", { align: "center" })
  })

  test("does not claim 'no results' while the message index is still answering", async () => {
    // The content query lands a beat after the title hits. Saying "nothing
    // matched X" here and then filling the list a moment later reads as a miss
    // and then contradicts itself.
    conversationSidebar = { search: { content: true } }
    historySearchState = { ...historySearchState, loading: true }
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.type(screen.getByLabelText("searchAria"), "zzz")
    expect(await screen.findByTestId("channel-list-search-pending")).toBeInTheDocument()
    expect(screen.queryByText(/^emptySearch/)).toBeNull()
  })

  test("still says 'no results' once the message index has settled", async () => {
    conversationSidebar = { search: { content: true } }
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.type(screen.getByLabelText("searchAria"), "zzz")
    expect(await screen.findByText(/^emptySearch/)).toBeInTheDocument()
    expect(screen.queryByTestId("channel-list-search-pending")).toBeNull()
  })

  test("says so when a query is too short for the message index", async () => {
    // Titles match from one character, messages need two. Degrading silently
    // reads as a broken index.
    conversationSidebar = { search: { content: true } }
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, dmB]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.type(screen.getByLabelText("searchAria"), "A")
    expect(await screen.findByText(/^searchContentMinQuery/)).toBeInTheDocument()
  })

  test("a search reaches archived conversations without switching the view", async () => {
    conversationSidebar = { search: { includeArchived: true } }
    const archived = baseSession("s-arch", { title: "Alpha archived", archivedAt: 5 })
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, archived]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    // Row titles are split into highlighted runs while searching, so assert on
    // the row's own text rather than a single text node.
    const rowTitles = () => screen.queryAllByRole("listitem").map((li) => li.textContent ?? "")
    // Not listed while browsing…
    expect(rowTitles().some((text) => text.includes("Alpha archived"))).toBe(false)
    // …but findable.
    await user.type(screen.getByLabelText("searchAria"), "Alpha")
    await waitFor(() =>
      expect(rowTitles().some((text) => text.includes("Alpha archived"))).toBe(true)
    )
    expect(rowTitles().some((text) => text.includes("Alpha"))).toBe(true)
  })

  test("stays inside the view when the archive reach is off", async () => {
    conversationSidebar = {}
    const archived = baseSession("s-arch", { title: "Alpha archived", archivedAt: 5 })
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[dmA, archived]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    const rowTitles = () => screen.queryAllByRole("listitem").map((li) => li.textContent ?? "")
    await user.type(screen.getByLabelText("searchAria"), "Alpha")
    await waitFor(() => expect(rowTitles().some((text) => text.includes("Alpha"))).toBe(true))
    expect(rowTitles().some((text) => text.includes("Alpha archived"))).toBe(false)
  })
})

describe("order freeze", () => {
  // Row text is `<title>dt(<ts>)<model>`; the title is what this is about.
  const listOrder = () =>
    screen
      .queryAllByRole("listitem")
      .map((li) => (li.textContent ?? "").replace(/dt\(\d+\).*$/, ""))

  const renderWith = (sessions: ChatSession[]) => {
    callQueue.push(characters, [], undefined)
    return render(
      <ChannelList
        sessions={sessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
  }

  test("re-sorts freely while nobody is in the list", () => {
    conversationSidebar = { groupBy: "none" }
    const { rerender } = renderWith([
      baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
      baseSession("s-b", { title: "Bravo", updatedAt: 20 }),
    ])
    expect(listOrder()).toEqual(["Alpha", "Bravo"])
    rerender(
      <ChannelList
        sessions={[
          baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
          baseSession("s-b", { title: "Bravo", updatedAt: 99 }),
        ]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(listOrder()).toEqual(["Bravo", "Alpha"])
  })

  test("holds the order under the pointer, silently", () => {
    // The row you were reaching for must not slide out from under the cursor —
    // and the hold announces nothing, because leaving ends it.
    conversationSidebar = { groupBy: "none" }
    const { container, rerender } = renderWith([
      baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
      baseSession("s-b", { title: "Bravo", updatedAt: 20 }),
    ])
    const scroller = container.querySelector("[data-slot=scroll-area]")!
    fireEvent.mouseEnter(scroller)
    rerender(
      <ChannelList
        sessions={[
          baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
          baseSession("s-b", { title: "Bravo", updatedAt: 99 }),
        ]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(listOrder()).toEqual(["Alpha", "Bravo"])
    expect(container.textContent).not.toContain("orderPending")
  })

  test("shows a folder made, filled and deleted under the pointer", () => {
    conversationSidebar = { groupBy: "none" }
    const made = { id: "f1", projectId: "p", name: "Plans", order: 0, createdAt: 0, updatedAt: 0 }
    const alpha = baseSession("s-a", { title: "Alpha" })
    const list = (sessions: ChatSession[], folders: (typeof made)[]) => (
      <ChannelList
        sessions={sessions}
        folders={folders}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    callQueue.push(characters, [], undefined)
    const { container, rerender } = render(list([alpha], []))
    fireEvent.mouseEnter(container.querySelector("[data-slot=scroll-area]")!)
    // The folder and the row filed in it arrive as two live reads.
    rerender(list([alpha], [made]))
    expect(screen.getByTestId("folder-header-f1")).toBeInTheDocument()
    rerender(list([{ ...alpha, folderId: "f1" }], [made]))
    expect(screen.getByTestId("folder-header-f1")).toHaveTextContent("Plans1")
    rerender(list([alpha], []))
    expect(screen.queryByTestId("folder-header-f1")).toBeNull()
    expect(screen.getByText("Alpha")).toBeInTheDocument()
  })

  test("selects the rows as drawn while the order is held (audit item 02)", async () => {
    conversationSidebar = { groupBy: "none" }
    const { container, rerender } = renderWith([
      baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
      baseSession("s-b", { title: "Bravo", updatedAt: 20 }),
      baseSession("s-c", { title: "Charlie", updatedAt: 10 }),
    ])
    fireEvent.mouseEnter(container.querySelector("[data-slot=scroll-area]")!)
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }))
    // A reply lands in Charlie: the live order is now Charlie, Alpha, Bravo.
    rerender(
      <ChannelList
        sessions={[
          baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
          baseSession("s-b", { title: "Bravo", updatedAt: 20 }),
          baseSession("s-c", { title: "Charlie", updatedAt: 99 }),
        ]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(listOrder()).toEqual(["Alpha", "Bravo", "Charlie"])
    // Bravo and Charlie are neighbours on screen; two rows are selected.
    fireEvent.click(screen.getByRole("button", { name: /Bravo/ }))
    fireEvent.click(screen.getByRole("button", { name: /Charlie/ }), { shiftKey: true })
    expect((await screen.findByRole("toolbar")).textContent).toContain(`{"count":2}`)
  })

  test("does not freeze a scrolled list nobody is pointing at", () => {
    // Scrolled-but-not-hovered means reading, not aiming. Freezing on it is
    // what made an escape hatch necessary in the first place, and the escape
    // hatch is what read as strange.
    conversationSidebar = { groupBy: "none" }
    const { container, rerender } = renderWith([
      baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
      baseSession("s-b", { title: "Bravo", updatedAt: 20 }),
    ])
    const viewport = container.querySelector("[data-slot=scroll-area-viewport]")!
    fireEvent.scroll(viewport, { target: { scrollTop: 400 } })
    rerender(
      <ChannelList
        sessions={[
          baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
          baseSession("s-b", { title: "Bravo", updatedAt: 99 }),
        ]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(listOrder()).toEqual(["Bravo", "Alpha"])
  })

  test("follows a sort chosen with the pointer still in the list", () => {
    // The sort menu sits inside the hovered list, so a new sort always lands
    // under a hold — and it is the reader's own re-arrangement, not a row
    // sliding out from under them.
    conversationSidebar = { groupBy: "none", sortBy: "title" }
    const sessions = [
      baseSession("s-a", { title: "Alpha", updatedAt: 20 }),
      baseSession("s-b", { title: "Bravo", updatedAt: 30 }),
    ]
    const { container, rerender } = renderWith(sessions)
    expect(listOrder()).toEqual(["Alpha", "Bravo"])
    fireEvent.mouseEnter(container.querySelector("[data-slot=scroll-area]")!)
    conversationSidebar = { groupBy: "none", sortBy: "recent" }
    rerender(
      <ChannelList
        sessions={sessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(listOrder()).toEqual(["Bravo", "Alpha"])
  })

  test("releases once the pointer leaves", () => {
    conversationSidebar = { groupBy: "none" }
    const { container, rerender } = renderWith([
      baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
      baseSession("s-b", { title: "Bravo", updatedAt: 20 }),
    ])
    const scroller = container.querySelector("[data-slot=scroll-area]")!
    fireEvent.mouseEnter(scroller)
    const next = [
      baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
      baseSession("s-b", { title: "Bravo", updatedAt: 99 }),
    ]
    const props = {
      activeSessionId: null,
      onSelect: jest.fn(),
      onNewDirect: jest.fn(),
      onNewTeamConversation: jest.fn(),
      onDelete: jest.fn(),
      onRename: jest.fn(),
    }
    rerender(<ChannelList sessions={next} {...props} />)
    expect(listOrder()).toEqual(["Alpha", "Bravo"])
    fireEvent.mouseLeave(scroller)
    rerender(<ChannelList sessions={next} {...props} />)
    expect(listOrder()).toEqual(["Bravo", "Alpha"])
  })

  test("does not freeze search results — those are ranked by relevance", async () => {
    conversationSidebar = { groupBy: "none" }
    const user = userEvent.setup()
    const { container, rerender } = renderWith([
      baseSession("s-a", { title: "Alpha one", updatedAt: 30 }),
      baseSession("s-b", { title: "Alpha two", updatedAt: 20 }),
      baseSession("s-c", { title: "Bravo", updatedAt: 10 }),
    ])
    const scroller = container.querySelector("[data-slot=scroll-area]")!
    fireEvent.mouseEnter(scroller)
    await user.type(screen.getByLabelText("searchAria"), "Alpha")
    // Wait for the debounced query to actually reach the model — "Bravo"
    // dropping out is the proof, not the absence of a pill that would be
    // absent anyway until something moves.
    await waitFor(() => expect(listOrder()).toEqual(["Alpha one", "Alpha two"]))
    rerender(
      <ChannelList
        sessions={[
          baseSession("s-a", { title: "Alpha one", updatedAt: 30 }),
          baseSession("s-b", { title: "Alpha two", updatedAt: 99 }),
          baseSession("s-c", { title: "Bravo", updatedAt: 10 }),
        ]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    // Equal-length prefix matches score identically, so recency decides the tie
    // — and it is allowed to reorder them, pointer or not.
    expect(listOrder()).toEqual(["Alpha two", "Alpha one"])
  })
})

describe("a long list is windowed as a whole (sidebar audit 08, 18, 19, 20)", () => {
  const VIEWPORT = 600
  const ROW = 30
  const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!
  const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!
  const scrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView")
  const scrolledTo = jest.fn()

  beforeEach(() => {
    // jsdom lays nothing out: the viewport and the rows get their sizes here.
    Object.defineProperty(Element.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset?.slot === "scroll-area-viewport" ? VIEWPORT : 0
      },
    })
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.index === undefined ? 0 : ROW
      },
    })
    scrolledTo.mockReset()
    Object.defineProperty(Element.prototype, "scrollIntoView", {
      configurable: true,
      writable: true,
      value(this: Element) {
        scrolledTo(
          this.querySelector<HTMLElement>("[data-session-row-select]")?.dataset.sessionRowSelect
        )
      },
    })
  })
  afterEach(() => {
    Object.defineProperty(Element.prototype, "clientHeight", clientHeight)
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight)
    if (scrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", scrollIntoView)
    else Reflect.deleteProperty(Element.prototype, "scrollIntoView")
  })

  const many = (count: number, prefix: string, over: Partial<ChatSession> = {}) =>
    Array.from({ length: count }, (_, i) =>
      baseSession(`${prefix}-${i}`, { title: `${prefix} ${i}`, updatedAt: count - i, ...over })
    )

  const renderWith = (
    sessions: ChatSession[],
    props: Partial<React.ComponentProps<typeof ChannelList>> = {}
  ) => {
    callQueue.push(characters, [], undefined)
    return render(
      <ChannelList
        sessions={sessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        {...props}
      />
    )
  }
  const rowButtons = () =>
    Array.from(document.querySelectorAll<HTMLElement>("[data-session-row-select]"))
  const mountedIds = () => rowButtons().map((button) => button.dataset.sessionRowSelect!)
  const rowButton = (id: string) =>
    rowButtons().find((button) => button.dataset.sessionRowSelect === id)
  const scrollList = (top: number) => {
    const viewport = document
      .querySelector("[data-session-row-select]")!
      .closest<HTMLElement>("[data-slot=scroll-area-viewport]")!
    act(() => {
      viewport.scrollTop = top
      fireEvent.scroll(viewport)
    })
  }

  test("renders an ordinary flat list without windowing", () => {
    // The machinery must not cost anything on a list nobody needs it for.
    conversationSidebar = { groupBy: "none", sortBy: "title" }
    renderWith(many(20, "Chat"))
    expect(screen.queryByTestId("channel-list-virtual-rows")).toBeNull()
    expect(rowButtons()).toHaveLength(20)
  })

  test("windows a long flat list, reserving the height of every row", () => {
    conversationSidebar = { groupBy: "none", sortBy: "title", metadata: [] }
    renderWith(many(400, "Chat"))
    expect(rowButtons().length).toBeGreaterThan(VIEWPORT / (ROW + 2))
    expect(rowButtons().length).toBeLessThan(40)
    // The comfortable row's real height (30px) plus the 2px gap the flow lists
    // draw, not a flat 44px guess.
    expect(screen.getByTestId("channel-list-virtual-rows")).toHaveStyle({
      height: `${400 * ROW + 399 * 2}px`,
    })
  })

  test("mounts as few rows when the same history is filed into folders", () => {
    // Five sections of 200 each stayed under a per-section limit, and all
    // thousand rows mounted.
    const folders = ["a", "b", "c", "d"].map((id, order) => ({
      id,
      name: `Folder ${id}`,
      order,
      createdAt: 0,
      updatedAt: 0,
    })) as unknown as SessionFolder[]
    conversationSidebar = { groupBy: "none", sortBy: "recent", metadata: [] }
    renderWith(
      [
        ...folders.flatMap((folder) => many(200, folder.id, { folderId: folder.id })),
        ...many(200, "rest"),
      ],
      { folders }
    )
    expect(screen.getAllByTestId("channel-list-virtual-rows")).toHaveLength(5)
    expect(rowButtons().length).toBeLessThan(40)
    expect(mountedIds()[0]).toBe("a-0")
    // Each folder still draws its own header, and still says how many it holds.
    for (const folder of folders) expect(screen.getByText(folder.name)).toBeInTheDocument()
    scrollList(4 * (200 * (ROW + 2)) + 1000)
    expect(mountedIds()).toContain("rest-30")
    expect(rowButtons().length).toBeLessThan(42)
  })

  test("estimates windowed rows from the density and the lines they show", () => {
    // Nothing measures here, so the estimates are what the heights show.
    Object.defineProperty(Element.prototype, "clientHeight", { configurable: true, value: 0 })
    conversationSidebar = { groupBy: "none", sortBy: "title", density: "compact", metadata: [] }
    const { unmount } = renderWith(many(300, "Chat"))
    expect(screen.getByTestId("channel-list-virtual-rows")).toHaveStyle({
      height: `${300 * 24 + 299 * 2}px`,
    })
    unmount()
    conversationSidebar = {
      groupBy: "none",
      sortBy: "title",
      showPreview: true,
      metadata: ["model"],
    }
    renderWith(many(300, "Chat"))
    expect(screen.getByTestId("channel-list-virtual-rows")).toHaveStyle({
      height: `${300 * (30 + 16 + 16) + 299 * 2}px`,
    })
  })

  test("keeps sticky headers and dragging in a windowed list", () => {
    conversationSidebar = { groupBy: "date", sortBy: "recent" }
    mockSortableItems.length = 0
    renderWith([
      baseSession("pin-1", { title: "Pinned one", pinned: true }),
      baseSession("pin-2", { title: "Pinned two", pinned: true }),
      ...many(400, "Chat"),
    ])
    // Every row is ancient, so they share one "Older" bucket, whose header is
    // not part of the window and still sticks.
    const older = screen.getByText("bucketOlder").closest("section")!
    expect(within(older).getByText("bucketOlder").parentElement!.className).toContain("sticky")
    // The order a drag works on is the whole section's, mounted or not.
    const context = mockSortableItems.find((items) => items.includes("Chat-0"))
    expect(context).toHaveLength(400)
    expect(mockSortableItems).toContainEqual(["pin-1", "pin-2"])
    const row = rowButton("Chat-0")!.closest("li")!
    expect(within(row).getByLabelText("dragHandle")).toBeInTheDocument()
    expect(row).toHaveStyle({ position: "absolute", top: "0px" })
  })

  test("keyboard focus crosses the window and brings the row with it", async () => {
    const user = userEvent.setup()
    conversationSidebar = { groupBy: "none", sortBy: "recent", metadata: [] }
    renderWith(many(400, "Chat"))
    await act(async () => rowButton("Chat-0")!.focus())
    await user.keyboard("{End}")
    expect(rowButton("Chat-399")).toHaveFocus()
    expect(scrolledTo).toHaveBeenLastCalledWith("Chat-399")
    await user.keyboard("{ArrowUp}")
    expect(rowButton("Chat-398")).toHaveFocus()
    await user.keyboard("{Home}")
    expect(rowButton("Chat-0")).toHaveFocus()
  })

  test("the list keeps its one tab stop wherever it is scrolled (18)", () => {
    conversationSidebar = { groupBy: "none", sortBy: "recent", metadata: [] }
    renderWith(many(1000, "Chat"))
    scrollList(500 * (ROW + 2))
    expect(mountedIds()).toContain("Chat-505")
    expect(mountedIds()).not.toContain("Chat-30")
    const stops = rowButtons().filter((button) => button.tabIndex === 0)
    expect(stops.map((button) => button.dataset.sessionRowSelect)).toEqual(["Chat-0"])
  })

  test("↓ in the search field reaches a first hit that is scrolled away (19)", async () => {
    const user = userEvent.setup()
    conversationSidebar = { groupBy: "none", sortBy: "recent", metadata: [] }
    // The open conversation holds the tab stop, so nothing keeps the first hit.
    renderWith(many(400, "Chat"), { activeSessionId: "Chat-200" })
    const field = screen.getByLabelText("searchAria")
    await user.type(field, "Chat")
    await waitFor(() => expect(screen.getByText("sectionResults")).toBeInTheDocument())
    scrollList(200 * (ROW + 2))
    const first = "Chat-0"
    expect(mountedIds()).not.toContain(first)
    act(() => field.focus())
    await user.keyboard("{ArrowDown}")
    expect(rowButton(first)).toHaveFocus()
    await user.keyboard("{ArrowDown}")
    expect(rowButton("Chat-1")).toHaveFocus()
  })

  test("stepping the open conversation leaves the focus in the composer (19)", async () => {
    conversationSidebar = { groupBy: "none", sortBy: "recent", metadata: [] }
    const composer = document.body.appendChild(document.createElement("textarea"))
    try {
      renderWith(many(400, "Chat"), { activeSessionId: "Chat-300" })
      composer.focus()
      act(() =>
        getAppRegistration("shell.conversation.next")!.handler(
          new KeyboardEvent("keydown", { key: "]", ctrlKey: true, altKey: true })
        )
      )
      expect(rowButton("Chat-301")).toHaveAttribute("data-session-row-select", "Chat-301")
      expect(composer).toHaveFocus()
    } finally {
      composer.remove()
    }
  })

  test("a conversation opened from elsewhere is scrolled to, wherever it is (20)", async () => {
    conversationSidebar = { groupBy: "none", sortBy: "title" }
    const list = [
      ...many(300, "Chat"),
      baseSession("zebra", { title: "ZebraUnique", updatedAt: 1 }),
    ]
    pendingConversationReveal = "zebra"
    renderWith(list, { activeSessionId: "zebra" })
    await waitFor(() => expect(scrolledTo).toHaveBeenCalledWith("zebra"))
    expect(document.body).toHaveFocus()
    expect(pendingConversationReveal).toBeNull()
  })
})

test("Canvas guild renders nothing (canvas has its own rail)", () => {
  selectedGuild = { kind: "canvas" }
  // No queries are consumed because the body returns null early.
  callQueue.push(characters, [], undefined)
  const { container } = render(
    <ChannelList
      sessions={[]}
      activeSessionId={null}
      onSelect={jest.fn()}
      onNewDirect={jest.fn()}
      onNewTeamConversation={jest.fn()}
      onDelete={jest.fn()}
      onRename={jest.fn()}
    />
  )
  // The aside renders but its body short-circuits to null.
  expect(container.querySelector("aside")?.textContent).toBe("")
})

describe("filters and sorting", () => {
  const renderList = (sessions: ChatSession[]) => {
    callQueue.push(characters, [], undefined)
    return render(
      <ChannelList
        sessions={sessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
  }

  it("hides the chip row while the list is in its default state", () => {
    renderList([dmSession])
    expect(screen.queryByTestId("channel-list-filter-chips")).toBeNull()
  })

  it("badges the trigger and shows a removable chip once a filter is active", async () => {
    conversationFilters = { unread: false, pinned: true, branched: false, kind: "all" }
    const user = userEvent.setup()
    renderList([dmSession, { ...dmSession, id: "s-pin", pinned: true } as ChatSession])

    const trigger = screen.getByTestId("channel-list-filter-trigger")
    expect(trigger).toHaveAttribute("data-active-filters", "1")
    expect(screen.getByTestId("channel-list-filter-chips")).toBeInTheDocument()
    // 1 of the 2 conversations survives the filter — the count has to say so,
    // or a narrowed list reads as lost data.
    expect(screen.getByTestId("channel-list-filter-chips-count")).toHaveTextContent(
      'count:{"shown":1,"total":2}'
    )

    await user.click(screen.getByLabelText('remove:{"name":"filters.options.pinned"}'))
    expect(setConversationFilters).toHaveBeenCalledWith(EMPTY_CONVERSATION_FILTERS)
  })

  it("applies the unread filter even when unread badges are switched off", async () => {
    // Hiding a badge is a display choice, not a claim that nothing is unread.
    mockLiveQuerySource.mockClear()
    conversationSidebar = { showUnreadBadges: false }
    conversationFilters = { unread: true, pinned: false, branched: false, kind: "all" }
    callQueue.push(characters, [{ sessionId: "s-unread", unreadCount: 3 }], undefined)
    render(
      <ChannelList
        sessions={[
          { ...dmSession, id: "s-unread", title: "Has unread" } as ChatSession,
          { ...dmSession, id: "s-read", title: "All read" } as ChatSession,
        ]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(await screen.findByText("Has unread")).toBeInTheDocument()
    expect(mockLiveQuerySource).toHaveBeenCalledWith(listUnreadSessionStates)
    expect(screen.queryByText("All read")).toBeNull()
  })

  it("offers a reset when filters hide everything, and says so distinctly", async () => {
    conversationFilters = { unread: false, pinned: true, branched: false, kind: "all" }
    const user = userEvent.setup()
    renderList([dmSession])
    // Not the search empty state — the exit here is dropping the filter.
    expect(screen.getByText('emptyFiltered:{"count":1}')).toBeInTheDocument()
    await user.click(screen.getByTestId("channel-list-empty-clear-filters"))
    expect(resetConversationFilters).toHaveBeenCalled()
  })

  it("persists a sort choice to the sidebar settings", async () => {
    const user = userEvent.setup()
    renderList([dmSession])
    await user.click(screen.getByTestId("channel-list-filter-trigger"))
    // Facets live in hover submenus that open beside the sidebar; items are
    // activated with fireEvent (see conversation-filter-controls.test.tsx).
    await user.hover(await screen.findByTestId("channel-list-filter-trigger-section-sort"))
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "sort.options.title" }))
    // The sidebar routes settings writes through its async save queue.
    await waitFor(() =>
      expect(saveSettings).toHaveBeenCalledWith({ conversationSidebar: { sortBy: "title" } })
    )
  })

  it("reorders rows under a title sort", async () => {
    conversationSidebar = { sortBy: "title", groupBy: "none" }
    renderList([
      { ...dmSession, id: "s-z", title: "Zulu", updatedAt: 3 } as ChatSession,
      { ...dmSession, id: "s-a", title: "Alpha", updatedAt: 1 } as ChatSession,
    ])
    const titles = await screen.findAllByText(/Zulu|Alpha/)
    expect(titles.map((n) => n.textContent)).toEqual(["Alpha", "Zulu"])
  })

  it("pins a sort chip so a non-default order is never a mystery", () => {
    conversationSidebar = { sortBy: "title" }
    renderList([dmSession])
    expect(screen.getByTestId("channel-list-filter-chips")).toHaveTextContent("sort.options.title")
  })

  it("drops the drag handles under a sort that cannot keep a manual order", async () => {
    conversationSidebar = { sortBy: "title" }
    renderList([dmSession])
    // The grip would otherwise promise an order the list discards on the next
    // render — see `sortSupportsManualOrder`.
    expect(await screen.findByText("Hi Alice")).toBeInTheDocument()
    expect(screen.queryByLabelText("dragHandle")).toBeNull()
  })

  it("keeps the drag handles under the default recency sort", async () => {
    renderList([dmSession])
    expect(await screen.findByText("Hi Alice")).toBeInTheDocument()
    expect(screen.getAllByLabelText("dragHandle").length).toBeGreaterThan(0)
  })
})

describe("channel-list branch coverage top-ups", () => {
  const renderList = (
    sessions: ChatSession[],
    extra: Partial<React.ComponentProps<typeof ChannelList>> = {}
  ) => {
    callQueue.push(characters, [], undefined)
    return render(
      <ChannelList
        sessions={sessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        {...extra}
      />
    )
  }

  it("does not offer the kind facet, which the guild rows already decide", async () => {
    const user = userEvent.setup()
    renderList([dmSession, teamSession])
    await user.click(screen.getByTestId("channel-list-filter-trigger"))
    // Two levels now: the facets are folded into families
    // (`lib/chat/conversation-filter-families.ts`), and a sub-trigger opens on
    // click as well as on hover, which is the only gesture jsdom can drive
    // through a nested submenu.
    fireEvent.click(await screen.findByTestId("channel-list-filter-trigger-family-refine"))
    fireEvent.click(await screen.findByTestId("channel-list-filter-trigger-section-status"))
    // The boolean quick filters are still the surface's own; direct-vs-team is
    // the guild rows' decision and has no second control here.
    expect(
      await screen.findByRole("menuitemcheckbox", { name: "filters.options.unread" })
    ).toBeInTheDocument()
    expect(screen.queryByText("kind.label")).toBeNull()
    for (const option of ["all", "dm", "team"]) {
      expect(screen.queryByRole("menuitemradio", { name: `kind.options.${option}` })).toBeNull()
    }
  })

  it("reads past a stored kind filter instead of emptying itself, and leaves it stored", async () => {
    // Set on the mobile list, which has no guild rows and where the facet still
    // discriminates. Inside Chats it used to match nothing and blank the rail
    // with no control on screen to undo it; the guild rows own that axis here,
    // so the rail ignores the value — and does not write it away, because the
    // surface that can act on it shares this store.
    conversationFilters = { unread: false, pinned: false, branched: false, kind: "team" }
    selectedGuild = { kind: "dm" }
    const { unmount } = renderList([dmSession, teamSession])
    expect(await screen.findByText("Hi Alice")).toBeInTheDocument()
    expect(screen.queryByText("Squad meeting")).toBeNull()
    // Nothing claims to be narrowing the list either — no chip to remove, and
    // no count on the trigger.
    expect(screen.queryByTestId("channel-list-filter-chips")).toBeNull()
    expect(setConversationFilters).not.toHaveBeenCalled()
    unmount()

    selectedGuild = { kind: "team", teamId: "t-1" }
    renderList([dmSession, teamSession])
    expect(await screen.findByText("Squad meeting")).toBeInTheDocument()
    expect(screen.queryByText("Hi Alice")).toBeNull()
  })

  it("keeps a stored kind out of the blob it writes back", async () => {
    // The rail neither shows nor applies `kind`, so it must not fold its own
    // blindness into the next unrelated write: the value belongs to the mobile
    // list, and one click on "unread" here would otherwise erase it.
    conversationFilters = { unread: false, pinned: false, branched: false, kind: "team" }
    const user = userEvent.setup()
    renderList([dmSession, teamSession])
    await user.click(screen.getByTestId("channel-list-filter-trigger"))
    // Two levels now: the facets are folded into families
    // (`lib/chat/conversation-filter-families.ts`), and a sub-trigger opens on
    // click as well as on hover, which is the only gesture jsdom can drive
    // through a nested submenu.
    fireEvent.click(await screen.findByTestId("channel-list-filter-trigger-family-refine"))
    fireEvent.click(await screen.findByTestId("channel-list-filter-trigger-section-status"))
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "filters.options.unread" }))
    expect(setConversationFilters).toHaveBeenCalledWith({
      ...EMPTY_CONVERSATION_FILTERS,
      unread: true,
      kind: "team",
    })
  })

  it("Escape drops the keyboard focus ring once nothing is selected", async () => {
    const user = userEvent.setup()
    const { container } = renderList([dmSession])
    const list = screen.getByTestId("channel-list-keyboard-root")
    list.focus()
    await user.keyboard("{ArrowDown}")
    await waitFor(() => expect(container.querySelector("li[data-focused]")).not.toBeNull())
    await user.keyboard("{Escape}")
    expect(container.querySelector("li[data-focused]")).toBeNull()
  })

  it("warns that content-search results were clipped", async () => {
    conversationSidebar = { searchScope: "titleAndContent" }
    historySearchState = { ...historySearchState, moreOlderHistory: true }
    const user = userEvent.setup()
    renderList([dmSession])
    await user.type(screen.getByLabelText("searchAria"), "alice")
    // Silently truncated results read as "that conversation is gone".
    expect(await screen.findByText("searchTruncated")).toBeInTheDocument()
  })

  it("says a failed content search failed, rather than asking to refine it", async () => {
    conversationSidebar = { searchScope: "titleAndContent" }
    historySearchState = { ...historySearchState, error: new Error("index gone") }
    const user = userEvent.setup()
    renderList([dmSession])
    await user.type(screen.getByLabelText("searchAria"), "alice")
    expect(await screen.findByTestId("channel-list-search-content-failed")).toHaveTextContent(
      "searchContentFailed"
    )
    expect(screen.queryByText("searchTruncated")).toBeNull()
  })

  it("starts a team conversation from the header CTA inside a team guild", async () => {
    selectedGuild = { kind: "team", teamId: "t-1" }
    const onNewTeamConversation = jest.fn()
    const user = userEvent.setup()
    callQueue.push(characters, [], [team])
    render(
      <ChannelList
        sessions={[teamSession]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={onNewTeamConversation}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.click(await screen.findByRole("button", { name: "newConversation" }))
    expect(onNewTeamConversation).toHaveBeenCalledWith("t-1")
  })

  it("invites the user to fill an empty folder instead of showing a bare header", async () => {
    renderList([dmSession], {
      folders: [{ id: "f-1", name: "Reading", order: 0, createdAt: 0, updatedAt: 0 }],
    })
    expect(await screen.findByText("emptyFolder")).toBeInTheDocument()
  })

  it("does not commit a folder rename on the Enter that confirms an IME candidate", async () => {
    const onRenameFolder = jest.fn()
    const user = userEvent.setup()
    renderList([dmSession], {
      folders: [{ id: "f-1", name: "Reading", order: 0, createdAt: 0, updatedAt: 0 }],
      onRenameFolder,
    })
    await user.click(await screen.findByRole("button", { name: "folderActions" }))
    await user.click(await screen.findByText("renameFolder"))
    const input = await screen.findByLabelText("renameFolder")
    fireEvent.change(input, { target: { value: "阅读" } })
    fireEvent.keyDown(input, { key: "Enter", isComposing: true })
    expect(onRenameFolder).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: "Enter" })
    expect(onRenameFolder).toHaveBeenCalledWith("f-1", "阅读")
  })

  it("abandons a folder rename on Escape without persisting the draft", async () => {
    const onRenameFolder = jest.fn()
    const user = userEvent.setup()
    renderList([dmSession], {
      folders: [{ id: "f-1", name: "Reading", order: 0, createdAt: 0, updatedAt: 0 }],
      onRenameFolder,
    })
    await user.click(await screen.findByRole("button", { name: "folderActions" }))
    await user.click(await screen.findByText("renameFolder"))
    const input = await screen.findByLabelText("renameFolder")
    await user.clear(input)
    await user.type(input, "Archive{Escape}")
    expect(onRenameFolder).not.toHaveBeenCalled()
  })
})

describe("unread badges and identity rendering", () => {
  it("shows the per-row unread count when badges are enabled", async () => {
    callQueue.push(characters, [{ sessionId: "s-1", unreadCount: 4 }], undefined)
    render(
      <ChannelList
        sessions={[dmSession]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(await screen.findByText("4")).toBeInTheDocument()
  })

  it("renders a team's own identity and name on its rows", async () => {
    selectedGuild = { kind: "team", teamId: "t-1" }
    conversationSidebar = { metadata: ["agent"] }
    callQueue.push(characters, [], [team])
    render(
      <ChannelList
        sessions={[teamSession]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    // The team supplies both the row avatar subject and the `agent` detail —
    // a team conversation must not fall back to a character it has no binding to.
    expect(await screen.findByTestId("session-row-metadata")).toHaveTextContent("Squad")
  })

  it("selects the whole visible list with Ctrl+A", async () => {
    const user = userEvent.setup()
    callQueue.push(characters, [], undefined)
    const { container } = render(
      <ChannelList
        sessions={[dmSession, { ...dmSession, id: "s-9", title: "Second" } as ChatSession]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    const list = screen.getByTestId("channel-list-keyboard-root")
    list.focus()
    await user.keyboard("{Control>}a{/Control}")
    await waitFor(() => expect(container.querySelectorAll("li[data-selected]")).toHaveLength(2))
  })

  it("hands the middle column to a plugin view container instead of the session list", () => {
    selectedGuild = { kind: "plugin-view", containerId: "pv-1" } as SelectedGuild
    const { container } = render(
      <ChannelList
        sessions={[dmSession]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    // The plugin container owns the column; the session list must not also
    // render into it.
    expect(container.querySelector("aside")?.textContent).not.toContain("Hi Alice")
    expect(screen.queryByLabelText("searchAria")).toBeNull()
  })
})

/** The title bar's start zone — the merged rail projects its header into it. */
function StartOutlet() {
  const ref = useTitleBarOutletRef("start")
  return <div ref={ref} data-testid="start-outlet" />
}

describe("title-bar projection", () => {
  function renderProjected() {
    shellHasTitleBar = true
    callQueue.push(characters, [], [])
    return render(
      <TitleBarOutletsProvider>
        <StartOutlet />
        <TitleBarProjectionScope enabled>
          <ChannelList
            sessions={[dmSession]}
            activeSessionId={null}
            onSelect={jest.fn()}
            onNewDirect={jest.fn()}
            onNewTeamConversation={jest.fn()}
            onDelete={jest.fn()}
            onRename={jest.fn()}
          />
        </TitleBarProjectionScope>
      </TitleBarOutletsProvider>
    )
  }

  it("draws New chat as a quiet row with a line plus, filled like neither a button nor the open row", () => {
    renderProjected()
    const button = screen.getByRole("button", { name: "newChat" })
    expect(button).toHaveAttribute("data-variant", "ghost")
    expect(button.className).not.toMatch(/(^|\s)bg-/)
    expect(button.querySelector("svg")).toHaveClass("lucide-plus")
    expect(button.querySelector("img")).toBeNull()
  })

  it("is the same list on the right edge, with its row mirrored and no claim on the bar", () => {
    sidebarSide = "right"
    renderProjected()
    // The bar's start zone is the *leading* column's; a right-docked list has
    // none to take, and it needs no header in its place.
    expect(screen.getByTestId("start-outlet")).toBeEmptyDOMElement()
    expect(screen.queryByTestId("channel-list-header")).toBeNull()
    const topRow = screen.getByTestId("channel-list-top-row")
    expect(topRow).toHaveClass("flex-row-reverse")
    expect(topRow).toContainElement(screen.getByLabelText("searchAria"))
    expect(screen.getByTestId("sidebar-new-conversation")).toBeInTheDocument()
    expect(screen.getByTestId("sidebar-scope-chats")).toBeInTheDocument()
  })

  it("flips the seam and the resize handle to the inboard edge on the right", () => {
    sidebarSide = "right"
    renderProjected()
    const rail = document.getElementById("conversation-sidebar")!
    expect(rail.className).toContain("border-l")
    expect(rail.className).not.toContain("border-r")
    const handle = screen.getByRole("separator", { name: "resizeHandle" })
    expect(handle).toHaveAttribute("data-edge-resize-handle")
    expect(handle.className).toContain("touch-none")
    expect(handle.querySelector(".edge-resize-grip")).toBeInTheDocument()
    expect(handle.className).toContain("left-0")
    expect(handle.className).not.toContain("right-0")
  })

  it("resizes the right-docked sidebar in the inverted direction", () => {
    sidebarSide = "right"
    renderProjected()
    const handle = screen.getByRole("separator", { name: "resizeHandle" })
    // A right-docked sidebar grows toward the window centre, so ArrowLeft
    // widens it (`useEdgeResize({ edge: "left" })`) — the mirror of the
    // left-docked handle, which the default-side test below pins.
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(setSidebarWidth).toHaveBeenLastCalledWith(272)
    fireEvent.keyDown(handle, { key: "ArrowRight" })
    expect(setSidebarWidth).toHaveBeenLastCalledWith(240)
  })

  it("resizes the left-docked sidebar the other way", () => {
    renderProjected()
    const handle = screen.getByRole("separator", { name: "resizeHandle" })
    fireEvent.keyDown(handle, { key: "ArrowRight" })
    expect(setSidebarWidth).toHaveBeenLastCalledWith(272)
    fireEvent.keyDown(handle, { key: "ArrowLeft" })
    expect(setSidebarWidth).toHaveBeenLastCalledWith(240)
  })

  it("previews a drag locally and writes the store once, at release", () => {
    renderProjected()
    const handle = screen.getByRole("separator", { name: "resizeHandle" })
    const rail = document.getElementById("conversation-sidebar")!
    setSidebarWidth.mockClear()
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(handle, { clientX: 130, pointerId: 1 })
    fireEvent.pointerMove(handle, { clientX: 150, pointerId: 1 })
    // The column follows the pointer without a store write per frame.
    expect(rail).toHaveStyle({ width: "306px" })
    expect(handle).toHaveAttribute("aria-valuenow", "306")
    expect(setSidebarWidth).not.toHaveBeenCalled()
    fireEvent.pointerUp(handle, { clientX: 150, pointerId: 1 })
    expect(setSidebarWidth).toHaveBeenCalledTimes(1)
    expect(setSidebarWidth).toHaveBeenCalledWith(306)
  })

  it("leaves collapsing to the title bar's own toggle when there is a bar, and names itself instead", () => {
    sidebarSearchCollapsible = true
    renderProjected()
    expect(screen.queryByTestId("sidebar-collapse")).toBeNull()
    expect(
      within(screen.getByTestId("channel-list-top-row")).getByRole("heading", {
        name: "conversationsTitle",
      })
    ).toBeInTheDocument()
  })

  // ADR-0270 §2: the icon rail is the only navigation and the only workspace
  // switcher, on every route; the sidebar holds conversations only.
  it("heads the bar's start outlet with the branch row, and never hosts the navigation", () => {
    renderProjected()
    const outlet = screen.getByTestId("start-outlet")
    const rail = document.getElementById("conversation-sidebar")!
    expect(outlet).toContainElement(screen.getByTestId("channel-list-header"))
    expect(outlet).toContainElement(screen.getByTestId("channel-list-workspace-chrome"))
    expect(screen.queryByTestId("workspace-switcher")).toBeNull()
    expect(outlet).not.toHaveTextContent("directMessages")
    // New conversation heads the rail. With Chats open and no teams the
    // accordion has nothing to draw at all — the list is it.
    expect(rail).toContainElement(screen.getByTestId("sidebar-new-conversation"))
    expect(rail.querySelector("nav")).toBeNull()
    expect(screen.queryByTestId("channel-list-pinned-nav")).toBeNull()
    expect(screen.queryByTestId("sidebar-guild-rows-before")).toBeNull()
    expect(screen.queryByTestId("sidebar-guild-rows-after")).toBeNull()
    expect(rail).toContainElement(screen.getByTestId("sidebar-guild-create-team"))
    // No footer: the account and Settings live at the bottom of the icon rail.
    expect(screen.queryByTestId("sidebar-footer")).toBeNull()
    // The list itself stays in the rail.
    expect(rail).toContainElement(screen.getByText("Hi Alice"))
    expect(rail).not.toContainElement(screen.getByTestId("channel-list-header"))
  })

  it("draws every scope inside one scrolling region — only search and New chat stay put", () => {
    // The old rail cut the scope run in two and pinned the band under the
    // list. The scope tree replaces it: Chats first, then every squad as a
    // collapsible group, all inside the scroll — so folding a squad can never
    // move New chat or the search field.
    const teams = [
      { id: "t-1", name: "Alpha" },
      { id: "t-2", name: "Beta" },
      { id: "t-3", name: "Gamma" },
    ]
    const renderRail = () => {
      callQueue.length = 0
      // The projection scope re-renders the rail as the outlet registers; the
      // live-query stub is drained per call, so seed every pass.
      for (let i = 0; i < 6; i++) callQueue.push(characters, [], teams)
      return render(
        <TitleBarOutletsProvider>
          <StartOutlet />
          <TitleBarProjectionScope enabled>
            <ChannelList
              sessions={[dmSession]}
              activeSessionId={null}
              onSelect={jest.fn()}
              onNewDirect={jest.fn()}
              onNewTeamConversation={jest.fn()}
              onDelete={jest.fn()}
              onRename={jest.fn()}
            />
          </TitleBarProjectionScope>
        </TitleBarOutletsProvider>
      )
    }

    selectedGuild = { kind: "team", teamId: "t-2" }
    const { unmount, container } = renderRail()
    // No scope-switcher band on the merged rail — the scopes are the list.
    expect(screen.queryByTestId("sidebar-guild-rows")).toBeNull()
    // Order: the row of controls → New chat → Chats → squads. The default
    // test preference keeps the field open; the resting state is covered under
    // "search in its resting form".
    const newChat = screen.getByTestId("sidebar-new-conversation")
    // Workspace switching lives on the icon rail, not a duplicate shortcut
    // block inside the sidebar.
    expect(screen.queryByTestId("sidebar-workspace-shortcuts")).toBeNull()
    const search = screen.getByTestId("channel-list-search")
    const chats = screen.getByTestId("sidebar-scope-chats")
    const alpha = screen.getByTestId("sidebar-scope-t-1")
    const beta = screen.getByTestId("sidebar-scope-t-2")
    const gamma = screen.getByTestId("sidebar-scope-t-3")
    for (const [before, after] of [
      [search, newChat],
      [newChat, chats],
      [chats, alpha],
      [alpha, beta],
      [beta, gamma],
    ] as const) {
      expect(before.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    // The selected guild no longer filters the list — every scope renders,
    // the direct session under Chats, the empty squads as one line each.
    expect(within(chats).getByText("Hi Alice")).toBeInTheDocument()
    for (const scope of [alpha, beta, gamma]) {
      expect(scope).toHaveAttribute("data-one-line")
      expect(within(scope).queryByTestId(/^sidebar-scope-empty-/)).toBeNull()
    }
    // The Teams micro-label separates Chats from the named groups. It says
    // "Teams", not "Squads": a Squad is the runnable thing on `/squads`.
    const teamsLabel = screen.getByTestId("sidebar-teams-label")
    // This suite renders translation keys, so the label shows its key.
    expect(teamsLabel).toHaveTextContent(/^teamsGroup/)
    expect(teamsLabel).not.toHaveTextContent(/squad/i)
    expect(
      chats.compareDocumentPosition(teamsLabel) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    // Only the conversation / team list scrolls inside the ScrollArea
    // viewport. New chat and search stay outside it.
    const pinnedStrip = screen.getByTestId("channel-list-pinned-strip")
    const viewport = container.querySelector("[data-slot=scroll-area-viewport]")!
    for (const inside of [chats, gamma]) {
      expect(viewport).toContainElement(inside)
    }
    for (const outside of [newChat, search]) {
      expect(viewport).not.toContainElement(outside)
      expect(pinnedStrip).toContainElement(outside)
    }
    unmount()

    // Picking Chats instead changes nothing structural — there is no
    // selection to move in a tree that shows everything.
    selectedGuild = { kind: "dm" }
    renderRail()
    expect(screen.queryByTestId("sidebar-guild-rows")).toBeNull()
    expect(screen.getByTestId("sidebar-scope-chats")).toBeInTheDocument()
    expect(screen.getByTestId("sidebar-scope-t-3")).toBeInTheDocument()
  })

  it("carries every team in one drag context, so a header can cross a section", () => {
    // Alpha, Beta, Gamma all live in the scope tree's one sortable run — a
    // Gamma header dragged over Alpha's section must land in the same
    // context, or it could never move above it.
    selectedGuild = { kind: "team", teamId: "t-2" }
    const teams = [
      { id: "t-1", name: "Alpha" },
      { id: "t-2", name: "Beta" },
      { id: "t-3", name: "Gamma" },
    ]
    const save = jest.fn(async () => {})
    act(() => {
      teamOrderSettingsStore.setState({ settings: {} as never, save: save as never })
    })
    callQueue.length = 0
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], teams)
    render(
      <TitleBarOutletsProvider>
        <StartOutlet />
        <TitleBarProjectionScope enabled>
          <ChannelList
            sessions={[dmSession]}
            activeSessionId={null}
            onSelect={jest.fn()}
            onNewDirect={jest.fn()}
            onNewTeamConversation={jest.fn()}
            onDelete={jest.fn()}
            onRename={jest.fn()}
          />
        </TitleBarProjectionScope>
      </TitleBarOutletsProvider>
    )
    expect(mockSortableItems).toContainEqual(["t-1", "t-2", "t-3"])

    // The squad headers share the session list's own DndContext, tagged
    // `type: "team"` — the group reorder and the row reorder stay in one
    // context, sorted out by the drag's data.
    expect(mockDragEnd).toBeDefined()
    act(() => {
      mockDragEnd?.({
        active: { id: "t-3", data: { current: { type: "team", teamId: "t-3" } } },
        over: { id: "t-1", data: { current: { type: "team", teamId: "t-1" } } },
      })
    })
    expect(save).toHaveBeenCalledWith({
      conversationSidebar: { teamOrder: ["t-3", "t-1", "t-2"] },
    })
  })

  it("ignores a team drag that was dropped on nothing", () => {
    selectedGuild = { kind: "dm" }
    const teams = [
      { id: "t-1", name: "Alpha" },
      { id: "t-2", name: "Beta" },
    ]
    const save = jest.fn(async () => {})
    act(() => {
      teamOrderSettingsStore.setState({ settings: {} as never, save: save as never })
    })
    callQueue.length = 0
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], teams)
    render(
      <TitleBarOutletsProvider>
        <StartOutlet />
        <TitleBarProjectionScope enabled>
          <ChannelList
            sessions={[dmSession]}
            activeSessionId={null}
            onSelect={jest.fn()}
            onNewDirect={jest.fn()}
            onNewTeamConversation={jest.fn()}
            onDelete={jest.fn()}
            onRename={jest.fn()}
          />
        </TitleBarProjectionScope>
      </TitleBarOutletsProvider>
    )
    expect(mockDragEnd).toBeDefined()
    act(() => {
      mockDragEnd?.({
        active: { id: "t-1", data: { current: { type: "team", teamId: "t-1" } } },
        over: null,
      })
    })
    expect(save).not.toHaveBeenCalled()
  })

  it("stands down while collapsed — an invisible rail leaves nothing in the bar", () => {
    sidebarCollapsed = true
    renderProjected()
    expect(screen.getByTestId("start-outlet")).toBeEmptyDOMElement()
    // The list keeps its own row of controls: that is what a peek shows.
    expect(document.getElementById("conversation-sidebar")).toContainElement(
      screen.getByTestId("channel-list-top-row")
    )
  })

  describe("edge peek", () => {
    it("is not armed while the rail is open", () => {
      sidebarPeekEnabled = true
      renderProjected()
      expect(screen.queryByTestId("sidebar-peek-edge")).toBeNull()
      expect(screen.queryByTestId("sidebar-peek-panel")).toBeNull()
    })

    it("collapsed, parks the list beside the seam and floats it out on hover", () => {
      jest.useFakeTimers()
      try {
        sidebarCollapsed = true
        sidebarPeekEnabled = true
        renderProjected()
        const panel = screen.getByTestId("sidebar-peek-panel")
        // Parked: off screen, unreachable, and carrying the whole list. The
        // list is the SAME instance the open rail renders, moved by a class.
        expect(panel).not.toHaveAttribute("data-open")
        expect(panel).toHaveAttribute("inert")
        expect(panel).toContainElement(screen.getByTestId("channel-list-top-row"))

        const edge = screen.getByTestId("sidebar-peek-edge")
        act(() => {
          fireEvent.mouseEnter(edge)
        })
        // Not on contact. A pointer crossing the seam on its way somewhere
        // else must not fling a panel over the conversation.
        expect(screen.getByTestId("sidebar-peek-panel")).not.toHaveAttribute("data-open")
        act(() => {
          jest.advanceTimersByTime(PEEK_OPEN_DELAY_MS)
        })
        const opened = screen.getByTestId("sidebar-peek-panel")
        expect(opened).toHaveAttribute("data-open", "true")
        expect(opened).not.toHaveAttribute("inert")
      } finally {
        jest.useRealTimers()
      }
    })

    it("lets the icon rail float it while it is armed, and only then", () => {
      sidebarCollapsed = true
      sidebarPeekEnabled = true
      const { unmount } = renderProjected()
      // Floating over the conversation, so it stands above that layer.
      expect(screen.getByTestId("sidebar-peek-panel").closest("aside")).toHaveClass("z-20")
      const { handle } = useSidebarPeekStore.getState()
      expect(handle).not.toBeNull()
      unmount()
      expect(useSidebarPeekStore.getState().handle).toBeNull()

      sidebarCollapsed = false
      renderProjected()
      expect(useSidebarPeekStore.getState().handle).toBeNull()
      expect(document.getElementById("conversation-sidebar")!.closest("aside")).not.toHaveClass(
        "z-20"
      )
    })

    it("takes the edge the rail folded into", () => {
      sidebarCollapsed = true
      sidebarPeekEnabled = true
      sidebarSide = "right"
      renderProjected()
      expect(screen.getByTestId("sidebar-peek-edge")).toHaveAttribute("data-side", "right")
      expect(screen.getByTestId("sidebar-peek-panel")).toHaveAttribute("data-side", "right")
    })

    it("pinning from inside the flyout restores the rail for good", () => {
      jest.useFakeTimers()
      try {
        sidebarCollapsed = true
        sidebarPeekEnabled = true
        renderProjected()
        act(() => {
          fireEvent.mouseEnter(screen.getByTestId("sidebar-peek-edge"))
          jest.advanceTimersByTime(PEEK_OPEN_DELAY_MS)
        })
        fireEvent.click(screen.getByTestId("sidebar-peek-pin"))
        expect(setSidebarCollapsed).toHaveBeenCalledWith(false)
      } finally {
        jest.useRealTimers()
      }
    })

    it("stays out of the way on a touch-only pointer, where the swipe is the way in", () => {
      sidebarCollapsed = true
      sidebarPeekEnabled = true
      hasHover = false
      renderProjected()
      expect(screen.queryByTestId("sidebar-peek-edge")).toBeNull()
    })

    it("is off entirely when the preference is off", () => {
      sidebarCollapsed = true
      sidebarPeekEnabled = false
      renderProjected()
      expect(screen.queryByTestId("sidebar-peek-edge")).toBeNull()
    })
  })

  describe("search in its resting form", () => {
    it("rests as a field beside its controls at the head of the list and slides over them on focus", () => {
      sidebarSearchCollapsible = true
      renderProjected()
      // At rest the field is the 28px icon beside the filter and the ⋯ menu:
      // the input itself, with its words out of sight, not a stand-in for it.
      const input = screen.getByLabelText("searchAria")
      const field = screen.getByTestId("channel-list-search")
      const controls = screen.getByTestId("channel-list-search-controls")
      const shell = screen.getByTestId("channel-list-search-shell")
      expect(field).not.toHaveAttribute("data-expanded")
      expect(controls).not.toHaveAttribute("inert")
      expect(shell).not.toHaveAttribute("data-awake")
      expect(shell).toHaveAttribute("title", "searchShortcutHint")
      // How far a query looks is out of the way until there is a query.
      expect(screen.queryByTestId("channel-list-search-scope")).toBeNull()
      // The row heads the conversation list, inside the rail, not up in the
      // window chrome.
      const rail = document.getElementById("conversation-sidebar")!
      expect(rail).toContainElement(field)
      expect(screen.getByTestId("channel-list-header")).not.toContainElement(field)

      // Waking the field slides its right edge over the controls box — it
      // folds to zero width while staying mounted, so resting again is the
      // same gesture backwards.
      act(() => input.focus())
      expect(field).toHaveAttribute("data-expanded", "true")
      expect(shell).toHaveAttribute("data-awake", "true")
      expect(controls).toHaveAttribute("inert")
      expect(controls).toHaveAttribute("aria-hidden", "true")

      // Escape on the empty field lets it go: blur rests it and the
      // controls slide back out.
      fireEvent.keyDown(input, { key: "Escape" })
      expect(input).not.toHaveFocus()
      expect(controls).not.toHaveAttribute("inert")
    })

    it("keeps the search row's neighbours put while the field unfolds", () => {
      // The fold plays inside the row's own slot — a regression that
      // reintroduces mounting a row somewhere else has a test to answer to.
      sidebarSearchCollapsible = true
      renderProjected()
      const newChat = screen.getByTestId("sidebar-new-conversation")
      const chats = screen.getByTestId("sidebar-scope-chats")
      const newChatSnapshot = newChat.outerHTML
      act(() => screen.getByLabelText("searchAria").focus())
      // New chat is untouched by the gesture, and both it and the search row
      // stay pinned above the list viewport — search above New chat, Chats
      // inside the list viewport below them, all in place.
      expect(newChat.outerHTML).toBe(newChatSnapshot)
      const pinnedStrip = screen.getByTestId("channel-list-pinned-strip")
      const viewport = chats.closest("[data-slot=scroll-area-viewport]")!
      const searchRow = screen.getByTestId("channel-list-top-row")
      expect(pinnedStrip).toContainElement(newChat)
      expect(pinnedStrip).toContainElement(searchRow)
      expect(viewport).not.toContainElement(newChat)
      expect(viewport).not.toContainElement(searchRow)
      expect(
        searchRow.compareDocumentPosition(newChat) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      expect(newChat.compareDocumentPosition(chats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it("opens on / without the pointer reaching for the row", async () => {
      sidebarSearchCollapsible = true
      renderProjected()
      const rail = document.getElementById("conversation-sidebar")!
      const container = rail.querySelector("[data-surface=sidebar]")!
      fireEvent.keyDown(container, { key: "/" })
      const input = screen.getByLabelText("searchAria")
      expect(input).toHaveFocus()
      // Focus is the wake — the controls fold without a pointer anywhere.
      await waitFor(() =>
        expect(screen.getByTestId("channel-list-search-controls")).toHaveAttribute("inert")
      )
    })

    it("lets Tab reach the button inside an empty field, and rests once focus leaves it", async () => {
      sidebarSearchCollapsible = true
      const user = userEvent.setup()
      renderProjected()
      const field = screen.getByTestId("channel-list-search")
      act(() => screen.getByLabelText("searchAria").focus())
      await user.tab()
      expect(screen.getByTestId("channel-list-global-search")).toHaveFocus()
      expect(field).toHaveAttribute("data-expanded", "true")
      await user.tab()
      expect(field).not.toContainElement(document.activeElement as HTMLElement)
      expect(document.body).not.toHaveFocus()
      expect(field).not.toHaveAttribute("data-expanded")
    })

    it("keeps the controls folded while a query still sits in the field", async () => {
      sidebarSearchCollapsible = true
      renderProjected()
      const input = screen.getByLabelText("searchAria")
      act(() => input.focus())
      fireEvent.change(input, { target: { value: "budget" } })
      // The query lands on the 150ms debounce — the list narrowing is the
      // observable sign it reached the model.
      await waitFor(() => expect(screen.queryByText("Hi Alice")).toBeNull())
      const controls = screen.getByTestId("channel-list-search-controls")
      // Leaving the field with text still in it does not rest it — the fold
      // outlasts focus so the row never bounces mid-search.
      fireEvent.blur(input)
      expect(controls).toHaveAttribute("inert")
      // Escaping twice — clear, then let go — is the way out.
      act(() => input.focus())
      fireEvent.keyDown(input, { key: "Escape" })
      expect(input).toHaveValue("")
      fireEvent.keyDown(input, { key: "Escape" })
      expect(input).not.toHaveFocus()
      expect(controls).not.toHaveAttribute("inert")
    })

    it("pins the controls out when the preference says so", () => {
      sidebarSearchCollapsible = false
      renderProjected()
      const input = screen.getByLabelText("searchAria")
      act(() => input.focus())
      expect(screen.getByTestId("channel-list-search")).toHaveAttribute("data-expanded", "true")
      // The always-open preference: the controls keep their slot beside the
      // field even while it has the focus — nothing folds, nothing moves.
      expect(screen.getByTestId("channel-list-search-controls")).not.toHaveAttribute("inert")
      expect(screen.getByTestId("channel-list-search-controls")).toHaveClass("opacity-100")
    })
  })

  it("keeps the mobile Sheet's header inline", () => {
    isNarrow = true
    renderProjected()
    expect(screen.getByTestId("start-outlet")).toBeEmptyDOMElement()
  })

  it("still draws the guild rows in the Sheet — they are its only way out of a team", () => {
    // The list is scoped to the selected guild on every axis, and the Sheet
    // has no rail, no icon column and no nav rows. Without these rows a narrow
    // window that last had a team selected is stuck inside it.
    isNarrow = true
    selectedGuild = { kind: "team", teamId: "t-1" }
    callQueue.length = 0
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], [team])
    render(
      <ChannelList
        sessions={[dmSession, teamSession]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    fireEvent.click(screen.getByLabelText("openSessions"))
    const group = screen.getByTestId("sidebar-guild-rows")
    expect(group).toHaveAttribute("data-active", "t-1")
    expect(group).toContainElement(screen.getByTestId("guild-row-dm"))
    expect(group).toContainElement(screen.getByTestId("guild-row-t-1"))
  })

  it("opens the search-row menus downward in the Sheet, where sideways has nowhere to go", async () => {
    // A 256px menu opening `side="right"` off a 288px sheet gets flipped by
    // Radix and lands past the left edge of a phone screen.
    isNarrow = true
    callQueue.length = 0
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], [team])
    const { unmount } = render(
      <ChannelList
        sessions={[dmSession]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    // Radix triggers open on pointerdown, which `fireEvent.click` never sends.
    const user = userEvent.setup()
    await user.click(screen.getByLabelText("openSessions"))
    await user.click(screen.getByTestId("channel-list-search-scope"))
    expect(await screen.findByTestId("channel-list-search-scope-menu")).toHaveAttribute(
      "data-side",
      "bottom"
    )
    unmount()

    // The merged rail's row has a whole chat pane to open into, so it keeps
    // `right` — the filter beside a resting field too.
    isNarrow = false
    const projected = renderProjected()
    await user.click(screen.getByTestId("channel-list-search-scope"))
    expect(await screen.findByTestId("channel-list-search-scope-menu")).toHaveAttribute(
      "data-side",
      "right"
    )
    projected.unmount()

    sidebarSearchCollapsible = true
    renderProjected()
    await user.click(screen.getByTestId("channel-list-filter-trigger"))
    expect(await screen.findByRole("menu")).toHaveAttribute("data-side", "right")
  })

  it("draws the first row's controls in one 28px size", () => {
    // Kept as an assertion because a drift back to a form field's own height
    // is invisible in every behavioural test.
    renderProjected()
    expect(screen.getByTestId("channel-list-search-shell")).toHaveClass("h-7", "rounded-md")
    const field = screen.getByTestId("channel-list-search").querySelector("[data-slot=input-group]")
    expect(field).toHaveClass("h-7")
    for (const testId of ["channel-list-filter-trigger", "channel-list-actions-menu"]) {
      expect(screen.getByTestId(testId)).toHaveClass("size-7")
    }
    // The one inside the field is a field glyph, a step smaller.
    expect(screen.getByTestId("channel-list-search-scope")).toHaveClass("size-6")
  })

  it("shows New chat's accelerator as a keycap on the desktop app", () => {
    mockPlatform = "tauri"
    try {
      renderProjected()
      const newButton = screen.getByTestId("sidebar-new-conversation")
      const keycap = within(newButton).getByTestId("sidebar-new-conversation-shortcut")
      // The native File → New Chat accelerator, printed per platform.
      expect(keycap).toHaveTextContent(/^(⌘N|Ctrl\+N)$/)
      expect(keycap).toHaveAttribute("aria-hidden", "true")
      expect(newButton.getAttribute("aria-keyshortcuts")).toMatch(/^(Meta|Control)\+N$/i)
      expect(newButton.getAttribute("title")).toBe(
        `shortcutHint:${JSON.stringify({ label: "newChat", shortcut: keycap.textContent })}`
      )
    } finally {
      mockPlatform = "web"
    }
  })

  // ADR-0270 §5: New conversation is one door; joining an invitation moved to
  // ⌘K and the File menu.
  it("draws New chat alone in the web shell, with no + menu beside it", async () => {
    renderProjected()
    const newButton = screen.getByTestId("sidebar-new-conversation")
    expect(within(newButton).queryByTestId("sidebar-new-conversation-shortcut")).toBeNull()
    expect(newButton).not.toHaveAttribute("aria-keyshortcuts")
    // The label is on the button; a tooltip would only repeat it.
    expect(newButton).not.toHaveAttribute("title")
    expect(screen.queryByRole("button", { name: "createMenu" })).toBeNull()
    expect(screen.queryByTestId("conversation-create-join")).toBeNull()
  })

  it("heads the rail with one row of list controls, New conversation right under it", async () => {
    renderProjected()
    const rail = document.getElementById("conversation-sidebar")!
    const outlet = screen.getByTestId("start-outlet")
    // New conversation sits right under the row, in the rail.
    const newButton = screen.getByTestId("sidebar-new-conversation")
    expect(outlet).not.toContainElement(newButton)
    expect(rail).toContainElement(newButton)
    expect(newButton).toHaveTextContent("newChat")
    const search = screen.getByTestId("channel-list-search")
    expect(
      search.compareDocumentPosition(newButton) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    // The row carries everything that narrows or manages the list — the
    // field, the filter and the ⋯ menu — while the projected header keeps to
    // the workspace bar.
    const menu = screen.getByTestId("channel-list-actions-menu")
    const header = screen.getByTestId("channel-list-header")
    const searchRow = screen.getByTestId("channel-list-top-row")
    expect(rail).toContainElement(screen.getByLabelText("searchAria"))
    expect(searchRow).toContainElement(screen.getByTestId("channel-list-filter-trigger"))
    expect(searchRow).toContainElement(screen.getByLabelText("searchAria"))
    expect(searchRow).toContainElement(menu)
    expect(outlet).toContainElement(header)
    expect(header).not.toContainElement(menu)
    expect(header).not.toContainElement(screen.getByLabelText("searchAria"))
    expect(menu).toHaveAccessibleName("listActions")
    expect(screen.queryByLabelText("viewArchived")).toBeNull()

    const user = userEvent.setup()
    await user.click(menu)
    // Archived toggle first, then the display options that were already a
    // menu — dropping downward off the row like every menu in the rail.
    const viewItem = await screen.findByTestId("channel-list-toggle-view")
    expect(viewItem).toHaveTextContent("viewArchived")
    expect(screen.getByText("displayOptions")).toBeInTheDocument()
  })

  it("pins a direct-only New chat — squad creation moved to the squad header", () => {
    selectedGuild = { kind: "team", teamId: "t-1" }
    const teams = [{ id: "t-1", name: "Alpha" }]
    callQueue.length = 0
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], teams)
    const onNewDirect = jest.fn()
    const onNewTeamConversation = jest.fn()
    render(
      <TitleBarOutletsProvider>
        <StartOutlet />
        <TitleBarProjectionScope enabled>
          <ChannelList
            sessions={[dmSession]}
            activeSessionId={null}
            onSelect={jest.fn()}
            onNewDirect={onNewDirect}
            onNewTeamConversation={onNewTeamConversation}
            onDelete={jest.fn()}
            onRename={jest.fn()}
          />
        </TitleBarProjectionScope>
      </TitleBarOutletsProvider>
    )
    // Merged: the scope tree shows every squad at once, so the pinned row
    // cannot inherit a scope — it is always a direct chat.
    const newButton = screen.getByTestId("sidebar-new-conversation")
    expect(newButton).toHaveTextContent("newChat")
    fireEvent.click(newButton)
    expect(onNewDirect).toHaveBeenCalled()
    expect(onNewTeamConversation).not.toHaveBeenCalled()
  })

  it("creates inside a squad from its scope-tree header +", async () => {
    const teams = [{ id: "t-1", name: "Alpha" }]
    callQueue.length = 0
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], teams)
    const onNewTeamConversation = jest.fn()
    const user = userEvent.setup()
    render(
      <TitleBarOutletsProvider>
        <StartOutlet />
        <TitleBarProjectionScope enabled>
          <ChannelList
            sessions={[dmSession, teamSession]}
            activeSessionId={null}
            onSelect={jest.fn()}
            onNewDirect={jest.fn()}
            onNewTeamConversation={onNewTeamConversation}
            onDelete={jest.fn()}
            onRename={jest.fn()}
          />
        </TitleBarProjectionScope>
      </TitleBarOutletsProvider>
    )
    const alphaSection = screen.getByRole("region", { name: "Alpha" })
    const plus = within(alphaSection).getByTestId("sidebar-scope-new-t-1")
    expect(plus).toHaveAccessibleName('newConversationIn:{"name":"Alpha"}')
    // Reachable without a hover: the scope header's hover stays the mouse
    // path, and focus / touch reveal it through the shared policy.
    const squadsPlus = screen.getByTestId("sidebar-teams-create-team")
    for (const control of [plus, squadsPlus]) {
      for (const variant of HOVER_REVEAL_REQUIRED_VARIANTS.controlBase) {
        expect(control).toHaveClass(variant)
      }
      expect(control).not.toHaveClass("invisible", "hidden", "pointer-events-none")
      control.focus()
      expect(control).toHaveFocus()
    }
    expect(plus).toHaveClass("group-hover/scope-head:opacity-100")
    expect(squadsPlus).toHaveClass("group-hover/teams-label:opacity-100")
    await user.click(plus)
    expect(onNewTeamConversation).toHaveBeenCalledWith("t-1")
  })

  it("expands on focus by folding its neighbours under it, and offers to take the words global", async () => {
    sidebarSearchCollapsible = true
    const requests: unknown[] = []
    const onRequest = (event: Event) => requests.push((event as CustomEvent).detail)
    window.addEventListener("cognia:command-palette:request", onRequest)
    try {
      renderProjected()
      const search = screen.getByTestId("channel-list-search")
      const input = screen.getByLabelText("searchAria")
      expect(search).not.toHaveAttribute("data-expanded")
      expect(screen.getByTestId("sidebar-new-conversation")).toBeInTheDocument()

      // Focus (what `/` gives it) expands the field — its right edge slides
      // over the scope and filter controls, which fold to zero width on the
      // same clock instead of popping. The ⋯ menu never moves.
      act(() => input.focus())
      expect(search).toHaveAttribute("data-expanded", "true")
      const controls = screen.getByTestId("channel-list-search-controls")
      expect(controls).toHaveAttribute("inert")
      expect(controls).toHaveAttribute("aria-hidden", "true")
      expect(controls).toHaveClass("max-w-0")
      expect(screen.getByTestId("channel-list-actions-menu").closest("[inert]")).toBeNull()
      expect(screen.getByTestId("sidebar-new-conversation")).toBeInTheDocument()

      // The global-search hatch sits inside the field, and carries the query.
      fireEvent.change(input, { target: { value: "budget" } })
      fireEvent.click(screen.getByTestId("channel-list-global-search"))
      // …and lands on the Chats scope, where those words belong (ADR-0129).
      // "Everywhere" is the archive too, which the palette leaves out by default.
      expect(requests).toEqual([{ query: "is:archived budget", scope: "chats" }])
      // ⌘Enter is the keyboard route to the same place.
      fireEvent.keyDown(input, { key: "Enter", metaKey: true })
      expect(requests).toHaveLength(2)
      // None of the field's keys fire while an input method is composing.
      fireEvent.keyDown(input, { key: "Enter", metaKey: true, isComposing: true })
      fireEvent.keyDown(input, { key: "Escape", isComposing: true })
      expect(requests).toHaveLength(2)
      expect(input).toHaveValue("budget")

      // The controls stay folded while the words are held, so the reach they
      // set is spelled out and changed on a line of its own under the field.
      const reach = await screen.findByTestId("channel-list-search-reach-scope")
      expect(reach.closest("[inert]")).toBeNull()
      expect(reach).toHaveTextContent("searchScope.workspace.current · searchScope.summary.titles")
      expect(screen.getByTestId("channel-list-search-reach-filter")).toBeInTheDocument()

      // Text keeps it expanded even unfocused; Escape clears, and a second
      // Escape lets the empty field go — the controls slide back out.
      act(() => input.blur())
      expect(search).toHaveAttribute("data-expanded", "true")
      act(() => input.focus())
      fireEvent.keyDown(input, { key: "Escape" })
      expect(input).toHaveValue("")
      fireEvent.keyDown(input, { key: "Escape" })
      expect(input).not.toHaveFocus()
      expect(search).not.toHaveAttribute("data-expanded")
      expect(screen.getByTestId("channel-list-search-controls")).not.toHaveAttribute("inert")
      expect(screen.queryByTestId("channel-list-search-reach")).toBeNull()
      expect(screen.getByTestId("sidebar-new-conversation")).toBeInTheDocument()
    } finally {
      window.removeEventListener("cognia:command-palette:request", onRequest)
    }
  })

  it("says where you are once the archived toggle is behind ⋯, and takes you back", async () => {
    renderProjected()
    expect(screen.queryByTestId("channel-list-archived-chip")).toBeNull()
    const user = userEvent.setup()
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByTestId("channel-list-toggle-view"))
    // A chip under the search field names the view and is the way out of it —
    // neither a heading row nor the toggle itself is on screen to do that.
    const chip = await screen.findByTestId("channel-list-archived-chip")
    expect(chip).toHaveTextContent("archivedTitleSuffix")
    // The spoken name starts with what the chip shows, then says what it does.
    expect(chip).toHaveAccessibleName("archivedChipAria")
    await user.click(chip)
    expect(screen.queryByTestId("channel-list-archived-chip")).toBeNull()
  })

  it("reports the rail's rendered width for the bar to size its outlet", () => {
    const rect = jest
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(() => ({ width: 296, height: 800 }) as DOMRect)
    try {
      const { unmount } = renderProjected()
      expect(useShellColumnsStore.getState().widths.sidebar).toBe(296)
      unmount()
      expect(useShellColumnsStore.getState().widths.sidebar).toBe(0)
    } finally {
      rect.mockRestore()
    }
  })
})

describe("web shell without the title bar", () => {
  // The web shell's default (`webTitleBarEnabled` off): the outlets provider
  // is mounted but the bar never is, so no start outlet registers. The rail
  // is still the workspace sidebar — same merged layout, same header, drawn
  // in its own row instead of portalled into the bar.
  function renderBarlessWeb() {
    callQueue.push(characters, [], [])
    return render(
      <TitleBarOutletsProvider>
        <TitleBarProjectionScope enabled>
          <ChannelList
            sessions={[dmSession]}
            activeSessionId={null}
            onSelect={jest.fn()}
            onNewDirect={jest.fn()}
            onNewTeamConversation={jest.fn()}
            onDelete={jest.fn()}
            onRename={jest.fn()}
          />
        </TitleBarProjectionScope>
      </TitleBarOutletsProvider>
    )
  }

  it("keeps the merged workspace rail without nav rows or a footer", () => {
    renderBarlessWeb()
    expect(screen.getByTestId("sidebar-scope-chats")).toBeInTheDocument()
    const rail = document.getElementById("conversation-sidebar")!
    expect(rail.querySelector("nav")).toBeNull()
    expect(screen.queryByTestId("sidebar-footer")).toBeNull()
  })

  it("has the first row carry the collapse button — no bar above has one", () => {
    renderBarlessWeb()
    const collapse = screen.getByTestId("sidebar-collapse")
    expect(within(screen.getByTestId("channel-list-top-row")).getByTestId("sidebar-collapse")).toBe(
      collapse
    )
    // The toggle is the list's corner; a name beside it would be a second one.
    expect(within(screen.getByTestId("channel-list-top-row")).queryByRole("heading")).toBeNull()
    expect(collapse).toHaveAccessibleName("collapseSidebar")
    expect(collapse).toHaveAttribute("aria-controls", "conversation-sidebar")
    expect(collapse).toHaveAttribute("aria-expanded", "true")
    fireEvent.click(collapse)
    expect(setSidebarCollapsed).toHaveBeenCalledWith(true)
  })

  it("draws no header row — the icon rail carries the workspace switcher", () => {
    renderBarlessWeb()
    expect(screen.queryByTestId("channel-list-header")).toBeNull()
    expect(screen.queryByTestId("workspace-switcher")).toBeNull()
    // Its own row of controls is the top, on the chat header's height so the
    // two line up across the seam.
    const strip = screen.getByTestId("channel-list-pinned-strip")
    expect(strip.firstElementChild).toBe(screen.getByTestId("channel-list-top-row"))
    expect(strip.firstElementChild).toHaveClass("h-[var(--chrome-h)]")
    expect(within(strip).getByTestId("sidebar-new-conversation")).toBeInTheDocument()
  })

  it("keeps the search scope inside the field and the list's own controls outside it", () => {
    renderBarlessWeb()
    const shell = screen.getByTestId("channel-list-search-shell")
    expect(shell).toContainElement(screen.getByLabelText("searchAria"))
    expect(shell).toContainElement(screen.getByTestId("channel-list-search-scope"))
    for (const outside of ["channel-list-filter-trigger", "channel-list-actions-menu"]) {
      expect(shell).not.toContainElement(screen.getByTestId(outside))
      expect(screen.getByTestId("channel-list-top-row")).toContainElement(
        screen.getByTestId(outside)
      )
    }
    // The field itself is bare: the shell owns fill, hover and focus.
    const group = screen.getByLabelText("searchAria").closest("[data-slot=input-group]")
    expect(group).toHaveClass("border-0", "bg-transparent")
  })

  it("keeps the compact reading outside the projection scope", () => {
    // A rail mounted outside the chat workspace is not the workspace sidebar
    // on any platform — guild title, no collapse button of its own.
    callQueue.push(characters, [], [])
    render(
      <ChannelList
        sessions={[dmSession]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    expect(screen.queryByTestId("sidebar-collapse")).toBeNull()
    expect(screen.getByTestId("channel-list-header")).toHaveTextContent("directMessages")
  })
})

describe("scope tree (merged rail)", () => {
  const squads = [
    { id: "t-1", name: "Alpha" },
    { id: "t-2", name: "Beta" },
  ]
  function renderMerged(
    sessions: ChatSession[],
    overrides: Partial<Parameters<typeof ChannelList>[0]> = {},
    squadList: unknown = squads
  ) {
    callQueue.length = 0
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], squadList)
    return render(
      <TitleBarOutletsProvider>
        <StartOutlet />
        <TitleBarProjectionScope enabled>
          <ChannelList
            sessions={sessions}
            activeSessionId={null}
            onSelect={jest.fn()}
            onNewDirect={jest.fn()}
            onNewTeamConversation={jest.fn()}
            onDelete={jest.fn()}
            onRename={jest.fn()}
            {...overrides}
          />
        </TitleBarProjectionScope>
      </TitleBarOutletsProvider>
    )
  }

  it("draws pinned views right under New conversation, and none without a pin", async () => {
    const user = userEvent.setup()
    const { unmount } = renderMerged([baseSession("s-a", { title: "Alpha" })])
    expect(screen.queryByTestId("channel-list-pinned-views")).toBeNull()
    unmount()

    conversationSidebar = { groupBy: "team", pinnedViewIds: ["builtin:unread"] }
    renderMerged([baseSession("s-a", { title: "Alpha" })])
    const pins = screen.getByTestId("channel-list-pinned-views")
    expect(screen.getByTestId("channel-list-pinned-strip")).toContainElement(pins)
    const above = (first: HTMLElement, second: HTMLElement) =>
      Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING)
    expect(above(screen.getByTestId("sidebar-new-conversation"), pins)).toBe(true)
    expect(above(pins, screen.getByTestId("sidebar-scope-chats"))).toBe(true)

    await user.click(screen.getByTestId("channel-list-pinned-view-builtin:unread"))
    expect(setConversationFilters).toHaveBeenCalledWith(expect.objectContaining({ unread: true }))
    await waitFor(() =>
      expect(saveSettings).toHaveBeenCalledWith({
        conversationSidebar: expect.objectContaining({ sortBy: "unread", groupBy: "team" }),
      })
    )
    expect(activeConversationView).toEqual({
      id: "builtin:unread",
      origin: { filters: expect.objectContaining({ unread: false }), sortBy: "recent" },
    })
  })

  it("adds no chip strip for a pinned view in effect", () => {
    conversationSidebar = { groupBy: "team", sortBy: "unread", pinnedViewIds: ["builtin:unread"] }
    conversationFilters = { unread: true, pinned: false, branched: false, kind: "all" }
    activeConversationView = { id: "builtin:unread", origin: {} }
    renderMerged([baseSession("s-a", { title: "Alpha" })])
    expect(screen.getByTestId("channel-list-pinned-view-builtin:unread")).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    expect(screen.queryByTestId("channel-list-filter-chips")).toBeNull()
  })

  it("heads a group chat with the avatar its owner gave it, whatever the icon style", () => {
    teamOrderSettingsStore.setState({ settings: null })
    renderMerged([], {}, [{ id: "team_builtin_brainstorm", name: "Brainstorm", avatarEmoji: "🧠" }])
    const button = screen.getByRole("button", { name: "Brainstorm" })
    expect(button).toHaveTextContent("🧠")
    expect(button.querySelector("img")).toBeNull()
  })

  it("starts a group chat conversation from ⋯ when no header draws its +", async () => {
    conversationSidebar = { groupBy: "none" }
    const onNewTeamConversation = jest.fn()
    const user = userEvent.setup()
    renderMerged([dmSession], { onNewTeamConversation })
    expect(screen.queryByTestId("sidebar-scope-t-1")).toBeNull()
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    fireEvent.keyDown(await screen.findByTestId("channel-list-new-in-group"), {
      key: "ArrowRight",
    })
    // Every group chat, in the rail's order.
    expect(
      (await screen.findAllByTestId(/^channel-list-new-in-group-/)).map((item) => item.textContent)
    ).toEqual(["Alpha", "Beta"])
    await user.click(screen.getByTestId("channel-list-new-in-group-t-2"))
    expect(onNewTeamConversation).toHaveBeenCalledWith("t-2")
  })

  it("lists what needs you but is not in the list, and opens it with its row", async () => {
    const far = baseSession("s-far", { title: "Far away", projectId: "w-9" })
    elsewhereRows.push(far)
    mockAttention = attentionOf({
      needsYou: new Map([
        [dmSession.id, ["approval"]],
        ["s-far", ["question"]],
      ]),
    })
    const onSelect = jest.fn()
    const user = userEvent.setup()
    const { unmount } = renderMerged([dmSession], { onSelect })
    const trigger = screen.getByTestId("channel-list-needs-you-elsewhere-trigger")
    expect(trigger).toHaveTextContent('more:{"count":1}')
    await user.click(trigger)
    await user.click(await screen.findByTestId("channel-list-needs-you-elsewhere-s-far"))
    expect(onSelect).toHaveBeenCalledWith("s-far", far)
    unmount()

    // A search that leaves the other one out hides it from the list as well,
    // and the words stay when it is opened from here.
    elsewhereRows.push(dmSession)
    renderMerged([dmSession], { onSelect })
    const search = screen.getByLabelText("searchAria")
    fireEvent.change(search, { target: { value: "nothing like it" } })
    await waitFor(() =>
      expect(screen.getByTestId("channel-list-needs-you-elsewhere-trigger")).toHaveTextContent(
        'more:{"count":2}'
      )
    )
    await user.click(screen.getByTestId("channel-list-needs-you-elsewhere-trigger"))
    await user.click(await screen.findByTestId(`channel-list-needs-you-elsewhere-${dmSession.id}`))
    expect(onSelect).toHaveBeenLastCalledWith(dmSession.id, dmSession)
    expect(search).toHaveValue("nothing like it")
  })

  it("nests each squad's sessions under its own collapsible header", async () => {
    const user = userEvent.setup()
    renderMerged([dmSession, baseSession("s-a", { kind: "team", teamId: "t-1", title: "A work" })])
    const alpha = screen.getByTestId("sidebar-scope-t-1")
    expect(within(alpha).getByText("A work")).toBeInTheDocument()
    // The header folds the group through the same persisted collapse map the
    // other axes use (`setGroupCollapsed` is the mock — the fold itself is
    // covered by the store's own tests).
    await user.click(within(alpha).getByTestId("sidebar-scope-toggle-t-1"))
    expect(setGroupCollapsed).toHaveBeenCalledWith("team:t-1", true)
  })

  it("does not repeat the squad's name on the row — the section header and avatar already carry it", () => {
    conversationSidebar = { metadata: ["agent", "model"] }
    renderMerged([dmSession, baseSession("s-a", { kind: "team", teamId: "t-1", title: "A work" })])
    const teamRow = screen.getByText("A work").closest("li")!
    // Three copies of "Alpha" — the section header, its avatar, and the
    // row's detail line — is two too many.
    expect(teamRow.querySelector('[data-metadata-kind="agent"]')).toBeNull()
    expect(teamRow.querySelector('[data-metadata-kind="model"]')).not.toBeNull()
    // A direct row keeps its `agent` detail — the character's name lands
    // nowhere else.
    const dmRow = screen.getByText("Hi Alice").closest("li")!
    expect(dmRow.querySelector('[data-metadata-kind="agent"]')).not.toBeNull()
  })

  it("does not repeat the squad's avatar on rows nested under its scope header", () => {
    renderMerged(
      [
        baseSession("s-a", { kind: "team", teamId: "t-1", title: "A work" }),
        // Pinned floats the row out of the squad group into its own section —
        // no header above it, so the avatar is the only place the identity
        // shows and must stay.
        baseSession("s-p", { kind: "team", teamId: "t-1", title: "Pinned work", pinned: true }),
      ],
      {},
      [
        { id: "t-1", name: "Alpha", avatarEmoji: "🧠" },
        { id: "t-2", name: "Beta" },
      ]
    )
    // Exactly one 🧠 in the group — the collapsible header's. The nested row
    // dropped its copy.
    const alpha = screen.getByTestId("sidebar-scope-t-1")
    expect(within(alpha).getAllByText("🧠")).toHaveLength(1)
    const pinnedRow = screen.getByText("Pinned work").closest("li")!
    expect(within(pinnedRow).getByText("🧠")).toBeInTheDocument()
  })

  it("keeps an empty squad to its one line, and starts its first conversation from it", async () => {
    const onNewTeamConversation = jest.fn()
    const user = userEvent.setup()
    renderMerged([dmSession], { onNewTeamConversation })
    const beta = screen.getByTestId("sidebar-scope-t-2")
    // Nothing to unfold, so the line neither says so nor offers a chevron.
    expect(within(beta).queryByTestId("sidebar-scope-empty-t-2")).toBeNull()
    expect(within(beta).queryByTestId("sidebar-scope-chevron-t-2")).toBeNull()
    expect(beta).not.toHaveTextContent("groupEmpty")
    const head = within(beta).getByTestId("sidebar-scope-toggle-t-2")
    expect(head).not.toHaveAttribute("aria-expanded")
    expect(head).toHaveAttribute("title", 'newConversationIn:{"name":"Beta"}')
    await user.click(head)
    expect(onNewTeamConversation).toHaveBeenCalledWith("t-2")
    expect(setGroupCollapsed).not.toHaveBeenCalled()
    // …and its "+" still offers a new conversation in that scope.
    expect(within(beta).getByTestId("sidebar-scope-new-t-2")).toBeInTheDocument()
  })

  it("heads the direct conversations with a plain label — no fold, no +", () => {
    renderMerged([dmSession])
    const chats = screen.getByTestId("sidebar-scope-chats")
    // A label, not a group header: nothing to fold, nothing to start from —
    // the pinned New chat row is the direct-chat door.
    expect(within(chats).queryByTestId("sidebar-scope-toggle-chats")).toBeNull()
    expect(within(chats).queryByTestId("sidebar-scope-chevron-chats")).toBeNull()
    expect(within(chats).queryByTestId("sidebar-scope-new-chats")).toBeNull()
  })

  it("lets the dates be the direct conversations' headings, each with the scope menu", async () => {
    const day = 24 * 60 * 60 * 1000
    renderMerged([
      baseSession("s-now", { title: "Now", updatedAt: Date.now() }),
      baseSession("s-old", { title: "Old", updatedAt: Date.now() - 200 * day }),
    ])
    const chats = screen.getByTestId("sidebar-scope-chats")
    const labels = within(chats).getAllByTestId(/^sidebar-scope-label-chats/)
    expect(labels).toHaveLength(2)
    expect(labels[0]).toHaveTextContent(/^bucketToday$/)
    for (const label of labels) expect(label.className).toContain("sticky")
    // "Chats" above "Today" would be a heading over a heading.
    expect(chats).not.toHaveTextContent("chatsGroup")
    fireEvent.contextMenu(labels[1]!)
    expect(await screen.findByTestId("sidebar-scope-menu-chats")).toBeInTheDocument()
  })

  it("says an empty Chats group is empty in a line, not a second New button", () => {
    renderMerged([baseSession("s-t", { kind: "team", teamId: "t-1", title: "Team" })])
    const chats = screen.getByTestId("sidebar-scope-chats")
    const line = within(chats).getByTestId("sidebar-scope-empty-chats")
    expect(line).toHaveTextContent("chatsEmpty")
    expect(line.tagName).toBe("P")
  })

  it("caps a long squad at two rows and expands on Show more", async () => {
    const rows = Array.from({ length: 9 }, (_, i) =>
      baseSession(`s-a${i}`, {
        kind: "team",
        teamId: "t-1",
        title: `Alpha ${i}`,
        updatedAt: i, // oldest first, so the cap cuts the tail predictably
      })
    )
    const user = userEvent.setup()
    renderMerged(rows)
    const alpha = screen.getByTestId("sidebar-scope-t-1")
    // 9 rows → the two newest shown, seven behind the expander.
    expect(within(alpha).getByTestId("sidebar-scope-more-t-1")).toHaveTextContent(
      'groupShowMore:{"count":7}'
    )
    expect(within(alpha).queryByText("Alpha 0")).toBeNull()
    await user.click(within(alpha).getByTestId("sidebar-scope-more-t-1"))
    expect(within(alpha).getByText("Alpha 0")).toBeInTheDocument()
    expect(within(alpha).getByTestId("sidebar-scope-more-t-1")).toHaveTextContent("groupShowLess")
    await user.click(within(alpha).getByTestId("sidebar-scope-more-t-1"))
    expect(within(alpha).queryByText("Alpha 0")).toBeNull()
  })

  it("caps Chats at four rows and labels the expander Show all", async () => {
    const rows = Array.from({ length: 9 }, (_, i) =>
      baseSession(`s-dm${i}`, { title: `DM ${i}`, updatedAt: i })
    )
    const user = userEvent.setup()
    renderMerged(rows)
    const chats = screen.getByTestId("sidebar-scope-chats")
    // 9 rows → the four newest shown, and the expander names the total.
    expect(within(chats).getByTestId("sidebar-scope-more-chats")).toHaveTextContent(
      'groupShowAll:{"count":9}'
    )
    expect(within(chats).queryByText("DM 0")).toBeNull()
    await user.click(within(chats).getByTestId("sidebar-scope-more-chats"))
    expect(within(chats).getByText("DM 0")).toBeInTheDocument()
    expect(within(chats).getByTestId("sidebar-scope-more-chats")).toHaveTextContent("groupShowLess")
    // Expanded, the same control sticks to the foot of the section, so it
    // never ends up under the whole history.
    const collapse = within(chats).getByTestId("sidebar-scope-more-chats")
    expect(collapse).toHaveClass("sticky", "bottom-0")
    await user.click(collapse)
    expect(within(chats).queryByText("DM 0")).toBeNull()
    expect(within(chats).getByTestId("sidebar-scope-more-chats")).toHaveTextContent(
      'groupShowAll:{"count":9}'
    )
  })

  describe("inside the archive (ADR-0213)", () => {
    beforeEach(() => {
      channelListView = "archived"
      setGroupCollapsed.mockClear()
    })

    it("lists the whole archive — no preview caps, so Select all means all of it", () => {
      const rows = Array.from({ length: 9 }, (_, i) =>
        baseSession(`s-dm${i}`, { title: `DM ${i}`, updatedAt: i, archivedAt: 1 })
      )
      renderMerged(rows)
      const chats = screen.getByTestId("sidebar-scope-chats")
      expect(within(chats).queryByTestId("sidebar-scope-more-chats")).toBeNull()
      expect(within(chats).getByText("DM 0")).toBeInTheDocument()
      expect(within(chats).getByText("DM 8")).toBeInTheDocument()
    })

    it("draws no new-conversation control on a squad header", () => {
      renderMerged([
        baseSession("s-t", { kind: "team", teamId: "t-1", title: "Team", archivedAt: 1 }),
      ])
      const squad = screen.getByTestId("sidebar-scope-t-1")
      expect(within(squad).queryByTestId("sidebar-scope-new-t-1")).toBeNull()
    })

    it("stores a fold made in the archive apart from the active list's", async () => {
      const user = userEvent.setup()
      renderMerged([
        baseSession("s-t", { kind: "team", teamId: "t-1", title: "Team", archivedAt: 1 }),
      ])
      await user.click(screen.getByTestId("sidebar-scope-toggle-t-1"))
      expect(setGroupCollapsed).toHaveBeenCalledWith("archived:team:t-1", expect.any(Boolean))
    })
  })

  it("never caps away the open conversation — it keeps a row under its group", async () => {
    const rows = Array.from({ length: 9 }, (_, i) =>
      baseSession(`s-dm${i}`, { title: `DM ${i}`, updatedAt: i })
    )
    const user = userEvent.setup()
    // DM 1 is old: well past the four newest the Chats preview shows. Opened
    // from search, a link or ⌘K, it used to have no row anywhere.
    renderMerged(rows, { activeSessionId: "s-dm1" })
    const chats = screen.getByTestId("sidebar-scope-chats")
    const open = within(chats).getByText("DM 1").closest("li")!
    expect(open).toHaveClass("bg-accent")
    // Still behind the cut: everything else that is older.
    expect(within(chats).queryByText("DM 0")).toBeNull()
    expect(within(chats).queryByText("DM 2")).toBeNull()
    // The expander still names the whole group.
    expect(within(chats).getByTestId("sidebar-scope-more-chats")).toHaveTextContent(
      'groupShowAll:{"count":9}'
    )
    // Arrow keys walk what is on screen — the kept row included.
    const titles = within(chats)
      .getAllByRole("button")
      .map((button) => button.getAttribute("data-session-row-select"))
      .filter(Boolean)
    expect(titles).toEqual(["s-dm8", "s-dm7", "s-dm6", "s-dm5", "s-dm1"])
    await user.click(within(chats).getByTestId("sidebar-scope-more-chats"))
    expect(within(chats).getByText("DM 0")).toBeInTheDocument()
  })

  it("selects a whole group from its header, rows past the Show-more cut included", async () => {
    const rows = Array.from({ length: 9 }, (_, i) =>
      baseSession(`s-dm${i}`, { title: `DM ${i}`, updatedAt: i })
    )
    renderMerged(rows)
    const chats = screen.getByTestId("sidebar-scope-chats")
    expect(within(chats).queryByText("DM 0")).toBeNull()
    fireEvent.contextMenu(screen.getByTestId("sidebar-scope-label-chats"))
    fireEvent.click(await screen.findByTestId("sidebar-guild-menu-select-dm"))
    // The cap lifts so every selected row is on screen to be acted on.
    expect(await within(chats).findByText("DM 0")).toBeInTheDocument()
    expect(screen.getByTestId("channel-list-bulk-count")).toHaveTextContent(
      'selectedCount:{"count":9}'
    )
  })

  it("greys out selecting an empty squad", async () => {
    renderMerged([dmSession])
    fireEvent.contextMenu(screen.getByTestId("sidebar-scope-toggle-t-1"))
    const menu = await screen.findByTestId("sidebar-scope-menu-t-1")
    expect(within(menu).getByTestId("sidebar-guild-menu-select-t-1")).toHaveAttribute(
      "data-disabled"
    )
  })

  it("gives the Chats label the same scope menu the squad headers carry, minus New", async () => {
    renderMerged([dmSession])
    fireEvent.contextMenu(screen.getByTestId("sidebar-scope-label-chats"))
    const menu = await screen.findByTestId("sidebar-scope-menu-chats")
    expect(within(menu).getByTestId("sidebar-guild-menu-mark-read-dm")).toBeInTheDocument()
    // Chats is not one of the squads: nothing to reorder or manage.
    expect(within(menu).queryByTestId("sidebar-guild-menu-move-up-dm")).toBeNull()
    // ADR-0270 §5: right-click starts nothing.
    expect(within(menu).queryByTestId("sidebar-guild-menu-new-dm")).toBeNull()
  })

  it("greys out Move up on the first squad header and Move down on the last", async () => {
    renderMerged([dmSession])
    fireEvent.contextMenu(screen.getByTestId("sidebar-scope-toggle-t-1"))
    const first = await screen.findByTestId("sidebar-scope-menu-t-1")
    expect(within(first).getByTestId("sidebar-guild-menu-move-up-t-1")).toHaveAttribute(
      "data-disabled"
    )
    expect(within(first).getByTestId("sidebar-guild-menu-move-down-t-1")).not.toHaveAttribute(
      "data-disabled"
    )
    fireEvent.keyDown(first, { key: "Escape" })
    fireEvent.contextMenu(screen.getByTestId("sidebar-scope-toggle-t-2"))
    const last = await screen.findByTestId("sidebar-scope-menu-t-2")
    expect(within(last).getByTestId("sidebar-guild-menu-move-down-t-2")).toHaveAttribute(
      "data-disabled"
    )
  })

  it("swaps a muted squad's unread pill for the muted glyph and says so", () => {
    act(() => {
      teamOrderSettingsStore.setState({
        settings: { conversationSidebar: { mutedTeamIds: ["t-1"] } } as never,
      })
    })
    renderMerged([baseSession("s-a", { kind: "team", teamId: "t-1", title: "A work" })])
    expect(screen.getByTestId("sidebar-scope-muted-t-1")).toBeInTheDocument()
    expect(screen.queryByTestId("sidebar-scope-unread-t-1")).toBeNull()
    expect(screen.getByTestId("sidebar-scope-toggle-t-1")).toHaveAttribute(
      "aria-label",
      expect.stringContaining("teamMuted")
    )
    // Unmuted squads keep their pill slot.
    expect(screen.queryByTestId("sidebar-scope-muted-t-2")).toBeNull()
    act(() => {
      teamOrderSettingsStore.setState({ settings: {} as never })
    })
  })

  // ADR-0270 §3: the expanded sidebar draws the chosen grouping too.
  it("groups by group chat by default and offers date headings inside each one", async () => {
    const user = userEvent.setup()
    renderMerged([dmSession])
    expect(screen.getByTestId("sidebar-scope-t-1")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "listActions" }))
    await openMenuSection("group")
    expect(await screen.findByTestId("channel-list-group-date-headings")).toBeInTheDocument()
    expect(screen.getByTestId("channel-list-group-team")).toBeInTheDocument()
  })

  it("draws another grouping when one is chosen, with no scope tree", async () => {
    conversationSidebar = { groupBy: "date" }
    const user = userEvent.setup()
    renderMerged([
      dmSession,
      baseSession("s-a", { kind: "team", teamId: "t-1", title: "Alpha work" }),
    ])
    expect(screen.queryByTestId("sidebar-scope-t-1")).toBeNull()
    expect(screen.getByText("Alpha work")).toBeInTheDocument()
    expect(screen.getByText("bucketOlder")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "listActions" }))
    await openMenuSection("group")
    expect(await screen.findByTestId("channel-list-group-date")).toBeInTheDocument()
    expect(screen.queryByTestId("channel-list-group-date-headings")).toBeNull()
  })

  it("shows the tail instead of an expander when only a row or two would hide", () => {
    // Squad cap is two + a two-row tolerance → four rows just render.
    const rows = Array.from({ length: 4 }, (_, i) =>
      baseSession(`s-a${i}`, { kind: "team", teamId: "t-1", title: `Alpha ${i}`, updatedAt: i })
    )
    renderMerged(rows)
    const alpha = screen.getByTestId("sidebar-scope-t-1")
    expect(within(alpha).queryByTestId("sidebar-scope-more-t-1")).toBeNull()
    expect(within(alpha).getByText("Alpha 0")).toBeInTheDocument()
  })

  it("reorders squads by dragging a group header inside the list's drag context", () => {
    const save = jest.fn(async () => {})
    act(() => {
      teamOrderSettingsStore.setState({ settings: {} as never, save: save as never })
    })
    renderMerged([dmSession])
    // Squad headers are a second draggable `type` inside the conversation
    // list's own context — the same one the rows drag in.
    act(() => {
      mockDragEnd?.({
        active: { id: "t-2", data: { current: { type: "team", teamId: "t-2" } } },
        over: { id: "t-1", data: { current: { type: "team", teamId: "t-1" } } },
      })
    })
    expect(save).toHaveBeenCalledWith({
      conversationSidebar: { teamOrder: ["t-2", "t-1"] },
    })
  })

  it("keeps Chats first even when a squad outranks it in activity", () => {
    renderMerged([
      baseSession("s-new", { kind: "team", teamId: "t-1", title: "New", updatedAt: 100 }),
      dmSession,
    ])
    const chats = screen.getByTestId("sidebar-scope-chats")
    const alpha = screen.getByTestId("sidebar-scope-t-1")
    expect(chats.compareDocumentPosition(alpha) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("omits the Squads label and Create team row while browsing the archive", () => {
    channelListView = "archived"
    // Archived rows still group by scope — only the active-view furniture
    // (the micro-label, the create affordance) stands down.
    renderMerged([
      baseSession("s-old", { title: "Old chat", archivedAt: 1 }),
      baseSession("s-old-team", { kind: "team", teamId: "t-1", title: "Old team", archivedAt: 1 }),
    ])
    expect(screen.queryByTestId("sidebar-teams-label")).toBeNull()
    expect(screen.queryByTestId("sidebar-guild-create-team")).toBeNull()
    expect(screen.getByTestId("sidebar-scope-chats")).toBeInTheDocument()
    expect(screen.getByTestId("sidebar-scope-t-1")).toBeInTheDocument()
  })

  describe("date headings inside each group", () => {
    const DAY_MS = 86_400_000
    const squadRows = () => {
      const now = Date.now()
      return [
        baseSession("s-fresh", { kind: "team", teamId: "t-1", title: "Fresh", updatedAt: now }),
        baseSession("s-fresh2", {
          kind: "team",
          teamId: "t-1",
          title: "Fresh 2",
          updatedAt: now - 1,
        }),
        baseSession("s-stale", {
          kind: "team",
          teamId: "t-1",
          title: "Stale",
          updatedAt: now - 90 * DAY_MS,
        }),
      ]
    }
    const runOf = (key: string) => screen.getByTestId(`sidebar-date-run-${key}`)

    it("splits a squad's rows under Today / Older labels by default", () => {
      renderMerged(squadRows())
      const alpha = screen.getByTestId("sidebar-scope-t-1")
      const today = within(alpha).getByTestId("sidebar-date-run-team:t-1/date:today")
      expect(today).toHaveAttribute("role", "group")
      expect(today).toHaveAttribute("aria-label", "bucketToday")
      expect(within(today).getByText("Fresh")).toBeInTheDocument()
      expect(within(today).getByText("Fresh 2")).toBeInTheDocument()
      const older = runOf("team:t-1/date:older")
      expect(within(older).getByText("Stale")).toBeInTheDocument()
      expect(today.compareDocumentPosition(older) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it("draws only the headers the capped preview's rows sit under", () => {
      const now = Date.now()
      renderMerged([
        ...Array.from({ length: 2 }, (_, i) =>
          baseSession(`s-t${i}`, {
            kind: "team",
            teamId: "t-1",
            title: `Today ${i}`,
            updatedAt: now - i,
          })
        ),
        ...Array.from({ length: 5 }, (_, i) =>
          baseSession(`s-o${i}`, {
            kind: "team",
            teamId: "t-1",
            title: `Old ${i}`,
            updatedAt: now - 90 * DAY_MS - i,
          })
        ),
      ])
      const alpha = screen.getByTestId("sidebar-scope-t-1")
      expect(within(alpha).getByTestId("sidebar-date-run-team:t-1/date:today")).toBeInTheDocument()
      expect(within(alpha).queryByTestId("sidebar-date-run-team:t-1/date:older")).toBeNull()
      expect(within(alpha).getByTestId("sidebar-scope-more-t-1")).toHaveTextContent(
        'groupShowMore:{"count":5}'
      )
    })

    it("leaves groups unsplit when the preference is off", () => {
      conversationSidebar = { teamDateHeadings: false }
      renderMerged(squadRows())
      const alpha = screen.getByTestId("sidebar-scope-t-1")
      expect(within(alpha).getByText("Stale")).toBeInTheDocument()
      expect(document.querySelector('[data-testid^="sidebar-date-run-"]')).toBeNull()
    })

    it("leaves groups unsplit under a sort with no date axis", () => {
      conversationSidebar = { sortBy: "title" }
      renderMerged(squadRows())
      expect(document.querySelector('[data-testid^="sidebar-date-run-"]')).toBeNull()
    })

    it("reorders inside one run, tagged with the run's key", () => {
      const onReorderSessions = jest.fn(() => Promise.resolve(true))
      renderMerged(squadRows(), { onReorderSessions })
      act(() => {
        mockDragEnd?.({
          active: { id: "s-fresh2", data: { current: { type: "session", folderId: null } } },
          over: { id: "s-fresh", data: { current: { type: "session", folderId: null } } },
          activatorEvent: new MouseEvent("pointerdown"),
        })
      })
      expect(onReorderSessions).toHaveBeenCalledWith(["s-fresh2", "s-fresh"], "team:t-1/date:today")
    })

    it("refuses a drop into another run — a row's run follows its date", () => {
      const onReorderSessions = jest.fn(() => Promise.resolve(true))
      renderMerged(squadRows(), { onReorderSessions })
      act(() => {
        mockDragEnd?.({
          active: { id: "s-stale", data: { current: { type: "session", folderId: null } } },
          over: { id: "s-fresh", data: { current: { type: "session", folderId: null } } },
          activatorEvent: new MouseEvent("pointerdown"),
        })
      })
      expect(onReorderSessions).not.toHaveBeenCalled()
    })

    it("lets a squad header land on a row inside another squad's run", () => {
      const save = jest.fn(async () => {})
      act(() => {
        teamOrderSettingsStore.setState({ settings: {} as never, save: save as never })
      })
      renderMerged([
        ...squadRows(),
        baseSession("s-beta", {
          kind: "team",
          teamId: "t-2",
          title: "Beta work",
          updatedAt: Date.now(),
        }),
      ])
      act(() => {
        mockDragEnd?.({
          active: { id: "t-2", data: { current: { type: "team", teamId: "t-2" } } },
          over: { id: "s-stale", data: { current: { type: "session", folderId: null } } },
        })
      })
      expect(save).toHaveBeenCalledWith({
        conversationSidebar: { teamOrder: ["t-2", "t-1"] },
      })
      act(() => {
        teamOrderSettingsStore.setState({ settings: {} as never })
      })
    })

    it("offers the switch in the group-by menu and saves it", async () => {
      conversationSidebar = {}
      const user = userEvent.setup()
      renderMerged([dmSession])
      await user.click(screen.getByRole("button", { name: "listActions" }))
      await openMenuSection("group")
      const toggle = await screen.findByTestId("channel-list-group-date-headings")
      expect(toggle).toHaveAttribute("aria-checked", "true")
      expect(screen.queryByTestId("channel-list-group-date-headings-note")).toBeNull()
      await pick(toggle)
      expect(saveSettings).toHaveBeenCalledWith({
        conversationSidebar: { teamDateHeadings: false },
      })
    })

    it("greys the switch out and says why under a sort with no dates", async () => {
      conversationSidebar = { sortBy: "unread" }
      const user = userEvent.setup()
      renderMerged([dmSession])
      await user.click(screen.getByRole("button", { name: "listActions" }))
      await openMenuSection("group")
      expect(await screen.findByTestId("channel-list-group-date-headings")).toHaveAttribute(
        "data-disabled"
      )
      expect(screen.getByTestId("channel-list-group-date-headings-note")).toHaveTextContent(
        "groupBy.teamDateHeadingsSortNote"
      )
    })
  })
})

describe("drop animation, settle mark and list telemetry", () => {
  const listProps = {
    activeSessionId: null,
    onSelect: jest.fn(),
    onNewDirect: jest.fn(),
    onNewTeamConversation: jest.fn(),
    onDelete: jest.fn(),
    onRename: jest.fn(),
  }
  const rowTitles = (container: HTMLElement) =>
    Array.from(container.querySelectorAll("li[data-density]")).map((li) =>
      li.textContent?.includes("First")
        ? "First"
        : li.textContent?.includes("Second")
          ? "Second"
          : "?"
    )
  const dropSecondOnFirst = () =>
    act(() => {
      mockDragEnd?.({
        active: {
          id: "second",
          data: { current: { type: "session", folderId: null } },
          rect: { current: { initial: null, translated: null } },
        },
        over: { id: "first", data: { current: { type: "session", folderId: null } } },
        activatorEvent: new MouseEvent("pointerdown"),
        collisions: null,
        delta: { x: 0, y: 0 },
      })
    })

  test("a drop reorders the rows in the same tick, marks the moved row, and yields to the store once it carries the order", () => {
    conversationSidebar = { groupBy: "date" }
    callQueue.push(characters, [], undefined)
    const onReorderSessions = jest.fn(() => Promise.resolve())
    const now = Date.now()
    const first = baseSession("first", { title: "First", updatedAt: now })
    const second = baseSession("second", { title: "Second", updatedAt: now - 1 })
    const { container, rerender } = render(
      <ChannelList
        {...listProps}
        sessions={[first, second]}
        onReorderSessions={onReorderSessions}
      />
    )
    expect(rowTitles(container)).toEqual(["First", "Second"])

    dropSecondOnFirst()

    // Projected before the live query has said anything.
    expect(rowTitles(container)).toEqual(["Second", "First"])
    expect(onReorderSessions).toHaveBeenCalledWith(["second", "first"], "date:today")
    // The moved row carries the landing mark, the other one does not.
    const settled = container.querySelector("li[data-settled]")
    expect(settled?.textContent).toContain("Second")
    expect(settled?.querySelector('[data-testid="jump-flash"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-testid="jump-flash"]')).toHaveLength(1)
    expect(listTelemetry.trackConversationReordered).toHaveBeenCalledWith({
      sectionKey: "date:today",
      before: ["first", "second"],
      after: ["second", "first"],
      via: "pointer",
    })

    // The store catches up with the persisted manual order: still the same
    // picture, now backed by the model rather than the projection.
    rerender(
      <ChannelList
        {...listProps}
        sessions={[
          { ...first, manualOrder: 1, manualOrderSection: "date:today" },
          { ...second, manualOrder: 0, manualOrderSection: "date:today" },
        ]}
        onReorderSessions={onReorderSessions}
      />
    )
    expect(rowTitles(container)).toEqual(["Second", "First"])

    // A later, unrelated store change is the model's to show — the projection
    // was released and does not re-apply.
    rerender(
      <ChannelList
        {...listProps}
        sessions={[
          { ...first, manualOrder: 0, manualOrderSection: "date:today" },
          { ...second, manualOrder: 1, manualOrderSection: "date:today" },
        ]}
        onReorderSessions={onReorderSessions}
      />
    )
    expect(rowTitles(container)).toEqual(["First", "Second"])
  })

  test("a keyboard drop is reported as such", () => {
    conversationSidebar = { groupBy: "date" }
    callQueue.push(characters, [], undefined)
    const now = Date.now()
    render(
      <ChannelList
        {...listProps}
        sessions={[
          baseSession("first", { title: "First", updatedAt: now }),
          baseSession("second", { title: "Second", updatedAt: now - 1 }),
        ]}
        onReorderSessions={jest.fn()}
      />
    )
    act(() => {
      mockDragEnd?.({
        active: { id: "second", data: { current: { type: "session", folderId: null } } },
        over: { id: "first", data: { current: { type: "session", folderId: null } } },
        activatorEvent: new KeyboardEvent("keydown", { key: " " }),
      })
    })
    expect(listTelemetry.trackConversationReordered).toHaveBeenCalledWith(
      expect.objectContaining({ via: "keyboard" })
    )
  })

  test("the projection is dropped when the store moves somewhere else", () => {
    conversationSidebar = { groupBy: "date" }
    callQueue.push(characters, [], undefined)
    const now = Date.now()
    const first = baseSession("first", { title: "First", updatedAt: now })
    const second = baseSession("second", { title: "Second", updatedAt: now - 1 })
    const { container, rerender } = render(
      <ChannelList {...listProps} sessions={[first, second]} onReorderSessions={jest.fn()} />
    )
    dropSecondOnFirst()
    expect(rowTitles(container)).toEqual(["Second", "First"])
    // A third conversation lands in the bucket before the write does: the
    // snapshot no longer holds, so the list shows the store's truth.
    rerender(
      <ChannelList
        {...listProps}
        sessions={[first, second, baseSession("third", { title: "Third", updatedAt: now - 2 })]}
        onReorderSessions={jest.fn()}
      />
    )
    expect(rowTitles(container)).toEqual(["First", "Second", "?"])
  })

  test("a rejected persist releases the projection instead of showing an order that never landed", async () => {
    conversationSidebar = { groupBy: "date" }
    callQueue.push(characters, [], undefined)
    const now = Date.now()
    const first = baseSession("first", { title: "First", updatedAt: now })
    const second = baseSession("second", { title: "Second", updatedAt: now - 1 })
    const { container } = render(
      <ChannelList
        {...listProps}
        sessions={[first, second]}
        onReorderSessions={jest.fn(() => Promise.reject(new Error("quota")))}
      />
    )
    dropSecondOnFirst()
    expect(rowTitles(container)).toEqual(["Second", "First"])
    await waitFor(() => expect(rowTitles(container)).toEqual(["First", "Second"]))
    // The action boundary reports the failure (and toasts it); the list then
    // lets go of its projection.
    expect(logWarn).toHaveBeenCalledWith(
      "session write failed",
      expect.objectContaining({ action: "reorder", error: expect.stringContaining("quota") })
    )
    expect(logWarn).toHaveBeenCalledWith("channel-list reorder persist failed")
  })

  test("a pointer-following clone of the dragged row is shown while a drag is active", () => {
    conversationSidebar = { groupBy: "date" }
    callQueue.push(characters, [], undefined)
    const now = Date.now()
    render(
      <ChannelList
        {...listProps}
        sessions={[
          baseSession("first", { title: "First", updatedAt: now }),
          baseSession("second", { title: "Second", updatedAt: now - 1 }),
        ]}
        onReorderSessions={jest.fn()}
      />
    )
    expect(screen.queryByTestId("conversation-drag-overlay")).toBeNull()
    act(() => {
      mockDragStart?.({ active: { id: "second", data: { current: { type: "session" } } } })
    })
    const overlay = screen.getByTestId("conversation-drag-overlay")
    expect(overlay).toHaveTextContent("Second")
    // The clone is a picture: no grip to grab, no landing mark.
    expect(overlay.querySelector('[data-testid="jump-flash"]')).toBeNull()
    act(() => mockDragCancel?.())
    expect(screen.queryByTestId("conversation-drag-overlay")).toBeNull()
  })

  test("opening a conversation is tracked by how it was opened", async () => {
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        {...listProps}
        sessions={[baseSession("s-a", { title: "Alpha", updatedAt: 30 })]}
      />
    )
    await user.click(screen.getByText("Alpha"))
    expect(listTelemetry.trackConversationOpened).toHaveBeenCalledWith("s-a", "click")
    const list = screen.getByTestId("channel-list-keyboard-root")
    list.focus()
    await user.keyboard("{ArrowDown}{Enter}")
    expect(listTelemetry.trackConversationOpened).toHaveBeenCalledWith("s-a", "keyboard")
  })

  test("view switches, section toggles, display options and new chats are tracked", async () => {
    conversationSidebar = { groupBy: "workspace" }
    useProjectStore.setState({
      projects: [
        { id: "w1", name: "Alpha" },
        { id: "w2", name: "Beta" },
      ] as unknown as Project[],
      activeProjectId: "w1",
      loaded: true,
    } as never)
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        {...listProps}
        sessions={[
          baseSession("a", { title: "A", projectId: "w1", updatedAt: 30 }),
          baseSession("b", { title: "B", projectId: "w2", updatedAt: 20 }),
        ]}
        onArchive={jest.fn()}
        onUnarchive={jest.fn()}
      />
    )
    await user.click(screen.getByRole("button", { name: "Beta" }))
    expect(listTelemetry.trackConversationSectionToggled).toHaveBeenCalledWith(
      "workspace:w2",
      false
    )
    await user.click(screen.getByRole("button", { name: "archivedToggle" }))
    expect(listTelemetry.trackConversationViewChanged).toHaveBeenCalledWith("archived")
    await user.click(screen.getAllByRole("button", { name: "newChat" })[0])
    expect(listTelemetry.trackConversationCreated).toHaveBeenCalledWith("direct")
  })

  test("row and bulk actions are tracked with their size", async () => {
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    const onArchive = jest.fn()
    const onBulkDelete = jest.fn()
    render(
      <ChannelList
        {...listProps}
        sessions={[
          baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
          baseSession("s-b", { title: "Bravo", updatedAt: 20 }),
        ]}
        onArchive={onArchive}
        onBulkDelete={onBulkDelete}
      />
    )
    await user.keyboard("{Control>}")
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    await user.click(screen.getByRole("button", { name: /Bravo/ }))
    await user.keyboard("{/Control}")
    await user.click(screen.getByRole("button", { name: "delete" }))
    const dialog = await screen.findByRole("alertdialog")
    const dialogDelete = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "delete"
    )
    if (!dialogDelete) throw new Error("expected destructive button")
    await user.click(dialogDelete)
    expect(onBulkDelete).toHaveBeenCalledWith(["s-a", "s-b"])
    expect(listTelemetry.trackConversationRowAction).toHaveBeenCalledWith("delete", 2)
  })

  test("a settled search is reported once per query, by length only", async () => {
    callQueue.push(characters, [], undefined)
    const user = userEvent.setup()
    render(
      <ChannelList
        {...listProps}
        sessions={[
          baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
          baseSession("s-b", { title: "Bravo", updatedAt: 20 }),
        ]}
      />
    )
    await user.type(screen.getByRole("searchbox"), "Al")
    await waitFor(() =>
      expect(listTelemetry.trackConversationSearched).toHaveBeenCalledWith({
        scope: "title",
        query: "Al",
        resultCount: 1,
        truncated: false,
      })
    )
    expect(listTelemetry.trackConversationSearched).toHaveBeenCalledTimes(1)
  })
})

describe("sidebar audit: render cost and wiring", () => {
  // Stable live-query answers: in the app a live query hands back the same
  // array until its table changes, and the rows' memo depends on that.
  const NO_STATES: never[] = []
  const NO_TEAMS: Team[] = []
  const handlers = {
    activeSessionId: null,
    onSelect: jest.fn(),
    onNewDirect: jest.fn(),
    onNewTeamConversation: jest.fn(),
    onDelete: jest.fn(),
    onRename: jest.fn(),
  }
  function seed(states: unknown = NO_STATES, teams: unknown = NO_TEAMS) {
    callQueue.length = 0
    for (let i = 0; i < 40; i++) callQueue.push(characters, states, teams)
  }
  function renderMergedRail(
    sessions: ChatSession[],
    extra: Partial<Parameters<typeof ChannelList>[0]> = {},
    states: unknown = NO_STATES,
    teams: unknown = NO_TEAMS
  ) {
    seed(states, teams)
    return render(
      <TitleBarOutletsProvider>
        <StartOutlet />
        <TitleBarProjectionScope enabled>
          <ChannelList sessions={sessions} {...handlers} {...extra} />
        </TitleBarProjectionScope>
      </TitleBarOutletsProvider>
    )
  }
  const titlesRendered = () => new Set(mockTitleRenders.mock.calls.map(([title]) => title))

  test("a session that changed re-renders its own row and no other", () => {
    // What a streamed message does: one row gets a new object, the others keep
    // theirs (`useSessions` shares them across emissions).
    conversationSidebar = { groupBy: "none" }
    seed()
    const a = baseSession("s-a", { title: "Alpha", updatedAt: 30 })
    const b = baseSession("s-b", { title: "Beta", updatedAt: 20 })
    const c = baseSession("s-c", { title: "Gamma", updatedAt: 10 })
    const { rerender } = render(<ChannelList sessions={[a, b, c]} {...handlers} />)
    mockTitleRenders.mockClear()
    const streamed = { ...b, lastMessageAt: 25, lastMessagePreview: "partial reply" }
    rerender(<ChannelList sessions={[a, streamed, c]} {...handlers} />)
    expect(titlesRendered()).toEqual(new Set(["Beta"]))
  })

  test("the pointer crossing the list and the search field waking re-render no row", () => {
    conversationSidebar = { groupBy: "none" }
    seed()
    const { container } = render(
      <ChannelList
        sessions={[
          baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
          baseSession("s-b", { title: "Beta", updatedAt: 20 }),
        ]}
        {...handlers}
      />
    )
    mockTitleRenders.mockClear()
    const scroller = container.querySelector("[data-slot=scroll-area]")!
    fireEvent.mouseEnter(scroller)
    fireEvent.mouseLeave(scroller)
    act(() => screen.getByLabelText("searchAria").focus())
    act(() => screen.getByLabelText("searchAria").blur())
    expect(mockTitleRenders).not.toHaveBeenCalled()
  })

  test("the hairline under the pinned strip follows only the list viewport's scroll", () => {
    // `scroll` does not bubble; the old `onScroll` on the ScrollArea root never
    // fired, so the hairline never appeared.
    const { container } = renderMergedRail([dmSession])
    const strip = screen.getByTestId("channel-list-pinned-strip")
    expect(strip).not.toHaveAttribute("data-scrolled")
    const viewport = container.querySelector<HTMLElement>("[data-slot=scroll-area-viewport]")!
    Object.defineProperty(viewport, "scrollTop", { configurable: true, value: 40 })
    fireEvent.scroll(viewport)
    expect(strip).toHaveAttribute("data-scrolled", "true")
    Object.defineProperty(viewport, "scrollTop", { configurable: true, value: 0 })
    fireEvent.scroll(viewport)
    expect(strip).not.toHaveAttribute("data-scrolled")
  })

  test("pins the merged rail's search row and bulk bar above the list scroll", () => {
    renderMergedRail([
      baseSession("s-a", { title: "Alpha", updatedAt: 30 }),
      baseSession("s-b", { title: "Beta", updatedAt: 20 }),
    ])
    const strip = screen.getByTestId("channel-list-pinned-strip")
    const sticky = screen.getByTestId("channel-list-sticky-chrome")
    expect(strip).toHaveClass("max-h-[55%]", "shrink-0")
    expect(strip).toContainElement(sticky)
    expect(strip).toContainElement(screen.getByTestId("channel-list-top-row"))
    // Outside the list viewport so only the conversation list scrolls.
    expect(sticky.closest("[data-slot=scroll-area-viewport]")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Beta/ }), { ctrlKey: true })
    expect(sticky).toContainElement(screen.getByRole("toolbar"))
  })

  test("the folder header is itself the drop target, so it can stick", () => {
    seed()
    render(
      <ChannelList
        sessions={[baseSession("in-folder", { title: "Inside work", folderId: "f1" })]}
        {...handlers}
        folders={[workFolder]}
        onAssignToFolder={jest.fn()}
      />
    )
    const header = mockDroppableNodes.get("folder:f1")!
    // A sticky element only sticks inside its parent; the drop target used to
    // be a wrapper exactly the header's height around it.
    expect(header.className).toContain("sticky")
    expect(header).toContainElement(screen.getByRole("button", { name: "Work" }))
    expect(header).not.toContainElement(screen.getByText("Inside work"))
  })

  test("scope headers count the unread conversations under them, from the list's own read", () => {
    const squads = [{ id: "t-1", name: "Alpha" }]
    renderMergedRail(
      [
        baseSession("s-a", { kind: "team", teamId: "t-1", title: "A work" }),
        baseSession("s-b", { kind: "team", teamId: "t-1", title: "B work" }),
        baseSession("s-archived", {
          kind: "team",
          teamId: "t-1",
          title: "Old",
          archivedAt: 1,
        } as Partial<ChatSession>),
      ],
      {},
      [
        { sessionId: "s-a", unreadCount: 3 },
        { sessionId: "s-b", unreadCount: 1 },
        { sessionId: "s-archived", unreadCount: 5 },
      ],
      squads
    )
    // Two unread conversations (archived ones never count), while the shared
    // `useGuildUnread` stub says zero — the header no longer runs its own read.
    expect(screen.getByTestId("sidebar-scope-unread-t-1")).toHaveTextContent("2")
  })

  test("files a multi-selection through the batch writer in one call", async () => {
    const user = userEvent.setup()
    const onBulkAssignToFolder = jest.fn(async () => {})
    const onAssignToFolder = jest.fn()
    conversationSidebar = { groupBy: "none" }
    seed()
    render(
      <ChannelList
        sessions={[
          baseSession("s-a", { title: "Alpha", updatedAt: 30, projectId: "p" }),
          baseSession("s-b", { title: "Beta", updatedAt: 20, projectId: "p" }),
        ]}
        {...handlers}
        folders={[workFolder]}
        onAssignToFolder={onAssignToFolder}
        onBulkAssignToFolder={onBulkAssignToFolder}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Beta/ }), { ctrlKey: true })
    await user.click(screen.getByTestId("channel-list-bulk-move-to-folder"))
    await user.click(screen.getByTestId("channel-list-bulk-folder-f1"))
    expect(onBulkAssignToFolder).toHaveBeenCalledTimes(1)
    expect(onBulkAssignToFolder).toHaveBeenCalledWith(["s-a", "s-b"], "f1")
    expect(onAssignToFolder).not.toHaveBeenCalled()
  })
})

describe("managing conversations", () => {
  const alpha = baseSession("s-a", { title: "Alpha", updatedAt: 30 })
  const bravo = baseSession("s-b", { title: "Bravo", updatedAt: 20 })
  const charlie = baseSession("s-c", { title: "Charlie", updatedAt: 10 })

  function renderList(extra: Partial<React.ComponentProps<typeof ChannelList>> = {}) {
    callQueue.push(characters, [], undefined)
    const onSelect = jest.fn()
    const utils = render(
      <ChannelList
        sessions={[alpha, bravo, charlie]}
        activeSessionId={null}
        onSelect={onSelect}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        {...extra}
      />
    )
    return { ...utils, onSelect }
  }

  const count = () => screen.getByTestId("channel-list-bulk-count").textContent

  it("enters a selection mode from ⋯ where a click selects instead of opening", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderList()
    expect(screen.queryAllByTestId("session-row-checkbox")).toHaveLength(0)
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByTestId("channel-list-select-mode"))

    // The bar is up before anything is selected, saying how to start.
    expect(await screen.findByRole("toolbar")).toBeInTheDocument()
    expect(count()).toBe("selectHint")
    expect(screen.getAllByTestId("session-row-checkbox")).toHaveLength(3)

    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    await user.click(screen.getByRole("button", { name: /Bravo/ }))
    expect(count()).toBe('selectedCount:{"count":2}')
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    expect(count()).toBe('selectedCount:{"count":1}')
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.getByRole("button", { name: /Bravo/ })).toHaveAttribute("aria-pressed", "true")

    // While a selection is in play the ⋯ entry has nothing left to do — and
    // the Escape that closes the menu is spent on the menu, not the selection.
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    expect(await screen.findByTestId("channel-list-select-mode")).toHaveAttribute("data-disabled")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByTestId("channel-list-select-mode")).toBeNull())
    expect(count()).toBe('selectedCount:{"count":1}')

    await user.click(screen.getByTestId("channel-list-bulk-done"))
    expect(screen.queryByRole("toolbar")).toBeNull()
    expect(screen.queryAllByTestId("session-row-checkbox")).toHaveLength(0)
    // Out of the mode a click opens again.
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    expect(onSelect).toHaveBeenCalledWith("s-a")
  })

  it("leaves the mode on Escape even with nothing selected", async () => {
    const user = userEvent.setup()
    renderList()
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByTestId("channel-list-select-mode"))
    expect(await screen.findByRole("toolbar")).toBeInTheDocument()
    fireEvent.keyDown(screen.getByTestId("channel-list-keyboard-root"), { key: "Escape" })
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("treats a row menu's Select as entering the mode, so the next click adds a row", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderList()
    await user.click(screen.getAllByRole("button", { name: "actionsMenu" })[0]!)
    await user.click(await screen.findByText("select"))
    await user.click(screen.getByRole("button", { name: /Charlie/ }))
    expect(count()).toBe('selectedCount:{"count":2}')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("keeps a modifier selection a gesture: a plain click still opens and drops it", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderList()
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Bravo/ }), { ctrlKey: true })
    expect(screen.getAllByTestId("session-row-checkbox")).toHaveLength(3)
    await user.click(screen.getByRole("button", { name: /Charlie/ }))
    expect(onSelect).toHaveBeenCalledWith("s-c")
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("selects every row on screen, and deselecting all keeps the bar", async () => {
    const user = userEvent.setup()
    renderList()
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Bravo/ }), { ctrlKey: true })
    await user.click(screen.getByTestId("channel-list-bulk-select-all"))
    expect(count()).toBe('selectedCount:{"count":3}')
    await user.click(screen.getByTestId("channel-list-bulk-deselect-all"))
    // Emptied, not dismissed: a modifier selection would otherwise vanish with
    // its last row.
    expect(screen.getByRole("toolbar")).toBeInTheDocument()
    expect(count()).toBe("selectHint")
  })

  it("offers Unpin only to a selection that is all pinned", () => {
    callQueue.push(characters, [], undefined)
    render(
      <ChannelList
        sessions={[{ ...alpha, pinned: true }, { ...bravo, pinned: true }, charlie]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        onBulkSetPinned={jest.fn()}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Bravo/ }), { ctrlKey: true })
    expect(screen.getByRole("button", { name: "unpin" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "pin" })).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /Charlie/ }), { ctrlKey: true })
    expect(screen.getByRole("button", { name: "pin" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "unpin" })).toBeNull()
  })

  it("makes a folder for a selection, files it there, and opens the name", async () => {
    const user = userEvent.setup()
    const made = { id: "f-new", name: "newFolderName", order: 0, createdAt: 0, updatedAt: 0 }
    const onCreateFolder = jest.fn(async () => made)
    const onBulkAssignToFolder = jest.fn(async () => {})
    const handlers = {
      activeSessionId: null,
      onSelect: jest.fn(),
      onNewDirect: jest.fn(),
      onNewTeamConversation: jest.fn(),
      onDelete: jest.fn(),
      onRename: jest.fn(),
      onCreateFolder,
      onAssignToFolder: jest.fn(),
      onBulkAssignToFolder,
      onRenameFolder: jest.fn(),
    }
    callQueue.push(characters, [], undefined)
    const { rerender } = render(
      <ChannelList sessions={[alpha, bravo, charlie]} folders={[]} {...handlers} />
    )
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Bravo/ }), { ctrlKey: true })
    await user.click(screen.getByTestId("channel-list-bulk-move-to-folder"))
    await user.click(await screen.findByTestId("channel-list-bulk-folder-new"))
    await waitFor(() => expect(onBulkAssignToFolder).toHaveBeenCalledWith(["s-a", "s-b"], "f-new"))
    expect(onCreateFolder).toHaveBeenCalledWith("newFolderName")
    // The live query brings the folder and its rows back; its name opens for
    // editing so it does not sit under the placeholder.
    rerender(
      <ChannelList
        sessions={[{ ...alpha, folderId: "f-new" }, { ...bravo, folderId: "f-new" }, charlie]}
        folders={[made as never]}
        {...handlers}
      />
    )
    expect(await screen.findByLabelText("renameFolder")).toHaveFocus()
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("opens the name of a new folder whose row arrived before the request to name it", async () => {
    // The live query can hand the folder over while the create call is still
    // settling; the header has to arm itself late, not only at mount.
    const user = userEvent.setup()
    const made = { id: "f-new", name: "newFolderName", order: 0, createdAt: 0, updatedAt: 0 }
    let resolveCreate: (folder: typeof made) => void = () => {}
    const onCreateFolder = jest.fn(
      () => new Promise<typeof made>((resolve) => (resolveCreate = resolve))
    )
    const handlers = {
      activeSessionId: null,
      onSelect: jest.fn(),
      onNewDirect: jest.fn(),
      onNewTeamConversation: jest.fn(),
      onDelete: jest.fn(),
      onRename: jest.fn(),
      onCreateFolder,
      onAssignToFolder: jest.fn(),
      onBulkAssignToFolder: jest.fn(async () => {}),
      onRenameFolder: jest.fn(),
    }
    callQueue.push(characters, [], undefined)
    const { rerender } = render(
      <ChannelList sessions={[alpha, bravo, charlie]} folders={[]} {...handlers} />
    )
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Bravo/ }), { ctrlKey: true })
    await user.click(screen.getByTestId("channel-list-bulk-move-to-folder"))
    await user.click(await screen.findByTestId("channel-list-bulk-folder-new"))
    rerender(
      <ChannelList sessions={[alpha, bravo, charlie]} folders={[made as never]} {...handlers} />
    )
    // Mounted, not yet asked: a plain header.
    expect(screen.queryByLabelText("renameFolder")).toBeNull()
    await act(async () => resolveCreate(made))
    expect(await screen.findByLabelText("renameFolder")).toHaveFocus()
  })

  it("drops the pin glyph inside Pinned and keeps it in search results", async () => {
    renderList({ sessions: [{ ...alpha, pinned: true }, bravo] })
    const pinnedRow = screen.getByText("Alpha").closest("li")!
    expect(within(pinnedRow).queryByLabelText("pinned")).toBeNull()
    fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: "Alp" } })
    await waitFor(() => expect(screen.queryByText("Bravo")).toBeNull())
    const hit = screen.getByRole("button", { name: /Alp/ }).closest("li")!
    expect(within(hit).getByLabelText("pinned")).toBeInTheDocument()
  })

  it("spends an Escape that closes the delete confirm on the dialog, not the selection", async () => {
    const user = userEvent.setup()
    renderList({ onBulkDelete: jest.fn() })
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Bravo/ }), { ctrlKey: true })
    await user.click(screen.getByRole("button", { name: "delete" }))
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull())
    expect(count()).toBe('selectedCount:{"count":2}')
  })

  it("leaves selection mode when the view changes under it", async () => {
    const user = userEvent.setup()
    renderList({ onArchive: jest.fn(), onUnarchive: jest.fn() })
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByTestId("channel-list-select-mode"))
    expect(await screen.findByRole("toolbar")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "archivedToggle" }))
    expect(screen.queryByRole("toolbar")).toBeNull()
  })

  it("still extends a range with Shift in selection mode", async () => {
    const user = userEvent.setup()
    const { onSelect } = renderList()
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByTestId("channel-list-select-mode"))
    await user.click(screen.getByRole("button", { name: /Alpha/ }))
    fireEvent.click(screen.getByRole("button", { name: /Charlie/ }), { shiftKey: true })
    expect(count()).toBe('selectedCount:{"count":3}')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it("starts a Shift+Arrow range from the row the keyboard is on (audit item 09)", async () => {
    renderList()
    const alpha = screen.getByRole("button", { name: /Alpha/ })
    act(() => alpha.focus())
    fireEvent.keyDown(alpha, { key: "ArrowDown", shiftKey: true })
    await screen.findByRole("toolbar")
    expect(count()).toBe('selectedCount:{"count":2}')
  })

  it("offers nothing to select in an empty list", async () => {
    const user = userEvent.setup()
    renderList({ sessions: [] })
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    expect(await screen.findByTestId("channel-list-select-mode")).toHaveAttribute("data-disabled")
  })

  it("makes a folder for one row from its own menu", async () => {
    const user = userEvent.setup()
    const made = { id: "f-row", name: "newFolderName", order: 0, createdAt: 0, updatedAt: 0 }
    const onCreateFolder = jest.fn(async () => made)
    const onBulkAssignToFolder = jest.fn(async () => {})
    renderList({ folders: [], onCreateFolder, onAssignToFolder: jest.fn(), onBulkAssignToFolder })
    await user.click(screen.getAllByRole("button", { name: "actionsMenu" })[1]!)
    fireEvent.keyDown(await screen.findByTestId("session-row-dropdown-move-folder-s-b"), {
      key: "ArrowRight",
    })
    await user.click(await screen.findByTestId("session-row-dropdown-folder-new-s-b"))
    await waitFor(() => expect(onBulkAssignToFolder).toHaveBeenCalledWith(["s-b"], "f-row"))
    expect(onCreateFolder).toHaveBeenCalledWith("newFolderName")
  })

  it("asks for the name first when a search holds the list (audit item 11)", async () => {
    const user = userEvent.setup()
    const made = { id: "f-row", name: "Launch", order: 0, createdAt: 0, updatedAt: 0 }
    const onCreateFolder = jest.fn(async () => made)
    const onBulkAssignToFolder = jest.fn(async () => {})
    renderList({ folders: [], onCreateFolder, onAssignToFolder: jest.fn(), onBulkAssignToFolder })
    fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: "bravo" } })
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "actionsMenu" })).toHaveLength(1)
    )
    await user.click(screen.getByRole("button", { name: "actionsMenu" }))
    fireEvent.keyDown(await screen.findByTestId("session-row-dropdown-move-folder-s-b"), {
      key: "ArrowRight",
    })
    await user.click(await screen.findByTestId("session-row-dropdown-folder-new-s-b"))
    // Nothing is made until it has a name: the flat results have no folder
    // header to rename it in afterwards.
    const input = await screen.findByTestId("new-folder-name-input")
    expect(onCreateFolder).not.toHaveBeenCalled()
    expect(input).toHaveValue("newFolderName")
    await user.clear(input)
    await user.type(input, "Launch")
    await user.click(screen.getByTestId("new-folder-name-confirm"))
    await waitFor(() => expect(onBulkAssignToFolder).toHaveBeenCalledWith(["s-b"], "f-row"))
    expect(onCreateFolder).toHaveBeenCalledWith("Launch")
    expect(screen.queryByTestId("new-folder-name-dialog")).toBeNull()
  })

  it("asks for the name of a folder made from ⋯ while a search holds the list", async () => {
    const user = userEvent.setup()
    const onCreateFolder = jest.fn(async () => ({
      id: "f-new",
      name: "Launch",
      order: 0,
      createdAt: 0,
      updatedAt: 0,
    }))
    renderList({ folders: [], onCreateFolder })
    const search = screen.getByLabelText("searchAria")
    fireEvent.change(search, { target: { value: "bravo" } })
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "actionsMenu" })).toHaveLength(1)
    )
    const openDialog = async () => {
      await user.click(screen.getByTestId("channel-list-actions-menu"))
      await user.click(await screen.findByRole("menuitem", { name: "newFolder" }))
      return screen.findByTestId("new-folder-name-input")
    }
    await openDialog()
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByTestId("new-folder-name-dialog")).toBeNull())
    expect(onCreateFolder).not.toHaveBeenCalled()

    const input = await openDialog()
    expect(screen.getByText("descriptionEmpty")).toBeInTheDocument()
    await user.clear(input)
    await user.type(input, "Launch{Enter}")
    await waitFor(() => expect(onCreateFolder.mock.calls).toEqual([["Launch"]]))
    expect(screen.queryByTestId("new-folder-name-dialog")).toBeNull()
    expect(search).toHaveValue("bravo")
  })

  it("asks for the name when a filter leaves nothing to draw a folder in", async () => {
    const user = userEvent.setup()
    const onCreateFolder = jest.fn(async () => ({
      id: "f-new",
      name: "Launch",
      order: 0,
      createdAt: 0,
      updatedAt: 0,
    }))
    conversationFilters = { unread: false, pinned: true, branched: false, kind: "all" }
    renderList({ folders: [], onCreateFolder })
    await screen.findByTestId("channel-list-empty-narrowed")
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByRole("menuitem", { name: "newFolder" }))
    const input = await screen.findByTestId("new-folder-name-input")
    expect(onCreateFolder).not.toHaveBeenCalled()
    await user.clear(input)
    await user.type(input, "Launch{Enter}")
    await waitFor(() => expect(onCreateFolder.mock.calls).toEqual([["Launch"]]))
  })

  it("makes nothing when the name is cancelled", async () => {
    const user = userEvent.setup()
    const onCreateFolder = jest.fn()
    renderList({
      folders: [],
      onCreateFolder,
      onAssignToFolder: jest.fn(),
      onBulkAssignToFolder: jest.fn(),
    })
    fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: "bravo" } })
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: "actionsMenu" })).toHaveLength(1)
    )
    await user.click(screen.getByRole("button", { name: "actionsMenu" }))
    fireEvent.keyDown(await screen.findByTestId("session-row-dropdown-move-folder-s-b"), {
      key: "ArrowRight",
    })
    await user.click(await screen.findByTestId("session-row-dropdown-folder-new-s-b"))
    await screen.findByTestId("new-folder-name-input")
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByTestId("new-folder-name-dialog")).toBeNull())
    expect(onCreateFolder).not.toHaveBeenCalled()
  })

  it("keeps folder-making out of the archived view, for a row and for a selection", async () => {
    const user = userEvent.setup()
    channelListView = "archived"
    const archived = [alpha, bravo].map((row) => ({ ...row, archivedAt: 5 }))
    renderList({
      sessions: archived,
      folders: [],
      onCreateFolder: jest.fn(),
      onAssignToFolder: jest.fn(),
      onBulkAssignToFolder: jest.fn(),
      onUnarchive: jest.fn(),
    })
    await user.click(screen.getAllByRole("button", { name: "actionsMenu" })[0]!)
    expect(screen.queryByTestId("session-row-dropdown-move-folder-s-a")).toBeNull()
    await user.keyboard("{Escape}")
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Bravo/ }), { ctrlKey: true })
    expect(screen.getByRole("toolbar")).toBeInTheDocument()
    expect(screen.queryByTestId("channel-list-bulk-move-to-folder")).toBeNull()
  })

  it("hands the bar the unread state, so a read selection is offered Mark as unread", () => {
    // The stub serves one value per read: keep the unread row in every render
    // the clicks below cause.
    for (let i = 0; i < 12; i++) {
      callQueue.push(characters, [{ sessionId: "s-c", unreadCount: 2 }], undefined)
    }
    render(
      <ChannelList
        sessions={[alpha, bravo, charlie]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: /Alpha/ }), { ctrlKey: true })
    fireEvent.click(screen.getByRole("button", { name: /Bravo/ }), { ctrlKey: true })
    expect(screen.getByTestId("channel-list-bulk-mark-unread")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /Charlie/ }), { ctrlKey: true })
    expect(screen.getByTestId("channel-list-bulk-mark-read")).toBeInTheDocument()
  })

  describe("selecting a section's conversations", () => {
    const work = { id: "f-work", name: "Work", order: 0, createdAt: 0, updatedAt: 0 } as never
    const filed = [
      { ...alpha, folderId: "f-work" },
      { ...bravo, folderId: "f-work" },
      charlie,
    ] as ChatSession[]

    it("serves the folder's actions on right-click too", async () => {
      renderList({
        sessions: filed,
        folders: [work],
        onRenameFolder: jest.fn(),
        onDeleteFolder: jest.fn(),
        onReorderFolders: jest.fn(),
      })
      fireEvent.contextMenu(screen.getByTestId("folder-header-f-work"))
      const menu = await screen.findByTestId("folder-context-menu-f-work")
      for (const item of ["select", "rename", "delete"]) {
        expect(within(menu).getByTestId(`folder-context-${item}-f-work`)).toBeInTheDocument()
      }
      // One folder: nowhere to move it, so no move items are offered.
      expect(within(menu).queryByTestId("folder-context-move-up-f-work")).toBeNull()
      await userEvent.setup().click(within(menu).getByTestId("folder-context-rename-f-work"))
      // The menu closing must not take the focus back from the field it opened.
      expect(await screen.findByLabelText("renameFolder")).toHaveFocus()
    })

    // Regression: the field used to open on a zero-delay timer after Rename.
    // A real menu fades out first and only hands focus back when it unmounts,
    // after that timer: the field lost focus, and its blur cancelled the
    // rename. jsdom computes no CSS, so the exit animation is emulated here.
    it("keeps the rename field open through the right-click menu's exit animation", async () => {
      const onRenameFolder = jest.fn()
      const user = userEvent.setup()
      const exit = holdMenuExitAnimation('[data-slot="context-menu-content"]')
      try {
        renderList({ sessions: filed, folders: [work], onRenameFolder })
        await user.pointer({
          keys: "[MouseRight]",
          target: screen.getByTestId("folder-header-f-work"),
        })
        const menu = await screen.findByTestId("folder-context-menu-f-work")
        await user.click(within(menu).getByTestId("folder-context-rename-f-work"))
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
        exit.finish()
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0))
        })
        const input = screen.getByLabelText("renameFolder")
        expect(input).toHaveFocus()
        fireEvent.change(input, { target: { value: "Projects" } })
        fireEvent.keyDown(input, { key: "Enter" })
        expect(onRenameFolder).toHaveBeenCalledWith("f-work", "Projects")
      } finally {
        exit.restore()
      }
    })

    it("selects every conversation in a folder, unfolding it first", async () => {
      collapsedFolderIds = ["f-work"]
      const { onSelect } = renderList({ sessions: filed, folders: [work] })
      expect(screen.queryByText("Alpha")).toBeNull()
      fireEvent.contextMenu(screen.getByTestId("folder-header-f-work"))
      fireEvent.click(await screen.findByTestId("folder-context-select-f-work"))
      await waitFor(() => expect(count()).toBe('selectedCount:{"count":2}'))
      expect(collapsedFolderIds).toEqual([])
      expect(screen.getByRole("button", { name: /Alpha/ })).toHaveAttribute("aria-pressed", "true")
      expect(screen.getByRole("button", { name: /Charlie/ })).toHaveAttribute(
        "aria-pressed",
        "false"
      )
      // It is selection mode: the next click adds a row rather than opening it.
      fireEvent.click(screen.getByRole("button", { name: /Charlie/ }))
      expect(count()).toBe('selectedCount:{"count":3}')
      expect(onSelect).not.toHaveBeenCalled()
    })

    it("greys the item out on an empty folder", async () => {
      renderList({ folders: [work] })
      fireEvent.contextMenu(screen.getByTestId("folder-header-f-work"))
      expect(await screen.findByTestId("folder-context-select-f-work")).toHaveAttribute(
        "data-disabled"
      )
    })
  })

  describe("a search that found nothing", () => {
    async function searchFor(query: string) {
      fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: query } })
      await screen.findByTestId("channel-list-empty-narrowed")
    }

    it("offers to widen each closed axis of the search scope", async () => {
      const user = userEvent.setup()
      const before = useProjectStore.getState().projects
      // One workspace: nothing to widen there.
      useProjectStore.setState({ projects: [{ id: "p1", name: "One" } as Project] })
      try {
        renderList()
        await searchFor("zzz")
        expect(screen.getByText('emptySearch:{"query":"zzz"}')).toBeInTheDocument()
        expect(screen.queryByTestId("channel-list-empty-widen-workspaces")).toBeNull()
        await user.click(screen.getByTestId("channel-list-empty-widen-content"))
        await waitFor(() =>
          expect(saveSettings).toHaveBeenLastCalledWith({
            conversationSidebar: {
              search: { workspace: "current", includeArchived: false, content: true },
            },
          })
        )
        // The second widening keeps the first — it merges against what was
        // just written, not the snapshot the list rendered with.
        await user.click(screen.getByTestId("channel-list-empty-widen-archived"))
        await waitFor(() =>
          expect(saveSettings).toHaveBeenLastCalledWith({
            conversationSidebar: {
              search: { workspace: "current", includeArchived: true, content: true },
            },
          })
        )
      } finally {
        useProjectStore.setState({ projects: before })
      }
    })

    it("offers only the axes still closed, and all workspaces when there are several", async () => {
      conversationSidebar = {
        search: { workspace: "current", includeArchived: true, content: true },
      }
      const before = useProjectStore.getState().projects
      useProjectStore.setState({
        projects: [{ id: "p1", name: "One" } as Project, { id: "p2", name: "Two" } as Project],
      })
      try {
        renderList()
        await searchFor("zzz")
        expect(screen.queryByTestId("channel-list-empty-widen-content")).toBeNull()
        expect(screen.queryByTestId("channel-list-empty-widen-archived")).toBeNull()
        fireEvent.click(screen.getByTestId("channel-list-empty-widen-workspaces"))
        await waitFor(() =>
          expect(saveSettings).toHaveBeenLastCalledWith({
            conversationSidebar: {
              search: { workspace: "all", includeArchived: true, content: true },
            },
          })
        )
      } finally {
        useProjectStore.setState({ projects: before })
      }
    })

    it("does not offer the archive from the archived view, which already searches it", async () => {
      channelListView = "archived"
      renderList({ sessions: [{ ...alpha, archivedAt: 5 }] })
      await searchFor("zzz")
      expect(screen.queryByTestId("channel-list-empty-widen-archived")).toBeNull()
      expect(screen.getByTestId("channel-list-empty-widen-content")).toBeInTheDocument()
    })

    it("clears the search from the empty state, field included", async () => {
      const user = userEvent.setup()
      renderList()
      await searchFor("zzz")
      await user.click(screen.getByTestId("channel-list-empty-clear-search"))
      expect(await screen.findByText("Alpha")).toBeInTheDocument()
      expect(screen.getByLabelText("searchAria")).toHaveValue("")
    })

    it("from the archive, asks the palette to look in the archive too", async () => {
      const requests: unknown[] = []
      const onRequest = (event: Event) => requests.push((event as CustomEvent).detail)
      window.addEventListener("cognia:command-palette:request", onRequest)
      try {
        channelListView = "archived"
        renderList({ sessions: [{ ...alpha, archivedAt: 5 }] })
        await searchFor("zzz")
        fireEvent.click(screen.getByTestId("channel-list-empty-search-everywhere"))
        expect(requests).toEqual([{ query: "is:archived zzz", scope: "chats" }])
      } finally {
        window.removeEventListener("cognia:command-palette:request", onRequest)
      }
    })

    it("takes the words to every conversation's history", async () => {
      const requests: unknown[] = []
      const onRequest = (event: Event) => requests.push((event as CustomEvent).detail)
      window.addEventListener("cognia:command-palette:request", onRequest)
      try {
        renderList()
        await searchFor("zzz")
        fireEvent.click(screen.getByTestId("channel-list-empty-search-everywhere"))
        expect(requests).toEqual([{ query: "is:archived zzz", scope: "chats" }])
      } finally {
        window.removeEventListener("cognia:command-palette:request", onRequest)
      }
    })
  })
})

describe("archive view entry points and archived rows (ADR-0213)", () => {
  const active = baseSession("s-act", { title: "Active one", updatedAt: 100 })
  const archivedA = baseSession("s-arc1", { title: "Archived A", archivedAt: 50, updatedAt: 90 })
  const archivedB = baseSession("s-arc2", { title: "Archived B", archivedAt: 40, updatedAt: 80 })

  function renderList(overrides: Partial<Parameters<typeof ChannelList>[0]> = {}) {
    for (let i = 0; i < 4; i++) callQueue.push(characters, [], undefined)
    return render(
      <ChannelList
        sessions={[active, archivedA, archivedB]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        onArchive={jest.fn()}
        onUnarchive={jest.fn()}
        {...overrides}
      />
    )
  }

  beforeEach(() => mockRouterPush.mockClear())

  it("keeps one name on the toggle, reports its state, and counts the archive", async () => {
    const user = userEvent.setup()
    renderList()
    const toggle = screen.getByTestId("channel-list-archived-toggle")
    expect(toggle).toHaveAccessibleName("archivedToggle")
    expect(toggle).toHaveAttribute("aria-pressed", "false")
    expect(toggle).toHaveAttribute("title", 'viewArchivedCount:{"count":2}')
    await user.click(toggle)
    expect(screen.getByTestId("channel-list-archived-toggle")).toHaveAccessibleName(
      "archivedToggle"
    )
    expect(screen.getByTestId("channel-list-archived-toggle")).toHaveAttribute(
      "aria-pressed",
      "true"
    )
    expect(screen.getByTestId("channel-list-archived-toggle")).toHaveAttribute(
      "title",
      "viewActive"
    )
  })

  it("opens the conversation manager on the view in use", async () => {
    const user = userEvent.setup()
    renderList()
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByTestId("channel-list-manage"))
    expect(mockRouterPush).toHaveBeenLastCalledWith("/conversations")
    await user.click(screen.getByTestId("channel-list-archived-toggle"))
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByTestId("channel-list-manage"))
    expect(mockRouterPush).toHaveBeenLastCalledWith("/conversations?tab=archived")
  })

  it("offers Empty archive only inside a non-empty archive, for all of it", async () => {
    const user = userEvent.setup()
    renderList()
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    expect(screen.queryByTestId("channel-list-empty-archive")).toBeNull()
    await user.keyboard("{Escape}")
    await user.click(screen.getByTestId("channel-list-archived-toggle"))
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByTestId("channel-list-empty-archive"))
    const dialog = await screen.findByTestId("empty-archive-dialog")
    expect(within(dialog).getByText('title:{"count":2}')).toBeInTheDocument()
    expect(within(dialog).getByTestId("empty-archive-titles")).toHaveTextContent("Archived A")
  })

  it("leaves an empty archive without Empty archive", async () => {
    const user = userEvent.setup()
    channelListView = "archived"
    renderList({ sessions: [active] })
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    expect(await screen.findByTestId("channel-list-manage")).toBeInTheDocument()
    expect(screen.queryByTestId("channel-list-empty-archive")).toBeNull()
  })

  it("marks archived rows a search brings into the active view, without unread badges", async () => {
    conversationSidebar = { search: { includeArchived: true } }
    for (let i = 0; i < 6; i++) {
      callQueue.push(
        characters,
        [
          { sessionId: "s-arc1", unreadCount: 3 },
          { sessionId: "s-act", unreadCount: 2 },
        ],
        undefined
      )
    }
    const user = userEvent.setup()
    render(
      <ChannelList
        sessions={[active, archivedA]}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    await user.type(screen.getByLabelText("searchAria"), "ive")
    const archivedRow = await waitFor(() => {
      const row = screen
        .queryAllByRole("listitem")
        .find((li) => (li.textContent ?? "").includes("Archived"))
      expect(row).toBeDefined()
      return row!
    })
    expect(within(archivedRow).getByTestId("session-row-archived")).toBeInTheDocument()
    expect(archivedRow.textContent).not.toContain("3")
    const activeRow = screen
      .queryAllByRole("listitem")
      .find((li) => (li.textContent ?? "").includes("Active one"))!
    expect(within(activeRow).queryByTestId("session-row-archived")).toBeNull()
  })

  it("archives the open conversation with the archive shortcut, and restores an archived one", () => {
    const onArchive = jest.fn()
    const onUnarchive = jest.fn()
    const { rerender } = renderList({ activeSessionId: "s-act", onArchive, onUnarchive })
    const registration = getAppRegistration("shell.conversation.toggleArchive")
    expect(registration).toBeDefined()
    // Never inside a text field: it must not eat an edit chord.
    expect(registration?.allowInEditable).not.toBe(true)
    act(() =>
      registration!.handler(
        new KeyboardEvent("keydown", { key: "Backspace", ctrlKey: true, shiftKey: true })
      )
    )
    return waitFor(() => expect(onArchive).toHaveBeenCalledWith("s-act")).then(() => {
      rerender(
        <ChannelList
          sessions={[active, archivedA, archivedB]}
          activeSessionId="s-arc1"
          onSelect={jest.fn()}
          onNewDirect={jest.fn()}
          onNewTeamConversation={jest.fn()}
          onDelete={jest.fn()}
          onRename={jest.fn()}
          onArchive={onArchive}
          onUnarchive={onUnarchive}
        />
      )
      act(() =>
        getAppRegistration("shell.conversation.toggleArchive")!.handler(
          new KeyboardEvent("keydown", { key: "Backspace", ctrlKey: true, shiftKey: true })
        )
      )
      return waitFor(() => expect(onUnarchive).toHaveBeenCalledWith("s-arc1"))
    })
  })

  it("leaves the open conversation alone while a dialog or menu holds the focus", () => {
    const onArchive = jest.fn()
    renderList({ activeSessionId: "s-act", onArchive })
    const pressArchive = () =>
      act(() =>
        getAppRegistration("shell.conversation.toggleArchive")!.handler(
          new KeyboardEvent("keydown", { key: "Backspace", metaKey: true, shiftKey: true })
        )
      )
    const dialog = document.createElement("div")
    dialog.setAttribute("role", "alertdialog")
    const confirm = document.createElement("button")
    dialog.append(confirm)
    document.body.append(dialog)
    try {
      confirm.focus()
      pressArchive()
      expect(onArchive).not.toHaveBeenCalled()
    } finally {
      dialog.remove()
    }
    pressArchive()
    return waitFor(() => expect(onArchive).toHaveBeenCalledWith("s-act"))
  })

  it("keeps the narrow drawer open when an archive opens the next conversation", async () => {
    isNarrow = true
    const onSelect = jest.fn()
    const onArchive = jest.fn()
    const user = userEvent.setup()
    renderList({
      sessions: [active, baseSession("s-next", { title: "Next one", updatedAt: 60 })],
      activeSessionId: "s-act",
      onSelect,
      onArchive,
    })
    await user.click(screen.getByLabelText("openSessions"))
    const dialog = await screen.findByRole("dialog", { name: "conversationsTitle" })
    const row = within(dialog)
      .getAllByRole("listitem")
      .find((li) => (li.textContent ?? "").includes("Active one"))!
    await user.click(within(row).getByRole("button", { name: "actionsMenu" }))
    await user.click(await screen.findByTestId("session-row-dropdown-archive-s-act"))
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith("s-next"))
    expect(screen.getByRole("dialog", { name: "conversationsTitle" })).toBeInTheDocument()
  })
})

describe("from the search field into its results (sidebar audit 7)", () => {
  const rows = [
    baseSession("s-a", { title: "Alpha plan", updatedAt: 30 }),
    baseSession("s-b", { title: "Bravo plan", updatedAt: 20 }),
    baseSession("s-c", { title: "Charlie", updatedAt: 10 }),
  ]
  function renderList(onSelect = jest.fn()) {
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], undefined)
    render(
      <ChannelList
        sessions={rows}
        activeSessionId={null}
        onSelect={onSelect}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
      />
    )
    return { onSelect, input: screen.getByLabelText("searchAria") }
  }

  it("moves ↓ onto the first hit and ↑ back to the field", async () => {
    const { input } = renderList()
    act(() => input.focus())
    // Typed and handed over at once, before the debounce has settled.
    fireEvent.change(input, { target: { value: "plan" } })
    fireEvent.keyDown(input, { key: "ArrowDown" })
    const first = await screen.findByRole("button", { name: /Alpha plan/ })
    await waitFor(() => expect(first).toHaveFocus())
    fireEvent.keyDown(first, { key: "ArrowUp" })
    expect(input).toHaveFocus()
  })

  it("opens the first hit on Enter", async () => {
    const { input, onSelect } = renderList()
    act(() => input.focus())
    fireEvent.change(input, { target: { value: "bravo" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith("s-b"))
    expect(listTelemetry.trackConversationOpened).toHaveBeenCalledWith("s-b", "keyboard")
  })

  it("leaves Enter to an IME composition and opens nothing for a miss", async () => {
    const { input, onSelect } = renderList()
    act(() => input.focus())
    fireEvent.change(input, { target: { value: "plan" } })
    fireEvent.keyDown(input, { key: "Enter", isComposing: true })
    fireEvent.change(input, { target: { value: "zzz" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await screen.findByTestId("channel-list-empty-narrowed")
    expect(onSelect).not.toHaveBeenCalled()
    expect(input).toHaveFocus()
  })
})

describe("search reach is the query's, browsing stays in the workspace (sidebar audit 1, 2, 4)", () => {
  const projects = [
    { id: "w1", name: "Alpha" },
    { id: "w2", name: "Beta" },
  ] as unknown as Project[]
  const here = baseSession("s-here", { title: "Here plan", projectId: "w1", updatedAt: 30 })
  const shared = baseSession("s-shared", { title: "Shared plan", updatedAt: 20 })
  const there = baseSession("s-there", { title: "There plan", projectId: "w2", updatedAt: 10 })
  const thereArchived = baseSession("s-there-old", {
    title: "There archived",
    projectId: "w2",
    archivedAt: 5,
    updatedAt: 5,
  })

  function renderList(sessions: ChatSession[] = [here, shared, there, thereArchived]) {
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], undefined)
    return render(
      <ChannelList
        sessions={sessions}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        onArchive={jest.fn()}
        onUnarchive={jest.fn()}
      />
    )
  }

  beforeEach(() => {
    useProjectStore.setState({ projects, activeProjectId: "w1", loaded: true })
    // The search reaches every workspace — the rows arrive loaded across them.
    conversationSidebar = { groupBy: "none", search: { workspace: "all" } }
  })

  afterEach(() => {
    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  })

  it("lists only this workspace (and shared rows) while nothing is typed", () => {
    renderList()
    expect(screen.getByText("Here plan")).toBeInTheDocument()
    expect(screen.getByText("Shared plan")).toBeInTheDocument()
    expect(screen.queryByText("There plan")).toBeNull()
    // The archive count is this workspace's: the other one's archived row is
    // not something this list would empty.
    expect(screen.getByTestId("channel-list-archived-toggle")).toHaveAttribute(
      "title",
      "viewArchived"
    )
  })

  it("lets a query reach the other workspace, and names it on that row", async () => {
    renderList()
    fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: "plan" } })
    // The title is split by the match highlight, so find the row by name.
    const row = (await screen.findByRole("button", { name: /There plan/ })).closest("li")!
    const metadata = within(row).getByTestId("session-row-metadata")
    expect(metadata.querySelector('[data-metadata-kind="workspace"]')).toHaveTextContent("Beta")
    // This workspace's rows do not repeat their own workspace.
    const ownRow = screen.getByRole("button", { name: /Here plan/ }).closest("li")!
    expect(within(ownRow).queryByText("Alpha")).toBeNull()
  })

  it("grouped by workspace, keeps a query here unless it reaches every workspace", async () => {
    conversationSidebar = { groupBy: "workspace", search: { workspace: "current" } }
    const { unmount } = renderList()
    // Browsing, the other workspace is a group of its own.
    expect(screen.getByText("Beta")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: "plan" } })
    await waitFor(() =>
      expect(useChatHistorySearch).toHaveBeenLastCalledWith(
        "plan",
        expect.objectContaining({ projectId: "w1", includeUnscoped: true })
      )
    )
    expect(screen.getByRole("button", { name: /Shared plan/ })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /There plan/ })).toBeNull()
    unmount()

    conversationSidebar = { groupBy: "workspace", search: { workspace: "all" } }
    renderList()
    fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: "plan" } })
    // One flat list: the group headers are gone, so the row names its own.
    const row = (await screen.findByRole("button", { name: /There plan/ })).closest("li")!
    expect(
      within(row)
        .getByTestId("session-row-metadata")
        .querySelector('[data-metadata-kind="workspace"]')
    ).toHaveTextContent("Beta")
    expect(useChatHistorySearch).toHaveBeenLastCalledWith(
      "plan",
      expect.objectContaining({ projectId: undefined })
    )
  })

  it("says in a workspace's name that it is archived", () => {
    useProjectStore.setState({
      projects: [projects[0], { ...projects[1], isArchived: true }],
    })
    conversationSidebar = { groupBy: "workspace" }
    renderList()
    expect(screen.getByText('archivedName:{"name":"Beta"}')).toBeInTheDocument()
  })

  it("empties only this workspace's archive, and says so", async () => {
    const user = userEvent.setup()
    channelListView = "archived"
    const hereArchived = baseSession("s-here-old", {
      title: "Here archived",
      projectId: "w1",
      archivedAt: 6,
      updatedAt: 6,
    })
    renderList([here, there, hereArchived, thereArchived])
    expect(screen.queryByText("There archived")).toBeNull()
    await user.click(screen.getByTestId("channel-list-actions-menu"))
    await user.click(await screen.findByTestId("channel-list-empty-archive"))
    const dialog = await screen.findByTestId("empty-archive-dialog")
    expect(within(dialog).getByText('title:{"count":1}')).toBeInTheDocument()
    expect(within(dialog).getByTestId("empty-archive-titles")).toHaveTextContent("Here archived")
    expect(within(dialog).getByTestId("empty-archive-titles")).not.toHaveTextContent(
      "There archived"
    )
    expect(dialog).toHaveTextContent('scope:{"scope":"Alpha"}')
  })

  it("shows the hits of a search that reaches past an empty archive", async () => {
    channelListView = "archived"
    conversationSidebar = { groupBy: "none", search: { includeArchived: true } }
    renderList([here, shared])
    expect(await screen.findByText("emptyArchivedTitle")).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: "Here plan" } })
    expect(await screen.findByText("Here plan")).toBeInTheDocument()
    expect(screen.queryByText("emptyArchivedTitle")).toBeNull()
  })

  it("says a search past an empty archive found nothing, instead of the archive being empty", async () => {
    channelListView = "archived"
    conversationSidebar = { groupBy: "none", search: { includeArchived: true } }
    renderList([here, shared])
    fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: "zzz" } })
    expect(await screen.findByTestId("channel-list-empty-narrowed")).toBeInTheDocument()
    expect(screen.queryByText("emptyArchivedTitle")).toBeNull()
  })

  it("hands Search everywhere every workspace and the archive", async () => {
    const requests: unknown[] = []
    const onRequest = (event: Event) => requests.push((event as CustomEvent).detail)
    window.addEventListener("cognia:command-palette:request", onRequest)
    try {
      renderList()
      fireEvent.change(screen.getByLabelText("searchAria"), { target: { value: "zzz" } })
      fireEvent.click(await screen.findByTestId("channel-list-empty-search-everywhere"))
      expect(requests).toEqual([{ query: "is:archived workspace:all zzz", scope: "chats" }])
    } finally {
      window.removeEventListener("cognia:command-palette:request", onRequest)
    }
  })
})

describe("the desktop pet's conversation (ADR-0273 §2)", () => {
  const projects = [
    { id: "w1", name: "Alpha" },
    { id: "w2", name: "Beta" },
  ] as unknown as Project[]
  const now = Date.now()
  // Pinned in another workspace, and the oldest row: it leads anyway.
  const pet = baseSession("s-pet", {
    title: "Pebble",
    projectId: "w2",
    pinned: true,
    updatedAt: now - 100,
  })
  const pinnedHere = baseSession("s-pin", {
    title: "Pinned here",
    projectId: "w1",
    pinned: true,
    updatedAt: now,
  })
  const here = baseSession("s-here", { title: "Here plan", projectId: "w1", updatedAt: now - 1 })

  function renderList(petConversationId: string | null = "s-pet") {
    for (let i = 0; i < 6; i++) callQueue.push(characters, [], undefined)
    return render(
      <ChannelList
        sessions={[pinnedHere, here, pet]}
        petConversationId={petConversationId}
        activeSessionId={null}
        onSelect={jest.fn()}
        onNewDirect={jest.fn()}
        onNewTeamConversation={jest.fn()}
        onDelete={jest.fn()}
        onRename={jest.fn()}
        onTogglePinned={jest.fn()}
        onArchive={jest.fn()}
        onReorderSessions={jest.fn()}
      />
    )
  }

  const rowOf = (id: string) =>
    document.querySelector(`[data-session-row-select="${id}"]`)!.closest("li")!

  beforeEach(() => {
    useProjectStore.setState({ projects, activeProjectId: "w1", loaded: true })
    conversationSidebar = { groupBy: "date" }
  })

  afterEach(() => {
    useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  })

  it("leads the list from another workspace, wearing the paw and no grip", () => {
    const { container } = renderList()
    const order = Array.from(container.querySelectorAll("[data-session-row-select]")).map((el) =>
      el.getAttribute("data-session-row-select")
    )
    expect(order).toEqual(["s-pet", "s-pin", "s-here"])
    expect(within(rowOf("s-pet")).getByTestId("session-row-pet")).toBeInTheDocument()
    expect(within(rowOf("s-pet")).queryByTestId("session-row-drag-handle")).toBeNull()
    // Its pinned neighbour still drags, and wears no paw.
    expect(within(rowOf("s-pin")).getByTestId("session-row-drag-handle")).toBeInTheDocument()
    expect(within(rowOf("s-pin")).queryByTestId("session-row-pet")).toBeNull()
  })

  it("offers Clear conversation in place of Delete, and nothing that moves it", async () => {
    const user = userEvent.setup()
    renderList()
    await user.click(screen.getByTestId("session-row-actions-trigger-s-pet"))
    expect(
      await screen.findByTestId("session-row-dropdown-clear-conversation-s-pet")
    ).toBeInTheDocument()
    for (const id of ["delete", "pin", "archive", "move-up", "move-down"]) {
      expect(screen.queryByTestId(`session-row-dropdown-${id}-s-pet`)).toBeNull()
    }
  })

  it("does not let the neighbour below step above it", async () => {
    const user = userEvent.setup()
    renderList()
    await user.click(screen.getByTestId("session-row-actions-trigger-s-pin"))
    await screen.findByTestId("session-row-dropdown-pin-s-pin")
    expect(screen.queryByTestId("session-row-dropdown-move-up-s-pin")).toBeNull()
  })

  it("is an ordinary row of its own workspace without a pet", () => {
    renderList(null)
    expect(screen.queryByText("Pebble")).toBeNull()
    expect(screen.getByText("Pinned here")).toBeInTheDocument()
  })
})

/**
 * Emulates a Radix menu's exit animation. jsdom computes no CSS, so Radix
 * Presence unmounts a closed menu at once; a real one fades out first and
 * only returns focus when it unmounts. While held, the matched content reports
 * an enter animation when open and an exit animation when closed, and stays
 * mounted until `finish()` ends the exit animation.
 */
function holdMenuExitAnimation(selector: string) {
  const realGetComputedStyle = window.getComputedStyle.bind(window)
  const cssGlobal = globalThis as { CSS?: { escape?: (value: string) => string } }
  const hadCss = cssGlobal.CSS
  if (!cssGlobal.CSS?.escape) cssGlobal.CSS = { ...cssGlobal.CSS, escape: (value) => value }
  const spy = jest
    .spyOn(window, "getComputedStyle")
    .mockImplementation((element: Element, pseudo?: string | null) => {
      const styles = realGetComputedStyle(element, pseudo)
      if (!element.matches(selector)) return styles
      return new Proxy(styles, {
        get(target, prop) {
          if (prop === "animationName") {
            return element.getAttribute("data-state") === "closed" ? "menu-exit" : "menu-enter"
          }
          const value = Reflect.get(target, prop)
          return typeof value === "function" ? value.bind(target) : value
        },
      })
    })
  return {
    finish() {
      const node = document.querySelector(selector)
      if (!node) throw new Error(`no menu content matches ${selector}`)
      const event = new Event("animationend")
      Object.defineProperty(event, "animationName", { value: "menu-exit" })
      act(() => {
        node.dispatchEvent(event)
      })
    },
    restore() {
      spy.mockRestore()
      cssGlobal.CSS = hadCss
    },
  }
}
