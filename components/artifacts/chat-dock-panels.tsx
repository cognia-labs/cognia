"use client"

/**
 * The chat dock's panel catalogue — every surface the right rail can show, for
 * both of its resource kinds.
 *
 * These definitions used to live inline in `artifact-dock.tsx`, interleaved with
 * that file's width-hint and reveal-intent plumbing. They are lifted out
 * verbatim for one reason: the dock kernel (ADR-0102) consumes a *list of panel
 * definitions*, so whichever engine renders the chat dock — today's
 * `ContextWorkbench`, tomorrow's `DockHost` — needs the same list from the same
 * place. Keeping them inline would mean maintaining two copies of nine panels
 * behind a feature flag.
 *
 * This module is deliberately pure catalogue: no layout, no persistence, no
 * engine. Each hook takes the facts a panel needs and returns the array.
 *
 * **Renderer identity is a panel's lifetime.** The workbench mounts
 * `<panel.renderer />`, so a new renderer function is a new component and the
 * panel remounts. The renderers here are built once per conversation (and per
 * artifact) and read the facts they render from `usePanelInputs`, so a new
 * `session` object, a streamed message or an artifact save re-renders a panel
 * instead of rebuilding it. See `hooks/context-workbench/use-panel-inputs.ts`
 * for the loop this used to be.
 */

import { SandboxDesktopViewer } from "@/components/settings/automation/sandbox-desktop-viewer"
import { useSessionSandboxDesktop } from "@/hooks/automation/use-session-sandbox-desktop"
import { AgentTeamIcon } from "@/components/mobile/mobile-spot-icon"
import {
  ActivityIcon,
  BotIcon,
  BrainIcon,
  ChartPieIcon,
  GitBranchIcon,
  GitCompareArrowsIcon,
  History,
  LibraryIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  MonitorPlayIcon,
  PanelsTopLeftIcon,
  SearchCodeIcon,
  FileSearchIcon,
  FileTextIcon,
  FolderKanbanIcon,
  InfoIcon,
  GlobeIcon,
  CornerUpLeftIcon,
  ListChecksIcon,
  PlusIcon,
  Settings2Icon,
  UsersIcon,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Textarea } from "@/components/ui/textarea"
import { buildAsideContext } from "@/lib/chat/session-aside-context"
import {
  isEmbeddedAside,
  surfaceBindingForContextResource,
} from "@/lib/context-workbench/resource-session"
import {
  usePanelInput,
  usePanelInputs,
  type PanelInputs,
} from "@/hooks/context-workbench/use-panel-inputs"
import { selectVisibleMessages, useChatStore, useSessionMessages } from "@/stores/chat"
import { useChatViewportStore } from "@/stores/chat/chat-viewport-store"
import { useContextWorkbenchStore } from "@/stores/context-workbench/context-workbench-store"
import { ResourceWorkbenchChatPanel } from "@/components/context-workbench/resource-workbench-chat-panel"
import { SessionOverviewPanelHost } from "@/components/context-workbench/session-overview-panel"
import {
  SESSION_USAGE_PANEL_ID,
  SessionUsagePanel,
} from "@/components/context-workbench/session-usage/session-usage-panel"
import { ContextMetadataPanel } from "@/components/context-workbench/context-metadata-panel"
import { ContextCommentsPanel } from "@/components/context-workbench/context-comments-panel"
import { SessionSourcesPanel } from "@/components/context-workbench/session-sources-panel"
import { BrowserPreviewPane } from "@/components/browser/browser-preview-pane"
import { DockDocumentPanel } from "./dock-document/document-panel"
import { ArtifactPanelContent, type ArtifactPanelMode } from "./artifact-panel-content"
import { ArtifactList } from "./artifact-list"
import {
  CONVERSATION_CHANGES_PANEL_ID,
  PROJECT_OVERVIEW_PANEL_ID,
  SESSION_ARTIFACT_LIST_PANEL_ID,
  SIDECHAT_PANEL_ID,
  SOURCE_CONTROL_PANEL_ID,
  WORKSPACE_PANEL_ID,
} from "@/lib/artifacts/session-workbench-scope-key"
import { ArtifactReviewView } from "./artifact-review-view"
import { DockNewTabPage } from "./dock-new-tab-page"
import { NarrowDockBrowser } from "./dock-narrow-browser"
import { drawnDockTabs } from "./dock-tab-strip"
import {
  newPageTabId,
  panelTabKey,
  selectActivePageTab,
  selectPageTabs,
  useDockTabsStore,
  type DockPageEngine,
} from "@/stores/artifact/dock-tabs-store"
import { DOCK_BROWSER_PANEL_ID, openDockPage, setDockPageEngine } from "@/lib/artifacts/dock-pages"
import { chatPageOwner } from "@/lib/browser/shared-local-browser"
import {
  DOCK_SESSION_PANEL_META,
  NEW_TAB_PANEL_ID,
  SANDBOX_DESKTOP_PANEL_ID,
} from "./dock-panel-meta"
import { ConversationChangesPanel } from "./workspace-mode/conversation-changes-panel"
import { DockWorkspace } from "./workspace-mode/dock-workspace"
import { ProjectOverviewPanel } from "./workspace-mode/project-overview-panel"
import { WorkspaceReview } from "./workspace-mode/workspace-review"
import { isSnapshotSelection } from "./workspace-mode/snapshot-review"
import { buildDiffContextSelection } from "@/components/editor/project/file-chat-context"
import type { DiffChatPayload } from "@/components/source-control/hunk-actions"
import { useGitActions } from "@/hooks/git/use-git-actions"
import { resolveReviewSide } from "@/lib/git/diff-presentation"
import { refreshGitStatus } from "@/lib/git/load"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useGitStore } from "@/stores/git/git-store"
import type { ReviewScopeChoice } from "@/types/review"
import { MemoryWorkbenchPanel } from "@/components/context-workbench/panels/memory-workbench-panel"
import { SourceControlWorkbenchPanel } from "@/components/context-workbench/panels/source-control-workbench-panel"
import { LogsWorkbenchPanel } from "@/components/context-workbench/panels/logs-workbench-panel"
import {
  SQUAD_CONTEXT_PANEL_ID,
  SquadContextPanel,
} from "@/components/context-workbench/panels/squad-context-panel"
import {
  TEAM_MEMBERS_PANEL_ID,
  TeamMembersPanel,
} from "@/components/context-workbench/panels/team-members-panel"
import { RoomSettingsPanel } from "@/components/context-workbench/panels/room-settings-section"
import { roomKindOf } from "@/lib/chat/room/kind"
import { RunContextPanel } from "@/components/context-workbench/panels/run-context-panel"
import type {
  ContextPanelMode,
  ContextPanelRenderProps,
  TextSelectionCoordinates,
} from "@/types/context-workbench"
import type { HostContextPanelDefinition } from "@/lib/context-workbench/panel-availability"
import type { WorkspacePanelAvailability } from "@/hooks/context-workbench/use-workspace-panel-availability"
import type { Artifact, CanvasPendingReview } from "@/types/artifact/artifact"
import type { Project, Session } from "@/types/plugin/_compat"

/**
 * The two project surfaces need the wider sizing profile: the editor carries a
 * file tree + Monaco + Git diff, while the overview carries analysis and a
 * compact Source Control changes list.
 */
export {
  CONVERSATION_CHANGES_PANEL_ID,
  PROJECT_OVERVIEW_PANEL_ID,
  SOURCE_CONTROL_PANEL_ID,
  WORKSPACE_PANEL_ID,
}

/** How dense the panels should render — the host's decision, not the viewport's. */
type ChatDockWorkspaceLayout = "mobile" | "desktop"

export interface ArtifactSurfacePanelsInput {
  artifactId: string
  /** `undefined` once the id outlives its artifact; panels render nothing. */
  artifact: Artifact | undefined
  activeSessionId: string | null
  sessionProject: Project | undefined
  hostLayout: ArtifactPanelMode
  workspaceLayout: ChatDockWorkspaceLayout
  /** Why the workspace panels cannot work here, declared on their definitions. */
  workspaceAvailability: WorkspacePanelAvailability
  pendingReview: CanvasPendingReview | null
  unresolvedCommentCount: number
  /** Session-level proposals remain visible while an artifact is active. */
  pendingRunLearningCount?: number
  textSelection: TextSelectionCoordinates | undefined
  pendingSelectionComment: string | null
  onPendingSelectionComment: (comment: string | null) => void
  /** This surface's workbench scope, for the overview panel's hand-off. */
  scopeKey: string
  onWidthHint: (mode: ContextPanelMode, panelId?: string) => void
}

/** The facts every panel on either surface can read. */
interface DockPanelInputs {
  activeSessionId: string | null
  sessionProject: Project | undefined
  workspaceLayout: ChatDockWorkspaceLayout
  scopeKey: string
  onWidthHint: (mode: ContextPanelMode, panelId?: string) => void
}

interface ArtifactPanelInputs extends DockPanelInputs {
  artifactId: string
  artifact: Artifact | undefined
  hostLayout: ArtifactPanelMode
  textSelection: TextSelectionCoordinates | undefined
  pendingSelectionComment: string | null
  onPendingSelectionComment: (comment: string | null) => void
}

type Inputs<T extends DockPanelInputs> = { inputs: PanelInputs<T> }

function DockArtifactListPanel<T extends DockPanelInputs>({ inputs }: Inputs<T>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  return (
    <ArtifactList sessionId={activeSessionId ?? undefined} className="h-full" maxHeight="100%" />
  )
}

/**
 * The browser below the desktop breakpoint, where no strip of page tabs is
 * drawn: the same task's page tabs, through `NarrowDockBrowser` (A14).
 */
function DockNarrowBrowserPanel<T extends DockPanelInputs>({
  inputs,
  active,
}: Inputs<T> & { active: boolean }) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  return <NarrowDockBrowser sessionId={activeSessionId} active={active} />
}

/**
 * The desktop dock's browser panel (ADR-0214): the conversation's page tab in
 * front, remounted per tab so each tab is its own page. With no tab to show —
 * a reveal from the Views menu, the last tab closed — it shows what the
 * conversation has open, else the New Tab page.
 *
 * In the second pane of a split it resolves the same way without moving the
 * layout: `openDockPage` would navigate the workbench to the browser (a swap)
 * or to the New Tab page (replacing the first pane), so there it picks the
 * conversation's last page in place, else draws the New Tab page inside the
 * pane, whose choices fill this pane rather than the one above it (F2).
 */
function DockPageBrowserPanel<T extends DockPanelInputs>({
  inputs,
  active,
}: Inputs<T> & { active: boolean }) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  const scopeKey = usePanelInput(inputs, (input) => input.scopeKey)
  const tab = useDockTabsStore((state) => selectActivePageTab(state, activeSessionId))
  const lastPageId = useDockTabsStore(
    (state) => selectPageTabs(state, activeSessionId).at(-1)?.id ?? null
  )
  const inFront = useContextWorkbenchStore(
    (state) => state.layouts[scopeKey]?.activePanelId === DOCK_BROWSER_PANEL_ID
  )
  const besideFront = active && !inFront
  useEffect(() => {
    if (!activeSessionId || tab) return
    if (inFront) openDockPage(activeSessionId, "")
    else if (besideFront && lastPageId)
      useDockTabsStore.getState().setActivePageTab(activeSessionId, lastPageId)
  }, [activeSessionId, besideFront, inFront, lastPageId, tab])
  const tabId = tab?.id ?? null
  const onEngineChange = useCallback(
    (engine: DockPageEngine) => {
      if (activeSessionId && tabId) setDockPageEngine(activeSessionId, tabId, engine)
    },
    [activeSessionId, tabId]
  )
  const onNavigated = useCallback(
    (url: string, title?: string) => {
      if (activeSessionId && tabId) {
        useDockTabsStore
          .getState()
          .updatePageTab(activeSessionId, tabId, title !== undefined ? { url, title } : { url })
      }
    },
    [activeSessionId, tabId]
  )
  if (activeSessionId && !tab && besideFront && !lastPageId) {
    return <SplitPaneNewTabPage inputs={inputs} sessionId={activeSessionId} />
  }
  if (!activeSessionId || !tab) return null
  return (
    <BrowserPreviewPane
      key={tab.id}
      sessionId={activeSessionId}
      initialUrl={tab.url}
      dockPage={{
        owner: chatPageOwner(activeSessionId),
        tabId: tab.id,
        engine: tab.engine,
        onEngineChange,
        onNavigated,
      }}
    />
  )
}

/**
 * The New Tab page as the browser's start page in the second pane of a split.
 *
 * Its choices land in this pane: an address becomes the conversation's page
 * tab and shows here (the first pane is left alone), and a tool replaces the
 * browser in the second pane, the way the New Tab page in front is replaced by
 * what it opens.
 */
function SplitPaneNewTabPage<T extends DockPanelInputs>({
  inputs,
  sessionId,
}: Inputs<T> & { sessionId: string }) {
  const sessionMessages = useSessionMessages(sessionId)
  const openPage = useCallback(
    (url: string) => {
      useDockTabsStore.getState().addPageTab(
        sessionId,
        { id: newPageTabId(), url, title: "", engine: "auto" },
        {
          activate: true,
        }
      )
    },
    [sessionId]
  )
  const openPanel = useCallback(
    (panelId: string) => {
      const { scopeKey } = inputs.getState()
      useContextWorkbenchStore.getState().activateSplit(scopeKey, panelId)
    },
    [inputs]
  )
  return (
    <DockNewTabPage
      sessionId={sessionId}
      messages={sessionMessages}
      onOpenPanel={openPanel}
      onOpenPage={openPage}
    />
  )
}

function DockProjectOverviewPanel<T extends DockPanelInputs>({ inputs }: Inputs<T>) {
  const sessionProject = usePanelInput(inputs, (input) => input.sessionProject)
  if (!sessionProject) return null
  return (
    <ProjectOverviewPanel
      projectId={sessionProject.id}
      onOpenWorkspace={() => {
        const { scopeKey, onWidthHint } = inputs.getState()
        useContextWorkbenchStore.getState().navigatePanel(scopeKey, WORKSPACE_PANEL_ID, "wide")
        onWidthHint("wide", WORKSPACE_PANEL_ID)
      }}
    />
  )
}

/**
 * Drawn only while the panel declares itself available: its `unavailable`
 * reason (no Host, Host offline, no project…) is the workbench's to show, with
 * the step that clears it.
 */
function DockWorkspacePanel<T extends DockPanelInputs>({ inputs }: Inputs<T>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  const workspaceLayout = usePanelInput(inputs, (input) => input.workspaceLayout)
  return <DockWorkspace activeSessionId={activeSessionId} layout={workspaceLayout} />
}

function DockConversationChangesPanel<T extends DockPanelInputs>({ inputs }: Inputs<T>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  const workspaceLayout = usePanelInput(inputs, (input) => input.workspaceLayout)
  // A14: when a split-chat secondary conversation dispatches "View changes",
  // follow that split session instead of dropping its reveal on `activeSessionId`.
  const revealRequest = useArtifactDockLayoutStore((state) => state.workspaceRevealRequest)
  const splitSessionId = useChatStore((state) =>
    state.splitSessionId && state.openSessionIds.includes(state.splitSessionId)
      ? state.splitSessionId
      : null
  )
  const [followedSplitId, setFollowedSplitId] = useState<string | null>(null)
  if (
    revealRequest?.kind === "changes" &&
    splitSessionId &&
    revealRequest.sessionId === splitSessionId &&
    followedSplitId !== splitSessionId
  ) {
    setFollowedSplitId(splitSessionId)
  } else if (
    revealRequest?.kind === "changes" &&
    activeSessionId &&
    revealRequest.sessionId === activeSessionId &&
    followedSplitId !== null
  ) {
    setFollowedSplitId(null)
  } else if (followedSplitId && followedSplitId !== splitSessionId) {
    setFollowedSplitId(null)
  }
  const targetSessionId =
    splitSessionId &&
    (revealRequest?.kind === "changes" && revealRequest.sessionId === splitSessionId
      ? splitSessionId
      : followedSplitId === splitSessionId
        ? splitSessionId
        : null)
      ? splitSessionId
      : activeSessionId
  if (!targetSessionId) return null
  return <ConversationChangesPanel sessionId={targetSessionId} layout={workspaceLayout} />
}

function DockSourceControlPanel<T extends DockPanelInputs>({ inputs }: Inputs<T>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  const workspaceLayout = usePanelInput(inputs, (input) => input.workspaceLayout)
  const request = useArtifactDockLayoutStore((state) => state.workspaceRevealRequest)
  const clearRequest = useArtifactDockLayoutStore((state) => state.clearWorkspaceRevealRequest)
  const setGitDestination = useDockTabsStore((state) => state.setGitDestination)
  const addContextSelection = useChatStore((state) => state.addContextSelection)
  const splitSessionId = useChatStore((state) =>
    state.splitSessionId && state.openSessionIds.includes(state.splitSessionId)
      ? state.splitSessionId
      : null
  )
  const [followedSplitId, setFollowedSplitId] = useState<string | null>(null)
  if (
    request?.kind === "git" &&
    splitSessionId &&
    request.sessionId === splitSessionId &&
    followedSplitId !== splitSessionId
  ) {
    setFollowedSplitId(splitSessionId)
  } else if (
    request?.kind === "git" &&
    activeSessionId &&
    request.sessionId === activeSessionId &&
    followedSplitId !== null
  ) {
    setFollowedSplitId(null)
  } else if (followedSplitId && followedSplitId !== splitSessionId) {
    setFollowedSplitId(null)
  }
  const targetSessionId =
    splitSessionId &&
    (request?.kind === "git" && request.sessionId === splitSessionId
      ? splitSessionId
      : followedSplitId === splitSessionId
        ? splitSessionId
        : null)
      ? splitSessionId
      : activeSessionId

  const gitRootDir = useGitStore((state) => state.rootDir)
  const repoState = useGitStore((state) => state.repoState)
  const status = useGitStore((state) => state.status)
  const selectedPath = useGitStore((state) => state.selectedPath)
  const selectedStaged = useGitStore((state) => state.selectedStaged)
  const selectFile = useGitStore((state) => state.selectFile)
  const committing = useGitStore((state) => state.ops.commit)
  const hasReview = Boolean(targetSessionId && gitRootDir && repoState?.isRepo === true)
  const refresh = useCallback(
    () => (gitRootDir ? refreshGitStatus(gitRootDir) : Promise.resolve()),
    [gitRootDir]
  )
  const gitActions = useGitActions(refresh)
  const reviewSelection = useMemo(
    () => (selectedPath ? { path: selectedPath, staged: selectedStaged } : null),
    [selectedPath, selectedStaged]
  )
  const selectReviewFile = useCallback(
    (file: { path: string; staged: boolean } | null) =>
      selectFile(file?.path ?? null, file?.staged ?? false),
    [selectFile]
  )

  const processedRequest = useRef<string | null>(null)
  const restored = useDockTabsStore((state) =>
    targetSessionId ? (state.bySession[targetSessionId]?.gitDestination ?? null) : null
  )
  const restoredKey = `${targetSessionId ?? ""}:${restored?.id ?? ""}:${gitRootDir ?? ""}`
  const [syncedRestoredKey, setSyncedRestoredKey] = useState(restoredKey)
  const [reviewFocus, setReviewFocus] = useState<{
    id: string
    file: { path: string; staged: boolean }
  } | null>(() => (restored?.focus ? { id: restored.id, file: restored.focus } : null))
  const [reviewScopeRequest, setReviewScopeRequest] = useState<{
    id: string
    choice: ReviewScopeChoice
    relPath?: string
  } | null>(() =>
    restored?.scope ? { id: restored.id, choice: restored.scope, relPath: restored.relPath } : null
  )
  if (syncedRestoredKey !== restoredKey) {
    setSyncedRestoredKey(restoredKey)
    setReviewFocus(restored?.focus ? { id: restored.id, file: restored.focus } : null)
    setReviewScopeRequest(
      restored?.scope
        ? { id: restored.id, choice: restored.scope, relPath: restored.relPath }
        : null
    )
  }

  // R3-P1 #2 + R2C-2 + R3-4 + R3-5: drive git hydration explicitly per
  // `request.id` (calling `setRootDir` before `refreshGitStatus` because
  // `refreshGitStatus` exits early when `rootDir` mismatches), and only clear
  // `request` / latch `processedRequest` once actually applied (StrictMode-safe).
  useEffect(() => {
    if (!request || request.kind !== "git" || request.id === processedRequest.current) return
    if (!targetSessionId || request.sessionId !== targetSessionId) return
    let cancelled = false
    let applied = false
    const activeRequest = request
    const activeSession = targetSessionId
    processedRequest.current = activeRequest.id
    void (async () => {
      const snapshotReveal = activeRequest.scope ? isSnapshotSelection(activeRequest.scope) : false
      const storeNow = useGitStore.getState()
      const targetRoot = activeRequest.rootPath || storeNow.rootDir
      const needsHydration = Boolean(
        targetRoot &&
        (storeNow.rootDir !== targetRoot ||
          storeNow.repoState === null ||
          (storeNow.repoState.isRepo && storeNow.status === null))
      )
      if (needsHydration && targetRoot) {
        if (storeNow.rootDir !== targetRoot) {
          storeNow.setRootDir(targetRoot)
        }
        await refreshGitStatus(targetRoot).catch(() => undefined)
      }
      if (cancelled) return
      applied = true
      const freshStatus = useGitStore.getState().status
      const side =
        activeRequest.relPath && !snapshotReveal
          ? resolveReviewSide(freshStatus, activeRequest.relPath)
          : null
      if (side) selectFile(side.path, side.staged)
      setGitDestination(activeSession, { ...activeRequest, focus: side })
      if (side) setReviewFocus({ id: activeRequest.id, file: side })
      if (activeRequest.scope) {
        setReviewScopeRequest({
          id: activeRequest.id,
          choice: activeRequest.scope,
          ...(activeRequest.relPath ? { relPath: activeRequest.relPath } : {}),
        })
      }
      clearRequest(activeRequest.id)
    })()
    return () => {
      cancelled = true
      if (!applied && processedRequest.current === activeRequest.id) {
        processedRequest.current = null
      }
    }
  }, [request, targetSessionId, selectFile, setGitDestination, clearRequest])

  const rememberReviewScope = useCallback(
    (choice: ReviewScopeChoice) => {
      if (!targetSessionId || !gitRootDir) return
      const destination = useDockTabsStore.getState().bySession[targetSessionId]?.gitDestination
      setGitDestination(targetSessionId, {
        id: destination?.id ?? `review-scope:${targetSessionId}`,
        kind: "git",
        sessionId: targetSessionId,
        rootPath: gitRootDir,
        scope: choice,
      })
    },
    [targetSessionId, gitRootDir, setGitDestination]
  )

  const sendDiffToChat = useCallback(
    (payload: DiffChatPayload) => {
      if (!targetSessionId) return
      addContextSelection(buildDiffContextSelection(payload), targetSessionId)
    },
    [addContextSelection, targetSessionId]
  )

  const openReviewFileInEditor = useCallback(
    (path: string, line?: number) => {
      if (!targetSessionId || !gitRootDir) return
      useArtifactDockLayoutStore.getState().revealWorkspaceFile({
        sessionId: targetSessionId,
        rootPath: gitRootDir,
        relPath: path,
        ...(line ? { line } : {}),
      })
    },
    [targetSessionId, gitRootDir]
  )

  if (!hasReview || !targetSessionId || !gitRootDir) {
    return <SourceControlWorkbenchPanel />
  }
  return (
    <div className="min-h-0 flex-1 h-full" data-testid="workspace-review-layout">
      <WorkspaceReview
        rootPath={gitRootDir}
        sessionId={targetSessionId}
        status={status}
        actions={gitActions}
        committing={committing}
        selected={reviewSelection}
        onSelect={selectReviewFile}
        layout={workspaceLayout}
        onSendToChat={sendDiffToChat}
        onOpenInEditor={openReviewFileInEditor}
        focus={reviewFocus}
        scopeRequest={reviewScopeRequest}
        onScopeChange={rememberReviewScope}
      />
    </div>
  )
}

function DockRunContextPanel<T extends DockPanelInputs>({ inputs }: Inputs<T>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  return activeSessionId ? <RunContextPanel sessionId={activeSessionId} /> : null
}

function DockMemoryPanel<T extends DockPanelInputs>({ inputs }: Inputs<T>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  return <MemoryWorkbenchPanel sessionId={activeSessionId} />
}

function ArtifactResourceChatPanel({ inputs }: Inputs<ArtifactPanelInputs>) {
  const pendingSelectionComment = usePanelInput(inputs, (input) => input.pendingSelectionComment)
  const hasSelection = usePanelInput(inputs, (input) => Boolean(input.textSelection))
  // Read at send time, not subscribed: the chat should not re-render on every
  // artifact save, and the aside must see the content as it is when it sends.
  const getResourceContext = useCallback(() => inputs.getState().artifact?.content ?? "", [inputs])
  const submitSelectionComment = useCallback(
    (comment: string | null) => inputs.getState().onPendingSelectionComment(comment),
    [inputs]
  )
  return (
    <ResourceWorkbenchChatPanel
      getResourceContext={getResourceContext}
      pendingPrompt={pendingSelectionComment}
      onPendingPromptConsumed={() => submitSelectionComment(null)}
      // The selection composer used to be a panel of its own
      // (`selection-ai`), sharing the `ai` activity with this one at a
      // higher `order` — so the rail button could only ever open this
      // panel, and once two artifact tabs claimed the header the group
      // tabs collapsed into an overflow menu and buried it a second time.
      // Folding it in makes "select a range, hand it to the AI" one click
      // from the rail, next to the conversation it feeds.
      selectionHeader={
        <ArtifactSelectionCommentPanel
          hasSelection={hasSelection}
          onSubmit={submitSelectionComment}
        />
      }
    />
  )
}

function ArtifactCommentsRenderer({ inputs }: Inputs<ArtifactPanelInputs>) {
  const artifact = usePanelInput(inputs, (input) => input.artifact)
  const artifactId = usePanelInput(inputs, (input) => input.artifactId)
  const textSelection = usePanelInput(inputs, (input) => input.textSelection)
  if (!artifact) return null
  return (
    <ContextCommentsPanel
      resource={{ kind: "artifact", id: artifactId, projectId: artifact.projectId }}
      resourceTitle={artifact.title}
      revision={String(artifact.version)}
      anchor={
        textSelection
          ? {
              kind: "text-range",
              start: textSelection.start,
              end: textSelection.end,
              revision: String(artifact.version),
            }
          : undefined
      }
    />
  )
}

function ArtifactProposalReviewRenderer({ inputs }: Inputs<ArtifactPanelInputs>) {
  const artifact = usePanelInput(inputs, (input) => input.artifact)
  const hostLayout = usePanelInput(inputs, (input) => input.hostLayout)
  return artifact ? <ArtifactReviewView artifact={artifact} panelMode={hostLayout} /> : null
}

function ArtifactPreviewRenderer({ inputs }: Inputs<ArtifactPanelInputs>) {
  const hostLayout = usePanelInput(inputs, (input) => input.hostLayout)
  return <ArtifactPanelContent panelMode={hostLayout} />
}

function ArtifactMetadataRenderer({ inputs }: Inputs<ArtifactPanelInputs>) {
  const tWorkbench = useTranslations("contextWorkbench")
  const artifact = usePanelInput(inputs, (input) => input.artifact)
  if (!artifact) return null
  return (
    <ContextMetadataPanel
      title={tWorkbench("metadata.artifactTitle")}
      fields={[
        { label: tWorkbench("metadata.artifactType"), value: artifact.type },
        {
          label: tWorkbench("metadata.language"),
          value: artifact.language ?? tWorkbench("metadata.unknown"),
        },
        { label: tWorkbench("metadata.version"), value: artifact.version },
        {
          label: tWorkbench("metadata.runtimeStatus"),
          value: artifact.metadata?.runtimeHealth ?? tWorkbench("metadata.notRun"),
        },
        {
          label: tWorkbench("metadata.updatedAt"),
          value: artifact.updatedAt.toLocaleString(),
        },
      ]}
      footer={<ArtifactSourceMessageLink messageId={artifact.messageId} />}
    />
  )
}

/** The dock's artifact-surface panel catalogue. */
export function useArtifactSurfacePanels({
  artifactId,
  artifact,
  activeSessionId,
  sessionProject,
  hostLayout,
  workspaceLayout,
  workspaceAvailability,
  pendingReview,
  unresolvedCommentCount,
  pendingRunLearningCount = 0,
  textSelection,
  pendingSelectionComment,
  onPendingSelectionComment,
  scopeKey,
  onWidthHint,
}: ArtifactSurfacePanelsInput): HostContextPanelDefinition[] {
  const inputs = usePanelInputs<ArtifactPanelInputs>({
    artifactId,
    artifact,
    activeSessionId,
    sessionProject,
    hostLayout,
    workspaceLayout,
    textSelection,
    pendingSelectionComment,
    onPendingSelectionComment,
    scopeKey,
    onWidthHint,
  })

  // Rebuilt, and so remounted, only when the conversation or the artifact
  // changes — the two moments a panel's state stops being about what is shown.
  const renderers = useMemo(() => {
    const key = `${activeSessionId ?? "none"}:${artifactId}`
    return {
      resourceChat: () => <ArtifactResourceChatPanel key={key} inputs={inputs} />,
      comments: () => <ArtifactCommentsRenderer key={key} inputs={inputs} />,
      proposalReview: () => <ArtifactProposalReviewRenderer key={key} inputs={inputs} />,
      preview: () => <ArtifactPreviewRenderer key={key} inputs={inputs} />,
      browser: ({ active }: ContextPanelRenderProps) => (
        <DockNarrowBrowserPanel key={key} inputs={inputs} active={active} />
      ),
      artifactList: () => <DockArtifactListPanel key={key} inputs={inputs} />,
      runContext: () => <DockRunContextPanel key={key} inputs={inputs} />,
      metadata: () => <ArtifactMetadataRenderer key={key} inputs={inputs} />,
      memory: () => <DockMemoryPanel key={key} inputs={inputs} />,
      projectOverview: () => <DockProjectOverviewPanel key={key} inputs={inputs} />,
      workspace: () => <DockWorkspacePanel key={key} inputs={inputs} />,
      conversationChanges: () => <DockConversationChangesPanel key={key} inputs={inputs} />,
      sourceControl: () => <DockSourceControlPanel key={key} inputs={inputs} />,
    }
  }, [activeSessionId, artifactId, inputs])

  const hasProjectRoots = Boolean(sessionProject?.roots.length)
  const hasPendingReview = Boolean(pendingReview)
  const workspaceUnavailable = workspaceAvailability.workspace
  const hostUnavailable = workspaceAvailability.host

  return useMemo<HostContextPanelDefinition[]>(
    () => [
      {
        id: "resource-chat",
        activity: "ai",
        labelKey: "contextWorkbench.resourceChat",
        icon: BotIcon,
        order: 25,
        appliesTo: (resource) => resource.kind === "artifact",
        retention: "stateful",
        requiresChatScope: true,
        renderer: renderers.resourceChat,
      },
      {
        id: "comments",
        activity: "comments",
        labelKey: "contextWorkbench.comments",
        icon: MessageSquareIcon,
        order: 30,
        appliesTo: (resource) => resource.kind === "artifact",
        retention: "stateful",
        getBadge: () => unresolvedCommentCount,
        renderer: renderers.comments,
      },
      {
        // Ordered *after* the artifact list inside the `review` activity. The
        // rail's group button targets the lowest-ordered panel, so leading with
        // this one meant every first click on Review landed on a proposal that
        // usually does not exist, while the artifact library — the panel with
        // content every time — sat behind the overflow menu. A pending proposal
        // still comes forward on its own via `smartReveal` + the badge below.
        id: "proposal-review",
        activity: "review",
        labelKey: "contextWorkbench.proposalReview",
        icon: History,
        order: 20,
        appliesTo: (resource) => resource.kind === "artifact",
        retention: "stateful",
        preferredMode: "wide",
        getBadge: () => (hasPendingReview ? 1 : 0),
        renderer: renderers.proposalReview,
      },
      {
        id: "preview",
        activity: "preview-run",
        labelKey: "artifacts.dock.artifactMode",
        icon: PanelsTopLeftIcon,
        order: 10,
        appliesTo: (resource) => resource.kind === "artifact",
        retention: "stateful",
        renderer: renderers.preview,
      },
      {
        // Session-scoped content on an artifact-scoped surface, deliberately:
        // grouped with the preview so reaching the browser costs one click and
        // never drops the artifact you were looking at.
        id: "browser",
        activity: "preview-run",
        labelKey: "browser.title",
        icon: GlobeIcon,
        order: 11,
        appliesTo: (resource) => resource.kind === "artifact",
        retention: "stateful",
        // Its content belongs to the conversation, not to this artifact, so it
        // survives a tab switch. Without this the page — and the process-wide
        // embedded-webview lease behind it — was torn down every time.
        scope: "session",
        // Holds the process-wide embedded-webview lease: a dock kept warm
        // while collapsed parks this one panel so the lease is given back.
        exclusiveSurface: true,
        preferredMode: "wide",
        renderer: renderers.browser,
      },
      {
        // Named for what it shows — every artifact in scope — not "history".
        // It shared that word with `PanelVersionHistory`, which is the real
        // version history and lives in the preview panel's overflow menu, so
        // the rail promised one thing and delivered the other.
        id: SESSION_ARTIFACT_LIST_PANEL_ID,
        activity: "review",
        labelKey: "artifacts.dock.browseArtifacts",
        icon: LibraryIcon,
        order: 15,
        appliesTo: (resource) => resource.kind === "artifact",
        retention: "stateful",
        preferredMode: "wide",
        renderer: renderers.artifactList,
      },
      {
        id: "run-context",
        activity: "inspect",
        labelKey: "contextWorkbench.runContext.title",
        icon: ListChecksIcon,
        order: 37,
        appliesTo: (resource) => resource.kind === "artifact",
        retention: "stateful",
        scope: "session",
        getBadge: () => pendingRunLearningCount,
        renderer: renderers.runContext,
      },
      {
        id: "metadata",
        activity: "inspect",
        labelKey: "contextWorkbench.metadata.artifactTitle",
        icon: InfoIcon,
        order: 35,
        appliesTo: (resource) => resource.kind === "artifact",
        retention: "stateful",
        renderer: renderers.metadata,
      },
      {
        id: "memory",
        activity: "inspect",
        labelKey: "contextWorkbench.memoryPanel.title",
        icon: BrainIcon,
        order: 36,
        appliesTo: (resource) => resource.kind === "artifact",
        retention: "stateful",
        renderer: renderers.memory,
      },
      {
        id: PROJECT_OVERVIEW_PANEL_ID,
        activity: "workspace",
        labelKey: "projectOverview.panelTitle",
        icon: FolderKanbanIcon,
        order: 25,
        appliesTo: (resource) => resource.kind === "artifact" && hasProjectRoots,
        retention: "stateful",
        scope: "session",
        preferredMode: "wide",
        renderer: renderers.projectOverview,
      },
      {
        id: WORKSPACE_PANEL_ID,
        activity: "workspace",
        labelKey: "artifacts.dock.workspaceMode",
        icon: SearchCodeIcon,
        order: 40,
        appliesTo: (resource) => resource.kind === "artifact",
        unavailable: () => workspaceUnavailable,
        retention: "stateful",
        // Same as the browser: the file tree, the open Monaco buffers and the
        // git diff belong to the conversation's project, not to one artifact.
        scope: "session",
        preferredMode: "wide",
        renderer: renderers.workspace,
      },
      {
        id: CONVERSATION_CHANGES_PANEL_ID,
        activity: "workspace",
        labelKey: "artifacts.workspace.changes.title",
        icon: GitCompareArrowsIcon,
        order: 41,
        appliesTo: (resource) => resource.kind === "artifact",
        unavailable: () => hostUnavailable,
        retention: "stateful",
        scope: "session",
        preferredMode: "wide",
        renderer: renderers.conversationChanges,
      },
      {
        id: SOURCE_CONTROL_PANEL_ID,
        activity: "workspace",
        labelKey: "contextWorkbench.sourceControlPanel.title",
        icon: GitBranchIcon,
        order: 42,
        appliesTo: (resource) => resource.kind === "artifact",
        unavailable: () => hostUnavailable,
        retention: "stateful",
        scope: "session",
        preferredMode: "wide",
        renderer: renderers.sourceControl,
      },
    ],
    [
      hasPendingReview,
      hasProjectRoots,
      hostUnavailable,
      pendingRunLearningCount,
      renderers,
      unresolvedCommentCount,
      workspaceUnavailable,
    ]
  )
}

export interface SessionSurfacePanelsInput {
  activeSessionId: string | null
  session: Session | null
  sessionProject: Project | undefined
  workspaceLayout: ChatDockWorkspaceLayout
  /** Why the workspace panels cannot work here, declared on their definitions. */
  workspaceAvailability: WorkspacePanelAvailability
  unresolvedCommentCount: number
  /** Number of unique sources referenced in session messages. */
  sourceCount?: number
  /** Number of files this conversation's task workspaces changed. */
  uncommittedChangeCount?: number
  /** Number of run-learning proposals awaiting an explicit user decision. */
  pendingRunLearningCount?: number
  scopeKey: string
  onWidthHint: (mode: ContextPanelMode, panelId?: string) => void
  /**
   * The desktop dock's one tab strip (ADR-0214): offer the New Tab page (D7)
   * and show web pages as page tabs (D8), the browser panel rendering the one
   * in front. The phone Sheet keeps its own panels and one browser (R13).
   */
  newTab?: boolean
}

/**
 * No message list here on purpose. The panels that read the transcript
 * subscribe to it themselves (`useSessionMessages`): carried through these
 * inputs it had to be subscribed by the dock's surface, which re-rendered the
 * whole workbench — every visited panel body — on each streamed token.
 */
interface SessionPanelInputs extends DockPanelInputs {
  session: Session | null
}

function SessionSidechatRenderer({ inputs }: Inputs<SessionPanelInputs>) {
  const tWorkbench = useTranslations("contextWorkbench")
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  // Re-resolved on every send, so the aside always sees the main thread as it
  // stands now rather than a snapshot from when the panel opened — and read
  // from the store rather than subscribed, so a streamed token in the main
  // thread does not even re-render the aside.
  const getResourceContext = useCallback(() => {
    const sessionId = inputs.getState().activeSessionId
    const slice = sessionId ? useChatStore.getState().sessions[sessionId] : undefined
    // The thread as the user sees it: an edit or regenerate leaves its
    // superseded siblings in the store, and the aside must not quote those.
    return buildAsideContext(
      slice ? selectVisibleMessages(slice.messages, slice.activeBranchByGroup) : []
    )
  }, [inputs])
  return activeSessionId ? (
    <ResourceWorkbenchChatPanel
      getResourceContext={getResourceContext}
      asideTargetSessionId={activeSessionId}
      multiAside
    />
  ) : (
    <Empty className="h-full rounded-none">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MessagesSquareIcon />
        </EmptyMedia>
        <EmptyTitle className="text-base">{tWorkbench("sidechatPlaceholder.title")}</EmptyTitle>
        <EmptyDescription>{tWorkbench("sidechatPlaceholder.description")}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

/** Drawn only while a Host is reachable; see the panel's `unavailable`. */
function SessionCommentsRenderer({ inputs }: Inputs<SessionPanelInputs>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  const projectId = usePanelInput(inputs, (input) => input.session?.projectId)
  const title = usePanelInput(inputs, (input) => input.session?.title)
  const updatedAt = usePanelInput(inputs, (input) => input.session?.updatedAt)
  if (!activeSessionId) return null
  return (
    <ContextCommentsPanel
      resource={{ kind: "session", id: activeSessionId, projectId }}
      resourceTitle={title}
      revision={String(updatedAt ?? 0)}
    />
  )
}

function SessionSourcesRenderer({ inputs }: Inputs<SessionPanelInputs>) {
  const sessionMessages = useSessionMessages(
    usePanelInput(inputs, (input) => input.activeSessionId)
  )
  return <SessionSourcesPanel messages={sessionMessages} />
}

function SessionNewTabRenderer({ inputs }: Inputs<SessionPanelInputs>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  const sessionMessages = useSessionMessages(activeSessionId)
  // A tool opens in place of the New Tab page, the way a link replaces a
  // browser's start page — with the width its panel asks for.
  const openPanel = useCallback(
    (panelId: string) => {
      const { scopeKey, onWidthHint, activeSessionId: sessionId } = inputs.getState()
      const mode = DOCK_SESSION_PANEL_META[panelId]?.preferredMode ?? "narrow"
      const store = useContextWorkbenchStore.getState()
      if (sessionId) {
        useDockTabsStore
          .getState()
          .replaceTab(
            sessionId,
            drawnDockTabs(sessionId, scopeKey),
            panelTabKey(NEW_TAB_PANEL_ID),
            panelTabKey(panelId)
          )
      }
      store.closePanelTab(scopeKey, NEW_TAB_PANEL_ID)
      store.navigatePanel(scopeKey, panelId, mode)
      onWidthHint(mode, panelId)
    },
    [inputs]
  )
  // So does an address: it becomes a page tab where the New Tab page was.
  const openPage = useCallback(
    (url: string) => {
      const { scopeKey, onWidthHint, activeSessionId: sessionId } = inputs.getState()
      if (!sessionId) return
      openDockPage(sessionId, url, {
        newTab: true,
        replacing: panelTabKey(NEW_TAB_PANEL_ID),
        currentOrder: drawnDockTabs(sessionId, scopeKey),
      })
      useContextWorkbenchStore.getState().closePanelTab(scopeKey, NEW_TAB_PANEL_ID)
      onWidthHint("wide", DOCK_BROWSER_PANEL_ID)
    },
    [inputs]
  )
  return (
    <DockNewTabPage
      sessionId={activeSessionId}
      messages={sessionMessages}
      onOpenPanel={openPanel}
      onOpenPage={openPage}
    />
  )
}

function SessionUsageRenderer({ inputs }: Inputs<SessionPanelInputs>) {
  const session = usePanelInput(inputs, (input) => input.session)
  const sessionMessages = useSessionMessages(session?.id ?? null)
  return session ? <SessionUsagePanel session={session} messages={sessionMessages} /> : null
}

function SessionSquadRenderer({ inputs }: Inputs<SessionPanelInputs>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  return <SquadContextPanel sessionId={activeSessionId} />
}

function SessionSandboxDesktopRenderer({ inputs }: Inputs<SessionPanelInputs>) {
  const sessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  const desktop = useSessionSandboxDesktop(sessionId)
  return desktop ? (
    <div className="overflow-y-auto p-3">
      <SandboxDesktopViewer key={desktop.connectionId} {...desktop} />
    </div>
  ) : null
}

function SessionTeamMembersRenderer({ inputs }: Inputs<SessionPanelInputs>) {
  const activeSessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  const teamId = usePanelInput(inputs, (input) => input.session?.teamId ?? null)
  const isTeam = usePanelInput(inputs, (input) => input.session?.kind === "team")
  // A team conversation's panel is its roster; an IM or shared room's is its
  // settings.
  if (!isTeam) return <RoomSettingsPanel sessionId={activeSessionId} />
  return <TeamMembersPanel teamSessionId={activeSessionId} teamId={teamId} />
}

/** The session's cloud-document tab in front: its snapshot and live views. */
function SessionDocumentRenderer({ inputs }: { inputs: PanelInputs<SessionPanelInputs> }) {
  const sessionId = usePanelInput(inputs, (input) => input.activeSessionId)
  return <DockDocumentPanel sessionId={sessionId} />
}

/** The eight panels of the dock's session surface — no artifact is active. */
export function useSessionSurfacePanels({
  activeSessionId,
  session,
  sessionProject,
  workspaceLayout,
  workspaceAvailability,
  unresolvedCommentCount,
  sourceCount = 0,
  uncommittedChangeCount = 0,
  pendingRunLearningCount = 0,
  scopeKey,
  onWidthHint,
  newTab = false,
}: SessionSurfacePanelsInput): HostContextPanelDefinition[] {
  const sandboxDesktop = useSessionSandboxDesktop(activeSessionId)
  const hasSandboxDesktop = Boolean(sandboxDesktop)
  const inputs = usePanelInputs<SessionPanelInputs>({
    activeSessionId,
    session,
    sessionProject,
    workspaceLayout,
    scopeKey,
    onWidthHint,
  })

  // Rebuilt, and so remounted, only when the conversation changes. The dock's
  // `session` is a live query — a new object on every read — and this used to
  // be keyed on it, so the sidechat remounted several times a second.
  const renderers = useMemo(() => {
    const key = activeSessionId ?? "none"
    return {
      artifactList: () => <DockArtifactListPanel key={key} inputs={inputs} />,
      sidechat: () => <SessionSidechatRenderer key={key} inputs={inputs} />,
      browser: newTab
        ? ({ active }: ContextPanelRenderProps) => (
            <DockPageBrowserPanel key={key} inputs={inputs} active={active} />
          )
        : ({ active }: ContextPanelRenderProps) => (
            <DockNarrowBrowserPanel key={key} inputs={inputs} active={active} />
          ),
      document: () => <SessionDocumentRenderer key={key} inputs={inputs} />,
      projectOverview: () => <DockProjectOverviewPanel key={key} inputs={inputs} />,
      workspace: () => <DockWorkspacePanel key={key} inputs={inputs} />,
      conversationChanges: () => <DockConversationChangesPanel key={key} inputs={inputs} />,
      sandboxDesktop: () => <SessionSandboxDesktopRenderer key={key} inputs={inputs} />,
      sourceControl: () => <DockSourceControlPanel key={key} inputs={inputs} />,
      comments: () => <SessionCommentsRenderer key={key} inputs={inputs} />,
      runContext: () => <DockRunContextPanel key={key} inputs={inputs} />,
      sources: () => <SessionSourcesRenderer key={key} inputs={inputs} />,
      usage: () => <SessionUsageRenderer key={key} inputs={inputs} />,
      memory: () => <DockMemoryPanel key={key} inputs={inputs} />,
      logs: () => <LogsWorkbenchPanel key={key} />,
      squad: () => <SessionSquadRenderer key={key} inputs={inputs} />,
      teamMembers: () => <SessionTeamMembersRenderer key={key} inputs={inputs} />,
      newTab: () => <SessionNewTabRenderer key={key} inputs={inputs} />,
    }
  }, [activeSessionId, inputs, newTab])

  const hasProjectRoots = Boolean(sessionProject?.roots.length)
  const isTeamSession = session?.kind === "team"
  const roomKind = roomKindOf(session)
  const hasActiveSession = Boolean(activeSessionId)
  const workspaceUnavailable = workspaceAvailability.workspace
  const hostUnavailable = workspaceAvailability.host

  return useMemo<HostContextPanelDefinition[]>(
    () => [
      {
        // The dock's start page (D7). Lowest-ordered, so a conversation whose
        // dock has nothing recorded opens on it — the workbench seeds a fresh
        // scope with its first panel — instead of the empty artifact list.
        // Not customizable: it is where the strip's `+` goes, not a panel to
        // reorder or hide (`lib/shell/workbench-panels.test.ts` exempts it).
        id: NEW_TAB_PANEL_ID,
        // Filed beside the browser it starts pages for; on a collapsed rail
        // the button lands here, as the group's lowest-ordered panel.
        activity: "preview-run",
        labelKey: "contextWorkbench.newTab.title",
        icon: PlusIcon,
        order: 0,
        appliesTo: (resource) => newTab && resource.kind === "session",
        retention: "ephemeral",
        renderer: renderers.newTab,
      },
      {
        id: SESSION_ARTIFACT_LIST_PANEL_ID,
        activity: "review",
        labelKey: "artifacts.dock.browseArtifacts",
        icon: LibraryIcon,
        order: 10,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        renderer: renderers.artifactList,
      },
      // The Tasks panel (order 12) is the tasks module's, registered with the
      // context panel registry from its UI manifest
      // (`components/tasks/tasks-dock-panel.tsx`).
      {
        // Sidechat belongs on the session surface: it is an aside to the main
        // conversation, not a property of whichever artifact happens to be
        // open. `useResourceWorkbenchSession` ensures the primary aside as soon
        // as this panel activates.
        id: SIDECHAT_PANEL_ID,
        activity: "ai",
        labelKey: "contextWorkbench.sessionSidechat",
        icon: MessagesSquareIcon,
        order: 15,
        appliesTo: (resource) =>
          resource.kind === "session" &&
          (resource.sessionId === "none" ||
            surfaceBindingForContextResource(
              resource,
              !isEmbeddedAside(resource.sessionId, session)
            ) !== null),
        retention: "stateful",
        requiresChatScope: hasActiveSession,
        renderer: renderers.sidechat,
      },
      {
        id: "browser",
        activity: "preview-run",
        labelKey: "browser.title",
        icon: GlobeIcon,
        order: 20,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        scope: "session",
        // Holds the process-wide embedded-webview lease: a dock kept warm
        // while collapsed parks this one panel so the lease is given back.
        exclusiveSurface: true,
        preferredMode: "wide",
        renderer: renderers.browser,
      },
      {
        id: "cloud-document",
        activity: "preview-run",
        labelKey: "cloudDocPreview.title",
        icon: FileTextIcon,
        order: 21,
        appliesTo: (resource) => resource.kind === "session",
        retention: "ephemeral",
        scope: "session",
        preferredMode: "wide",
        exclusiveSurface: true,
        renderer: renderers.document,
      },
      {
        id: SANDBOX_DESKTOP_PANEL_ID,
        activity: "preview-run",
        labelKey: "automation.sandboxConnections.desktopViewer.dockTitle",
        icon: MonitorPlayIcon,
        order: 22,
        appliesTo: (resource) =>
          resource.kind === "session" &&
          resource.sessionId === activeSessionId &&
          hasSandboxDesktop,
        retention: "ephemeral",
        scope: "session",
        preferredMode: "wide",
        // Parked while the workbench is concealed, so the viewer unmounts:
        // polling stops and a held control lease is released, not kept
        // by an invisible pane.
        exclusiveSurface: true,
        renderer: renderers.sandboxDesktop,
      },
      {
        id: PROJECT_OVERVIEW_PANEL_ID,
        activity: "workspace",
        labelKey: "projectOverview.panelTitle",
        icon: FolderKanbanIcon,
        order: 25,
        appliesTo: (resource) => resource.kind === "session" && hasProjectRoots,
        retention: "stateful",
        scope: "session",
        preferredMode: "wide",
        renderer: renderers.projectOverview,
      },
      // The conversation's Files panel (order 28) is the filespace module's,
      // registered with the context panel registry
      // (`components/filespace/files-dock-panel.tsx`).
      {
        id: WORKSPACE_PANEL_ID,
        activity: "workspace",
        labelKey: "artifacts.dock.workspaceMode",
        icon: SearchCodeIcon,
        order: 30,
        appliesTo: (resource) => resource.kind === "session",
        unavailable: () => workspaceUnavailable,
        retention: "stateful",
        scope: "session",
        preferredMode: "wide",
        getBadge: () => uncommittedChangeCount,
        renderer: renderers.workspace,
      },
      {
        id: CONVERSATION_CHANGES_PANEL_ID,
        activity: "workspace",
        labelKey: "artifacts.workspace.changes.title",
        icon: GitCompareArrowsIcon,
        order: 32,
        appliesTo: (resource) => resource.kind === "session",
        unavailable: () => hostUnavailable,
        retention: "stateful",
        scope: "session",
        preferredMode: "wide",
        renderer: renderers.conversationChanges,
      },
      {
        id: SOURCE_CONTROL_PANEL_ID,
        activity: "workspace",
        labelKey: "contextWorkbench.sourceControlPanel.title",
        icon: GitBranchIcon,
        order: 35,
        appliesTo: (resource) => resource.kind === "session",
        // Needs the Host's filesystem only: it follows the git store's
        // repository, and says so itself when there is none.
        unavailable: () => hostUnavailable,
        retention: "stateful",
        scope: "session",
        // No badge: the rail sums a group's badges, and this panel shares the
        // `workspace` activity with the workspace panel, which already counts
        // the conversation's changed files.
        renderer: renderers.sourceControl,
      },
      {
        // The conversation can be commented on like any other resource — notes
        // about a chat had nowhere to live, so they ended up as messages to the
        // assistant, which is a different thing entirely. `contextComments`
        // already accepts every `ContextResource` kind, `session` included.
        id: "comments",
        activity: "comments",
        labelKey: "contextWorkbench.comments",
        icon: MessageSquareIcon,
        order: 40,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        getBadge: () => unresolvedCommentCount,
        renderer: renderers.comments,
      },
      {
        id: "run-context",
        activity: "inspect",
        labelKey: "contextWorkbench.runContext.title",
        icon: ListChecksIcon,
        order: 44,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        scope: "session",
        getBadge: () => pendingRunLearningCount,
        renderer: renderers.runContext,
      },
      {
        id: "session-sources",
        activity: "inspect",
        labelKey: "contextWorkbench.sessionSources.title",
        icon: FileSearchIcon,
        order: 45,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        getBadge: () => sourceCount,
        renderer: renderers.sources,
      },
      {
        // What this conversation spends and what fills its window, drawn: the
        // window's composition and growth, cost per turn, token mix, tool
        // calls, models and efficiency. Before it, the window lived only in the
        // composer's hover card and the spend only in a popover.
        id: SESSION_USAGE_PANEL_ID,
        activity: "inspect",
        labelKey: "contextWorkbench.sessionUsage.title",
        icon: ChartPieIcon,
        order: 47,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        scope: "session",
        renderer: renderers.usage,
      },
      {
        // Fills the `inspect` rail slot, which stood empty on this surface while
        // both sibling surfaces (artifact, project) offered one. Everything here
        // was previously reachable only by opening session settings.
        id: "metadata",
        activity: "inspect",
        labelKey: "contextWorkbench.metadata.sessionTitle",
        icon: InfoIcon,
        order: 50,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        renderer: SessionOverviewPanelHost,
      },
      {
        id: "memory",
        activity: "inspect",
        labelKey: "contextWorkbench.memoryPanel.title",
        icon: BrainIcon,
        order: 55,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        renderer: renderers.memory,
      },
      {
        id: "logs",
        activity: "inspect",
        labelKey: "contextWorkbench.logsPanel.title",
        icon: ActivityIcon,
        order: 60,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        renderer: renderers.logs,
      },
      {
        // The Squad running THIS conversation. Its predecessor showed
        // whichever Squad the old workspace page happened to have selected —
        // global state in a rail whose every other panel follows the resource
        // in front of you. Takes the same slot so a customised rail order
        // survives.
        id: SQUAD_CONTEXT_PANEL_ID,
        activity: "ai",
        labelKey: "contextWorkbench.squadPanel.title",
        icon: AgentTeamIcon,
        order: 16,
        appliesTo: (resource) => resource.kind === "session",
        retention: "stateful",
        scope: "session",
        renderer: renderers.squad,
      },
      {
        // Rooms only. A team conversation gets the roster, the shared notes
        // and the per-member actions that used to be a third column of their
        // own (`components/shell/member-list.tsx`, removed); an IM group or a
        // shared conversation gets its room settings (ADR-0177 batch 4). A
        // direct chat is not a room, so the panel claims no rail slot there.
        id: TEAM_MEMBERS_PANEL_ID,
        activity: "ai",
        labelKey: isTeamSession
          ? "contextWorkbench.teamMembersPanel.title"
          : "desktop.memberList.roomSettings.title",
        icon: isTeamSession ? UsersIcon : Settings2Icon,
        order: 17,
        appliesTo: (resource) =>
          resource.kind === "session" && (isTeamSession || roomKind !== null),
        retention: "stateful",
        scope: "session",
        renderer: renderers.teamMembers,
      },
    ],
    [
      hasActiveSession,
      activeSessionId,
      hasSandboxDesktop,
      hasProjectRoots,
      hostUnavailable,
      isTeamSession,
      roomKind,
      newTab,
      pendingRunLearningCount,
      renderers,
      session,
      sourceCount,
      uncommittedChangeCount,
      unresolvedCommentCount,
      workspaceUnavailable,
    ]
  )
}

/**
 * Jump the conversation to the message this artifact came out of.
 *
 * Every artifact has recorded its `messageId` since the beginning, but nothing
 * ever read it back: the chat could open the dock, and the dock could not point
 * at the chat. Renders nothing when no message list is mounted to jump within
 * (the artifact workspace route, a Sheet host with no conversation behind it).
 */
function ArtifactSourceMessageLink({ messageId }: { messageId: string }) {
  const t = useTranslations("contextWorkbench.metadata")
  const tJump = useTranslations("chat.jump")
  const jumpToMessage = useChatViewportStore((state) => state.jumpToMessage)
  if (!jumpToMessage) return null
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="w-full"
      data-testid="artifact-source-message-link"
      // A mounted list is not a reachable message: the source can have been
      // compacted away or belong to another session. Say so instead of
      // swallowing the click.
      onClick={() => {
        if (!jumpToMessage(messageId, undefined, { align: "center" })) {
          toast.error(tJump("notFound"))
        }
      }}
    >
      <CornerUpLeftIcon className="size-4" />
      {t("goToSource")}
    </Button>
  )
}

function ArtifactSelectionCommentPanel({
  hasSelection,
  onSubmit,
}: {
  hasSelection: boolean
  onSubmit: (comment: string) => void
}) {
  const t = useTranslations("contextWorkbench.artifactSelectionComment")
  const [comment, setComment] = useState("")
  const canSubmit = hasSelection && comment.trim().length > 0

  return (
    <div className="space-y-3 p-3">
      <p className="text-xs text-muted-foreground">
        {hasSelection ? t("selectionReady") : t("selectFirst")}
      </p>
      <Textarea
        value={comment}
        onChange={(event) => setComment(event.target.value)}
        placeholder={t("placeholder")}
        aria-label={t("label")}
        rows={5}
      />
      <Button
        type="button"
        className="w-full"
        disabled={!canSubmit}
        onClick={() => {
          onSubmit(comment.trim())
          setComment("")
        }}
      >
        <BotIcon className="size-4" />
        {t("sendToAi")}
      </Button>
    </div>
  )
}
