/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { toast } from "sonner"
import type { ChatSession } from "@cognia/agent-config-types"

import { SessionSummaryCard } from "./session-summary-card"
import {
  DEFAULT_EXTRA_SUMMARY_CARD_ROWS,
  useSessionSummaryCardPrefs,
} from "@/components/shell/use-session-summary-card-prefs"
import { useSessionNeedsYou } from "@/hooks/chat/use-session-needs-you"
import {
  summarizeResourceChanges,
  useSessionResourceChanges,
} from "@/hooks/chat/use-session-resource-changes"
import { useSessionTasks, type SessionTasksView } from "@/hooks/chat/use-session-tasks"
import { summarizeTasks, type TaskViewItem } from "@/lib/tasks/task-view"
import { revealArtifactInWorkspace, revealSessionPanel } from "@/lib/artifacts/reveal"
import { jumpToSessionMessage } from "@/lib/chat/cross-session-jump"
import type { ResourceChange } from "@/lib/task-workspace/types"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { useSessionMessages, useSessionStatus } from "@/stores/chat"
import { useGitStore } from "@/stores/git/git-store"
import { useProjectStore } from "@/stores/project/project-store"
import { DEFAULT_SUMMARY_CARD_ROWS } from "@cognia/plugin-contract/types/shell/session-summary-card"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string, values?: Record<string, unknown>) =>
    `${ns.split(".").at(-1)}.${key}${values ? JSON.stringify(values) : ""}`,
}))
jest.mock("@/components/shell/use-session-summary-card-prefs", () => ({
  ...jest.requireActual("@/components/shell/use-session-summary-card-prefs"),
  useSessionSummaryCardPrefs: jest.fn(),
}))
jest.mock("@/hooks/chat/use-session-needs-you", () => ({ useSessionNeedsYou: jest.fn() }))
jest.mock("@/hooks/chat/use-session-resource-changes", () => ({
  ...jest.requireActual("@/hooks/chat/use-session-resource-changes"),
  useSessionResourceChanges: jest.fn(),
}))
jest.mock("@/hooks/chat/use-session-tasks", () => ({ useSessionTasks: jest.fn() }))
jest.mock("@/lib/artifacts/reveal", () => ({
  revealArtifactInWorkspace: jest.fn(),
  revealSessionPanel: jest.fn(),
}))
jest.mock("@/lib/chat/cross-session-jump", () => ({
  jumpToSessionMessage: jest.fn(() => Promise.resolve(true)),
}))
const mockSetActiveSession = jest.fn()
const mockChatState = {
  activeSessionId: "s1" as string | null,
  setActiveSession: mockSetActiveSession,
}
jest.mock("@/stores/chat", () => ({
  useSessionMessages: jest.fn(() => []),
  useSessionStatus: jest.fn(() => "idle"),
  useChatStore: { getState: () => mockChatState },
}))
jest.mock("sonner", () => ({ toast: { info: jest.fn(), error: jest.fn() } }))
let sharedChatEnabled = false
jest.mock("@/hooks/collab/use-shared-chat-enabled", () => ({
  useSharedChatEnabled: () => sharedChatEnabled,
}))
jest.mock("@/components/chat/room-participants-chip", () => ({
  RoomParticipantsChip: () => <span data-testid="participants" />,
}))
jest.mock("@/components/chat/shared-session-panel", () => ({
  SharedSessionPanel: ({ session }: { session: { collaboration?: unknown } }) => (
    <button type="button">
      {session.collaboration ? "open shared controls" : "open private controls"}
    </button>
  ),
}))
jest.mock("./session-summary-card-menu", () => ({
  SessionSummaryCardMenu: ({ onOpenOverview }: { onOpenOverview: () => void }) => (
    <button type="button" onClick={onOpenOverview}>
      open overview
    </button>
  ),
}))
jest.mock("./session-summary-context-sections", () => ({
  useSummaryInspectionModel: () => ({
    breakdown: {
      groups: [],
      free: null,
      usedTokens: 0,
      maxTokens: 200000,
      source: "estimate",
      denominator: "attributed",
    },
    used: 0,
    max: 200000,
    reported: false,
    fraction: 0,
    costUsd: 0,
    autoCompactThreshold: 0.835,
    compactionSupported: true,
    assistantTurns: 0,
    subagentTotal: 0,
    subagentRunning: 0,
    activeSkillRefs: [],
    mcpServers: [],
    mcpCount: 0,
    sandbox: "off",
    hasEnvironmentContent: false,
  }),
  SummaryContextSection: () => <div data-testid="summary-row-context" />,
  SummarySubagentsSection: () => <div data-testid="summary-row-subagents" />,
  SummaryEnvironmentSection: () => <div data-testid="summary-row-environment" />,
}))

const session = {
  id: "s1",
  title: "Rotate tokens",
  projectId: "p1",
  createdAt: 1,
} as unknown as ChatSession

function changes(
  rows: Array<[string, number | null, number | null]>,
  available = true,
  unreadWorkspaces = 0
) {
  const resources = rows.map(
    ([path, insertions, deletions], index) =>
      ({
        path,
        insertions,
        deletions,
        runId: `run-${index}`,
        taskId: "t1",
        workspaceRoot: "/repo",
      }) as ResourceChange & { taskId: string; workspaceRoot: string }
  )
  return {
    available,
    resources,
    tracked: true,
    loading: false,
    settled: true,
    failed: unreadWorkspaces > 0,
    unreadWorkspaces,
    totals: summarizeResourceChanges(resources),
    retry: jest.fn(),
  }
}

const onNavigated = jest.fn()
const onManageSources = jest.fn()
const onManage = jest.fn()

function renderCard() {
  return render(
    <SessionSummaryCard
      session={session}
      width={288}
      mode="popover"
      onNavigated={onNavigated}
      onManage={onManage}
      onManageSources={onManageSources}
    />
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockChatState.activeSessionId = "s1"
  sharedChatEnabled = false
  jest.mocked(useSessionSummaryCardPrefs).mockReturnValue({
    rows: { ...DEFAULT_SUMMARY_CARD_ROWS, ...DEFAULT_EXTRA_SUMMARY_CARD_ROWS },
    isDefault: true,
    setRow: jest.fn(),
    reset: jest.fn(),
  })
  jest.mocked(useSessionTasks).mockReturnValue(null)
  jest.mocked(useSessionNeedsYou).mockReturnValue({ items: [], jumpMessageId: null })
  jest.mocked(useSessionResourceChanges).mockReturnValue(changes([]))
  jest.mocked(useSessionMessages).mockReturnValue([])
  jest.mocked(useSessionStatus).mockReturnValue("idle")
  useArtifactStore.setState({ artifacts: {} })
  useProjectStore.setState({
    projects: [{ id: "p1", name: "cognia-next", roots: [{ path: "/repo", isPrimary: true }] }],
  } as never)
  useGitStore.setState({ rootDir: null, status: null })
})

it("shows only the standing rows for a quiet conversation", () => {
  renderCard()
  expect(screen.getByTestId("summary-row-changes")).toHaveTextContent("summaryCard.changesNone")
  expect(screen.getByTestId("summary-sources")).toHaveTextContent("summaryCard.sourcesNone")
  expect(screen.queryByTestId("summary-row-progress")).not.toBeInTheDocument()
  expect(screen.queryByTestId("summary-row-needs-you")).not.toBeInTheDocument()
  expect(screen.queryByTestId("summary-row-artifacts")).not.toBeInTheDocument()
  // Shared chat is off, so its only control would be a disabled button.
  expect(screen.queryByTestId("summary-row-sharing")).not.toBeInTheDocument()
})

it("offers sharing once shared chat is on, and keeps it for a shared room", () => {
  sharedChatEnabled = true
  const view = renderCard()
  const row = screen.getByRole("group", { name: "summaryCard.rows.sharing" })
  expect(row).toHaveTextContent("chatCollaboration.private")
  expect(within(row).getByRole("button", { name: "open private controls" })).toBeInTheDocument()
  view.unmount()

  sharedChatEnabled = false
  render(
    <SessionSummaryCard
      session={{ ...session, collaboration: { orgId: "o", sessionId: "r" } } as never}
      width={288}
      mode="popover"
      onNavigated={onNavigated}
      onManage={onManage}
      onManageSources={onManageSources}
    />
  )
  const shared = screen.getByTestId("summary-row-sharing")
  expect(shared).toHaveTextContent("chatCollaboration.shared")
  expect(within(shared).getByTestId("participants")).toBeInTheDocument()
  expect(within(shared).getByRole("button", { name: "open shared controls" })).toBeInTheDocument()
})

it("names the workspace and the branch a git panel on its root reports", () => {
  useGitStore.setState({ rootDir: "/repo", status: { branch: "feat/rotate" } } as never)
  renderCard()
  expect(screen.getByText("cognia-next")).toBeInTheDocument()
  expect(screen.getByText("feat/rotate")).toBeInTheDocument()
})

it("does not borrow the branch of a different repository", () => {
  useGitStore.setState({ rootDir: "/elsewhere", status: { branch: "main" } } as never)
  renderCard()
  expect(screen.queryByText("main")).not.toBeInTheDocument()
})

it("prefers the managed worktree's branch, and says when there is no workspace", () => {
  useProjectStore.setState({ projects: [] } as never)
  render(
    <SessionSummaryCard
      session={{ ...session, executionContext: { branch: "cognia/wt-1" } } as never}
      width={288}
      mode="popover"
      onNavigated={onNavigated}
      onManage={onManage}
      onManageSources={onManageSources}
    />
  )
  expect(screen.getByText("summaryCard.noWorkspace")).toBeInTheDocument()
  expect(screen.getByText("cognia/wt-1")).toBeInTheDocument()
})

function tasksView(items: TaskViewItem[], extra: Partial<SessionTasksView> = {}): SessionTasksView {
  const progress = summarizeTasks(items)
  return {
    family: "todo",
    items,
    progress,
    running: false,
    finished: false,
    stopped: false,
    lastToolCallId: "c1",
    lastMessageId: "m1",
    ...extra,
  }
}

it("shows the step in progress and opens the Tasks panel", () => {
  jest.mocked(useSessionStatus).mockReturnValue("streaming")
  jest.mocked(useSessionTasks).mockReturnValue(
    tasksView(
      [
        { id: "1", title: "Design", status: "completed" },
        { id: "2", title: "Remove legacy", activeForm: "Removing legacy", status: "in_progress" },
        { id: "3", title: "Test", status: "pending" },
      ],
      { running: true }
    )
  )
  renderCard()
  const row = screen.getByTestId("summary-row-progress")
  expect(row).toHaveTextContent('progressCurrent{"done":1,"total":3,"step":"Removing legacy"}')
  expect(row).toHaveTextContent("1/3")
  fireEvent.click(row)
  expect(revealSessionPanel).toHaveBeenCalledWith("s1", "plan")
  expect(onNavigated).toHaveBeenCalled()
})

// A popover left open would cover the panel it just opened.
it("opens the task overview from its menu and reports the navigation", () => {
  renderCard()
  fireEvent.click(screen.getByRole("button", { name: "open overview" }))
  expect(revealSessionPanel).toHaveBeenCalledWith("s1", "metadata")
  expect(onNavigated).toHaveBeenCalledTimes(1)
})

it("says where a stopped list stopped", () => {
  jest
    .mocked(useSessionTasks)
    .mockReturnValue(tasksView([{ id: "1", title: "Build", status: "stopped" }], { stopped: true }))
  renderCard()
  expect(screen.getByTestId("summary-row-progress")).toHaveTextContent(
    'progressStopped{"done":0,"total":1,"step":"Build"}'
  )
})

it("hides the row once the list is finished", () => {
  jest
    .mocked(useSessionTasks)
    .mockReturnValue(
      tasksView([{ id: "1", title: "Build", status: "completed" }], { finished: true })
    )
  renderCard()
  expect(screen.queryByTestId("summary-row-progress")).not.toBeInTheDocument()
})

it("jumps to the waiting turn when something needs the user", async () => {
  jest.mocked(useSessionNeedsYou).mockReturnValue({
    items: [{ kind: "approval", id: "a1", label: "Run tests", messageId: "m9" }],
    jumpMessageId: "m9",
  })
  renderCard()
  const row = screen.getByTestId("summary-row-needs-you")
  expect(row).toHaveTextContent('needsYou{"count":1}')
  expect(row).toHaveTextContent("Run tests")
  fireEvent.click(row)
  expect(jumpToSessionMessage).toHaveBeenCalledWith("s1", "m9")
  await waitFor(() => expect(onNavigated).toHaveBeenCalledTimes(1))
  expect(toast.info).not.toHaveBeenCalled()
})

// A12: with nothing to land on, the card used to fold away and do nothing.
it("stays open and says so when the waiting request has no message to land on", async () => {
  mockChatState.activeSessionId = "other"
  jest.mocked(useSessionNeedsYou).mockReturnValue({
    items: [{ kind: "question", id: "q1", label: "Which env?", messageId: null }],
    jumpMessageId: null,
  })
  renderCard()
  fireEvent.click(screen.getByTestId("summary-row-needs-you"))
  await waitFor(() => expect(toast.info).toHaveBeenCalledWith("summaryCard.needsYouNoMessage"))
  expect(jumpToSessionMessage).not.toHaveBeenCalled()
  // The conversation comes forward so the request's own prompt shows.
  expect(mockSetActiveSession).toHaveBeenCalledWith("s1")
  expect(onNavigated).not.toHaveBeenCalled()
})

it("stays open when the jump to the waiting turn does not land", async () => {
  jest.mocked(jumpToSessionMessage).mockResolvedValueOnce(false)
  jest.mocked(useSessionNeedsYou).mockReturnValue({
    items: [{ kind: "approval", id: "a1", label: "Run tests", messageId: "m9" }],
    jumpMessageId: "m9",
  })
  renderCard()
  fireEvent.click(screen.getByTestId("summary-row-needs-you"))
  await waitFor(() => expect(toast.info).toHaveBeenCalledWith("summaryCard.needsYouNoMessage"))
  expect(onNavigated).not.toHaveBeenCalled()
  expect(mockSetActiveSession).not.toHaveBeenCalled()
})

it("totals line changes and opens the workspace", () => {
  jest.mocked(useSessionResourceChanges).mockReturnValue(
    changes([
      ["a.ts", 300, 100],
      ["b.ts", 92, 68],
    ])
  )
  renderCard()
  const row = screen.getByTestId("summary-row-changes")
  expect(row).toHaveTextContent("+392")
  expect(row).toHaveTextContent("−168")
  expect(row).toHaveTextContent('linesAdded{"count":392}, summaryCard.linesRemoved{"count":168}')
  fireEvent.click(row)
  expect(revealSessionPanel).toHaveBeenCalledWith("s1", "workspace")
})

// A11: the row names files and change records apart.
it("counts a file two runs changed once, with both change records in its summary", () => {
  jest.mocked(useSessionResourceChanges).mockReturnValue(
    changes([
      ["same.ts", 4, 2],
      ["same.ts", 3, 1],
    ])
  )
  renderCard()
  const row = screen.getByTestId("summary-row-changes")
  expect(row).toHaveTextContent('changesFiles{"count":1}')
  expect(row).toHaveTextContent('changesSummary{"files":1,"changes":2}')
  expect(row).toHaveTextContent("+7")
})

it("marks the totals incomplete when some workspaces could not be read", () => {
  jest.mocked(useSessionResourceChanges).mockReturnValue(changes([["a.ts", 1, 0]], true, 1))
  renderCard()
  expect(screen.getByTestId("summary-changes-partial")).toHaveTextContent(
    'changesPartial{"count":1}'
  )
})

it("falls back to a file count when some line counts are missing", () => {
  jest.mocked(useSessionResourceChanges).mockReturnValue(
    changes([
      ["a.ts", 3, 1],
      ["logo.png", null, null],
    ])
  )
  renderCard()
  const row = screen.getByTestId("summary-row-changes")
  expect(row).toHaveTextContent('changesFiles{"count":2}')
  expect(row).not.toHaveTextContent("+3")
})

it("says change tracking is unavailable on hosts without it", () => {
  jest.mocked(useSessionResourceChanges).mockReturnValue(changes([], false))
  renderCard()
  expect(screen.getByTestId("summary-row-changes")).toHaveTextContent(
    "summaryCard.changesUnavailable"
  )
})

it("opens a lone artifact directly and several through the artifact list", () => {
  useArtifactStore.setState({
    artifacts: {
      a1: { id: "a1", sessionId: "s1", type: "document", updatedAt: new Date(1) },
      other: { id: "other", sessionId: "s2", type: "document", updatedAt: new Date(1) },
    } as never,
  })
  const view = renderCard()
  fireEvent.click(screen.getByTestId("summary-row-artifacts"))
  expect(revealArtifactInWorkspace).toHaveBeenCalledWith("a1")

  act(() =>
    useArtifactStore.setState({
      artifacts: {
        a1: { id: "a1", sessionId: "s1", type: "document", updatedAt: new Date(1) },
        a2: { id: "a2", sessionId: "s1", type: "code", updatedAt: new Date(2) },
      } as never,
    })
  )
  view.rerender(
    <SessionSummaryCard
      session={session}
      width={288}
      mode="popover"
      onNavigated={onNavigated}
      onManage={onManage}
      onManageSources={onManageSources}
    />
  )
  const row = screen.getByTestId("summary-row-artifacts")
  expect(row).toHaveTextContent('artifactCount{"count":2}')
  fireEvent.click(row)
  expect(revealSessionPanel).toHaveBeenCalledWith("s1", "artifacts")
})

it("groups sources, caps the list and routes to the sources panel", () => {
  jest.mocked(useSessionMessages).mockReturnValue([
    {
      id: "m1",
      role: "assistant",
      parts: [
        { type: "source-url", url: "https://a.dev" },
        { type: "source-url", url: "https://b.dev" },
        { type: "tool-read", toolCallId: "t1" },
        { type: "source-document", sourceId: "d1" },
        { type: "file", url: "https://cdn.dev/x.csv" },
      ],
    },
  ] as never)
  renderCard()
  const sources = screen.getByTestId("summary-sources")
  // Web (2) first, then three groups of one capped to the limit of three rows.
  const rows = within(sources).getAllByRole("button")
  expect(rows[1]).toHaveTextContent("sessionSources.labels.web")
  expect(rows[1]).toHaveTextContent('sourceCount{"count":2}')
  expect(within(sources).queryByText("sessionSources.labels.file")).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId("summary-sources-view-all"))
  expect(revealSessionPanel).toHaveBeenCalledWith("s1", "session-sources")
  fireEvent.click(within(sources).getByRole("button", { name: "summaryCard.addSource" }))
  expect(onManageSources).toHaveBeenCalled()
})

it("honours per-row visibility", () => {
  jest.mocked(useSessionSummaryCardPrefs).mockReturnValue({
    rows: {
      ...DEFAULT_SUMMARY_CARD_ROWS,
      ...DEFAULT_EXTRA_SUMMARY_CARD_ROWS,
      changes: "never",
      sources: "never",
      artifacts: "always",
    },
    isDefault: false,
    setRow: jest.fn(),
    reset: jest.fn(),
  })
  renderCard()
  expect(screen.queryByTestId("summary-row-changes")).not.toBeInTheDocument()
  expect(screen.queryByTestId("summary-sources")).not.toBeInTheDocument()
  expect(screen.getByTestId("summary-row-artifacts")).toBeInTheDocument()
})

it("hides the sharing row when the user turned it off", () => {
  sharedChatEnabled = true
  jest.mocked(useSessionSummaryCardPrefs).mockReturnValue({
    rows: { ...DEFAULT_SUMMARY_CARD_ROWS, ...DEFAULT_EXTRA_SUMMARY_CARD_ROWS, sharing: "never" },
    isDefault: false,
    setRow: jest.fn(),
    reset: jest.fn(),
  })
  renderCard()
  expect(screen.queryByTestId("summary-row-sharing")).not.toBeInTheDocument()
})

it("names its subject and keeps the given size", () => {
  renderCard()
  const card = screen.getByRole("region", { name: 'summaryCard.card{"title":"Rotate tokens"}' })
  expect(card).toHaveStyle({ width: "288px" })
  expect(card).toHaveAttribute("data-mode", "popover")
})

it("renders as an aside sidebar in dock mode with a collapse trigger and respects auto visibility on environment", () => {
  const onHide = jest.fn()
  jest.mocked(useSessionSummaryCardPrefs).mockReturnValue({
    rows: { ...DEFAULT_SUMMARY_CARD_ROWS, ...DEFAULT_EXTRA_SUMMARY_CARD_ROWS, environment: "auto" },
    isDefault: false,
    setRow: jest.fn(),
    reset: jest.fn(),
  })
  render(
    <SessionSummaryCard
      session={session}
      width={280}
      mode="dock"
      onNavigated={onNavigated}
      onManage={onManage}
      onManageSources={onManageSources}
      onHide={onHide}
    />
  )
  const aside = screen.getByRole("complementary", {
    name: 'summaryCard.card{"title":"Rotate tokens"}',
  })
  expect(aside).toHaveAttribute("data-mode", "dock")
  expect(aside).toHaveStyle({ width: "280px" })
  // Environment has no content in the stub, so "auto" hides it truthfully.
  expect(screen.queryByTestId("summary-row-environment")).not.toBeInTheDocument()

  fireEvent.click(screen.getByTestId("summary-dock-collapse"))
  expect(onHide).toHaveBeenCalledTimes(1)
})

it("opens the task settings from its header", () => {
  renderCard()
  fireEvent.click(screen.getByRole("button", { name: "taskOverview.manage" }))
  expect(onManage).toHaveBeenCalled()
})
