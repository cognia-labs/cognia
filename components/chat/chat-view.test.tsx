// Tests for ChatPane callback stability and render behavior.
// Focuses on the perf-critical path: stable useCallback refs prevent
// MessageRenderer from re-rendering on every ChatPane re-render.

import * as ReactForMocks from "react"
import { isValidElement } from "react"

const mockPaneRuntime = {
  ownsDecisions: true,
  resumePlan: jest.fn(async () => undefined),
  runtime: {
    respondToApproval: jest.fn(async () => undefined),
    interruptAndSteer: jest.fn(),
    flushSteer: jest.fn(),
    compact: jest.fn(),
    setModel: jest.fn(),
    resetRuntime: jest.fn(),
    rewindFiles: jest.fn(),
  },
}
const restartSidecarMock = jest.fn(async () => {})
jest.mock("@/lib/native/local-runtime", () => ({
  restartSidecar: () => restartSidecarMock(),
}))

jest.mock("@/hooks/chat/use-chat-pane-runtime", () => ({
  useChatPaneRuntime: () => mockPaneRuntime,
}))
const mockBuildStarterClient = jest.fn(() => null)
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: () => mockBuildStarterClient(),
}))
jest.mock("./chat-session-gates", () => ({
  ChatSessionGates: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="session-decisions" data-session={sessionId} />
  ),
}))
jest.mock("@/components/inbox/platform-conversation-context", () => ({
  PlatformConversationContext: jest.fn(() => null),
}))
const mockPlanDockProps: Array<Record<string, unknown>> = []
jest.mock("@/components/agent/plan/plan-approval-dock", () => ({
  PlanApprovalDock: (props: Record<string, unknown>) => {
    mockPlanDockProps.push(props)
    return <div data-testid="plan-decision" />
  },
}))

const mockComposerFocus = jest.fn()
const mockComposerFill = jest.fn()
const mockComposerOpenModelPicker = jest.fn(() => true)
const mockComposerProps: Array<Record<string, unknown>> = []
jest.mock("./composer", () => {
  const react = jest.requireActual<typeof import("react")>("react")
  return {
    // forwardRef so the callback ref ChatPane now attaches doesn't warn.
    Composer: react.forwardRef(function Composer(
      props: Record<string, unknown>,
      ref: React.Ref<unknown>
    ) {
      mockComposerProps.push(props)
      react.useImperativeHandle(
        ref,
        () => ({
          insertMention: () => {},
          focus: mockComposerFocus,
          fill: mockComposerFill,
          openModelPicker: mockComposerOpenModelPicker,
        }),
        []
      )
      return react.createElement("div", { "data-testid": "composer" })
    }),
  }
})
// The quota notice's own suite covers when it speaks; here the pane's part:
// what route it hands over and what it does with the answer.
const mockQuotaInputs: Array<Record<string, unknown>> = []
let mockQuotaTitle: string | null = null
jest.mock("@/hooks/chat/use-welcome-quota-notice", () => ({
  useWelcomeQuotaNotice: (input: Record<string, unknown> & { onSwitchModel: () => void }) => {
    mockQuotaInputs.push(input)
    if (!mockQuotaTitle || !input.enabled) return null
    return {
      id: "quota",
      priority: 900,
      notice: {
        title: mockQuotaTitle,
        blocksSend: false,
        action: { kind: "run", label: "Pick another model", onSelect: input.onSwitchModel },
      },
    }
  },
}))
jest.mock("./welcome-room-scope", () => ({
  WelcomeRoomScope: ({ teamId }: { teamId: string }) => (
    <div data-testid="welcome-room-scope-stub" data-team={teamId} />
  ),
}))
jest.mock("./chat-header", () => ({
  ChatHeader: jest.fn(() => null),
}))
// The summary opener is heavy (chat + artifact stores); the pane test only
// needs to see it mount on the stage, scoped to the workspace.
jest.mock("@/components/context-workbench/session-summary-card/session-summary-trigger", () => ({
  SessionSummaryStageHost: ({ session }: { session: { id: string } }) => (
    <div data-testid="summary-stage-host" data-session={session.id} />
  ),
}))
jest.mock("@/components/chat/session-settings-sheet", () => ({
  SessionSettingsSheet: () => null,
}))
// Controllable workspace-scope flag — `useTitleBarProjection` stays real for
// any child that still calls it.
let inScopeMock = false
jest.mock("@/components/shell/title-bar-outlets", () => ({
  ...jest.requireActual("@/components/shell/title-bar-outlets"),
  useTitleBarProjectionScope: () => inScopeMock,
}))
jest.mock("./character-missing-banner", () => ({
  CharacterMissingBanner: () => null,
}))
let mockWorkSubmissionNoticeVisible = false
jest.mock("./work-submission-notice", () => ({
  WorkSubmissionNotice: () =>
    mockWorkSubmissionNoticeVisible ? <div role="alert">Recovery notice</div> : null,
}))
jest.mock("@/components/project-coordinator/project-paused-banner", () => ({
  ProjectPausedBanner: ({ projectId }: { projectId: string }) => (
    <div data-testid="project-paused-banner-stub">{projectId}</div>
  ),
}))
jest.mock("@/components/thread-handoff/handed-off-banner", () => ({
  HandedOffBanner: ({ session }: { session: { id: string } }) => (
    <div data-testid="handed-off-banner-stub">{session.id}</div>
  ),
}))
jest.mock("./archived-conversation-banner", () => ({
  ArchivedConversationBanner: ({ session }: { session: { id: string } }) => (
    <div data-testid="archived-banner-stub">{session.id}</div>
  ),
}))
// The routed archive writes are the archive hook's own concern; the pane only
// decides when a turn restores the conversation.
jest.mock("@/hooks/chat/use-session-archive-actions", () => {
  const unarchive = jest.fn(async () => true)
  const archive = jest.fn(async () => true)
  return { useSessionArchiveActions: () => ({ archive, unarchive }), __unarchive: unarchive }
})
jest.mock("./empty-state", () => ({
  EmptyChatState: jest.fn(() => null),
}))
// A group chat's members, by team id (ADR-0270 §6 @-examples).
const mockTeamMembers = jest.fn((_teamId: string | null | undefined) => [] as { name: string }[])
jest.mock("@/hooks/use-team-members", () => ({
  useTeamMembers: (teamId: string | null | undefined) => mockTeamMembers(teamId),
}))
jest.mock("@/components/error/diagnostic-card", () => ({
  InlineError: jest.fn(() => null),
  DiagnosticCard: jest.fn(() => null),
}))
let mockSharedLive: unknown = null
jest.mock("@/hooks/chat/use-shared-live-reply", () => ({
  useSharedLiveReply: () => mockSharedLive,
}))
jest.mock("./message-list", () => ({
  MessageList: jest.fn(() => null),
}))
const companionTranscriptMessagesMock = jest.fn((..._args: unknown[]) => null)
jest.mock("./companion-transcript-messages", () => ({
  CompanionTranscriptMessages: (props: Record<string, unknown>) =>
    companionTranscriptMessagesMock(props),
}))
jest.mock("@/lib/platform/web-companion", () => ({
  hasWebCompanionTarget: jest.fn(() => false),
}))
let historyModeMock: "timeline" | "local" | null = null
const hydrateSessionHistoryMock = jest.fn()
jest.mock("@/lib/sync/session-history", () => ({
  getSessionHistoryMode: () => historyModeMock,
  hydrateSessionHistory: (...args: unknown[]) => hydrateSessionHistoryMock(...args),
  subscribeSessionHistoryMode: () => () => {},
}))
jest.mock("@/components/router-fusion/router-fusion-progress-card", () => ({
  RouterFusionProgressCard: ({ sessionId }: { sessionId: string | null }) => (
    <div data-testid="router-fusion-progress-card" data-session={sessionId ?? ""} />
  ),
}))
const extensionSlotProps: Array<{ point: string; context?: Readonly<Record<string, unknown>> }> = []
jest.mock("@/components/plugins/plugin-extension-slot", () => ({
  usePluginSlotHasExtensions: () => false,
  PluginExtensionSlot: (props: { point: string; context?: Readonly<Record<string, unknown>> }) => {
    extensionSlotProps.push(props)
    return null
  },
}))
jest.mock("@/components/agent/external-agent/session-panel", () => ({
  ExternalAgentSessionPanel: ({
    sessionId,
    externalSession,
    onExecuteCommand,
  }: {
    sessionId: string
    externalSession?: { agentId: string; sessionId: string }
    onExecuteCommand?: (command: string) => Promise<void>
  }) => (
    <div
      data-testid="external-session-panel"
      data-chat-session={sessionId}
      data-native-session={externalSession?.sessionId ?? ""}
    >
      <button onClick={() => void onExecuteCommand?.("/review")}>Run external command</button>
    </div>
  ),
}))
// Transparent spy over the real AnimatePresence: behavior is untouched, but
// the surface-swap tests can assert the presence mode the pane mounts with.
const animatePresenceProps: Array<Record<string, unknown>> = []
jest.mock("motion/react", () => {
  const actual = jest.requireActual<typeof import("motion/react")>("motion/react")
  const react = jest.requireActual<typeof import("react")>("react")
  return {
    ...actual,
    AnimatePresence: (props: Record<string, unknown>) => {
      animatePresenceProps.push(props)
      return react.createElement(actual.AnimatePresence, props)
    },
  }
})
jest.mock("next-intl", () => {
  // Stable function reference — prevents useCallback deps from changing across renders
  const t = (k: string) => k
  return { useTranslations: () => t }
})

const storeState = {
  messages: [{ id: "m1", role: "user", parts: [] }] as unknown[],
  status: "idle",
  errorMessage: null as string | null,
  errorDiagnostic: null as CogniaDiagnostic | null,
  messagesLoading: false,
  messagesLoadError: null as string | null,
  atCapacity: false,
  ephemeralSkillIds: [] as string[],
  setEphemeralSkillIds: jest.fn((ids: string[]) => {
    storeState.ephemeralSkillIds = ids
  }),
  // Raw-selector consumers (RunPanel's usage signature) read per-session
  // slices directly off the state object.
  sessions: {} as Record<string, { messages: unknown[] }>,
  setSessionError: jest.fn(),
  setSessionMessagesLoadError: jest.fn(),
  requestSessionMessagesReload: jest.fn(),
}

// ChatPane now reads its bound session via the per-session selector hooks; the
// test models a single session whose slice IS `storeState`.
jest.mock("@/stores/chat", () => ({
  composerReadSlice: (state: typeof storeState, id: string) => state.sessions[id] ?? state,
  useChatStore: Object.assign(
    jest.fn((sel: (s: typeof storeState) => unknown) => sel(storeState)),
    { getState: () => storeState, subscribe: () => () => {} }
  ),
  useSessionMessages: () => storeState.messages,
  useSessionPendingApprovals: () => [],
  useSessionVisibleMessages: () => storeState.messages,
  useSessionStatus: () => storeState.status,
  useSessionErrorMessage: () => storeState.errorMessage,
  useSessionErrorDiagnostic: () => storeState.errorDiagnostic,
  useSessionHasMessages: () => storeState.messages.length > 0,
  useSessionMessagesLoading: () => storeState.messagesLoading,
  useSessionMessagesLoadError: () => storeState.messagesLoadError,
  useIsAtStreamCap: () => storeState.atCapacity,
  useSessionRunTiming: () => ({ startedAt: null, pausedAt: null, pausedAccumMs: 0 }),
  useSessionSteerQueue: () => [],
  useSessionRunId: () => 0,
  useSessionToolTimestamps: () => ({}),
}))

// Welcome-section dismissal persistence (AppSettings.welcomeHidden).
jest.mock("@/stores/settings", () => {
  const state = {
    loaded: true,
    settings: null as {
      welcomeHidden?: { tryPrompt?: boolean }
      welcomeStyle?: "rich" | "minimal"
      userName?: string
    } | null,
    save: jest.fn(),
    completeOnboarding: jest.fn().mockResolvedValue(undefined),
    skipOnboarding: jest.fn().mockResolvedValue(undefined),
  }
  const useSettingsStore = Object.assign((sel: (s: typeof state) => unknown) => sel(state), {
    getState: () => state,
  })
  return { useSettingsStore, __settingsState: state }
})

// ChatPane resolves the active character to surface its exemplar prompts.
jest.mock("@/lib/data-hooks/context", () => ({
  useCharacter: jest.fn(() => undefined),
}))

let isCompactLayout = false
jest.mock("@/hooks/ui/use-mobile", () => ({
  useIsMobile: () => isCompactLayout,
}))
jest.mock("@/hooks/ui/use-compact-layout", () => ({
  useCompactLayout: () => isCompactLayout,
}))

let mockEffectiveCwd: string | null = "/repo"
jest.mock("@/hooks/chat/use-effective-cwd", () => ({
  useEffectiveCwd: () => mockEffectiveCwd,
}))
let mockCanRunShell = true
jest.mock("@/hooks/use-host-profile", () => ({
  ...jest.requireActual("@/hooks/use-host-profile"),
  useCapability: (cap: string) => (cap === "shell" ? mockCanRunShell : false),
}))

interface PendingPromptMockRecord {
  id: string
  sessionId: string
  prompt: string
  skillIds: string[]
  requestId?: string
}

const peekPendingChatPromptMock = jest.fn<PendingPromptMockRecord | null, [string]>(() => null)
const acknowledgePendingChatPromptMock = jest.fn<boolean, [string, string]>(() => true)
jest.mock("@/lib/chat/pending-prompt", () => ({
  peekPendingChatPrompt: (sessionId: string) => peekPendingChatPromptMock(sessionId),
  acknowledgePendingChatPrompt: (sessionId: string, id: string) =>
    acknowledgePendingChatPromptMock(sessionId, id),
}))

type OnboardingRequestMockRecord = null | { state: string; skillId: string }

const readOnboardingRequestMock = jest.fn<OnboardingRequestMockRecord, [string]>(() => null)
const beginOnboardingRequestAttemptMock = jest.fn<unknown, [string]>()
const failOnboardingRequestMock = jest.fn<unknown, [string, string]>()
const reconcileOnboardingRequestMessagesMock = jest.fn<unknown, [string, unknown[]]>()
const hasPersistedInitialOnboardingPromptMock = jest.fn<boolean, [unknown, unknown[]]>(() => false)
const hasPersistedPromptMessageMock = jest.fn<boolean, [string, unknown[]]>(() => false)
jest.mock("@/lib/onboarding/request", () => ({
  readOnboardingRequest: (sessionId: string) => readOnboardingRequestMock(sessionId),
  beginOnboardingRequestAttempt: (sessionId: string) =>
    beginOnboardingRequestAttemptMock(sessionId),
  failOnboardingRequest: (sessionId: string, error: string) =>
    failOnboardingRequestMock(sessionId, error),
  reconcileOnboardingRequestMessages: (sessionId: string, messages: unknown[]) =>
    reconcileOnboardingRequestMessagesMock(sessionId, messages),
  hasPersistedInitialOnboardingPrompt: (request: unknown, messages: unknown[]) =>
    hasPersistedInitialOnboardingPromptMock(request, messages),
  hasPersistedPromptMessage: (prompt: string, messages: unknown[]) =>
    hasPersistedPromptMessageMock(prompt, messages),
}))

const listMessagesMock = jest.fn().mockResolvedValue([])
jest.mock("@/lib/db/messages", () => ({
  listMessages: (sessionId: string) => listMessagesMock(sessionId),
}))

import { act, render, screen, waitFor, fireEvent } from "@testing-library/react"
import { SparklesIcon } from "lucide-react"
import {
  clearAllHistoryPreviews,
  clearHistoryPreview,
  setHistoryPreview,
} from "@/lib/chat/history-preview"
import { LOADING_DELAY_MS } from "@/hooks/ui/use-deferred-loading"
import { ChatPane } from "./chat-view"
import { chatSwitchPerformance } from "@/lib/perf/chat-switch-performance"
import { TooltipProvider } from "@/components/ui/tooltip"
import { MessageList } from "./message-list"
import { DiagnosticCard, InlineError } from "@/components/error/diagnostic-card"
import { chatDockColumnClass } from "./chat-column"
import { toast } from "sonner"
import { createDiagnostic } from "@cognia/diagnostics"
import type { CogniaDiagnostic } from "@cognia/diagnostics"
import type { ChatSession, SendContent } from "@cognia/agent-config-types"
import { hasWebCompanionTarget } from "@/lib/platform/web-companion"
import { transport as companionTransportMock } from "@/lib/tauri/transport-instance"
import {
  clearComputerUsePipState,
  publishComputerUseActivity,
} from "@/lib/automation/computer-use-pip"
import { EmptyChatState } from "./empty-state"
import { resetNewChatDraft, useNewChatDraftStore } from "@/stores/chat/new-chat-draft-store"
import { useSettingsStore } from "@/stores/settings"
import { useWelcomeNoticeStore } from "@/stores/chat/welcome-notice-store"
import { useUIStore } from "@/stores/ui/ui-store"
import type { WelcomeNotice } from "@/lib/chat/welcome-notice"

// The welcome's notice queue (ADR-0270 amendment A1). The tests below put a
// notice in it the way a source would, and read what the pane draws.
const STRIP_NOTICE: WelcomeNotice = {
  title: "No model connected yet",
  description: "Write your message now; it sends once a model is connected.",
  blocksSend: true,
  model: { chipLabel: "No model connected" },
}
const STARTERS_NOTICE: WelcomeNotice = {
  ...STRIP_NOTICE,
  title: "Connect a model, and what you write can be sent",
  placement: "starters",
  action: { kind: "choices", label: "Connect model", heading: "Choose", choices: [] },
}
function queueWelcomeNotice(notice: WelcomeNotice) {
  act(() => {
    useWelcomeNoticeStore.getState().report({ id: "model", priority: 1000 }, "test", notice)
  })
}
afterEach(() => {
  useWelcomeNoticeStore.setState({ entries: {} })
  mockQuotaTitle = null
  mockQuotaInputs.length = 0
  mockComposerOpenModelPicker.mockClear()
})

const { __unarchive: unarchiveMock } = jest.requireMock(
  "@/hooks/chat/use-session-archive-actions"
) as { __unarchive: jest.Mock }

const settingsState = useSettingsStore.getState() as unknown as {
  loaded: boolean
  settings: {
    welcomeHidden?: { tryPrompt?: boolean }
    welcomeStyle?: "rich" | "minimal"
    userName?: string
    welcomeHints?: string[]
    artifacts?: { agentAuthoring?: boolean }
  } | null
  completeOnboarding: jest.Mock<Promise<void>, []>
  skipOnboarding: jest.Mock<Promise<void>, [string, string]>
}

const mockSession = { id: "s1", title: "Test" } as unknown as ChatSession
const hasWebCompanionTargetMock = jest.mocked(hasWebCompanionTarget)

function makeProps() {
  return {
    activeSession: mockSession,
    onSend: jest.fn(async (_c: SendContent) => {}),
    onStop: jest.fn(async () => {}),
    onRegenerate: jest.fn(async () => {}),
    onEditResend: jest.fn(async (_id: string, _content: SendContent) => {}),
    onCreate: jest.fn(),
    onOpenSettings: jest.fn(),
  }
}

describe("ChatPane shared blocking capabilities", () => {
  it("passes native identity and the owning send path to the shared runtime panel", async () => {
    const props = makeProps()
    render(
      <ChatPane
        {...props}
        activeSession={{
          ...mockSession,
          engineSession: { engine: "external", agentId: "agent", nativeId: "native-session" },
        }}
      />
    )
    expect(screen.getByTestId("external-session-panel")).toHaveAttribute("data-chat-session", "s1")
    expect(screen.getByTestId("external-session-panel")).toHaveAttribute(
      "data-native-session",
      "native-session"
    )
    fireEvent.click(screen.getByRole("button", { name: "Run external command" }))
    await waitFor(() =>
      expect(props.onSend).toHaveBeenCalledWith("/review", undefined, undefined, undefined)
    )
  })
  it("tells chat.footer contributions which conversation the pane shows", () => {
    extensionSlotProps.length = 0
    render(<ChatPane {...makeProps()} />)
    const footer = extensionSlotProps.filter((props) => props.point === "chat.footer").at(-1)
    expect(footer?.context).toEqual({ sessionId: "s1" })
  })

  it("mounts the project pause banner only in a project coordinator or thread", () => {
    const { rerender } = render(<ChatPane {...makeProps()} />)
    expect(screen.queryByTestId("project-paused-banner-stub")).not.toBeInTheDocument()
    rerender(
      <ChatPane
        {...makeProps()}
        activeSession={{ ...mockSession, projectId: "p1", projectRole: "thread" }}
      />
    )
    expect(screen.getByTestId("project-paused-banner-stub")).toHaveTextContent("p1")
  })

  it("does not expose local AI rewrite actions on platform transcripts", () => {
    const MockList = MessageList as jest.Mock
    MockList.mockClear()
    render(
      <ChatPane
        {...makeProps()}
        activeSession={{
          ...mockSession,
          platformBinding: {
            platform: "lark",
            adapterId: "adapter",
            conversationRef: { platform: "lark", adapterId: "adapter" },
            conversationKey: "lark:adapter:chat",
          },
        }}
      />
    )
    expect(MockList.mock.calls.at(-1)?.[0]?.onRegenerate).toBeUndefined()
    expect(MockList.mock.calls.at(-1)?.[0]?.onEditResend).toBeUndefined()
  })
  it("docks platform activity in the composer and retains transcript ownership for read-only sessions", () => {
    const { PlatformConversationContext } = jest.requireMock(
      "@/components/inbox/platform-conversation-context"
    ) as { PlatformConversationContext: jest.Mock }
    const activeSession = {
      ...mockSession,
      platformBinding: {
        platform: "onebot" as const,
        adapterId: "adapter",
        conversationKey: "onebot:adapter:group",
        conversationRef: { platform: "onebot" as const, adapterId: "adapter" },
      },
    }
    const view = render(<ChatPane {...makeProps()} activeSession={activeSession} />)
    expect(PlatformConversationContext.mock.calls.at(-1)?.[0]).toMatchObject({
      activityInComposer: true,
    })
    expect(mockComposerProps.at(-1)?.runStatus).toMatchObject({
      props: { conversationKey: "onebot:adapter:group" },
    })
    view.rerender(
      <ChatPane {...makeProps()} activeSession={{ ...activeSession, kind: "subagent" }} />
    )
    expect(screen.queryByTestId("composer")).not.toBeInTheDocument()
    expect(PlatformConversationContext.mock.calls.at(-1)?.[0]).toMatchObject({
      activityInComposer: false,
    })
  })
  // The Composer is memoized; a pane render must hand it the same props when
  // nothing it shows changed, even with fresh handlers from the pane's parent.
  it("hands the Composer stable handlers and run strip across pane renders", () => {
    const first = makeProps()
    const view = render(<ChatPane {...first} />)
    const before = mockComposerProps.at(-1)!
    const next = makeProps()
    view.rerender(<ChatPane {...next} />)
    const after = mockComposerProps.at(-1)!
    for (const key of ["onStartNewSession", "onOpenSettings", "onStop", "runStatus"]) {
      expect(after[key]).toBe(before[key])
    }
    // Stable, but calling through to the handler of the latest render.
    ;(after.onStop as () => void)()
    ;(after.onOpenSettings as (tab: string) => void)("api-key")
    expect(next.onStop).toHaveBeenCalledTimes(1)
    expect(first.onStop).not.toHaveBeenCalled()
    expect(next.onOpenSettings).toHaveBeenCalledWith("api-key")
  })
  it("exposes approval and plan continuation without any host gate callbacks", () => {
    mockPaneRuntime.ownsDecisions = true
    mockPlanDockProps.length = 0
    render(<ChatPane {...makeProps()} sessionId="embedded" showHeader={false} />)
    expect(screen.getByTestId("session-decisions")).toHaveAttribute("data-session", "embedded")
    expect(screen.getByTestId("plan-decision")).toBeInTheDocument()
    const onResume = mockPlanDockProps.at(-1)?.onResume as (p: string, m: string) => unknown
    void onResume("go", "acceptEdits")
    expect(mockPaneRuntime.resumePlan).toHaveBeenCalledWith("go", "acceptEdits")
  })
  it("reviews a plan in the slot above the composer, not at the top of the pane", () => {
    mockPaneRuntime.ownsDecisions = true
    render(<ChatPane {...makeProps()} />)
    const dock = screen.getByTestId("plan-decision")
    const stage = document.querySelector('[data-slot="chat-surface-stage"]')
    // Inside the transcript stage, and before the composer it resumes.
    expect(stage).toContainElement(dock)
    expect(
      dock.compareDocumentPosition(screen.getByTestId("composer")) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })
  it("does not offer direct plan continuation for a team", () => {
    render(
      <ChatPane {...makeProps()} activeSession={{ ...mockSession, kind: "team", teamId: "team" }} />
    )
    expect(screen.queryByTestId("plan-decision")).toBeNull()
    expect(screen.getByTestId("session-decisions")).toBeInTheDocument()
  })
  it("renders decisions in only one surface for the same conversation", () => {
    mockPaneRuntime.ownsDecisions = false
    render(<ChatPane {...makeProps()} />)
    expect(screen.queryByTestId("session-decisions")).toBeNull()
    expect(screen.queryByTestId("plan-decision")).toBeNull()
    mockPaneRuntime.ownsDecisions = true
  })
})

describe("ChatPane", () => {
  beforeEach(() => {
    mockWorkSubmissionNoticeVisible = false
    mockPaneRuntime.ownsDecisions = true
    mockPlanDockProps.length = 0
    peekPendingChatPromptMock.mockReset().mockReturnValue(null)
    acknowledgePendingChatPromptMock.mockReset().mockReturnValue(true)
    readOnboardingRequestMock.mockReset().mockReturnValue(null)
    beginOnboardingRequestAttemptMock.mockReset()
    failOnboardingRequestMock.mockReset().mockReturnValue({
      state: "failed",
      skillId: "skill-onboarding",
    })
    reconcileOnboardingRequestMessagesMock.mockReset()
    hasPersistedInitialOnboardingPromptMock.mockReset().mockReturnValue(false)
    hasPersistedPromptMessageMock.mockReset().mockReturnValue(false)
    listMessagesMock.mockReset().mockResolvedValue([])
    storeState.messagesLoading = false
    storeState.messagesLoadError = null
    storeState.messages = [{ id: "m1", role: "user", parts: [] }]
    storeState.ephemeralSkillIds = []
    storeState.setEphemeralSkillIds.mockClear()
    settingsState.completeOnboarding.mockClear()
    settingsState.skipOnboarding.mockClear()
    hasWebCompanionTargetMock.mockReset().mockReturnValue(false)
    historyModeMock = null
    companionTranscriptMessagesMock.mockClear()
    hydrateSessionHistoryMock.mockReset().mockResolvedValue({
      applied: 0,
      total: 0,
      mode: "timeline",
    })
    clearComputerUsePipState()
    inScopeMock = false
  })

  it("does not acknowledge a switch while the transcript renderer is suspended", async () => {
    const loading = Promise.withResolvers<void>()
    let pending = true
    const list = MessageList as jest.Mock
    list.mockImplementation(() => {
      if (pending) throw loading.promise
      return null
    })
    chatSwitchPerformance.begin("s1", "first-open")
    chatSwitchPerformance.markFull("s1")
    try {
      render(<ChatPane {...makeProps()} />)
      expect(chatSwitchPerformance.pendingCommit("s1")).toBeDefined()
      await act(async () => {
        pending = false
        loading.resolve()
      })
      expect(chatSwitchPerformance.pendingCommit("s1")).toBeUndefined()
    } finally {
      list.mockImplementation(() => null)
      chatSwitchPerformance.cancel()
    }
  })

  it("acknowledges only a matching committed chat switch", () => {
    chatSwitchPerformance.begin("s1", "first-open")
    chatSwitchPerformance.markFull("s1")
    const { rerender } = render(
      <ChatPane {...makeProps()} activeSession={{ ...mockSession, id: "s2" }} />
    )
    expect(chatSwitchPerformance.pendingCommit("s1")).toBeDefined()
    rerender(<ChatPane {...makeProps()} />)
    expect(chatSwitchPerformance.pendingCommit("s1")).toBeUndefined()
    chatSwitchPerformance.cancel()
  })

  it("hosts the floating summary card on the pane's stage inside the workspace scope", () => {
    inScopeMock = true
    render(<ChatPane {...makeProps()} />)
    const stage = document.querySelector('[data-slot="chat-surface-stage"]')
    // The opener itself is in the title bar (`ChatHeader`); the stage only
    // carries the card that floats under it.
    expect(stage).toContainElement(screen.getByTestId("summary-stage-host"))
  })

  it.each(["recovery", "runtime", "archived"])(
    "keeps the summary anchor above the %s banner and outside the shrinking transcript",
    (banner) => {
      inScopeMock = true
      mockWorkSubmissionNoticeVisible = banner === "recovery"
      render(
        <ChatPane
          {...makeProps()}
          activeSession={
            banner === "archived"
              ? { ...mockSession, archivedAt: 1 }
              : banner === "recovery"
                ? { ...mockSession, kind: "subagent" }
                : mockSession
          }
          runtimeNotice={banner === "runtime" ? <div role="status">Runtime notice</div> : undefined}
        />
      )
      const host = screen.getByTestId("summary-stage-host")
      const stage = host.closest('[data-slot="chat-surface-stage"]')
      const notice =
        banner === "archived"
          ? screen.getByTestId("archived-banner-stub")
          : screen.getByRole(banner === "recovery" ? "alert" : "status")
      expect(stage).toContainElement(notice)
      expect(host.parentElement).toBe(stage)
      // Rendered after the chat column wrapper in natural DOM/Tab order (WCAG 2.4.3),
      // while remaining outside the shrinking transcript stage.
      expect(notice.compareDocumentPosition(host) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(host.closest('[data-slot="chat-transcript-stage"]')).toBeNull()
      expect(stage).toHaveClass("relative", "flex-1", "min-h-0")
    }
  )

  it("leaves the stage without a card host outside the workspace scope", () => {
    inScopeMock = false
    render(<ChatPane {...makeProps()} />)
    expect(screen.queryByTestId("summary-stage-host")).toBeNull()
  })

  describe("with the conversation list folded", () => {
    const controls = () => screen.queryByTestId("collapsed-list-controls")
    beforeEach(() => {
      inScopeMock = true
      useUIStore.setState({ sidebarCollapsed: true })
    })
    afterEach(() => {
      inScopeMock = false
      useUIStore.setState({ sidebarCollapsed: false })
    })

    it("floats the list's controls where the surface has no header to carry them", () => {
      // The welcome, and a runtime notice with no conversation behind it.
      const { rerender } = render(<ChatPane {...makeProps()} activeSession={null} />)
      expect(controls()).toHaveClass("absolute")
      rerender(
        <ChatPane
          {...makeProps()}
          activeSession={null}
          runtimeNotice={<div role="status">Runtime notice</div>}
        />
      )
      expect(screen.getByRole("status")).toBeInTheDocument()
      expect(controls()).toHaveClass("absolute")
    })

    it("leaves them to the header of an open conversation", () => {
      render(<ChatPane {...makeProps()} />)
      // The header is a stub here; nothing else may draw them.
      expect(controls()).toBeNull()
    })

    it("draws none where the shell around the pane owns the header", () => {
      render(<ChatPane {...makeProps()} activeSession={null} showHeader={false} />)
      expect(controls()).toBeNull()
    })
  })

  it("shows one connection recovery panel instead of a second history error", () => {
    storeState.messages = []
    storeState.messagesLoadError = "Failed to fetch"
    render(
      <ChatPane
        {...makeProps()}
        composerDisabled
        runtimeNotice={<div role="status">Reconnect to host</div>}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent("Reconnect to host")
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument()
  })

  it("offers connection recovery on the welcome pane without an active session", () => {
    render(
      <ChatPane
        {...makeProps()}
        activeSession={null}
        composerDisabled
        runtimeNotice={<div role="status">Reconnect to host</div>}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent("Reconnect to host")
  })

  it("keeps cached messages visible alongside a connection notice", () => {
    render(
      <ChatPane
        {...makeProps()}
        composerDisabled
        runtimeNotice={<div role="status">Reconnect to host</div>}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent("Reconnect to host")
    expect(MessageList).toHaveBeenCalled()
  })

  // With history the strip replaces the card: the report rides the
  // composer's top edge instead of pushing the transcript down.
  it("docks the runtime strip on the composer instead of the card above history", () => {
    render(
      <ChatPane
        {...makeProps()}
        composerDisabled
        composerDisabledPlaceholder="Sends resume when the host is back"
        runtimeNotice={<div role="status">Reconnect to host</div>}
        runtimeStrip={<div data-testid="strip">Reconnecting</div>}
      />
    )
    expect(screen.queryByText("Reconnect to host")).not.toBeInTheDocument()
    const props = mockComposerProps.at(-1)!
    render(<>{props.runStatus as React.ReactNode}</>)
    expect(screen.getByTestId("strip")).toHaveTextContent("Reconnecting")
    expect(props.disabled).toBe(true)
    expect(props.disabledPlaceholder).toBe("Sends resume when the host is back")
  })

  it("keeps the centred card for an empty conversation even when a strip is offered", () => {
    storeState.messages = []
    render(
      <ChatPane
        {...makeProps()}
        composerDisabled
        runtimeNotice={<div role="status">Reconnect to host</div>}
        runtimeStrip={<div data-testid="strip">Reconnecting</div>}
      />
    )
    expect(screen.getByRole("status")).toHaveTextContent("Reconnect to host")
    expect(screen.queryByTestId("strip")).not.toBeInTheDocument()
  })

  it("mounts live Computer Use activity inside the real chat pane", async () => {
    const geometry = jest
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 1000, 600))
    publishComputerUseActivity("s1", "screenshot", {
      ok: true,
      output: "FRAME",
      display_width_px: 1440,
      display_height_px: 900,
    })

    try {
      render(
        <TooltipProvider>
          <ChatPane {...makeProps()} />
        </TooltipProvider>
      )

      expect(await screen.findByRole("region", { name: "title" })).toBeInTheDocument()
      expect(screen.getByRole("img", { name: "screenAlt" })).toHaveAttribute(
        "src",
        "data:image/png;base64,FRAME"
      )
    } finally {
      geometry.mockRestore()
    }
  })

  it("sends a queued configuration prompt once through the normal sender", async () => {
    peekPendingChatPromptMock.mockReturnValue({
      id: "dispatch-1",
      sessionId: "s1",
      prompt: "Configure WebDAV",
      skillIds: ["skill-onboarding"],
      requestId: "request-1",
    })
    readOnboardingRequestMock.mockReturnValue({
      state: "awaiting-input",
      skillId: "skill-onboarding",
    })
    const props = makeProps()
    const { rerender } = render(<ChatPane {...props} />)

    await waitFor(() =>
      expect(props.onSend).toHaveBeenCalledWith("Configure WebDAV", undefined, undefined, undefined)
    )
    expect(peekPendingChatPromptMock).toHaveBeenCalledWith("s1")
    expect(storeState.setEphemeralSkillIds).toHaveBeenCalledWith(["skill-onboarding"], "s1")
    expect(beginOnboardingRequestAttemptMock).toHaveBeenCalledWith("s1")
    // A resolved sender promise is not a durable dispatch receipt.
    expect(acknowledgePendingChatPromptMock).not.toHaveBeenCalled()

    rerender(<ChatPane {...props} />)
    expect(props.onSend).toHaveBeenCalledTimes(1)
  })

  it("stages skill ids carried by a durable handoff even without request metadata", async () => {
    peekPendingChatPromptMock.mockReturnValue({
      id: "dispatch-skill",
      sessionId: "s1",
      prompt: "Run with the scoped skill",
      skillIds: ["skill-scoped"],
    })
    const props = makeProps()
    render(<ChatPane {...props} />)

    await waitFor(() => expect(props.onSend).toHaveBeenCalled())
    expect(storeState.setEphemeralSkillIds).toHaveBeenCalledWith(["skill-scoped"], "s1")
    expect(acknowledgePendingChatPromptMock).toHaveBeenCalledWith("s1", "dispatch-skill")
  })

  it("never resends a non-onboarding handoff the transcript already carries", async () => {
    // The record now outlives the tab (localStorage, 24h), so a reload between
    // the durable write and the acknowledgement must not dispatch it twice.
    // A legacy handoff has no onboarding record, which is exactly why the
    // transcript, not the record, has to be what proves it already went out.
    readOnboardingRequestMock.mockReturnValue(null)
    hasPersistedPromptMessageMock.mockReturnValue(true)
    peekPendingChatPromptMock.mockReturnValue({
      id: "dispatch-replay",
      sessionId: "s1",
      prompt: "Configure the WebDAV target",
      skillIds: [],
    })
    const props = makeProps()
    render(<ChatPane {...props} />)

    await waitFor(() =>
      expect(acknowledgePendingChatPromptMock).toHaveBeenCalledWith("s1", "dispatch-replay")
    )
    expect(props.onSend).not.toHaveBeenCalled()
    expect(reconcileOnboardingRequestMessagesMock).not.toHaveBeenCalled()
  })

  it("retries a durable handoff after a transient transcript read failure", async () => {
    peekPendingChatPromptMock.mockReturnValue({
      id: "dispatch-retry",
      sessionId: "s1",
      prompt: "Resume the queued task",
      skillIds: [],
    })
    listMessagesMock
      .mockRejectedValueOnce(new Error("temporary IndexedDB read failure"))
      .mockResolvedValueOnce([])
    const props = makeProps()
    const { rerender } = render(<ChatPane {...props} />)

    await waitFor(() => expect(listMessagesMock).toHaveBeenCalledTimes(1))

    storeState.messagesLoading = true
    rerender(<ChatPane {...props} />)
    storeState.messagesLoading = false
    rerender(<ChatPane {...props} />)

    await waitFor(() => expect(listMessagesMock).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(props.onSend).toHaveBeenCalledWith(
        "Resume the queued task",
        undefined,
        undefined,
        undefined
      )
    )
    expect(acknowledgePendingChatPromptMock).toHaveBeenCalledWith("s1", "dispatch-retry")
  })

  it("fails closed before sending a queued prompt that contains PII", async () => {
    peekPendingChatPromptMock.mockReturnValue({
      id: "dispatch-pii",
      sessionId: "s1",
      prompt: "Configure alice@example.com",
      skillIds: [],
    })
    const props = makeProps()
    render(<ChatPane {...props} />)

    await waitFor(() => expect(peekPendingChatPromptMock).toHaveBeenCalledWith("s1"))
    expect(props.onSend).not.toHaveBeenCalled()
    expect(acknowledgePendingChatPromptMock).toHaveBeenCalledWith("s1", "dispatch-pii")
    expect(failOnboardingRequestMock).toHaveBeenCalledWith("s1", "pending-prompt-pii-blocked")
    expect(settingsState.skipOnboarding).toHaveBeenCalledWith("task_failed", "first-run")
  })

  it("acknowledges dispatch and settles only from the persisted transcript", async () => {
    const request = { state: "in-flight", skillId: "skill-onboarding" }
    readOnboardingRequestMock.mockReturnValue(request)
    peekPendingChatPromptMock.mockReturnValue({
      id: "dispatch-1",
      sessionId: "s1",
      prompt: "Summarize a web page",
      skillIds: ["skill-onboarding"],
      requestId: "request-1",
    })
    const persisted = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "Summarize a web page" }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "Which URL?" }] },
    ]
    listMessagesMock.mockResolvedValue(persisted)
    hasPersistedInitialOnboardingPromptMock.mockReturnValue(true)
    reconcileOnboardingRequestMessagesMock.mockReturnValue({
      ...request,
      state: "succeeded",
      resultMessageId: "a1",
    })

    render(<ChatPane {...makeProps()} />)

    await waitFor(() => expect(listMessagesMock).toHaveBeenCalledWith("s1"))
    expect(acknowledgePendingChatPromptMock).toHaveBeenCalledWith("s1", "dispatch-1")
    expect(reconcileOnboardingRequestMessagesMock).toHaveBeenCalledWith("s1", persisted)
    expect(settingsState.completeOnboarding).toHaveBeenCalled()
  })

  it.each([false, true, undefined])(
    "passes the workspace send outcome through: %s",
    async (outcome) => {
      const props = { ...makeProps(), onSend: jest.fn(async () => outcome) }
      render(<ChatPane {...props} />)
      const onSend = mockComposerProps.at(-1)?.onSend as (
        content: SendContent
      ) => Promise<boolean | void>
      await act(async () => {
        await expect(onSend("question")).resolves.toBe(outcome)
      })
    }
  )

  it("settles an onboarding refusal as failure without claiming completion", async () => {
    readOnboardingRequestMock.mockReturnValue({
      state: "awaiting-input",
      skillId: "skill-onboarding",
    })
    failOnboardingRequestMock.mockReturnValue({ state: "failed" })
    const props = { ...makeProps(), onSend: jest.fn(async () => false) }
    render(<ChatPane {...props} />)
    const onSend = mockComposerProps.at(-1)?.onSend as (
      content: SendContent
    ) => Promise<boolean | void>
    await act(async () => {
      await expect(onSend("question")).resolves.toBe(false)
    })
    expect(beginOnboardingRequestAttemptMock).toHaveBeenCalledWith("s1")
    expect(failOnboardingRequestMock).toHaveBeenCalledWith("s1", "onboarding-dispatch-failed")
    expect(settingsState.skipOnboarding).toHaveBeenCalledWith("task_failed", "first-run")
    expect(settingsState.completeOnboarding).not.toHaveBeenCalled()
  })

  it.each([false, true])(
    "keeps refused pending prompts truthful for onboarding=%s",
    async (onboarding) => {
      peekPendingChatPromptMock.mockReturnValue({
        id: "refused-prompt",
        sessionId: "s1",
        prompt: "Configure WebDAV",
        skillIds: [],
      })
      readOnboardingRequestMock.mockReturnValue(
        onboarding ? { state: "awaiting-input", skillId: "skill-onboarding" } : null
      )
      failOnboardingRequestMock.mockReturnValue({ state: "failed" })
      render(<ChatPane {...makeProps()} onSend={async () => false} />)
      if (onboarding) {
        await waitFor(() =>
          expect(acknowledgePendingChatPromptMock).toHaveBeenCalledWith("s1", "refused-prompt")
        )
        expect(failOnboardingRequestMock).toHaveBeenCalledWith("s1", "onboarding-dispatch-failed")
      } else {
        await act(async () => {})
        expect(acknowledgePendingChatPromptMock).not.toHaveBeenCalled()
      }
      expect(settingsState.completeOnboarding).not.toHaveBeenCalled()
    }
  )

  it("forwards the attachment manifest from Composer to the workspace sender", async () => {
    const props = makeProps()
    render(<ChatPane {...props} />)
    const onSend = mockComposerProps.at(-1)?.onSend as (
      content: SendContent,
      manifest: readonly unknown[]
    ) => Promise<void>
    const manifest = [{ filename: "report.txt", mediaType: "text/plain", kind: "document" }]

    await act(async () => {
      await onSend("summarize", manifest)
    })

    expect(props.onSend).toHaveBeenCalledWith("summarize", manifest, undefined, undefined)
  })

  it("forwards pre-search turn metadata from Composer", async () => {
    const props = makeProps()
    render(<ChatPane {...props} />)
    const onSend = mockComposerProps.at(-1)?.onSend as (...args: unknown[]) => Promise<void>
    const metadata = {
      webSearchContext: {
        provider: "tavily",
        results: [{ title: "A", url: "https://a.test", content: "a", score: 1 }],
      },
    }

    await act(async () => {
      await onSend("question", undefined, null, metadata)
    })

    expect(props.onSend).toHaveBeenCalledWith("question", undefined, null, metadata)
  })

  it("binds Composer to this pane's streaming status", () => {
    storeState.status = "streaming"
    try {
      render(<ChatPane {...makeProps()} />)
      expect(mockComposerProps.at(-1)).toEqual(
        expect.objectContaining({
          status: "streaming",
        })
      )
    } finally {
      storeState.status = "idle"
    }
  })

  it("disables the Composer when runtime writes are unavailable", () => {
    render(<ChatPane {...makeProps()} composerDisabled />)

    expect(mockComposerProps.at(-1)).toEqual(expect.objectContaining({ disabled: true }))
  })

  it("passes the effective session cwd to the message list", () => {
    render(<ChatPane {...makeProps()} />)
    expect(MessageList).toHaveBeenCalledWith(
      expect.objectContaining({ projectRoot: "/repo" }),
      undefined
    )
  })

  it("passes the session message-display override to the active transcript", () => {
    const activeSession = {
      ...mockSession,
      messageDisplayOverride: { preset: "focused" as const },
    }
    render(<ChatPane {...makeProps()} activeSession={activeSession} />)

    expect(MessageList).toHaveBeenCalledWith(
      expect.objectContaining({ messageDisplayOverride: { preset: "focused" } }),
      undefined
    )
  })

  it("draws a shared run's live reply over the stored list and shows it streaming (ADR-0241)", () => {
    mockSharedLive = {
      sessionId: "s1",
      messageId: "live-reply",
      replyTo: "u",
      seq: 1,
      parts: [{ type: "text", text: "being written" }],
      state: "streaming",
      stale: false,
    }
    try {
      const MockList = MessageList as jest.Mock
      MockList.mockClear()
      render(<ChatPane {...makeProps()} />)
      const props = MockList.mock.calls.at(-1)?.[0] as {
        messages: Array<{ id: string; parts: unknown[] }>
        status: string
      }
      expect(props.messages.at(-1)).toEqual({
        id: "live-reply",
        role: "assistant",
        parts: [{ type: "text", text: "being written" }],
      })
      expect(props.status).toBe(storeState.status === "idle" ? "streaming" : storeState.status)
    } finally {
      mockSharedLive = null
    }
  })

  it("routes browser companion sessions through the bounded transcript surface", () => {
    hasWebCompanionTargetMock.mockReturnValue(true)
    historyModeMock = "timeline"
    const MockList = MessageList as jest.Mock
    MockList.mockClear()

    render(<ChatPane {...makeProps()} />)

    expect(companionTranscriptMessagesMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s1", projectRoot: "/repo" })
    )
    expect(MockList).not.toHaveBeenCalled()
  })

  it("mounts a remote timeline even when the bounded local tail is empty", () => {
    const savedMessages = storeState.messages
    storeState.messages = []
    hasWebCompanionTargetMock.mockReturnValue(true)
    historyModeMock = "timeline"
    try {
      render(<ChatPane {...makeProps()} />)
      expect(companionTranscriptMessagesMock).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "s1", messages: [] })
      )
    } finally {
      storeState.messages = savedMessages
    }
  })

  it("negotiates transcript capability for a pane-bound non-active session", async () => {
    hasWebCompanionTargetMock.mockReturnValue(true)
    historyModeMock = null

    render(<ChatPane {...makeProps()} sessionId="split-session" />)

    await waitFor(() =>
      expect(hydrateSessionHistoryMock).toHaveBeenCalledWith(
        companionTransportMock,
        "split-session"
      )
    )
  })

  it("docks the run strip into the Composer, bound to this pane's session, with no interrupt of its own", () => {
    render(<ChatPane {...makeProps()} />)
    const runStatus = mockComposerProps.at(-1)?.runStatus as React.ReactElement<
      Record<string, unknown>
    >
    expect(runStatus).toBeTruthy()
    expect(runStatus.props.sessionId).toBe("s1")
    // Interrupting is the Composer's own Stop button.
    expect(runStatus.props).not.toHaveProperty("onStop")
    expect(mockComposerProps.at(-1)?.onStop).toEqual(expect.any(Function))
  })

  it("mounts the Router + Fusion progress card above the composer for this pane's session", () => {
    render(<ChatPane {...makeProps()} />)
    expect(screen.getByTestId("router-fusion-progress-card")).toHaveAttribute("data-session", "s1")
  })

  it("passes stable onCopy reference across re-renders", () => {
    const MockList = MessageList as jest.Mock
    const props = makeProps()
    const { rerender } = render(<ChatPane {...props} />)

    const firstOnCopy = MockList.mock.calls[0]?.[0]?.onCopy
    expect(firstOnCopy).toBeDefined()

    MockList.mockClear()
    // Re-render with fresh prop objects — same logical values, new references
    rerender(<ChatPane {...makeProps()} />)
    const secondOnCopy = MockList.mock.calls[0]?.[0]?.onCopy

    // useCallback keeps the same reference when deps haven't changed
    expect(firstOnCopy).toBe(secondOnCopy)
  })

  it("passes stable onRegenerate reference when prop is unchanged", () => {
    // When ChatPane re-renders (e.g. due to store messages update) but the
    // shell-level onRegenerate prop stays the same, handleRegenerate should
    // not change reference so MessageRenderer memo stays effective.
    const MockList = MessageList as jest.Mock
    const props = makeProps()
    const { rerender } = render(<ChatPane {...props} />)

    const first = MockList.mock.calls[0]?.[0]?.onRegenerate
    MockList.mockClear()
    rerender(<ChatPane {...props} />) // same props — simulates a store update re-render
    const second = MockList.mock.calls[0]?.[0]?.onRegenerate

    expect(first).toBe(second)
  })

  it("renders the structured card when the producer emitted a diagnostic", () => {
    const MockDiagnosticCard = DiagnosticCard as jest.Mock
    const MockInlineError = InlineError as jest.Mock
    MockDiagnosticCard.mockClear()
    MockInlineError.mockClear()
    const diagnostic = createDiagnostic("sidecarExited", {
      source: "chat",
      now: () => 0,
      id: "d1",
    })
    storeState.errorDiagnostic = diagnostic
    storeState.errorMessage = diagnostic.message
    try {
      render(<ChatPane {...makeProps()} />)
      // The card owns the label/hint/buttons now — the view no longer maps a
      // sentinel string onto a localized message.
      expect(MockDiagnosticCard).toHaveBeenCalledWith(
        expect.objectContaining({ diagnostic }),
        undefined
      )
      expect(MockInlineError).not.toHaveBeenCalled()
    } finally {
      storeState.errorDiagnostic = null
      storeState.errorMessage = null
    }
  })

  it("serves every action its own registry entry prescribes for a chat failure", () => {
    // An action with no handler is DROPPED, not rendered disabled
    // (`diagnostic-actions.tsx`), so a short map silently removes buttons the
    // registry ordered. `sidecarExited` asks for restart-sidecar and view-logs
    // and used to show neither; view-logs alone is prescribed by 18 codes.
    const MockDiagnosticCard = DiagnosticCard as jest.Mock
    MockDiagnosticCard.mockClear()
    const diagnostic = createDiagnostic("sidecarExited", {
      source: "chat",
      now: () => 0,
      id: "d1",
    })
    storeState.errorDiagnostic = diagnostic
    try {
      render(<ChatPane {...makeProps()} />)
      const handlers = MockDiagnosticCard.mock.calls[0]?.[0]?.handlers ?? {}
      for (const action of diagnostic.actions) {
        expect(Object.keys(handlers)).toContain(action.kind)
      }
    } finally {
      storeState.errorDiagnostic = null
    }
  })

  it("restarts the sidecar and says how it went", async () => {
    const MockDiagnosticCard = DiagnosticCard as jest.Mock
    MockDiagnosticCard.mockClear()
    const succeeded = jest.spyOn(toast, "success").mockReturnValue("")
    const failed = jest.spyOn(toast, "error").mockReturnValue("")
    storeState.errorDiagnostic = createDiagnostic("sidecarExited", {
      source: "chat",
      now: () => 0,
      id: "restart",
    })
    try {
      render(<ChatPane {...makeProps()} />)
      const handlers = MockDiagnosticCard.mock.calls[0]?.[0]?.handlers ?? {}

      restartSidecarMock.mockRejectedValueOnce(new Error("still running"))
      handlers["restart-sidecar"]({ kind: "restart-sidecar" })
      await waitFor(() => expect(failed).toHaveBeenCalledWith("sidecarRestartToastFail"))
      expect(succeeded).not.toHaveBeenCalled()

      handlers["restart-sidecar"]({ kind: "restart-sidecar" })
      await waitFor(() => expect(succeeded).toHaveBeenCalledWith("sidecarRestartToastDone"))
    } finally {
      storeState.errorDiagnostic = null
      succeeded.mockRestore()
      failed.mockRestore()
    }
  })

  it("opens AI connections on the provider the failure named", () => {
    const MockDiagnosticCard = DiagnosticCard as jest.Mock
    MockDiagnosticCard.mockClear()
    const diagnostic = createDiagnostic("providerMisconfigured", {
      source: "provider",
      meta: { providerId: "anthropic" },
      now: () => 0,
      id: "pm",
    })
    storeState.errorDiagnostic = diagnostic
    const props = makeProps()
    try {
      render(<ChatPane {...props} />)
      const handlers = MockDiagnosticCard.mock.calls[0]?.[0]?.handlers ?? {}
      handlers["open-settings"]({ kind: "open-settings", section: "ai-connections" })
      expect(props.onOpenSettings).toHaveBeenCalledWith("ai-connections", {
        provider: "anthropic",
      })
      // Another section keeps its plain link: `provider` means nothing there.
      handlers["open-settings"]({ kind: "open-settings", section: "network" })
      expect(props.onOpenSettings).toHaveBeenLastCalledWith("network", undefined)
    } finally {
      storeState.errorDiagnostic = null
    }
  })

  it("serves the workspace codes the send path now emits", () => {
    const MockDiagnosticCard = DiagnosticCard as jest.Mock
    for (const code of [
      "workspaceUnavailable",
      "workspaceBundleFailed",
      "environmentUnavailable",
      "environmentSetupFailed",
    ] as const) {
      MockDiagnosticCard.mockClear()
      const diagnostic = createDiagnostic(code, { source: "chat", now: () => 0, id: code })
      storeState.errorDiagnostic = diagnostic
      try {
        render(<ChatPane {...makeProps()} />)
        const handlers = MockDiagnosticCard.mock.calls[0]?.[0]?.handlers ?? {}
        // `retry` is conditional on having history, so only assert the rest.
        for (const action of diagnostic.actions.filter((a) => a.kind !== "retry")) {
          expect({ code, kind: action.kind, served: action.kind in handlers }).toEqual({
            code,
            kind: action.kind,
            served: true,
          })
        }
      } finally {
        storeState.errorDiagnostic = null
      }
    }
  })

  /**
   * `workspaceBusy` is the one workspace code whose registry spec offers a
   * single action, so an unserved `retry` leaves the card with no footer and no
   * affordance at all — the failure mode the short-handler-map comment in
   * `chat-view.tsx` warns about, with nothing left to fall back on.
   */
  it("serves the busy workspace code's only action", () => {
    const MockDiagnosticCard = DiagnosticCard as jest.Mock
    MockDiagnosticCard.mockClear()
    const diagnostic = createDiagnostic("workspaceBusy", {
      source: "chat",
      now: () => 0,
      id: "busy",
    })
    expect(diagnostic.actions).toEqual([{ kind: "retry" }])
    storeState.errorDiagnostic = diagnostic
    try {
      render(<ChatPane {...makeProps()} />)
      const handlers = MockDiagnosticCard.mock.calls[0]?.[0]?.handlers ?? {}
      expect(Object.keys(handlers)).toContain("retry")
    } finally {
      storeState.errorDiagnostic = null
    }
  })

  it("passes any other error message through unchanged", () => {
    const MockInlineError = InlineError as jest.Mock
    MockInlineError.mockClear()
    storeState.errorMessage = "network down"
    try {
      render(<ChatPane {...makeProps()} />)
      expect(MockInlineError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "network down" }),
        undefined
      )
    } finally {
      storeState.errorMessage = null
    }
  })

  it("passes stable onEditResend reference when prop is unchanged", () => {
    const MockList = MessageList as jest.Mock
    const props = makeProps()
    const { rerender } = render(<ChatPane {...props} />)

    const first = MockList.mock.calls[0]?.[0]?.onEditResend
    MockList.mockClear()
    rerender(<ChatPane {...props} />)
    const second = MockList.mock.calls[0]?.[0]?.onEditResend

    expect(first).toBe(second)
  })

  it("renders EmptyChatState when activeSession is null", () => {
    const { EmptyChatState } = jest.requireMock("./empty-state") as {
      EmptyChatState: jest.Mock
    }
    EmptyChatState.mockReturnValue(ReactForMocks.createElement("div", { "data-test": "empty" }))
    render(<ChatPane {...makeProps()} activeSession={null} />)
    expect(document.querySelector("[data-test='empty']")).toBeTruthy()
  })

  /**
   * ADR-0270 §12: the phone keeps the stored density and its switch. Rich is
   * what adds the Glance home there (`welcomeExtras.quickActions`), as the
   * usage overview is what it adds on the desktop — never both.
   */
  it("keeps the stored style and the toggle on a compact layout, rich drawing the Glance home", () => {
    const { EmptyChatState } = jest.requireMock("./empty-state") as { EmptyChatState: jest.Mock }
    EmptyChatState.mockClear()
    settingsState.settings = { welcomeStyle: "rich" }
    isCompactLayout = true
    const glance = ReactForMocks.createElement("div", { "data-testid": "glance-home" })
    try {
      render(
        <ChatPane {...makeProps()} activeSession={null} welcomeExtras={{ quickActions: glance }} />
      )
      const props = EmptyChatState.mock.calls[0][0]
      expect(props.welcomeStyle).toBe("rich")
      expect(props.onToggleStyle).toEqual(expect.any(Function))
      expect(props.quickActionsSlot).toBe(glance)
      // The phone's rich welcome is its Glance home; the overview band and the
      // summary are the desktop shell's.
      expect(props.overviewSlot).toBeUndefined()
      expect(props.summary).toBeUndefined()
      // The plugins' welcome sections close it on every shell (A5).
      expect(props.pluginSection).toBe(true)
    } finally {
      isCompactLayout = false
      settingsState.settings = null
    }
  })

  it("leaves the Glance home off the minimal welcome", () => {
    const { EmptyChatState } = jest.requireMock("./empty-state") as { EmptyChatState: jest.Mock }
    EmptyChatState.mockClear()
    isCompactLayout = true
    try {
      render(
        <ChatPane
          {...makeProps()}
          activeSession={null}
          welcomeExtras={{ quickActions: ReactForMocks.createElement("div") }}
        />
      )
      const props = EmptyChatState.mock.calls[0][0]
      expect(props.welcomeStyle).toBe("minimal")
      expect(props.quickActionsSlot).toBeUndefined()
      expect(props.pluginSection).toBe(false)
    } finally {
      isCompactLayout = false
    }
  })

  it.each([
    ["a working directory and a shell", "/repo", true, true],
    ["no working directory", null, true, false],
    ["no shell to run in", "/repo", false, false],
  ] as const)("offers the workspace starters only with %s", (_label, cwd, shell, expected) => {
    const { EmptyChatState } = jest.requireMock("./empty-state") as {
      EmptyChatState: jest.Mock
    }
    EmptyChatState.mockClear()
    mockEffectiveCwd = cwd
    mockCanRunShell = shell
    try {
      render(<ChatPane {...makeProps()} activeSession={null} />)
      const keys = (EmptyChatState.mock.calls[0][0].starters as { key: string }[]).map(
        (starter) => starter.key
      )
      // The modules' starters ride along in both contexts (ADR-0270 amendment A4).
      expect(keys).toContain("artifact:tool")
      expect(keys.includes("explore")).toBe(expected)
      expect(keys.includes("write")).toBe(!expected)
    } finally {
      mockEffectiveCwd = "/repo"
      mockCanRunShell = true
    }
  })

  it("leaves out a module's starter while the setting it depends on is off", () => {
    const { EmptyChatState } = jest.requireMock("./empty-state") as { EmptyChatState: jest.Mock }
    const starterKeys = () =>
      (EmptyChatState.mock.calls.at(-1)?.[0].starters as { key: string }[]).map((s) => s.key)
    EmptyChatState.mockClear()
    render(<ChatPane {...makeProps()} activeSession={null} />)
    expect(starterKeys()).toContain("artifact:tool")
    settingsState.settings = { artifacts: { agentAuthoring: false } }
    try {
      EmptyChatState.mockClear()
      render(<ChatPane {...makeProps()} activeSession={null} />)
      expect(starterKeys()).not.toContain("artifact:tool")
      expect(starterKeys()).toContain("explore")
    } finally {
      settingsState.settings = null
    }
  })

  it("keeps the stored style and the toggle on a wide layout", () => {
    const { EmptyChatState } = jest.requireMock("./empty-state") as { EmptyChatState: jest.Mock }
    EmptyChatState.mockClear()
    settingsState.settings = { welcomeStyle: "rich" }
    try {
      render(<ChatPane {...makeProps()} activeSession={null} />)
      const props = EmptyChatState.mock.calls[0][0]
      expect(props.welcomeStyle).toBe("rich")
      expect(props.onToggleStyle).toEqual(expect.any(Function))
    } finally {
      settingsState.settings = null
    }
  })

  // The mobile shell asks for the demoted "New chat" ghost to be dropped; the
  // flag has to survive the trip through `welcomeExtras`.
  it("forwards welcomeExtras.hideNewChatAction to the empty state", () => {
    const { EmptyChatState } = jest.requireMock("./empty-state") as { EmptyChatState: jest.Mock }
    EmptyChatState.mockClear()
    render(
      <ChatPane {...makeProps()} activeSession={null} welcomeExtras={{ hideNewChatAction: true }} />
    )
    const props = EmptyChatState.mock.calls[0][0]
    expect(props.hideCreateAction).toBe(true)
  })

  it("leaves the create action alone when no caller asks for it", () => {
    const { EmptyChatState } = jest.requireMock("./empty-state") as { EmptyChatState: jest.Mock }
    EmptyChatState.mockClear()
    render(<ChatPane {...makeProps()} activeSession={null} />)
    expect(EmptyChatState.mock.calls[0][0].hideCreateAction).toBeUndefined()
  })

  it("renders EmptyChatState inline when session exists but messages list is empty", () => {
    const savedMessages = storeState.messages
    storeState.messages = []
    const { EmptyChatState } = jest.requireMock("./empty-state") as {
      EmptyChatState: jest.Mock
    }
    EmptyChatState.mockReturnValue(
      ReactForMocks.createElement("div", { "data-test": "empty-inline" })
    )
    render(<ChatPane {...makeProps()} />)
    expect(document.querySelector("[data-test='empty-inline']")).toBeTruthy()
    storeState.messages = savedMessages
  })

  it("onCopy callback invokes handleCopySuccess without throwing", () => {
    const MockList = MessageList as jest.Mock
    MockList.mockClear()
    render(<ChatPane {...makeProps()} />)
    const onCopy = MockList.mock.calls[0]?.[0]?.onCopy as (() => void) | undefined
    expect(onCopy).toBeDefined()
    expect(() => onCopy?.()).not.toThrow()
  })

  it("keeps a read-only team transcript visible without edit or regenerate actions", () => {
    const MockList = MessageList as jest.Mock
    MockList.mockClear()
    render(
      <ChatPane
        {...makeProps()}
        activeSession={{ ...mockSession, kind: "team", teamId: "t-1" }}
        composerDisabled
        runtimeNotice={<div role="status">Host unavailable</div>}
      />
    )
    expect(screen.getByText("Host unavailable")).toBeVisible()
    expect(MockList).toHaveBeenCalled()
    expect(MockList.mock.calls[0]?.[0]?.onRegenerate).toBeUndefined()
    expect(MockList.mock.calls[0]?.[0]?.onEditResend).toBeUndefined()
  })

  it("onRegenerate callback delegates to the prop", async () => {
    const MockList = MessageList as jest.Mock
    MockList.mockClear()
    const props = makeProps()
    render(<ChatPane {...props} />)
    const onRegenerate = MockList.mock.calls[0]?.[0]?.onRegenerate as
      (() => void | Promise<void>) | undefined
    expect(onRegenerate).toBeDefined()
    await onRegenerate?.()
    expect(props.onRegenerate).toHaveBeenCalled()
  })

  it("onEditResend callback delegates to the prop with id and content", async () => {
    const MockList = MessageList as jest.Mock
    MockList.mockClear()
    const props = makeProps()
    render(<ChatPane {...props} />)
    const onEditResend = MockList.mock.calls[0]?.[0]?.onEditResend as
      ((id: string, content: unknown) => void | Promise<void>) | undefined
    expect(onEditResend).toBeDefined()
    await onEditResend?.("msg-1", { text: "edited" })
    expect(props.onEditResend).toHaveBeenCalledWith("msg-1", { text: "edited" })
  })

  describe("concurrency cap", () => {
    it("keeps IM platform sending enabled when AI streams are at capacity", () => {
      storeState.atCapacity = true
      render(
        <ChatPane
          {...makeProps()}
          activeSession={
            {
              ...mockSession,
              platformBinding: {
                platform: "lark",
                adapterId: "adapter",
                conversationRef: { platform: "lark", adapterId: "adapter" },
                conversationKey: "lark:adapter:chat",
              },
            } as ChatSession
          }
        />
      )
      expect(mockComposerProps.at(-1)?.disabled).toBeFalsy()
      expect(screen.queryByRole("status")).toBeNull()
      storeState.atCapacity = false
    })

    it("renders the over-capacity notice when the bound session is at the stream cap", () => {
      storeState.atCapacity = true
      const { getByRole } = render(<ChatPane {...makeProps()} />)
      const notice = getByRole("status")
      expect(notice.textContent).toContain("overCapacity")
      storeState.atCapacity = false
    })

    it("docks the over-capacity notice inside the chat reading column", () => {
      // Notices sit between the transcript and the composer, which both cap at
      // 52rem. Without the shared wrapper this one spans the whole pane and
      // reads as a full-bleed band across a centred conversation.
      storeState.atCapacity = true
      const { getByRole } = render(<ChatPane {...makeProps()} />)
      const column = getByRole("status").closest('[data-slot="chat-notice-column"]')
      expect(column).not.toBeNull()
      expect(column).toHaveClass(...chatDockColumnClass.split(" "))
      storeState.atCapacity = false
    })

    it("omits the over-capacity notice when below the cap", () => {
      storeState.atCapacity = false
      const { queryByRole } = render(<ChatPane {...makeProps()} />)
      expect(queryByRole("status")).toBeNull()
    })

    it("binds to an explicit sessionId prop over the active session", () => {
      const MockList = MessageList as jest.Mock
      MockList.mockClear()
      // No assertion on slice value here (mock is single-session); this simply
      // exercises the sessionId-prop branch of `boundId` without throwing.
      expect(() => render(<ChatPane {...makeProps()} sessionId="explicit" />)).not.toThrow()
    })
  })

  describe("AI starter requests", () => {
    beforeEach(() => {
      mockBuildStarterClient.mockClear()
      storeState.messages = []
    })

    afterEach(() => {
      settingsState.loaded = true
      settingsState.settings = null
      storeState.status = "idle"
    })

    it("waits for this pane's empty history and settings before choosing a client", () => {
      const props = makeProps()
      settingsState.loaded = false
      const view = render(<ChatPane {...props} />)
      settingsState.loaded = true
      storeState.messagesLoading = true
      view.rerender(<ChatPane {...props} />)
      storeState.messagesLoading = false
      storeState.messagesLoadError = "failed"
      view.rerender(<ChatPane {...props} />)
      storeState.messagesLoadError = null
      storeState.messages = [{ id: "old" }]
      view.rerender(<ChatPane {...props} />)
      expect(mockBuildStarterClient).not.toHaveBeenCalled()
      storeState.messages = []
      view.rerender(<ChatPane {...props} />)
      expect(mockBuildStarterClient).toHaveBeenCalledTimes(1)
    })

    it("skips panes where no starter can be used", () => {
      const props = makeProps()
      const view = render(<ChatPane {...props} activeSession={null} />)
      view.rerender(
        <ChatPane
          {...props}
          activeSession={null}
          sessionId="s2"
          sessionPending
          onHeroSend={jest.fn()}
        />
      )
      view.rerender(<ChatPane {...props} runtimeNotice={<div>Unavailable</div>} />)
      view.rerender(<ChatPane {...props} activeSession={{ ...mockSession, kind: "subagent" }} />)
      view.rerender(<ChatPane {...props} composerDisabled />)
      storeState.status = "streaming"
      view.rerender(<ChatPane {...props} />)
      expect(mockBuildStarterClient).not.toHaveBeenCalled()
    })

    it("does not mistake an empty local tail for a new paired conversation", async () => {
      hasWebCompanionTargetMock.mockReturnValue(true)
      const props = makeProps()
      const view = render(<ChatPane {...props} />)
      await waitFor(() => expect(hydrateSessionHistoryMock).toHaveBeenCalled())
      historyModeMock = "timeline"
      view.rerender(<ChatPane {...props} />)
      expect(mockBuildStarterClient).not.toHaveBeenCalled()
      historyModeMock = "local"
      view.rerender(<ChatPane {...props} />)
      expect(mockBuildStarterClient).toHaveBeenCalledTimes(1)
    })

    it("only generates home hints when the hero can use them", () => {
      storeState.messages = [{ id: "previous" }]
      const props = { ...makeProps(), activeSession: null, onHeroSend: jest.fn() }
      settingsState.settings = { welcomeHints: ["My own hint"] }
      const view = render(<ChatPane {...props} />)
      expect(mockBuildStarterClient).not.toHaveBeenCalled()
      settingsState.settings = { welcomeHints: ["  "] }
      view.rerender(<ChatPane {...props} />)
      expect(mockBuildStarterClient).toHaveBeenCalledTimes(1)
    })

    it("does not request a second set while the first send opens its session", async () => {
      const accepted = Promise.withResolvers<boolean>()
      const props = { ...makeProps(), onHeroSend: jest.fn(() => accepted.promise) }
      const view = render(<ChatPane {...props} activeSession={null} />)
      const hero = jest.mocked(EmptyChatState).mock.calls.at(-1)?.[0].composerSlot
      render(<>{hero}</>)
      const send = mockComposerProps.at(-1)?.onSend as (text: string) => Promise<boolean>
      let result!: Promise<boolean>
      act(() => {
        result = send("First message")
      })
      view.rerender(<ChatPane {...props} />)
      storeState.messages = [{ id: "first" }]
      view.rerender(<ChatPane {...props} />)
      await act(async () => {
        accepted.resolve(true)
        await expect(result).resolves.toBe(true)
      })
      expect(props.onHeroSend).toHaveBeenCalledWith("First message")
      expect(mockBuildStarterClient).toHaveBeenCalledTimes(1)
    })
  })

  describe("showHeader prop", () => {
    it("renders ChatHeader by default", () => {
      const { ChatHeader } = jest.requireMock("./chat-header") as {
        ChatHeader: jest.Mock
      }
      ChatHeader.mockClear()
      render(<ChatPane {...makeProps()} />)
      expect(ChatHeader).toHaveBeenCalled()
    })

    it("forwards the compact split exit action to ChatHeader", () => {
      const { ChatHeader } = jest.requireMock("./chat-header") as {
        ChatHeader: jest.Mock
      }
      const onExitSplit = jest.fn()
      ChatHeader.mockClear()
      render(<ChatPane {...makeProps()} onExitSplit={onExitSplit} />)
      expect(ChatHeader.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ onExitSplit }))
    })

    it("forwards the compact split entry action to ChatHeader", () => {
      const { ChatHeader } = jest.requireMock("./chat-header") as {
        ChatHeader: jest.Mock
      }
      const onSplitView = jest.fn()
      ChatHeader.mockClear()
      render(<ChatPane {...makeProps()} onSplitView={onSplitView} />)
      expect(ChatHeader.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ onSplitView }))
    })

    it("omits ChatHeader when showHeader is false", () => {
      const { ChatHeader } = jest.requireMock("./chat-header") as {
        ChatHeader: jest.Mock
      }
      ChatHeader.mockClear()
      render(<ChatPane {...makeProps()} showHeader={false} />)
      expect(ChatHeader).not.toHaveBeenCalled()
    })
  })

  describe("welcome layout (no messages)", () => {
    const { EmptyChatState } = jest.requireMock("./empty-state") as {
      EmptyChatState: jest.Mock
    }

    // ADR-0270 §8 and amendment A1: an empty conversation is the welcome too,
    // so it draws the queue's notice as its composer's strip and holds the send.
    it("gives an empty conversation the welcome's notice strip and holds its send", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      mockComposerProps.length = 0
      queueWelcomeNotice(STRIP_NOTICE)
      try {
        render(<ChatPane {...makeProps()} welcomeNotices />)
        expect(screen.getByTestId("welcome-notice-strip")).toHaveTextContent(
          "No model connected yet"
        )
        expect(mockComposerProps.at(-1)?.welcomeNotice).toBe(STRIP_NOTICE)
        expect(EmptyChatState.mock.calls.at(-1)?.[0]?.startersNoticeSlot).toBeUndefined()
      } finally {
        storeState.messages = saved
      }
    })

    it("puts a first-run notice in the empty conversation's starter row instead", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      mockComposerProps.length = 0
      queueWelcomeNotice(STARTERS_NOTICE)
      try {
        render(<ChatPane {...makeProps()} welcomeNotices />)
        expect(screen.queryByTestId("welcome-notice-strip")).toBeNull()
        const slot = EmptyChatState.mock.calls.at(-1)?.[0]?.startersNoticeSlot
        expect(slot?.props?.notice).toBe(STARTERS_NOTICE)
        // Still the notice the composer holds its send for.
        expect(mockComposerProps.at(-1)?.welcomeNotice).toBe(STARTERS_NOTICE)
      } finally {
        storeState.messages = saved
      }
    })

    // Embedded chats (the agent builder, a workflow's chat tab) reuse the pane
    // without being the welcome.
    it("draws no notice in a pane that is not a main chat", () => {
      const saved = storeState.messages
      storeState.messages = []
      mockComposerProps.length = 0
      queueWelcomeNotice(STRIP_NOTICE)
      try {
        render(<ChatPane {...makeProps()} />)
        expect(screen.queryByTestId("welcome-notice-strip")).toBeNull()
        expect(mockComposerProps.at(-1)?.welcomeNotice).toBeNull()
      } finally {
        storeState.messages = saved
      }
    })

    it("puts a picked starter into the conversation's own composer", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      mockComposerFill.mockClear()
      try {
        const props = makeProps()
        render(<ChatPane {...props} />)
        act(() => EmptyChatState.mock.calls.at(-1)?.[0]?.onUseSample("Explain recursion"))
        expect(mockComposerFill).toHaveBeenCalledWith("Explain recursion")
        expect(props.onSend).not.toHaveBeenCalled()
      } finally {
        storeState.messages = saved
      }
    })

    it("gives an empty room conversation @-examples for its members", () => {
      const saved = storeState.messages
      const savedSession = mockSession
      storeState.messages = []
      EmptyChatState.mockClear()
      mockTeamMembers.mockImplementation((teamId) => (teamId === "t-9" ? [{ name: "Ana" }] : []))
      try {
        render(
          <ChatPane
            {...makeProps()}
            activeSession={{ ...savedSession, kind: "team", teamId: "t-9" } as ChatSession}
          />
        )
        expect(EmptyChatState.mock.calls.at(-1)?.[0]?.roomMembers).toEqual(["Ana"])
      } finally {
        mockTeamMembers.mockImplementation(() => [])
        storeState.messages = saved
      }
    })

    // Amendment A1: the quota notice is the pane's own, for its own route.
    it("draws its own quota notice on an empty conversation and opens that composer's picker", async () => {
      const saved = storeState.messages
      storeState.messages = []
      mockQuotaTitle = "Personal is out of quota"
      try {
        render(<ChatPane {...makeProps()} welcomeNotices />)
        const input = mockQuotaInputs.at(-1)
        expect(input).toMatchObject({ enabled: true, room: false })
        expect((input?.session as { id?: string } | null)?.id).toBe(mockSession.id)
        expect(screen.getByTestId("welcome-notice-strip")).toHaveTextContent(
          "Personal is out of quota"
        )
        fireEvent.click(screen.getByTestId("welcome-notice-action"))
        expect(mockComposerOpenModelPicker).toHaveBeenCalledTimes(1)
      } finally {
        storeState.messages = saved
      }
    })

    it("lets a queued missing model outrank the quota notice", () => {
      const saved = storeState.messages
      storeState.messages = []
      mockQuotaTitle = "Personal is out of quota"
      queueWelcomeNotice(STRIP_NOTICE)
      try {
        render(<ChatPane {...makeProps()} welcomeNotices />)
        expect(screen.getByTestId("welcome-notice-strip")).toHaveTextContent(
          "No model connected yet"
        )
      } finally {
        storeState.messages = saved
      }
    })

    it("asks for no quota notice once the conversation has history", () => {
      render(<ChatPane {...makeProps()} welcomeNotices />)
      expect(mockQuotaInputs.at(-1)).toMatchObject({ enabled: false })
    })

    it("waits for settings hydration before querying quota notices", () => {
      const saved = storeState.messages
      storeState.messages = []
      settingsState.loaded = false
      try {
        render(<ChatPane {...makeProps()} welcomeNotices />)
        expect(mockQuotaInputs.at(-1)).toMatchObject({ enabled: false })
      } finally {
        settingsState.loaded = true
        storeState.messages = saved
      }
    })

    it("suppresses welcome notices and quota queries during cold history loading", () => {
      const savedMessages = storeState.messages
      const savedLoading = storeState.messagesLoading
      storeState.messages = []
      storeState.messagesLoading = true
      mockComposerProps.length = 0
      queueWelcomeNotice(STRIP_NOTICE)
      try {
        render(<ChatPane {...makeProps()} welcomeNotices />)
        expect(mockQuotaInputs.at(-1)).toMatchObject({ enabled: false })
        expect(mockComposerProps).toHaveLength(0)
        expect(screen.queryByTestId("welcome-notice-strip")).toBeNull()
      } finally {
        storeState.messages = savedMessages
        storeState.messagesLoading = savedLoading
      }
    })

    it("leaves a conversation with history free to send", () => {
      mockComposerProps.length = 0
      queueWelcomeNotice(STRIP_NOTICE)
      render(<ChatPane {...makeProps()} welcomeNotices />)
      expect(mockComposerProps.at(-1)?.welcomeNotice).toBeNull()
      expect(screen.queryByTestId("welcome-notice-strip")).toBeNull()
    })

    // ADR-0270 §6: an empty conversation draws the home's welcome — same
    // density and name — without a composer or a New chat action of its own.
    it("gives an empty conversation the same welcome density, style toggle, and name", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      settingsState.settings = { welcomeStyle: "rich", userName: "Max" }
      isCompactLayout = true
      try {
        render(<ChatPane {...makeProps()} />)
        const props = EmptyChatState.mock.calls.at(-1)?.[0]
        expect(props).not.toHaveProperty("variant")
        expect(props?.hideCreateAction).toBe(true)
        expect(props?.hideSamples).toBe(false)
        expect(typeof props?.onToggleStyle).toBe("function")
        expect(props?.welcomeStyle).toBe("rich")
        expect(props?.userName).toBe("Max")
        // The phone has no overview band: its usage and activity are the
        // glance modules on the home screen and in the drawer (ADR-0225 §9).
        expect(props?.overviewSlot).toBeUndefined()
      } finally {
        isCompactLayout = false
        settingsState.settings = null
        storeState.messages = saved
      }
    })

    it("hides interactive starters and starter-slot notices on an empty read-only subagent session", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      queueWelcomeNotice({ ...STRIP_NOTICE, placement: "starters" })
      try {
        render(
          <ChatPane
            {...makeProps()}
            activeSession={{ ...mockSession, kind: "subagent" } as ChatSession}
            welcomeNotices
          />
        )
        const props = EmptyChatState.mock.calls.at(-1)?.[0]
        expect(props?.hideSamples).toBe(true)
        expect(props?.startersNoticeSlot).toBeUndefined()
        expect(mockQuotaInputs.at(-1)).toMatchObject({ enabled: false })
      } finally {
        storeState.messages = saved
      }
    })

    it("skips quota notices on the home slot while a session restore is still pending", () => {
      render(<ChatPane {...makeProps()} activeSession={null} sessionPending welcomeNotices />)
      expect(mockQuotaInputs.at(-1)).toMatchObject({ enabled: false })
    })

    it("docks the composer below the empty state instead of centering it inside", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      EmptyChatState.mockReturnValue(
        ReactForMocks.createElement("div", { "data-testid": "empty-state" })
      )
      render(<ChatPane {...makeProps()} />)
      const props = EmptyChatState.mock.calls.at(-1)?.[0]
      expect(props?.composerSlot).toBeUndefined()
      expect(props?.hideCreateAction).toBe(true)
      // Welcome content renders above, the live composer below it.
      const empty = document.querySelector("[data-testid='empty-state']")
      const composer = document.querySelector("[data-testid='composer']")
      expect(empty).toBeTruthy()
      expect(composer).toBeTruthy()
      expect(
        empty!.compareDocumentPosition(composer!) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      storeState.messages = saved
    })

    it("renders MessageList and docks the composer once messages exist", () => {
      const MockList = MessageList as jest.Mock
      EmptyChatState.mockClear()
      MockList.mockClear()
      render(<ChatPane {...makeProps()} />) // default storeState has one message
      expect(EmptyChatState).not.toHaveBeenCalled()
      expect(MockList).toHaveBeenCalled()
    })

    it("forwards welcomeHidden from settings and persists a section dismissal", () => {
      const saved = storeState.messages
      storeState.messages = []
      const { __settingsState } = jest.requireMock("@/stores/settings") as {
        __settingsState: {
          settings: { welcomeHidden?: { tryPrompt?: boolean } } | null
          save: jest.Mock
        }
      }
      __settingsState.settings = { welcomeHidden: { tryPrompt: true } }
      EmptyChatState.mockClear()
      EmptyChatState.mockReturnValue(null)
      render(<ChatPane {...makeProps()} />)
      const props = EmptyChatState.mock.calls.at(-1)?.[0]
      expect(props?.hiddenSections).toEqual({ tryPrompt: true })
      // Dismissing persists the flag via settings.save (merging existing flags).
      props?.onDismissSection?.("tryPrompt")
      expect(__settingsState.save).toHaveBeenCalledWith({
        welcomeHidden: { tryPrompt: true },
      })
      __settingsState.settings = null
      __settingsState.save.mockClear()
      storeState.messages = saved
    })

    it("forwards the emptyState override to the empty state", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      EmptyChatState.mockReturnValue(null)
      const emptyState = {
        title: "Build or refine this workflow",
        samples: [{ key: "build", icon: SparklesIcon, title: "Scaffold", prompt: "Build it" }],
      }
      render(<ChatPane {...makeProps()} emptyState={emptyState} />)
      const props = EmptyChatState.mock.calls.at(-1)?.[0]
      expect(props?.override).toBe(emptyState)
      storeState.messages = saved
    })

    // The desktop shell's Glance overview and summary (ADR-0270 amendment A3).
    const desktopExtras = () => ({
      overview: ReactForMocks.createElement("div", { "data-testid": "welcome-glance" }),
      summary: [{ id: "needs", label: "2 things need you" }],
    })

    it("leaves the overview and summary out of the default (minimal) welcome", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      EmptyChatState.mockReturnValue(null)
      render(<ChatPane {...makeProps()} welcomeExtras={desktopExtras()} />)
      const props = EmptyChatState.mock.calls.at(-1)?.[0]
      expect(props?.overviewSlot).toBeUndefined()
      expect(props?.summary).toBeUndefined()
      expect(props?.pluginSection).toBe(false)
      storeState.messages = saved
    })

    it("leaves them out of the desktop minimal welcome", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      EmptyChatState.mockReturnValue(null)
      settingsState.settings = { welcomeStyle: "minimal" }
      try {
        // "Minimal" is the bare launcher; the overview is part of "rich".
        render(<ChatPane {...makeProps()} welcomeExtras={desktopExtras()} />)
        const props = EmptyChatState.mock.calls.at(-1)?.[0]
        expect(props?.welcomeStyle).toBe("minimal")
        expect(props?.overviewSlot).toBeUndefined()
        expect(props?.summary).toBeUndefined()
        // The minimal welcome has no plugin point (ADR-0270 amendment A5).
        expect(props?.pluginSection).toBe(false)
      } finally {
        settingsState.settings = null
        storeState.messages = saved
      }
    })

    it("passes the shell's overview and summary to the rich welcome of an empty conversation", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      EmptyChatState.mockReturnValue(null)
      settingsState.settings = { welcomeStyle: "rich" }
      const extras = desktopExtras()
      try {
        render(<ChatPane {...makeProps()} welcomeExtras={extras} />)
        const props = EmptyChatState.mock.calls.at(-1)?.[0]
        expect(props?.overviewSlot).toBe(extras.overview)
        expect(props?.summary).toBe(extras.summary)
        expect(props?.pluginSection).toBe(true)
      } finally {
        settingsState.settings = null
        storeState.messages = saved
      }
    })

    it("passes them to the rich no-session home too", () => {
      EmptyChatState.mockClear()
      EmptyChatState.mockReturnValue(null)
      settingsState.settings = { welcomeStyle: "rich" }
      const extras = desktopExtras()
      try {
        render(<ChatPane {...makeProps()} activeSession={null} welcomeExtras={extras} />)
        const props = EmptyChatState.mock.calls.at(-1)?.[0]
        expect(props?.overviewSlot).toBe(extras.overview)
        expect(props?.summary).toBe(extras.summary)
        expect(props?.pluginSection).toBe(true)
      } finally {
        settingsState.settings = null
      }
    })

    it("draws no overview without a shell that supplies one", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      EmptyChatState.mockReturnValue(null)
      settingsState.settings = { welcomeStyle: "rich" }
      try {
        // Embedded panes (the agent builder, a workbench chat) pass no extras.
        render(<ChatPane {...makeProps()} />)
        expect(EmptyChatState.mock.calls.at(-1)?.[0]?.overviewSlot).toBeUndefined()
        // Nor the plugins' welcome sections: they belong to the shells' welcome.
        expect(EmptyChatState.mock.calls.at(-1)?.[0]?.pluginSection).toBe(false)
      } finally {
        settingsState.settings = null
        storeState.messages = saved
      }
    })

    it("omits the overview on surfaces that replace the welcome copy", () => {
      const saved = storeState.messages
      storeState.messages = []
      EmptyChatState.mockClear()
      EmptyChatState.mockReturnValue(null)
      settingsState.settings = { welcomeStyle: "rich" }
      try {
        // The workflow-editor chat tab supplies its own copy; a generic
        // overview underneath it would read as off-topic.
        render(
          <ChatPane
            {...makeProps()}
            emptyState={{ title: "Build a workflow" }}
            welcomeExtras={desktopExtras()}
          />
        )
        const props = EmptyChatState.mock.calls.at(-1)?.[0]
        expect(props?.overviewSlot).toBeUndefined()
        expect(props?.summary).toBeUndefined()
        expect(props?.pluginSection).toBe(false)
      } finally {
        settingsState.settings = null
        storeState.messages = saved
      }
    })
  })

  describe("history hydration motion", () => {
    const loadedMessage = { id: "loaded", role: "user", parts: [] }
    let savedMessages: unknown[]
    let savedLoading: boolean

    beforeEach(() => {
      jest.useFakeTimers()
      savedMessages = storeState.messages
      savedLoading = storeState.messagesLoading
      storeState.messages = []
      storeState.messagesLoading = true
      ;(MessageList as jest.Mock).mockClear()
    })

    afterEach(() => {
      storeState.messages = savedMessages
      storeState.messagesLoading = savedLoading
      jest.useRealTimers()
    })

    it("defers the accessible loader so a fast Dexie read does not flash", () => {
      render(<ChatPane {...makeProps()} />)

      expect(screen.queryByRole("status")).not.toBeInTheDocument()

      act(() => jest.advanceTimersByTime(179))
      expect(screen.queryByRole("status")).not.toBeInTheDocument()

      act(() => jest.advanceTimersByTime(1))
      expect(screen.getByRole("status")).toHaveTextContent("loading")
    })

    it("finishes the loader beat before revealing history that arrived mid-animation", () => {
      const props = makeProps()
      const { rerender } = render(<ChatPane {...props} />)

      act(() => jest.advanceTimersByTime(180))
      expect(screen.getByRole("status")).toHaveTextContent("loading")

      storeState.messages = [loadedMessage]
      storeState.messagesLoading = false
      rerender(<ChatPane {...props} />)

      expect(MessageList).not.toHaveBeenCalled()
      act(() => jest.advanceTimersByTime(319))
      expect(MessageList).not.toHaveBeenCalled()

      act(() => jest.advanceTimersByTime(1))
      expect(MessageList).toHaveBeenCalled()
    })

    it("reveals fast-loaded history without ever mounting the loader", () => {
      const props = makeProps()
      const { rerender } = render(<ChatPane {...props} />)

      storeState.messages = [loadedMessage]
      storeState.messagesLoading = false
      rerender(<ChatPane {...props} />)

      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      expect(MessageList).toHaveBeenCalled()
    })

    // Regression: under `mode="sync"` the exiting loader kept its `flex-1`
    // slot in the column for the length of its exit, so the transcript
    // mounted in the lower half of the pane and snapped to full height when
    // the exit finished. `popLayout` lifts the exiting surface out of flow —
    // the swap is a crossfade in place.
    it("swaps surfaces with popLayout so the entering surface never shares the column", () => {
      animatePresenceProps.length = 0
      const props = makeProps()
      const { rerender } = render(<ChatPane {...props} />)
      act(() => jest.advanceTimersByTime(180))
      expect(screen.getByRole("status")).toHaveTextContent("loading")

      storeState.messages = [loadedMessage]
      storeState.messagesLoading = false
      rerender(<ChatPane {...props} />)
      act(() => jest.advanceTimersByTime(320))
      expect(MessageList).toHaveBeenCalled()

      const surfaceSwap = animatePresenceProps.filter(
        (p) => p.initial === false && typeof p.onExitComplete === "function"
      )
      expect(surfaceSwap.length).toBeGreaterThan(0)
      for (const p of surfaceSwap) expect(p.mode).toBe("popLayout")
    })

    it("does not steal focus from a summary while the history transition finishes", () => {
      storeState.messages = [loadedMessage]
      storeState.messagesLoading = false
      animatePresenceProps.length = 0
      render(<ChatPane {...makeProps()} />)
      const swap = animatePresenceProps.findLast(
        (props) => props.initial === false && typeof props.onExitComplete === "function"
      )!
      const finish = swap.onExitComplete as () => void
      const summary = document.createElement("div")
      summary.setAttribute("role", "dialog")
      const action = document.createElement("button")
      summary.append(action)
      document.body.append(summary)
      action.focus()
      mockComposerFocus.mockClear()
      act(finish)
      expect(document.activeElement).toBe(action)
      expect(mockComposerFocus).not.toHaveBeenCalled()
      summary.remove()
      act(finish)
      expect(mockComposerFocus).toHaveBeenCalledTimes(1)
    })

    it("mounts every surface inside one positioned stage that owns the pane height", () => {
      const props = makeProps()
      const { container, rerender } = render(<ChatPane {...props} />)
      act(() => jest.advanceTimersByTime(180))

      const stage = container.querySelector<HTMLElement>('[data-slot="chat-surface-stage"]')
      expect(stage).not.toBeNull()
      // `relative`: popLayout pins the exiting surface against this box.
      // `flex-1 min-h-0`: the stage — not the surfaces — claims the column
      // height, while hosting the docked summary sidebar as a flex-row sibling.
      expect(stage).toHaveClass("relative", "flex-1", "min-h-0")
      expect(stage).toContainElement(screen.getByRole("status"))

      storeState.messages = [loadedMessage]
      storeState.messagesLoading = false
      rerender(<ChatPane {...props} />)
      act(() => jest.advanceTimersByTime(320))

      expect(stage).toContainElement(screen.getByTestId("composer"))
    })
  })

  // Home, notice and conversation all render through one surface stage at the
  // same tree position, so switching between them animates instead of cutting
  // — and switching conversations keeps the conversation subtree mounted.
  describe("surface transitions", () => {
    function surface() {
      return document.querySelector('[data-slot="chat-surface"]')
    }

    it("renders the home welcome on the home surface", () => {
      render(<ChatPane {...makeProps()} activeSession={null} />)
      expect(surface()).toHaveAttribute("data-surface", "home")
    })

    it("renders a conversation on the conversation surface", () => {
      render(<ChatPane {...makeProps()} />)
      expect(surface()).toHaveAttribute("data-surface", "conversation")
    })

    it("renders the runtime notice on its own surface", () => {
      render(<ChatPane {...makeProps()} activeSession={null} runtimeNotice={<p>offline</p>} />)
      expect(surface()).toHaveAttribute("data-surface", "notice")
    })

    it("keeps one stage across home → conversation → another conversation", () => {
      const props = makeProps()
      const view = render(<ChatPane {...props} activeSession={null} />)
      const stage = surface()
      view.rerender(<ChatPane {...props} />)
      expect(surface()).toBe(stage)
      expect(stage).toHaveAttribute("data-surface", "conversation")
      view.rerender(
        <ChatPane {...props} activeSession={{ ...mockSession, id: "s2" } as ChatSession} />
      )
      expect(surface()).toBe(stage)
      expect(stage).toHaveAttribute("data-surface", "conversation")
    })
  })
})

// ── The welcome screen actually reads what settings wrote ──────────────────
//
// `EmptyChatState` has always ACCEPTED `welcomeStyle` / `userName` /
// `onToggleStyle` and rendered a style toggle for them — but no production
// caller passed any of the three, so the name a user typed into Settings was
// written and never read, and the page was permanently `rich`. These pin the
// wiring so it cannot rot back.
describe("ChatPane — welcome personalization reaches the welcome page", () => {
  const emptyStateMock = jest.mocked(EmptyChatState)

  function renderWelcome() {
    // No active session → the welcome branch.
    render(<ChatPane {...makeProps()} activeSession={null} />)
    const props = emptyStateMock.mock.calls.at(-1)?.[0]
    if (!props) throw new Error("EmptyChatState was not rendered")
    return props
  }

  beforeEach(() => {
    emptyStateMock.mockClear()
    settingsState.settings = null
  })

  it("passes the stored display name through to the greeting", () => {
    settingsState.settings = { userName: "Max" }
    expect(renderWelcome().userName).toBe("Max")
  })

  it("passes the stored style through", () => {
    settingsState.settings = { welcomeStyle: "minimal" }
    expect(renderWelcome().welcomeStyle).toBe("minimal")
  })

  it("defaults to minimal when nothing is stored (ADR-0270 §6)", () => {
    expect(renderWelcome().welcomeStyle).toBe("minimal")
  })

  it("offers the inline style toggle on desktop", () => {
    expect(typeof renderWelcome().onToggleStyle).toBe("function")
  })

  it("supplies a hero composer when the shell can dispatch a first turn", () => {
    render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} />)
    expect(emptyStateMock.mock.calls.at(-1)?.[0].composerSlot).toBeTruthy()
  })

  it("lets the shell switch runtime routing off on the hero composer", () => {
    // Where the first turn lands is the shell's knowledge — a team room's send
    // carries no runtime route, so the hero must not offer one there.
    render(
      <ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} heroRouting={false} />
    )
    mockComposerProps.length = 0
    render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
    expect(mockComposerProps.at(-1)).toMatchObject({ placement: "hero", routing: false })
  })

  it("gives the desktop hero the dense skin and the phone its everyday composer", () => {
    render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} />)
    mockComposerProps.length = 0
    render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
    expect(mockComposerProps.at(-1)?.defaultSkin).toBe("dense")

    isCompactLayout = true
    try {
      render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} />)
      mockComposerProps.length = 0
      render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
      // No per-surface override: the box keeps the look of every chat.
      expect(mockComposerProps.at(-1)?.defaultSkin).toBeUndefined()
    } finally {
      isCompactLayout = false
    }
  })

  it("docks the phone's home composer at the bottom, where every conversation has it", () => {
    render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} />)
    expect(emptyStateMock.mock.calls.at(-1)?.[0].composerDock).toBe(false)
    mockComposerProps.length = 0
    render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
    expect(mockComposerProps.at(-1)?.placement).toBe("hero")

    isCompactLayout = true
    try {
      render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} />)
      expect(emptyStateMock.mock.calls.at(-1)?.[0].composerDock).toBe(true)
      mockComposerProps.length = 0
      render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
      // The docked placement: the same scrim, padding and keyboard tracking as
      // the box under a message list.
      expect(mockComposerProps.at(-1)?.placement).toBe("docked")
    } finally {
      isCompactLayout = false
    }
  })

  it("omits the hero composer when the shell cannot create a session", () => {
    expect(renderWelcome().composerSlot).toBeUndefined()
  })

  // ADR-0270 §8, amendment A1: the queue's notice is the hero composer's top
  // edge, right above a send held off.
  it("draws the welcome's notice as the hero composer's strip and holds its send", () => {
    queueWelcomeNotice(STRIP_NOTICE)
    render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} welcomeNotices />)
    expect(emptyStateMock.mock.calls.at(-1)?.[0].startersNoticeSlot).toBeUndefined()
    mockComposerProps.length = 0
    render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
    expect(screen.getByTestId("welcome-notice-strip")).toHaveTextContent("No model connected yet")
    expect(mockComposerProps.at(-1)).toMatchObject({
      placement: "hero",
      welcomeNotice: STRIP_NOTICE,
    })
  })

  // Amendment A2: on a first run the notice takes the starter row, as cards.
  it("puts a first-run notice in the hero's starter row, not on the composer", () => {
    queueWelcomeNotice(STARTERS_NOTICE)
    render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} welcomeNotices />)
    const props = emptyStateMock.mock.calls.at(-1)?.[0]
    const slot = props?.startersNoticeSlot
    expect(isValidElement<{ notice: WelcomeNotice }>(slot) && slot.props.notice).toBe(
      STARTERS_NOTICE
    )
    mockComposerProps.length = 0
    render(<>{props?.composerSlot}</>)
    expect(screen.queryByTestId("welcome-notice-strip")).toBeNull()
    expect(mockComposerProps.at(-1)?.welcomeNotice).toBe(STARTERS_NOTICE)
  })

  it("hands the home welcome's route to the quota notice and opens the hero's picker", () => {
    mockQuotaTitle = "Personal is out of quota"
    render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} welcomeNotices />)
    expect(mockQuotaInputs.at(-1)).toMatchObject({ enabled: true, session: null, room: false })
    render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
    fireEvent.click(screen.getByTestId("welcome-notice-action"))
    expect(mockComposerOpenModelPicker).toHaveBeenCalledTimes(1)
  })

  it("tells the quota notice when the welcome starts a group chat", () => {
    render(
      <ChatPane
        {...makeProps()}
        activeSession={null}
        onHeroSend={jest.fn()}
        welcomeNotices
        welcomeRoomTeamId="team-1"
      />
    )
    expect(mockQuotaInputs.at(-1)).toMatchObject({ room: true })
  })

  it("draws no starter-row notice on a welcome without a composer of its own", () => {
    queueWelcomeNotice(STARTERS_NOTICE)
    render(<ChatPane {...makeProps()} activeSession={null} welcomeNotices />)
    expect(emptyStateMock.mock.calls.at(-1)?.[0].startersNoticeSlot).toBeUndefined()
  })

  // ADR-0270 §6: the hero composer runs the welcome toolbar (engine, model,
  // effort, permission on the row; the rest in More), with the shell's rows.
  it("runs the hero composer's welcome toolbar with the shell's More rows", () => {
    const welcomeComposerMore = [{ id: "character", label: "Character", control: <button /> }]
    render(
      <ChatPane
        {...makeProps()}
        activeSession={null}
        onHeroSend={jest.fn()}
        welcomeComposerMore={welcomeComposerMore}
      />
    )
    mockComposerProps.length = 0
    render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
    expect(mockComposerProps.at(-1)?.welcomeMore).toBe(welcomeComposerMore)
  })

  it("runs the welcome toolbar even when the shell adds no More rows", () => {
    render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} />)
    mockComposerProps.length = 0
    render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
    expect(mockComposerProps.at(-1)?.welcomeMore).toEqual([])
  })

  it("leaves a conversation's composer on its everyday toolbar", () => {
    mockComposerProps.length = 0
    render(<ChatPane {...makeProps()} />)
    expect(mockComposerProps.at(-1)).not.toHaveProperty("welcomeMore")
  })

  // ADR-0270 §6: a starter fills the box and never sends.
  it("puts a picked starter into the hero composer instead of sending it", () => {
    const onHeroSend = jest.fn()
    render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={onHeroSend} />)
    const props = emptyStateMock.mock.calls.at(-1)?.[0]
    // EmptyChatState is mocked: mount the slot it would draw so the hero's
    // handle attaches.
    render(<>{props?.composerSlot}</>)
    mockComposerFill.mockClear()
    act(() => props?.onUseSample("Run the tests"))
    expect(mockComposerFill).toHaveBeenCalledWith("Run the tests")
    expect(onHeroSend).not.toHaveBeenCalled()
  })

  it("offers no starters when the home has no composer to fill", () => {
    const props = renderWelcome()
    expect(props.composerSlot).toBeUndefined()
    expect(props.hideSamples).toBe(true)
  })

  // ADR-0270 §7: the character picked on the welcome is the one the
  // conversation starts as, so its examples are the welcome's starters.
  it("offers the examples of the character the welcome starts as", () => {
    const { useCharacter } = jest.requireMock("@/lib/data-hooks/context") as {
      useCharacter: jest.Mock
    }
    useCharacter.mockImplementation((id?: string) =>
      id === "c_ada"
        ? { id: "c_ada", name: "Ada", persona: { exemplarPrompts: ["Prove it, Ada"] } }
        : undefined
    )
    useNewChatDraftStore.getState().setNewChatDraft({ characterId: "c_ada" })
    try {
      render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} />)
      expect(emptyStateMock.mock.calls.at(-1)?.[0].characterSamples).toEqual(["Prove it, Ada"])
    } finally {
      resetNewChatDraft()
      useCharacter.mockImplementation(() => undefined)
    }
  })

  it("turns the starters of a group chat's welcome into @-examples for its members", () => {
    mockTeamMembers.mockImplementation((teamId) =>
      teamId === "team-x" ? [{ name: "Coder" }, { name: "Critic" }] : []
    )
    try {
      render(
        <ChatPane
          {...makeProps()}
          activeSession={null}
          onHeroSend={jest.fn()}
          welcomeRoomTeamId="team-x"
        />
      )
      expect(emptyStateMock.mock.calls.at(-1)?.[0].roomMembers).toEqual(["Coder", "Critic"])
    } finally {
      mockTeamMembers.mockImplementation(() => [])
    }
  })

  // ADR-0270 §5: a group chat's welcome says where the conversation starts and
  // offers no engine, which a group chat would ignore.
  it("names the group chat above the composer and hides its engine control", () => {
    render(
      <ChatPane
        {...makeProps()}
        activeSession={null}
        onHeroSend={jest.fn()}
        welcomeRoomTeamId="team-x"
      />
    )
    mockComposerProps.length = 0
    render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
    expect(screen.getByTestId("welcome-room-scope-stub")).toHaveAttribute("data-team", "team-x")
    expect(mockComposerProps.at(-1)?.engineHidden).toBe(true)
  })

  it("keeps the engine and draws no group chat line on a direct welcome", () => {
    render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} />)
    mockComposerProps.length = 0
    render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
    expect(screen.queryByTestId("welcome-room-scope-stub")).toBeNull()
    expect(mockComposerProps.at(-1)?.engineHidden).toBe(false)
  })

  it.each([
    ["coding", true, "samples.explorePrompt"],
    ["general", false, "samples.writePrompt"],
  ] as const)(
    "floors the hint carousel with the %s starters the welcome offers",
    (_label, shell, prompt) => {
      mockCanRunShell = shell
      try {
        render(<ChatPane {...makeProps()} activeSession={null} onHeroSend={jest.fn()} />)
        mockComposerProps.length = 0
        render(<>{emptyStateMock.mock.calls.at(-1)?.[0].composerSlot}</>)
        expect(mockComposerProps.at(-1)?.placeholderHints).toEqual(
          expect.arrayContaining([expect.stringContaining(prompt)])
        )
      } finally {
        mockCanRunShell = true
      }
    }
  )
})

describe("ChatPane — a user turn restores an archived conversation (ADR-0213 D2)", () => {
  const archived = { ...mockSession, archivedAt: 1_700_000_000_000 } as ChatSession

  beforeEach(() => {
    unarchiveMock.mockReset().mockResolvedValue(true)
    peekPendingChatPromptMock.mockReset().mockReturnValue(null)
    readOnboardingRequestMock.mockReset().mockReturnValue(null)
    mockPaneRuntime.ownsDecisions = true
    mockPlanDockProps.length = 0
    storeState.messages = [{ id: "m1", role: "user", parts: [] }]
    storeState.messagesLoading = false
    storeState.messagesLoadError = null
    storeState.status = "idle"
  })

  function composerSend() {
    return mockComposerProps.at(-1)?.onSend as (content: SendContent) => Promise<void>
  }

  it("restores an archived conversation when the user sends into it", async () => {
    const props = makeProps()
    render(<ChatPane {...props} activeSession={archived} />)
    await act(async () => {
      await composerSend()("hello")
    })
    expect(unarchiveMock).toHaveBeenCalledWith([archived], { reason: "send" })
    expect(props.onSend).toHaveBeenCalledWith("hello", undefined, undefined, undefined)
  })

  it("leaves an active conversation alone", async () => {
    const props = makeProps()
    render(<ChatPane {...props} />)
    await act(async () => {
      await composerSend()("hello")
    })
    expect(unarchiveMock).not.toHaveBeenCalled()
    expect(props.onSend).toHaveBeenCalled()
  })

  it("still sends when the restore fails, and does not wait for it", async () => {
    let settle: (landed: boolean) => void = () => {}
    unarchiveMock.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          settle = resolve
        })
    )
    const props = makeProps()
    render(<ChatPane {...props} activeSession={archived} />)
    await act(async () => {
      await composerSend()("hello")
    })
    // The restore is still pending; the send went out regardless.
    expect(props.onSend).toHaveBeenCalledTimes(1)
    await act(async () => settle(false))
    expect(props.onSend).toHaveBeenCalledTimes(1)
  })

  it("does not restore the pane's row when it is bound to another session", async () => {
    const props = makeProps()
    render(<ChatPane {...props} activeSession={archived} sessionId="other" />)
    await act(async () => {
      await composerSend()("hello")
    })
    expect(unarchiveMock).not.toHaveBeenCalled()
  })

  it("treats regenerate, edit-and-resend and the error retry as user turns", async () => {
    const MockList = MessageList as jest.Mock
    MockList.mockClear()
    const props = makeProps()
    render(<ChatPane {...props} activeSession={archived} />)
    const listProps = MockList.mock.calls.at(-1)?.[0] as {
      onRegenerate: () => void
      onEditResend: (id: string, text: string) => void
    }
    act(() => listProps.onRegenerate())
    expect(unarchiveMock).toHaveBeenCalledTimes(1)
    expect(props.onRegenerate).toHaveBeenCalledTimes(1)
    // Same archive stamp: the hook restores it once, but every turn still runs.
    act(() => listProps.onEditResend("m1", "edited"))
    expect(props.onEditResend).toHaveBeenCalledWith("m1", "edited")
    expect(unarchiveMock).toHaveBeenCalledTimes(1)
  })

  it("restores from the error card's retry", async () => {
    unarchiveMock.mockResolvedValue(false)
    const MockInline = InlineError as jest.Mock
    MockInline.mockClear()
    storeState.errorMessage = "boom"
    try {
      const props = makeProps()
      render(<ChatPane {...props} activeSession={archived} />)
      const onRetry = MockInline.mock.calls.at(-1)?.[0]?.onRetry as () => Promise<void>
      await act(async () => {
        await onRetry()
      })
      expect(unarchiveMock).toHaveBeenCalledWith([archived], { reason: "send" })
      expect(props.onRegenerate).toHaveBeenCalled()
    } finally {
      storeState.errorMessage = null
    }
  })

  it("treats plan feedback and a plan approval as user turns", async () => {
    unarchiveMock.mockResolvedValue(false)
    const props = makeProps()
    render(<ChatPane {...props} activeSession={archived} />)
    const dock = mockPlanDockProps.at(-1) as {
      onResume: (prompt: string, mode: string) => Promise<void>
      onSendPlanFeedback: (feedback: string) => Promise<void>
    }
    await act(async () => {
      await dock.onSendPlanFeedback("tighten step 2")
    })
    expect(props.onSend).toHaveBeenCalledWith("tighten step 2")
    expect(unarchiveMock).toHaveBeenCalledTimes(1)
    await act(async () => {
      await dock.onResume("approved", "acceptEdits")
    })
    expect(mockPaneRuntime.resumePlan).toHaveBeenCalledWith("approved", "acceptEdits")
    expect(unarchiveMock).toHaveBeenCalledTimes(2)
  })

  it("sends plan feedback through the host's own channel when it has one", async () => {
    const onSendPlanFeedback = jest.fn(async (_feedback: string) => {})
    render(
      <ChatPane {...makeProps()} activeSession={archived} onSendPlanFeedback={onSendPlanFeedback} />
    )
    const dock = mockPlanDockProps.at(-1) as {
      onSendPlanFeedback: (feedback: string) => Promise<void>
    }
    await act(async () => {
      await dock.onSendPlanFeedback("more detail")
    })
    expect(onSendPlanFeedback).toHaveBeenCalledWith("more detail")
    expect(unarchiveMock).toHaveBeenCalledWith([archived], { reason: "send" })
  })

  it("shows the archived banner for an archived conversation only", () => {
    const { rerender } = render(<ChatPane {...makeProps()} />)
    expect(screen.queryByTestId("archived-banner-stub")).not.toBeInTheDocument()
    rerender(<ChatPane {...makeProps()} activeSession={archived} />)
    expect(screen.getByTestId("archived-banner-stub")).toHaveTextContent("s1")
  })

  it("shows the handed-off banner only once a handoff is committed", () => {
    const { rerender } = render(<ChatPane {...makeProps()} />)
    expect(screen.queryByTestId("handed-off-banner-stub")).not.toBeInTheDocument()
    const lock = { ticketId: "t1", targetHostRef: "host-1", at: 1 }
    const base = makeProps().activeSession as ChatSession
    rerender(
      <ChatPane
        {...makeProps()}
        activeSession={{ ...base, handoffLock: { ...lock, state: "frozen" } }}
      />
    )
    expect(screen.queryByTestId("handed-off-banner-stub")).not.toBeInTheDocument()
    rerender(
      <ChatPane
        {...makeProps()}
        activeSession={{ ...base, handoffLock: { ...lock, state: "committed" } }}
      />
    )
    expect(screen.getByTestId("handed-off-banner-stub")).toBeInTheDocument()
  })

  it("shows no banner on an imported subagent transcript", () => {
    render(
      <ChatPane {...makeProps()} activeSession={{ ...archived, kind: "subagent" } as ChatSession} />
    )
    expect(screen.queryByTestId("archived-banner-stub")).not.toBeInTheDocument()
  })
})

describe("ChatPane — feedback while history is on its way", () => {
  afterEach(() => {
    clearAllHistoryPreviews()
    jest.useRealTimers()
  })

  it("dims the held conversation and sweeps a bar while a first-opened one loads", () => {
    jest.useFakeTimers()
    const props = makeProps()
    const { container, rerender } = render(<ChatPane {...props} sessionId="s1" />)
    const pane = container.firstElementChild as HTMLElement
    expect(screen.queryByTestId("pane-switching-indicator")).toBeNull()

    // The next conversation's row is still being read: the pane holds s1.
    rerender(<ChatPane {...props} activeSession={null} sessionId="s2" sessionPending />)
    // A glance-length wait shows nothing at all.
    expect(screen.queryByTestId("pane-switching-indicator")).toBeNull()
    expect(pane).not.toHaveAttribute("data-pane-switching")
    act(() => {
      jest.advanceTimersByTime(LOADING_DELAY_MS + 10)
    })
    expect(screen.getByTestId("pane-switching-indicator")).toBeInTheDocument()
    expect(pane).toHaveAttribute("data-pane-switching")

    // The row lands: the dim lifts at once.
    rerender(<ChatPane {...props} activeSession={{ ...mockSession, id: "s2" }} sessionId="s2" />)
    expect(pane).not.toHaveAttribute("data-pane-switching")
  })

  it("refuses a send from the held conversation instead of delivering it to the one opening (F12)", async () => {
    const props = makeProps()
    const { rerender } = render(<ChatPane {...props} sessionId="s1" />)
    // The shell's callbacks are already bound to s2 while s1 is still drawn.
    rerender(<ChatPane {...props} activeSession={null} sessionId="s2" sessionPending />)
    const held = mockComposerProps.at(-1)
    expect((held?.session as ChatSession | undefined)?.id).toBe("s1")

    let outcome: boolean | void = undefined
    await act(async () => {
      outcome = await (held?.onSend as (content: SendContent) => Promise<boolean | void>)("for s1")
    })
    expect(outcome).toBe(false)
    expect(props.onSend).not.toHaveBeenCalled()

    // Once s2's row is here, its own composer sends through the shell again.
    rerender(<ChatPane {...props} activeSession={{ ...mockSession, id: "s2" }} sessionId="s2" />)
    await act(async () => {
      await (mockComposerProps.at(-1)?.onSend as (content: SendContent) => Promise<void>)("for s2")
    })
    expect(props.onSend).toHaveBeenCalledWith("for s2", undefined, undefined, undefined)
  })

  it("says why a send waits while the conversation still shows its newest messages", async () => {
    jest.useFakeTimers()
    const props = makeProps()
    setHistoryPreview("s1", { messages: [], total: 120 })
    render(<ChatPane {...props} sessionId="s1" />)
    const onSend = mockComposerProps.at(-1)?.onSend as (content: SendContent) => Promise<void>

    let sent: Promise<void> | undefined
    act(() => {
      sent = onSend("hello")
    })
    act(() => {
      jest.advanceTimersByTime(LOADING_DELAY_MS + 10)
    })
    render(<>{mockComposerProps.at(-1)?.runStatus as React.ReactNode}</>)
    expect(screen.getByTestId("history-wait-strip")).toBeInTheDocument()
    expect(props.onSend).not.toHaveBeenCalled()

    await act(async () => {
      clearHistoryPreview("s1")
      await sent
    })
    expect(props.onSend).toHaveBeenCalledWith("hello", undefined, undefined, undefined)
  })

  it("keeps the draft when the preview is cancelled before a send", async () => {
    const props = makeProps()
    setHistoryPreview("s1", { messages: [], total: 120 })
    render(<ChatPane {...props} sessionId="s1" />)
    const onSend = mockComposerProps.at(-1)?.onSend as (content: SendContent) => Promise<boolean>
    await act(async () => {
      const sent = onSend("draft")
      clearAllHistoryPreviews()
      await expect(sent).resolves.toBe(false)
    })
    expect(props.onSend).not.toHaveBeenCalled()
  })

  it("sends at once, with no strip, when the full history is already here", async () => {
    const props = makeProps()
    render(<ChatPane {...props} sessionId="s1" />)
    const onSend = mockComposerProps.at(-1)?.onSend as (content: SendContent) => Promise<void>
    await act(async () => {
      await onSend("hello")
    })
    expect(props.onSend).toHaveBeenCalledTimes(1)
    render(<>{mockComposerProps.at(-1)?.runStatus as React.ReactNode}</>)
    expect(screen.queryByTestId("history-wait-strip")).toBeNull()
  })

  it("keeps the composer mounted when an empty existing session receives its first message (AV13)", () => {
    storeState.messages = []
    const props = makeProps()
    const refNodes: Array<unknown> = []
    const stableRef = (node: unknown) => {
      refNodes.push(node)
    }
    const { rerender } = render(
      <ChatPane {...props} sessionId="s1" composerRef={stableRef as never} />
    )
    expect(refNodes.filter((node) => node === null)).toHaveLength(0)

    storeState.messages = [
      { id: "voice-1", role: "user", parts: [{ type: "text", text: "hello voice" }] },
    ]
    rerender(<ChatPane {...props} sessionId="s1" composerRef={stableRef as never} />)

    // The composer must never have been unmounted during the empty -> chat transition.
    expect(refNodes.filter((node) => node === null)).toHaveLength(0)
  })
})
