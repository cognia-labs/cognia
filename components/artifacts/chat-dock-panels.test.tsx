/**
 * @jest-environment jsdom
 */

import { AgentTeamIcon } from "@/components/mobile/mobile-spot-icon"
import { act, render, screen, fireEvent } from "@testing-library/react"
import type { UIMessage } from "ai"
import type { ComponentType } from "react"
import { makeSessionSlice, useChatStore } from "@/stores/chat"
import {
  CONVERSATION_CHANGES_PANEL_ID,
  PROJECT_OVERVIEW_PANEL_ID,
  SOURCE_CONTROL_PANEL_ID,
  WORKSPACE_PANEL_ID,
  useArtifactSurfacePanels,
  useSessionSurfacePanels,
  type ArtifactSurfacePanelsInput,
  type SessionSurfacePanelsInput,
} from "./chat-dock-panels"
import type {
  ContextPanelDefinition,
  ContextResource,
} from "@cognia/plugin-contract/types/context-workbench"
import type {
  ContextPanelUnavailability,
  HostContextPanelDefinition,
} from "@/lib/context-workbench/panel-availability"
import type { WorkspacePanelAvailability } from "@/hooks/context-workbench/use-workspace-panel-availability"
import { DOCK_SESSION_PANEL_META } from "./dock-panel-meta"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useDockTabsStore } from "@/stores/artifact/dock-tabs-store"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"
import type { Project, Session } from "@cognia/plugin-contract/types/plugin/_compat"

jest.mock("./dock-document/document-panel", () => ({
  DockDocumentPanel: ({ sessionId }: { sessionId: string | null }) => (
    <article aria-label="cloud-document">{sessionId}</article>
  ),
}))

const navigatePanel = jest.fn()
const smartReveal = jest.fn(() => true)
const closePanelTab = jest.fn()
const activateSplit = jest.fn(() => true)
const setDockCollapsed = jest.fn()
const openBrowser = jest.fn()
let jumpToMessage: ((id: string, a?: unknown, b?: unknown) => boolean) | null = null
const toastError = jest.fn()

jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }))

jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) => `${namespace}.${key}`,
}))

// Live queries the rendered panels make resolve to an empty list here.
jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => [],
}))
// The sandbox desktop panel follows the session's resolved GUI binding.
let mockSessionSandboxDesktop: {
  connectionId: string
  containerId?: string
  enabled: boolean
} | null = null
jest.mock("@/hooks/automation/use-session-sandbox-desktop", () => ({
  useSessionSandboxDesktop: () => mockSessionSandboxDesktop,
}))
jest.mock("@/components/settings/automation/sandbox-desktop-viewer", () => ({
  SandboxDesktopViewer: (props: { connectionId: string; enabled: boolean }) => (
    <div data-testid="sandbox-desktop-viewer" data-enabled={String(props.enabled)}>
      {props.connectionId}
    </div>
  ),
}))
jest.mock("@/lib/db/plans", () => ({
  listPlansBySession: jest.fn(async () => []),
  listPlanEvents: jest.fn(async () => []),
}))

let workbenchLayouts: Record<string, unknown> = {}
jest.mock("@/stores/context-workbench/context-workbench-store", () => ({
  ...jest.requireActual("@/stores/context-workbench/context-workbench-store"),
  useContextWorkbenchStore: Object.assign(
    (selector: (state: unknown) => unknown) =>
      selector({ layouts: workbenchLayouts, availablePanelIds: {} }),
    {
      getState: () => ({
        navigatePanel,
        smartReveal,
        closePanelTab,
        activateSplit,
        layouts: workbenchLayouts,
        availablePanelIds: {},
      }),
    }
  ),
}))

// The New Tab page has its own suite; here it only has to hand a tool back.
jest.mock("./dock-new-tab-page", () => ({
  DockNewTabPage: ({
    sessionId,
    onOpenPanel,
    onOpenPage,
  }: {
    sessionId: string | null
    onOpenPanel: (panelId: string) => void
    onOpenPage: (url: string) => void
  }) => (
    <>
      <button type="button" data-session={sessionId} onClick={() => onOpenPanel("workspace")}>
        open workspace
      </button>
      <button type="button" onClick={() => onOpenPage("https://a.test/")}>
        open page
      </button>
    </>
  ),
}))

let mockWorkspaceRevealRequest: unknown = null
jest.mock("@/stores/artifact/artifact-dock-layout-store", () => {
  const store = (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      workspaceRevealRequest: mockWorkspaceRevealRequest,
      clearWorkspaceRevealRequest: jest.fn(),
    })
  store.getState = () => ({
    setDockCollapsed,
    openBrowser,
    workspaceRevealRequest: mockWorkspaceRevealRequest,
    revealConversationChanges: (request: Record<string, unknown>) => {
      mockWorkspaceRevealRequest = { id: "reveal-1", kind: "changes", ...request }
    },
  })
  store.setState = (next: { workspaceRevealRequest?: unknown }) => {
    if ("workspaceRevealRequest" in next) {
      mockWorkspaceRevealRequest = next.workspaceRevealRequest
    }
  }
  return { useArtifactDockLayoutStore: store }
})

jest.mock("@/stores/chat/chat-viewport-store", () => ({
  useChatViewportStore: (selector: (state: unknown) => unknown) => selector({ jumpToMessage }),
}))

// Every panel body is someone else's component with its own suite. Stubbing
// them keeps this file about the catalogue: which panels exist, when they
// apply, and what they hand down.
jest.mock("@/components/context-workbench/resource-workbench-chat-panel", () => ({
  ResourceWorkbenchChatPanel: ({
    getResourceContext,
    pendingPrompt,
    onPendingPromptConsumed,
    selectionHeader,
    asideTargetSessionId,
    multiAside,
  }: {
    getResourceContext?: () => string
    pendingPrompt?: string | null
    onPendingPromptConsumed?: () => void
    selectionHeader?: React.ReactNode
    asideTargetSessionId?: string
    multiAside?: boolean
  }) => (
    <div
      data-testid="chat-panel"
      data-context={getResourceContext?.()}
      data-pending={pendingPrompt ?? ""}
      data-aside={asideTargetSessionId ?? ""}
      data-multi={multiAside ? "yes" : "no"}
    >
      {selectionHeader}
      <button type="button" data-testid="consume" onClick={onPendingPromptConsumed}>
        consume
      </button>
    </div>
  ),
}))

jest.mock("@/components/context-workbench/context-comments-panel", () => ({
  ContextCommentsPanel: ({
    resource,
    revision,
    anchor,
  }: {
    resource: { id: string }
    revision: string
    anchor?: { start: number; end: number }
  }) => (
    <div
      data-testid="comments"
      data-resource={resource.id}
      data-revision={revision}
      data-anchor={anchor ? `${anchor.start}-${anchor.end}` : ""}
    />
  ),
}))

jest.mock("@/components/context-workbench/context-metadata-panel", () => ({
  ContextMetadataPanel: ({
    title,
    fields,
    footer,
  }: {
    title: string
    fields: Array<{ label: string; value: unknown }>
    footer?: React.ReactNode
  }) => (
    <div data-testid="metadata" data-title={title}>
      <span data-testid="metadata-values">{fields.map((f) => String(f.value)).join("|")}</span>
      {footer}
    </div>
  ),
}))

jest.mock("@/components/context-workbench/session-overview-panel", () => ({
  SessionOverviewPanelHost: () => <div data-testid="overview" />,
}))

jest.mock("@/components/context-workbench/session-sources-panel", () => ({
  SessionSourcesPanel: ({ messages }: { messages: unknown[] }) => (
    <div data-testid="sources" data-count={messages.length} />
  ),
}))

jest.mock("@/components/context-workbench/session-usage/session-usage-panel", () => ({
  SESSION_USAGE_PANEL_ID: "session-usage",
  SessionUsagePanel: ({ session, messages }: { session: { id: string }; messages: unknown[] }) => (
    <div data-testid="usage" data-session={session.id} data-count={messages.length} />
  ),
}))

jest.mock("@/components/browser/browser-preview-pane", () => ({
  BrowserPreviewPane: ({
    sessionId,
    initialUrl,
    dockPage,
  }: {
    sessionId?: string
    initialUrl?: string
    dockPage?: {
      owner: string
      tabId: string
      engine: string
      onEngineChange: (engine: string) => void
      onNavigated?: (url: string) => void
    }
  }) => {
    return (
      <div
        data-testid="browser"
        data-session={sessionId ?? "none"}
        data-initial={initialUrl ?? ""}
        data-owner={dockPage?.owner ?? ""}
        data-tab={dockPage?.tabId ?? ""}
      >
        {dockPage ? (
          <>
            <button type="button" onClick={() => dockPage.onEngineChange("embedded")}>
              lightweight
            </button>
            <button type="button" onClick={() => dockPage.onNavigated?.("https://moved.test/")}>
              navigated
            </button>
          </>
        ) : null}
      </div>
    )
  },
}))

jest.mock("@/components/context-workbench/panels/run-context-panel", () => ({
  RunContextPanel: ({ sessionId }: { sessionId: string }) => (
    <div data-testid="run-context" data-session={sessionId} />
  ),
}))

jest.mock("@/components/context-workbench/panels/team-members-panel", () => ({
  TEAM_MEMBERS_PANEL_ID: "team-members",
  TeamMembersPanel: ({
    teamSessionId,
    teamId,
  }: {
    teamSessionId: string | null
    teamId: string | null
  }) => (
    <div
      data-testid="team-members-panel"
      data-session={teamSessionId ?? "none"}
      data-team={teamId ?? "none"}
    />
  ),
}))

jest.mock("@/components/context-workbench/panels/room-settings-section", () => ({
  RoomSettingsPanel: ({ sessionId }: { sessionId: string | null }) => (
    <div data-testid="room-settings-panel" data-session={sessionId ?? "none"} />
  ),
}))

jest.mock("./artifact-panel-content", () => ({
  ArtifactPanelContent: ({ panelMode }: { panelMode: string }) => (
    <div data-testid="preview" data-mode={panelMode} />
  ),
}))

jest.mock("./artifact-list", () => ({
  ArtifactList: ({ sessionId }: { sessionId?: string }) => (
    <div data-testid="artifact-list" data-session={sessionId ?? "none"} />
  ),
}))

jest.mock("./artifact-review-view", () => ({
  ArtifactReviewView: ({ panelMode }: { panelMode: string }) => (
    <div data-testid="review" data-mode={panelMode} />
  ),
}))

jest.mock("./workspace-mode/dock-workspace", () => ({
  DockWorkspace: ({
    activeSessionId,
    layout,
  }: {
    activeSessionId: string | null
    layout: string
  }) => (
    <div data-testid="workspace" data-session={activeSessionId ?? "none"} data-layout={layout} />
  ),
}))

jest.mock("./workspace-mode/conversation-changes-panel", () => ({
  ConversationChangesPanel: ({ sessionId, layout }: { sessionId: string; layout: string }) => (
    <div data-testid="conversation-changes" data-session={sessionId} data-layout={layout} />
  ),
}))

jest.mock("./workspace-mode/project-overview-panel", () => ({
  ProjectOverviewPanel: ({
    projectId,
    onOpenWorkspace,
  }: {
    projectId: string
    onOpenWorkspace: () => void
  }) => (
    <button type="button" data-testid="overview" data-project={projectId} onClick={onOpenWorkspace}>
      overview
    </button>
  ),
}))

const artifact: Artifact = {
  id: "a1",
  sessionId: "s1",
  projectId: "p1",
  messageId: "m1",
  type: "code",
  title: "Widget",
  content: "console.log(1)",
  language: "typescript",
  version: 3,
  createdAt: new Date("2024-01-01T00:00:00Z"),
  updatedAt: new Date("2024-01-02T00:00:00Z"),
  metadata: { runtimeHealth: "ready" },
}

const session = {
  id: "s1",
  title: "Chat",
  projectId: "p1",
  model: "claude",
  providerOverride: "anthropic",
  workingDir: "/repo",
  createdAt: 1700000000000,
  updatedAt: 1700000001000,
  messages: [],
} as unknown as Session

const teamSession = { ...session, kind: "team", teamId: "t1" } as unknown as Session

const project = { id: "p1", name: "Repo", roots: [{ path: "/repo" }] } as unknown as Project

const onWidthHint = jest.fn()

const AVAILABLE: WorkspacePanelAvailability = { host: null, workspace: null }
const HOST_NOT_PAIRED: ContextPanelUnavailability = {
  reason: "host-not-paired",
  recovery: {
    kind: "connect-host",
    intent: "pair",
    destination: { kind: "route", href: "/pair?mode=add" },
  },
}
const NO_PROJECT_ROOT: ContextPanelUnavailability = {
  reason: "no-project-root",
  recovery: { kind: "configure-project", projectId: "p1" },
}

function artifactInput(
  overrides: Partial<ArtifactSurfacePanelsInput> = {}
): ArtifactSurfacePanelsInput {
  return {
    artifactId: "a1",
    artifact,
    activeSessionId: "s1",
    sessionProject: project,
    hostLayout: "desktop",
    workspaceLayout: "desktop",
    workspaceAvailability: AVAILABLE,
    pendingReview: null,
    unresolvedCommentCount: 2,
    pendingRunLearningCount: 4,
    textSelection: { kind: "text", start: 4, end: 9 },
    pendingSelectionComment: null,
    onPendingSelectionComment: jest.fn(),
    scopeKey: "scope::artifact:a1",
    onWidthHint,
    ...overrides,
  }
}

/**
 * The conversation's transcript, in the real chat store: the panels that read
 * it subscribe there themselves rather than through the catalogue's inputs.
 */
function seedTranscript(messages: UIMessage[]) {
  useChatStore.setState((state) => ({
    sessions: { ...state.sessions, s1: { ...makeSessionSlice(), messages } },
  }))
}

beforeEach(() => {
  seedTranscript([{ id: "m1", role: "user", parts: [] }])
})

function sessionInput(
  overrides: Partial<SessionSurfacePanelsInput> = {}
): SessionSurfacePanelsInput {
  return {
    activeSessionId: "s1",
    session,
    sessionProject: project,
    workspaceLayout: "desktop",
    workspaceAvailability: AVAILABLE,
    unresolvedCommentCount: 5,
    pendingRunLearningCount: 3,
    scopeKey: "scope::session:s1",
    onWidthHint,
    ...overrides,
  }
}

/**
 * Collect the catalogue a hook returns without mounting the workbench around
 * it, then render one panel's body at a time.
 */
function collect<T>(hook: (input: T) => ContextPanelDefinition[], input: T) {
  let panels: ContextPanelDefinition[] = []
  function Harness() {
    panels = hook(input)
    return null
  }
  render(<Harness />)
  return panels
}

const ARTIFACT_RESOURCE: ContextResource = {
  kind: "artifact",
  artifactId: "a1",
  version: "3",
  capabilities: [],
}
const SESSION_RESOURCE: ContextResource = { kind: "session", sessionId: "s1", capabilities: [] }

function renderPanel(panel: ContextPanelDefinition, resource: ContextResource) {
  const Renderer = panel.renderer as ComponentType<{
    workbenchInstanceId: string
    resource: ContextResource
    active: boolean
  }>
  return render(<Renderer workbenchInstanceId="wb" resource={resource} active />)
}

function panelById(panels: ContextPanelDefinition[], id: string): ContextPanelDefinition {
  const found = panels.find((panel) => panel.id === id)
  if (!found) throw new Error(`no panel ${id}`)
  return found
}

beforeEach(() => {
  jest.clearAllMocks()
  jumpToMessage = null
})

describe("useArtifactSurfacePanels", () => {
  it("offers the thirteen artifact-surface panels, in a stable order", () => {
    // The rail's group button opens the lowest-ordered panel of an activity, so
    // these numbers are behaviour, not decoration.
    const panels = collect(useArtifactSurfacePanels, artifactInput())
    expect(panels.map((p) => [p.id, p.activity, p.order])).toEqual([
      ["resource-chat", "ai", 25],
      ["comments", "comments", 30],
      ["proposal-review", "review", 20],
      ["preview", "preview-run", 10],
      ["browser", "preview-run", 11],
      ["artifacts", "review", 15],
      ["run-context", "inspect", 37],
      ["metadata", "inspect", 35],
      ["memory", "inspect", 36],
      [PROJECT_OVERVIEW_PANEL_ID, "workspace", 25],
      [WORKSPACE_PANEL_ID, "workspace", 40],
      [CONVERSATION_CHANGES_PANEL_ID, "workspace", 41],
      [SOURCE_CONTROL_PANEL_ID, "workspace", 42],
    ])
  })

  it("claims artifact resources and nothing else", () => {
    const panels = collect(useArtifactSurfacePanels, artifactInput())
    expect(panels.every((p) => p.appliesTo(ARTIFACT_RESOURCE))).toBe(true)
    expect(panels.some((p) => p.appliesTo(SESSION_RESOURCE))).toBe(false)
  })

  it("keeps the browser and the workspace mounted across artifact tabs", () => {
    // Both hold session-scoped state — a loaded page, open Monaco buffers — and
    // `scope: "session"` is what stops a tab switch from tearing them down.
    const panels = collect(useArtifactSurfacePanels, artifactInput())
    expect(panelById(panels, "browser").scope).toBe("session")
    expect(panelById(panels, WORKSPACE_PANEL_ID).scope).toBe("session")
    expect(panelById(panels, CONVERSATION_CHANGES_PANEL_ID).scope).toBe("session")
    expect(panelById(panels, PROJECT_OVERVIEW_PANEL_ID).scope).toBe("session")
    expect(panelById(panels, "preview").scope).toBeUndefined()
  })

  it("badges unresolved comments and a waiting proposal", () => {
    const withReview = collect(
      useArtifactSurfacePanels,
      artifactInput({ pendingReview: { id: "r1" } as never })
    )
    expect(panelById(withReview, "comments").getBadge?.(ARTIFACT_RESOURCE)).toBe(2)
    expect(panelById(withReview, "proposal-review").getBadge?.(ARTIFACT_RESOURCE)).toBe(1)

    const without = collect(useArtifactSurfacePanels, artifactInput())
    expect(panelById(without, "proposal-review").getBadge?.(ARTIFACT_RESOURCE)).toBe(0)
  })

  it("keeps the session run context available while an artifact is active", () => {
    const panels = collect(useArtifactSurfacePanels, artifactInput())
    const panel = panelById(panels, "run-context")
    expect(panel.scope).toBe("session")
    expect(panel.getBadge?.(ARTIFACT_RESOURCE)).toBe(4)
    renderPanel(panel, ARTIFACT_RESOURCE)
    expect(screen.getByTestId("run-context")).toHaveAttribute("data-session", "s1")
  })

  it("hands the artifact's own content to the resource chat", () => {
    const onPendingSelectionComment = jest.fn()
    const panels = collect(
      useArtifactSurfacePanels,
      artifactInput({ pendingSelectionComment: "explain this", onPendingSelectionComment })
    )
    renderPanel(panelById(panels, "resource-chat"), ARTIFACT_RESOURCE)
    expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-context", "console.log(1)")
    expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-pending", "explain this")
    fireEvent.click(screen.getByTestId("consume"))
    expect(onPendingSelectionComment).toHaveBeenCalledWith(null)
  })

  it("anchors a comment to the live selection", () => {
    const panels = collect(useArtifactSurfacePanels, artifactInput())
    renderPanel(panelById(panels, "comments"), ARTIFACT_RESOURCE)
    expect(screen.getByTestId("comments")).toHaveAttribute("data-anchor", "4-9")
    expect(screen.getByTestId("comments")).toHaveAttribute("data-revision", "3")
  })

  it("drops the anchor when nothing is selected", () => {
    const panels = collect(useArtifactSurfacePanels, artifactInput({ textSelection: undefined }))
    renderPanel(panelById(panels, "comments"), ARTIFACT_RESOURCE)
    expect(screen.getByTestId("comments")).toHaveAttribute("data-anchor", "")
  })

  it("renders metadata, falling back for an artifact that has never run", () => {
    const panels = collect(
      useArtifactSurfacePanels,
      artifactInput({ artifact: { ...artifact, language: undefined, metadata: undefined } })
    )
    renderPanel(panelById(panels, "metadata"), ARTIFACT_RESOURCE)
    const values = screen.getByTestId("metadata-values").textContent ?? ""
    expect(values).toContain("contextWorkbench.metadata.unknown")
    expect(values).toContain("contextWorkbench.metadata.notRun")
  })

  it("renders nothing anywhere once the artifact is gone", () => {
    // The id can outlive its artifact (persist-cap eviction, cleared in another
    // tab). Every body has to tolerate that rather than throw inside the dock.
    const panels = collect(useArtifactSurfacePanels, artifactInput({ artifact: undefined }))
    for (const id of ["comments", "proposal-review", "metadata"]) {
      expect(renderPanel(panelById(panels, id), ARTIFACT_RESOURCE).container).toBeEmptyDOMElement()
    }
    renderPanel(panelById(panels, "resource-chat"), ARTIFACT_RESOURCE)
    expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-context", "")
  })

  it("passes the host's density down rather than re-deriving it", () => {
    const panels = collect(
      useArtifactSurfacePanels,
      artifactInput({ hostLayout: "mobile", workspaceLayout: "mobile" })
    )
    renderPanel(panelById(panels, "preview"), ARTIFACT_RESOURCE)
    expect(screen.getByTestId("preview")).toHaveAttribute("data-mode", "mobile")
    renderPanel(panelById(panels, "proposal-review"), ARTIFACT_RESOURCE)
    expect(screen.getByTestId("review")).toHaveAttribute("data-mode", "mobile")
    renderPanel(panelById(panels, WORKSPACE_PANEL_ID), ARTIFACT_RESOURCE)
    expect(screen.getByTestId("workspace")).toHaveAttribute("data-layout", "mobile")
  })

  /**
   * The reason is declared on the definition, so the rail, the menus and Quick
   * Switch can say it before the click; the workbench draws it in the body.
   */
  it("declares why the workspace cannot work here instead of drawing it itself", () => {
    const available = collect(useArtifactSurfacePanels, artifactInput())
    expect(
      (panelById(available, WORKSPACE_PANEL_ID) as HostContextPanelDefinition).unavailable?.(
        ARTIFACT_RESOURCE
      )
    ).toBeNull()

    const panels = collect(
      useArtifactSurfacePanels,
      artifactInput({
        workspaceAvailability: { host: HOST_NOT_PAIRED, workspace: HOST_NOT_PAIRED },
      })
    )
    expect(
      (panelById(panels, WORKSPACE_PANEL_ID) as HostContextPanelDefinition).unavailable?.(
        ARTIFACT_RESOURCE
      )
    ).toEqual(HOST_NOT_PAIRED)
  })

  it("hides the project overview until the conversation has a project with roots", () => {
    const panels = collect(useArtifactSurfacePanels, artifactInput())
    expect(panelById(panels, PROJECT_OVERVIEW_PANEL_ID).appliesTo(ARTIFACT_RESOURCE)).toBe(true)

    const rootless = collect(
      useArtifactSurfacePanels,
      artifactInput({ sessionProject: { ...project, roots: [] } as unknown as Project })
    )
    expect(panelById(rootless, PROJECT_OVERVIEW_PANEL_ID).appliesTo(ARTIFACT_RESOURCE)).toBe(false)

    const none = collect(useArtifactSurfacePanels, artifactInput({ sessionProject: undefined }))
    expect(
      renderPanel(panelById(none, PROJECT_OVERVIEW_PANEL_ID), ARTIFACT_RESOURCE).container
    ).toBeEmptyDOMElement()
  })

  it("routes the overview's hand-off to the workspace panel and widens for it", () => {
    const panels = collect(useArtifactSurfacePanels, artifactInput())
    renderPanel(panelById(panels, PROJECT_OVERVIEW_PANEL_ID), ARTIFACT_RESOURCE)
    fireEvent.click(screen.getByTestId("overview"))
    expect(navigatePanel).toHaveBeenCalledWith("scope::artifact:a1", WORKSPACE_PANEL_ID, "wide")
    expect(onWidthHint).toHaveBeenCalledWith("wide", WORKSPACE_PANEL_ID)
  })

  it("scopes the browser and the artifact list to the conversation, if there is one", () => {
    const panels = collect(useArtifactSurfacePanels, artifactInput({ activeSessionId: null }))
    // The browser shows a conversation's page tabs; with no conversation there
    // are none to show.
    expect(
      renderPanel(panelById(panels, "browser"), ARTIFACT_RESOURCE).container
    ).toBeEmptyDOMElement()
    renderPanel(panelById(panels, "artifacts"), ARTIFACT_RESOURCE)
    expect(screen.getByTestId("artifact-list")).toHaveAttribute("data-session", "none")
  })
})

describe("the artifact's source-message link", () => {
  function renderMetadataFooter() {
    const panels = collect(useArtifactSurfacePanels, artifactInput())
    return renderPanel(panelById(panels, "metadata"), ARTIFACT_RESOURCE)
  }

  it("is absent when no message list is mounted to jump within", () => {
    renderMetadataFooter()
    expect(screen.queryByTestId("artifact-source-message-link")).toBeNull()
  })

  it("jumps to the message the artifact came out of", () => {
    const jump = jest.fn(() => true)
    jumpToMessage = jump
    renderMetadataFooter()
    fireEvent.click(screen.getByTestId("artifact-source-message-link"))
    expect(jump).toHaveBeenCalledWith("m1", undefined, { align: "center" })
    expect(toastError).not.toHaveBeenCalled()
  })

  it("says the message is unreachable rather than swallowing the click", () => {
    // A mounted list is not a reachable message — it can have been compacted
    // away or belong to another session.
    jumpToMessage = jest.fn(() => false)
    renderMetadataFooter()
    fireEvent.click(screen.getByTestId("artifact-source-message-link"))
    expect(toastError).toHaveBeenCalledWith("chat.jump.notFound")
  })
})

describe("the selection composer inside the resource chat", () => {
  function renderComposer(hasSelection: boolean, onPendingSelectionComment = jest.fn()) {
    const panels = collect(
      useArtifactSurfacePanels,
      artifactInput({
        textSelection: hasSelection ? { kind: "text", start: 1, end: 2 } : undefined,
        onPendingSelectionComment,
      })
    )
    renderPanel(panelById(panels, "resource-chat"), ARTIFACT_RESOURCE)
    return onPendingSelectionComment
  }

  it("asks for a selection first, and refuses to send without one", () => {
    renderComposer(false)
    expect(screen.getByText("contextWorkbench.artifactSelectionComment.selectFirst")).toBeTruthy()
    fireEvent.change(screen.getByRole("textbox", { name: /label/ }), {
      target: { value: "why?" },
    })
    expect(screen.getByRole("button", { name: /sendToAi/ })).toBeDisabled()
  })

  it("sends the trimmed comment and clears the box", () => {
    const onPendingSelectionComment = renderComposer(true)
    expect(
      screen.getByText("contextWorkbench.artifactSelectionComment.selectionReady")
    ).toBeTruthy()
    const box = screen.getByRole("textbox", { name: /label/ })
    fireEvent.change(box, { target: { value: "  explain  " } })
    fireEvent.click(screen.getByRole("button", { name: /sendToAi/ }))
    expect(onPendingSelectionComment).toHaveBeenCalledWith("explain")
    expect(box).toHaveValue("")
  })

  it("refuses whitespace even with a selection", () => {
    const onPendingSelectionComment = renderComposer(true)
    fireEvent.change(screen.getByRole("textbox", { name: /label/ }), { target: { value: "   " } })
    expect(screen.getByRole("button", { name: /sendToAi/ })).toBeDisabled()
    expect(onPendingSelectionComment).not.toHaveBeenCalled()
  })
})

describe("useSessionSurfacePanels", () => {
  it("offers the session-surface panels in a stable order", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput())
    expect(panels.find((panel) => panel.id === "squad-context")?.icon).toBe(AgentTeamIcon)
    expect(panels.map((p) => [p.id, p.activity, p.order])).toEqual([
      ["new-tab", "preview-run", 0],
      ["artifacts", "review", 10],
      ["session-sidechat", "ai", 15],
      ["browser", "preview-run", 20],
      ["cloud-document", "preview-run", 21],
      ["sandbox-desktop", "preview-run", 22],
      [PROJECT_OVERVIEW_PANEL_ID, "workspace", 25],
      [WORKSPACE_PANEL_ID, "workspace", 30],
      [CONVERSATION_CHANGES_PANEL_ID, "workspace", 32],
      [SOURCE_CONTROL_PANEL_ID, "workspace", 35],
      ["comments", "comments", 40],
      ["run-context", "inspect", 44],
      ["session-sources", "inspect", 45],
      ["session-usage", "inspect", 47],
      ["metadata", "inspect", 50],
      ["memory", "inspect", 55],
      ["logs", "inspect", 60],
      ["squad-context", "ai", 16],
      ["team-members", "ai", 17],
    ])
  })

  it("claims session resources and nothing else", () => {
    // Team members is the conditional entry — see the tests below. The Tasks
    // panel is the tasks module's (`components/tasks/tasks-dock-panel.tsx`).
    mockSessionSandboxDesktop = { connectionId: "c1", containerId: "k1", enabled: true }
    const panels = collect(
      useSessionSurfacePanels,
      sessionInput({ session: teamSession, newTab: true })
    ).filter((p) => p.id !== "team-members")
    mockSessionSandboxDesktop = null
    expect(panels.every((p) => p.appliesTo(SESSION_RESOURCE))).toBe(true)
    expect(panels.some((p) => p.appliesTo(ARTIFACT_RESOURCE))).toBe(false)
  })

  describe("sandbox desktop", () => {
    afterEach(() => {
      mockSessionSandboxDesktop = null
    })

    it("claims a slot only when the session routes GUI work to a sandbox connection", () => {
      mockSessionSandboxDesktop = null
      const without = panelById(collect(useSessionSurfacePanels, sessionInput()), "sandbox-desktop")
      expect(without.appliesTo(SESSION_RESOURCE)).toBe(false)

      mockSessionSandboxDesktop = { connectionId: "c1", containerId: "k1", enabled: true }
      const panel = panelById(collect(useSessionSurfacePanels, sessionInput()), "sandbox-desktop")
      expect(panel.appliesTo(SESSION_RESOURCE)).toBe(true)
      expect(panel.appliesTo({ ...SESSION_RESOURCE, sessionId: "other" })).toBe(false)
      expect(panel.appliesTo(ARTIFACT_RESOURCE)).toBe(false)
      expect(panel).toMatchObject({
        labelKey: "automation.sandboxConnections.desktopViewer.dockTitle",
        retention: "ephemeral",
        preferredMode: "wide",
        exclusiveSurface: true,
      })
    })

    it("renders the bound connection's viewer and nothing when the binding is gone", () => {
      mockSessionSandboxDesktop = { connectionId: "c1", containerId: "k1", enabled: false }
      const panel = panelById(collect(useSessionSurfacePanels, sessionInput()), "sandbox-desktop")
      const { unmount } = renderPanel(panel, SESSION_RESOURCE)
      const viewer = screen.getByTestId("sandbox-desktop-viewer")
      expect(viewer).toHaveTextContent("c1")
      expect(viewer).toHaveAttribute("data-enabled", "false")
      unmount()

      mockSessionSandboxDesktop = null
      renderPanel(panel, SESSION_RESOURCE)
      expect(screen.queryByTestId("sandbox-desktop-viewer")).toBeNull()
    })
  })

  it("offers the New Tab page to the desktop dock only, as its landing panel", () => {
    const sheet = panelById(collect(useSessionSurfacePanels, sessionInput()), "new-tab")
    expect(sheet.appliesTo(SESSION_RESOURCE)).toBe(false)
    const dock = panelById(
      collect(useSessionSurfacePanels, sessionInput({ newTab: true })),
      "new-tab"
    )
    expect(dock.appliesTo(SESSION_RESOURCE)).toBe(true)
    expect(dock.appliesTo(ARTIFACT_RESOURCE)).toBe(false)
    expect(dock).toMatchObject({ order: 0, retention: "ephemeral" })
  })

  it("names every session panel exactly as the dock's tab strip does", () => {
    const panels = collect(
      useSessionSurfacePanels,
      sessionInput({ session: teamSession, newTab: true })
    )
    expect(Object.keys(DOCK_SESSION_PANEL_META).sort()).toEqual(panels.map((p) => p.id).sort())
    for (const panel of panels) {
      expect([panel.id, DOCK_SESSION_PANEL_META[panel.id]]).toEqual([
        panel.id,
        {
          labelKey: panel.labelKey,
          icon: panel.icon,
          ...(panel.preferredMode ? { preferredMode: panel.preferredMode } : {}),
        },
      ])
    }
  })

  it("registers the document panel for the active session", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput())
    renderPanel(panelById(panels, "cloud-document"), SESSION_RESOURCE)
    expect(screen.getByRole("article", { name: "cloud-document" })).toHaveTextContent("s1")
  })

  it("opens a tool from the New Tab page in the page's place", () => {
    const scopeKey = "scope::session:s1"
    workbenchLayouts = {
      [scopeKey]: { activatedPanelIds: ["browser", "new-tab"], activePanelId: "new-tab" },
    }
    useDockTabsStore.setState({ bySession: {} })
    const panel = panelById(
      collect(useSessionSurfacePanels, sessionInput({ newTab: true })),
      "new-tab"
    )
    renderPanel(panel, SESSION_RESOURCE)
    fireEvent.click(screen.getByRole("button", { name: "open workspace" }))
    expect(closePanelTab).toHaveBeenCalledWith(scopeKey, "new-tab")
    expect(navigatePanel).toHaveBeenCalledWith(scopeKey, "workspace", "wide")
    expect(onWidthHint).toHaveBeenCalledWith("wide", "workspace")
    // The browser panel is not a tab of its own on the desktop strip.
    expect(useDockTabsStore.getState().bySession.s1.order).toEqual(["panel:workspace"])
    workbenchLayouts = {}
  })

  it("opens an address from the New Tab page as a page tab in the page's place", () => {
    const scopeKey = "scope::session:s1"
    useDockTabsStore.setState({ bySession: {} })
    const panel = panelById(
      collect(useSessionSurfacePanels, sessionInput({ newTab: true })),
      "new-tab"
    )
    renderPanel(panel, SESSION_RESOURCE)
    fireEvent.click(screen.getByRole("button", { name: "open page" }))
    const entry = useDockTabsStore.getState().bySession.s1
    expect(entry.pages).toEqual([
      { id: entry.activePageTabId, url: "https://a.test/", title: "", engine: "auto" },
    ])
    expect(closePanelTab).toHaveBeenCalledWith(scopeKey, "new-tab")
    expect(navigatePanel).toHaveBeenCalledWith(expect.any(String), "browser", "wide")
    expect(openBrowser).toHaveBeenCalled()
    expect(onWidthHint).toHaveBeenCalledWith("wide", "browser")
  })

  it("shows the conversation's page tab in the desktop browser panel", () => {
    useDockTabsStore.setState({ bySession: {} })
    useDockTabsStore
      .getState()
      .addPageTab("s1", { id: "pt-1", url: "http://localhost:5173/", title: "", engine: "auto" })
    const panel = panelById(
      collect(useSessionSurfacePanels, sessionInput({ newTab: true })),
      "browser"
    )
    renderPanel(panel, SESSION_RESOURCE)
    const browser = screen.getByTestId("browser")
    expect(browser).toHaveAttribute("data-initial", "http://localhost:5173/")
    expect(browser).toHaveAttribute("data-owner", "chat:s1")
    expect(browser).toHaveAttribute("data-tab", "pt-1")
    fireEvent.click(screen.getByRole("button", { name: "navigated" }))
    expect(useDockTabsStore.getState().bySession.s1.pages[0].url).toBe("https://moved.test/")
    fireEvent.click(screen.getByRole("button", { name: "lightweight" }))
    expect(useDockTabsStore.getState().bySession.s1.pages[0].engine).toBe("embedded")
  })

  it("renders nothing in the desktop browser panel without a page tab", () => {
    useDockTabsStore.setState({ bySession: {} })
    const panel = panelById(
      collect(useSessionSurfacePanels, sessionInput({ newTab: true })),
      "browser"
    )
    renderPanel(panel, SESSION_RESOURCE)
    expect(screen.queryByTestId("browser")).toBeNull()
  })

  it("claims a rail slot for the team roster only inside a team conversation", () => {
    // A direct chat has no roster, so the panel must not take an `ai` slot
    // there — the icon would open a permanently empty surface.
    const direct = panelById(collect(useSessionSurfacePanels, sessionInput()), "team-members")
    expect(direct.appliesTo(SESSION_RESOURCE)).toBe(false)
    expect(direct.appliesTo(ARTIFACT_RESOURCE)).toBe(false)

    const team = panelById(
      collect(useSessionSurfacePanels, sessionInput({ session: teamSession })),
      "team-members"
    )
    expect(team.appliesTo(SESSION_RESOURCE)).toBe(true)
    expect(team.appliesTo(ARTIFACT_RESOURCE)).toBe(false)
    renderPanel(team, SESSION_RESOURCE)
    expect(screen.getByTestId("team-members-panel")).toHaveAttribute("data-team", "t1")
    expect(screen.getByTestId("team-members-panel")).toHaveAttribute("data-session", "s1")
  })

  it("gives an IM group or a shared conversation its room settings in the same slot (ADR-0177 batch 4)", () => {
    const group = {
      ...session,
      platformBinding: {
        platform: "lark",
        adapterId: "a1",
        conversationKey: "lark:a1:oc_1",
        scopeKind: "group",
      },
    } as unknown as Session
    const im = panelById(
      collect(useSessionSurfacePanels, sessionInput({ session: group })),
      "team-members"
    )
    expect(im.appliesTo(SESSION_RESOURCE)).toBe(true)
    expect(im.labelKey).toBe("desktop.memberList.roomSettings.title")
    renderPanel(im, SESSION_RESOURCE)
    expect(screen.getByTestId("room-settings-panel")).toHaveAttribute("data-session", "s1")
    expect(screen.queryByTestId("team-members-panel")).toBeNull()

    const shared = { ...session, collaboration: {} } as unknown as Session
    expect(
      panelById(
        collect(useSessionSurfacePanels, sessionInput({ session: shared })),
        "team-members"
      ).appliesTo(SESSION_RESOURCE)
    ).toBe(true)

    // A one-to-one IM chat is not a room.
    const dm = {
      ...session,
      platformBinding: {
        platform: "lark",
        adapterId: "a1",
        conversationKey: "lark:a1:ou_1",
        scopeKind: "private",
      },
    } as unknown as Session
    expect(
      panelById(
        collect(useSessionSurfacePanels, sessionInput({ session: dm })),
        "team-members"
      ).appliesTo(SESSION_RESOURCE)
    ).toBe(false)
  })

  it("keeps sidechat off an embedded resource workbench", () => {
    const aside = { ...session, id: "resource-workbench:a1", kind: "resource-workbench" as const }
    // An aside to an aside has no main thread to be an aside *to*.
    const sidechat = panelById(
      collect(useSessionSurfacePanels, sessionInput({ activeSessionId: aside.id, session: aside })),
      "session-sidechat"
    )
    expect(
      sidechat.appliesTo({
        kind: "session",
        sessionId: "resource-workbench:a1",
        capabilities: [],
      })
    ).toBe(false)
    expect(sidechat.requiresChatScope).toBe(true)
  })

  it("offers sidechat after promotion preserves the original aside ID", () => {
    const id = "resource-workbench:a1"
    const sidechat = panelById(
      collect(
        useSessionSurfacePanels,
        sessionInput({ activeSessionId: id, session: { ...session, id, kind: "direct" } })
      ),
      "session-sidechat"
    )
    expect(sidechat.appliesTo({ kind: "session", sessionId: id, capabilities: [] })).toBe(true)
  })

  it.each([null, session])(
    "hides sidechat until the prefixed resource's own row is known: %j",
    (row) => {
      const id = "resource-workbench:unloaded"
      const sidechat = panelById(
        collect(useSessionSurfacePanels, sessionInput({ activeSessionId: id, session: row })),
        "session-sidechat"
      )
      expect(sidechat.appliesTo({ kind: "session", sessionId: id, capabilities: [] })).toBe(false)
    }
  )

  it("feeds the sidechat the thread as it stands now, not as it was", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput())
    renderPanel(panelById(panels, "session-sidechat"), SESSION_RESOURCE)
    expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-aside", "s1")
    expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-multi", "yes")
  })

  it("feeds the sidechat the visible branch only, never a superseded sibling", () => {
    useChatStore.setState({
      sessions: {
        s1: {
          ...makeSessionSlice(),
          messages: [
            { id: "u1", role: "user", parts: [{ type: "text", text: "question" }] },
            {
              id: "a-old",
              role: "assistant",
              parts: [{ type: "text", text: "superseded answer" }],
              metadata: { branchGroupId: "g1", branchIndex: 0 },
            },
            {
              id: "a-new",
              role: "assistant",
              parts: [{ type: "text", text: "current answer" }],
              metadata: { branchGroupId: "g1", branchIndex: 1 },
            },
          ],
          activeBranchByGroup: { g1: "a-new" },
        },
      },
    } as never)
    const panels = collect(useSessionSurfacePanels, sessionInput())
    renderPanel(panelById(panels, "session-sidechat"), SESSION_RESOURCE)
    const context = screen.getByTestId("chat-panel").getAttribute("data-context") ?? ""
    expect(context).toContain("current answer")
    expect(context).not.toContain("superseded answer")
  })

  it("shows a placeholder instead of a sidechat when no conversation is open", () => {
    const panels = collect(
      useSessionSurfacePanels,
      sessionInput({ activeSessionId: null, session: null })
    )
    const sidechat = panelById(panels, "session-sidechat")
    expect(sidechat.requiresChatScope).toBe(false)
    renderPanel(sidechat, SESSION_RESOURCE)
    expect(screen.getByText("contextWorkbench.sidechatPlaceholder.title")).toBeTruthy()
    expect(screen.queryByTestId("chat-panel")).toBeNull()
  })

  it("comments on the conversation itself, keyed to its last update", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput())
    expect(panelById(panels, "comments").getBadge?.(SESSION_RESOURCE)).toBe(5)
    renderPanel(panelById(panels, "comments"), SESSION_RESOURCE)
    expect(screen.getByTestId("comments")).toHaveAttribute("data-resource", "s1")
    expect(screen.getByTestId("comments")).toHaveAttribute("data-revision", "1700000001000")
  })

  it("falls back to revision 0 for a session record that has not loaded", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput({ session: null }))
    renderPanel(panelById(panels, "comments"), SESSION_RESOURCE)
    expect(screen.getByTestId("comments")).toHaveAttribute("data-revision", "0")
  })

  it("renders nothing for comments and metadata with no conversation at all", () => {
    const panels = collect(
      useSessionSurfacePanels,
      sessionInput({ activeSessionId: null, session: null })
    )
    expect(
      renderPanel(panelById(panels, "comments"), SESSION_RESOURCE).container
    ).toBeEmptyDOMElement()
    expect(panelById(panels, "metadata").renderer).toBeDefined()
  })

  it("reports the session's settings, naming what it does not know", () => {
    const panels = collect(
      useSessionSurfacePanels,
      sessionInput({
        session: {
          ...session,
          model: undefined,
          providerOverride: undefined,
          workingDir: undefined,
        } as unknown as Session,
      })
    )
    renderPanel(panelById(panels, "metadata"), SESSION_RESOURCE)
    expect(screen.getByTestId("overview")).toBeInTheDocument()
    const next = collect(useSessionSurfacePanels, sessionInput())
    expect(panelById(next, "metadata").renderer).toBe(panelById(panels, "metadata").renderer)
  })

  it("lists the sources behind the conversation", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput())
    renderPanel(panelById(panels, "session-sources"), SESSION_RESOURCE)
    expect(screen.getByTestId("sources")).toHaveAttribute("data-count", "1")
  })

  it("draws the conversation's usage and context from the dock's live transcript", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput())
    renderPanel(panelById(panels, "session-usage"), SESSION_RESOURCE)
    expect(screen.getByTestId("usage")).toHaveAttribute("data-session", "s1")
    expect(screen.getByTestId("usage")).toHaveAttribute("data-count", "1")
  })

  it("renders no usage panel without a session", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput({ session: null }))
    renderPanel(panelById(panels, "session-usage"), SESSION_RESOURCE)
    expect(screen.queryByTestId("usage")).not.toBeInTheDocument()
  })

  it("opens the session run context and badges pending learning proposals", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput())
    const panel = panelById(panels, "run-context")
    expect(panel.getBadge?.(SESSION_RESOURCE)).toBe(3)
    expect(panel.scope).toBe("session")
    renderPanel(panel, SESSION_RESOURCE)
    expect(screen.getByTestId("run-context")).toHaveAttribute("data-session", "s1")
  })

  it("routes the overview's hand-off to the workspace panel and widens for it", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput())
    renderPanel(panelById(panels, PROJECT_OVERVIEW_PANEL_ID), SESSION_RESOURCE)
    fireEvent.click(screen.getByTestId("overview"))
    expect(navigatePanel).toHaveBeenCalledWith("scope::session:s1", WORKSPACE_PANEL_ID, "wide")
    expect(onWidthHint).toHaveBeenCalledWith("wide", WORKSPACE_PANEL_ID)
  })

  it("hides the project overview until the conversation has a project with roots", () => {
    const rootless = collect(
      useSessionSurfacePanels,
      sessionInput({ sessionProject: { ...project, roots: [] } as unknown as Project })
    )
    expect(panelById(rootless, PROJECT_OVERVIEW_PANEL_ID).appliesTo(SESSION_RESOURCE)).toBe(false)

    const none = collect(useSessionSurfacePanels, sessionInput({ sessionProject: undefined }))
    expect(
      renderPanel(panelById(none, PROJECT_OVERVIEW_PANEL_ID), SESSION_RESOURCE).container
    ).toBeEmptyDOMElement()
  })

  it("declares the workspace's reason on the workspace and the Host's on source control", () => {
    const panels = collect(
      useSessionSurfacePanels,
      sessionInput({ workspaceAvailability: { host: null, workspace: NO_PROJECT_ROOT } })
    )
    const declared = (id: string) =>
      (panelById(panels, id) as HostContextPanelDefinition).unavailable?.(SESSION_RESOURCE) ?? null
    expect(declared(WORKSPACE_PANEL_ID)).toEqual(NO_PROJECT_ROOT)
    // Source control follows the git store's repository, not the conversation's
    // workspace: a missing project folder is not its reason.
    expect(declared(SOURCE_CONTROL_PANEL_ID)).toBeNull()
    expect(declared(CONVERSATION_CHANGES_PANEL_ID)).toBeNull()

    const offline = collect(
      useSessionSurfacePanels,
      sessionInput({ workspaceAvailability: { host: HOST_NOT_PAIRED, workspace: HOST_NOT_PAIRED } })
    )
    expect(
      (panelById(offline, SOURCE_CONTROL_PANEL_ID) as HostContextPanelDefinition).unavailable?.(
        SESSION_RESOURCE
      )
    ).toEqual(HOST_NOT_PAIRED)
    expect(
      (
        panelById(offline, CONVERSATION_CHANGES_PANEL_ID) as HostContextPanelDefinition
      ).unavailable?.(SESSION_RESOURCE)
    ).toEqual(HOST_NOT_PAIRED)
  })

  it("passes the host's density to the workspace and conversation changes panels", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput({ workspaceLayout: "mobile" }))
    renderPanel(panelById(panels, WORKSPACE_PANEL_ID), SESSION_RESOURCE)
    expect(screen.getByTestId("workspace")).toHaveAttribute("data-layout", "mobile")
    renderPanel(panelById(panels, CONVERSATION_CHANGES_PANEL_ID), SESSION_RESOURCE)
    expect(screen.getByTestId("conversation-changes")).toHaveAttribute("data-session", "s1")
    expect(screen.getByTestId("conversation-changes")).toHaveAttribute("data-layout", "mobile")
  })

  it("scopes the browser and the artifact list to the conversation, if there is one", () => {
    const panels = collect(useSessionSurfacePanels, sessionInput({ activeSessionId: null }))
    expect(
      renderPanel(panelById(panels, "browser"), SESSION_RESOURCE).container
    ).toBeEmptyDOMElement()
    renderPanel(panelById(panels, "artifacts"), SESSION_RESOURCE)
    expect(screen.getByTestId("artifact-list")).toHaveAttribute("data-session", "none")
  })
})

// The workbench mounts `<panel.renderer />`, so a renderer's identity IS its
// panel's lifetime. The sidechat twitched because the dock's `session` is a live
// query — a new object on every read — and every renderer was rebuilt from it,
// so the aside remounted (and flashed its empty state) several times a second.
describe("panel lifetime", () => {
  type RendererProps = { workbenchInstanceId: string; resource: ContextResource; active: boolean }

  function SessionHost({ input, panelId }: { input: SessionSurfacePanelsInput; panelId: string }) {
    const Renderer = panelById(useSessionSurfacePanels(input), panelId)
      .renderer as ComponentType<RendererProps>
    return <Renderer workbenchInstanceId="wb" resource={SESSION_RESOURCE} active />
  }

  function ArtifactHost({
    input,
    panelId,
  }: {
    input: ArtifactSurfacePanelsInput
    panelId: string
  }) {
    const Renderer = panelById(useArtifactSurfacePanels(input), panelId)
      .renderer as ComponentType<RendererProps>
    return <Renderer workbenchInstanceId="wb" resource={ARTIFACT_RESOURCE} active />
  }

  it("keeps every session renderer when only the facts they render change", () => {
    const seen: ContextPanelDefinition[][] = []
    function Harness({ input }: { input: SessionSurfacePanelsInput }) {
      seen.push(useSessionSurfacePanels(input))
      return null
    }
    const { rerender } = render(<Harness input={sessionInput()} />)
    rerender(
      <Harness
        input={sessionInput({
          session: { ...session, updatedAt: 1700000009000 } as unknown as Session,
          unresolvedCommentCount: 9,
        })}
      />
    )
    const before = seen[0]!
    const after = seen.at(-1)!
    for (const panel of before) {
      expect(panelById(after, panel.id).renderer).toBe(panel.renderer)
    }
    // The badge, which is not a renderer, still follows.
    expect(panelById(after, "comments").getBadge?.(SESSION_RESOURCE)).toBe(9)
  })

  it("rebuilds the session renderers when the conversation changes", () => {
    const seen: ContextPanelDefinition[][] = []
    function Harness({ input }: { input: SessionSurfacePanelsInput }) {
      seen.push(useSessionSurfacePanels(input))
      return null
    }
    const { rerender } = render(<Harness input={sessionInput()} />)
    rerender(<Harness input={sessionInput({ activeSessionId: "s2" })} />)
    expect(panelById(seen.at(-1)!, "session-sidechat").renderer).not.toBe(
      panelById(seen[0]!, "session-sidechat").renderer
    )
  })

  it("updates a mounted panel in place when its facts change", () => {
    const { rerender } = render(<SessionHost input={sessionInput()} panelId="comments" />)
    const node = screen.getByTestId("comments")
    expect(node).toHaveAttribute("data-revision", "1700000001000")

    rerender(
      <SessionHost
        input={sessionInput({
          session: { ...session, updatedAt: 1700000009000 } as unknown as Session,
        })}
        panelId="comments"
      />
    )
    expect(screen.getByTestId("comments")).toBe(node)
    expect(node).toHaveAttribute("data-revision", "1700000009000")
  })

  it("keeps the sidechat mounted while the main thread streams, and reads it at send time", () => {
    const { rerender } = render(<SessionHost input={sessionInput()} panelId="session-sidechat" />)
    const node = screen.getByTestId("chat-panel")
    act(() =>
      seedTranscript([
        { id: "m1", role: "user", parts: [] },
        { id: "m2", role: "assistant", parts: [{ type: "text", text: "streamed" }] },
      ])
    )
    rerender(
      <SessionHost
        input={sessionInput({ session: { ...session } as unknown as Session })}
        panelId="session-sidechat"
      />
    )
    expect(screen.getByTestId("chat-panel")).toBe(node)
  })

  it("keeps every artifact renderer across an artifact save", () => {
    const seen: ContextPanelDefinition[][] = []
    function Harness({ input }: { input: ArtifactSurfacePanelsInput }) {
      seen.push(useArtifactSurfacePanels(input))
      return null
    }
    const { rerender } = render(<Harness input={artifactInput()} />)
    rerender(
      <Harness
        input={artifactInput({
          artifact: { ...artifact, version: 9, content: "console.log(2)" },
          textSelection: { kind: "text", start: 1, end: 2 },
        })}
      />
    )
    for (const panel of seen[0]!) {
      expect(panelById(seen.at(-1)!, panel.id).renderer).toBe(panel.renderer)
    }
  })

  it("hands a mounted artifact panel the saved artifact without remounting it", () => {
    const { rerender } = render(<ArtifactHost input={artifactInput()} panelId="comments" />)
    const node = screen.getByTestId("comments")
    rerender(
      <ArtifactHost
        input={artifactInput({ artifact: { ...artifact, version: 9 } })}
        panelId="comments"
      />
    )
    expect(screen.getByTestId("comments")).toBe(node)
    expect(node).toHaveAttribute("data-revision", "9")
  })

  it("reads the artifact's current content when the resource chat sends", () => {
    const { rerender } = render(<ArtifactHost input={artifactInput()} panelId="resource-chat" />)
    rerender(
      <ArtifactHost
        input={artifactInput({ artifact: { ...artifact, content: "saved since" } })}
        panelId="resource-chat"
      />
    )
    // The stub calls `getResourceContext` while rendering; a re-render driven by
    // the pending prompt reads the saved content, not the mount-time copy.
    rerender(
      <ArtifactHost
        input={artifactInput({
          artifact: { ...artifact, content: "saved since" },
          pendingSelectionComment: "why?",
        })}
        panelId="resource-chat"
      />
    )
    expect(screen.getByTestId("chat-panel")).toHaveAttribute("data-context", "saved since")
  })
})

describe("the browser in the second pane (F2)", () => {
  const scopeKey = "scope::session:s1"

  function renderBrowser(active: boolean) {
    const panel = panelById(
      collect(useSessionSurfacePanels, sessionInput({ newTab: true })),
      "browser"
    )
    const Renderer = panel.renderer as ComponentType<{
      workbenchInstanceId: string
      resource: ContextResource
      active: boolean
    }>
    return render(<Renderer workbenchInstanceId="wb" resource={SESSION_RESOURCE} active={active} />)
  }

  beforeEach(() => {
    workbenchLayouts = { [scopeKey]: { activePanelId: "metadata", splitPanelId: "browser" } }
    useDockTabsStore.setState({ bySession: {} })
  })
  afterEach(() => {
    workbenchLayouts = {}
  })

  it("starts with the New Tab page in the pane instead of a blank one", () => {
    renderBrowser(true)

    expect(screen.getByRole("button", { name: "open page" })).toBeInTheDocument()
    // The first pane is left alone: nothing navigated, no tab invented.
    expect(navigatePanel).not.toHaveBeenCalled()
    expect(useDockTabsStore.getState().bySession.s1).toBeUndefined()
  })

  it("opens an address in this pane without moving the first one", () => {
    renderBrowser(true)
    fireEvent.click(screen.getByRole("button", { name: "open page" }))

    const entry = useDockTabsStore.getState().bySession.s1
    expect(entry.pages).toEqual([
      { id: entry.activePageTabId, url: "https://a.test/", title: "", engine: "auto" },
    ])
    expect(navigatePanel).not.toHaveBeenCalled()
    expect(screen.getByTestId("browser")).toHaveAttribute("data-initial", "https://a.test/")
  })

  it("puts a chosen tool in this pane", () => {
    renderBrowser(true)
    fireEvent.click(screen.getByRole("button", { name: "open workspace" }))

    expect(activateSplit).toHaveBeenCalledWith(scopeKey, "workspace")
    expect(navigatePanel).not.toHaveBeenCalled()
  })

  it("shows the conversation's last page when none is in front", () => {
    act(() => {
      useDockTabsStore
        .getState()
        .addPageTab("s1", { id: "pt-1", url: "https://b.test/", title: "", engine: "auto" })
      useDockTabsStore.getState().setActivePageTab("s1", null)
    })
    renderBrowser(true)

    expect(useDockTabsStore.getState().bySession.s1.activePageTabId).toBe("pt-1")
    expect(navigatePanel).not.toHaveBeenCalled()
  })

  it("does nothing while the pane is not on screen", () => {
    renderBrowser(false)
    expect(screen.queryByRole("button", { name: "open page" })).not.toBeInTheDocument()
  })
})

describe("the browser below the desktop breakpoint (A14)", () => {
  beforeEach(() => useDockTabsStore.setState({ bySession: {} }))

  it.each([
    [
      "session",
      () => collect(useSessionSurfacePanels, sessionInput({ newTab: false })),
      SESSION_RESOURCE,
    ],
    ["artifact", () => collect(useArtifactSurfacePanels, artifactInput()), ARTIFACT_RESOURCE],
  ] as const)("shows the task's page tab on the %s surface", (_surface, panels, resource) => {
    act(() =>
      useDockTabsStore
        .getState()
        .addPageTab("s1", { id: "pt-1", url: "https://kept.test/", title: "", engine: "auto" })
    )
    renderPanel(panelById(panels(), "browser"), resource)
    expect(screen.getByTestId("browser")).toHaveAttribute("data-tab", "pt-1")
    expect(screen.getByTestId("browser")).toHaveAttribute("data-initial", "https://kept.test/")
  })
})

describe("split-chat secondary session reveal in DockConversationChangesPanel (A14)", () => {
  it("targets the open split secondary session when revealConversationChanges names it", () => {
    useChatStore.setState({
      activeSessionId: "s1",
      splitSessionId: "s-split",
      openSessionIds: ["s1", "s-split"],
    })
    act(() => {
      useArtifactDockLayoutStore.getState().revealConversationChanges({
        sessionId: "s-split",
        rootPath: "/repo-split",
        source: { kind: "turn", runId: "run:split:1" },
      })
    })
    const panels = collect(useSessionSurfacePanels, sessionInput({ activeSessionId: "s1" }))
    renderPanel(panelById(panels, CONVERSATION_CHANGES_PANEL_ID), SESSION_RESOURCE)
    expect(screen.getByTestId("conversation-changes")).toHaveAttribute("data-session", "s-split")
    useArtifactDockLayoutStore.setState({ workspaceRevealRequest: null })
  })
})
