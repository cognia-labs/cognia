"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { AlertCircleIcon, XIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import type { ChatSession } from "@cognia/agent-config-types"
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { CodeServerPane, joinProjectPath } from "@/components/editor/project/code-server-pane"
import { CodeServerWebPane } from "@/components/editor/project/code-server-web-pane"
import { EditorEngineToggle } from "@/components/editor/project/editor-engine-toggle"
import { type CodeServerProfile, codeServerClient } from "@/lib/codeserver/client"
import { ProjectRootSwitcher } from "@/components/editor/project/project-root-switcher"
import {
  ProjectEditorFileWorkbench,
  useProjectEditorWorkbench,
} from "@/components/editor/project/project-editor-workbench"
import { useChatStore } from "@/stores/chat"
import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { getSession } from "@/lib/db/sessions"
import { useCodeServerSupported } from "@/hooks/codeserver/use-code-server-supported"
import { hasWorkspaceFsBackend } from "@/lib/files/workspace-backend"
import { isTauri } from "@/lib/tauri"
import { cn } from "@/lib/utils"
import { primaryRootOf } from "@/lib/workspace/roots"
import { resolveSessionExecutionRoot } from "@/lib/workspace/session-root"
import { resolvePanelRoot } from "@/lib/workspace/panel-follow"
import { PanelRootChip } from "@/components/workspace/panel-root-chip"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useProjectEditorSessionStore } from "@/stores/editor/project-editor-session-store"
import { useProjectStore } from "@/stores/project/project-store"
import { WorkspaceFilePreview } from "./workspace-file-preview"
import { RemoteWorkspacePane } from "@/components/terminal/ssh-workspace/remote-workspace-pane"
import { sshWorkspaceBindingOf } from "@/lib/terminal/ssh-workspace-binding"
import { usePort } from "@/hooks/modules/use-port"
import {
  beginRightPanelAttempt,
  resolveRightPanelLayout,
} from "@/lib/telemetry/right-panel-telemetry"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

interface DockWorkspaceProps {
  activeSessionId: string | null
  layout?: "desktop" | "mobile"
}

function WorkspaceEmpty({
  testId,
  title,
  description,
}: {
  testId: string
  title: string
  description: string
}) {
  return (
    <Empty className="h-full border-0" data-testid={testId}>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}

export function DockWorkspace({ activeSessionId, layout = "desktop" }: DockWorkspaceProps) {
  const t = useTranslations("artifacts.workspace")
  const request = useArtifactDockLayoutStore((state) => state.workspaceRevealRequest)
  const workspaceRequest = request && request.kind === "file" ? request : null
  const workspaceContext = useArtifactDockLayoutStore((state) => state.workspaceContext)
  const splitSessionId = useChatStore((state) =>
    state.splitSessionId && state.openSessionIds.includes(state.splitSessionId)
      ? state.splitSessionId
      : null
  )
  const session = useClientLiveQuery<ChatSession | undefined>(
    () => (activeSessionId ? getSession(activeSessionId) : Promise.resolve(undefined)),
    [activeSessionId],
    undefined
  )
  const requestedSplitId =
    splitSessionId &&
    (workspaceRequest?.sessionId === splitSessionId ||
      workspaceContext?.sessionId === splitSessionId)
      ? splitSessionId
      : null
  const splitSession = useClientLiveQuery<ChatSession | undefined>(
    () => (requestedSplitId ? getSession(requestedSplitId) : Promise.resolve(undefined)),
    [requestedSplitId],
    undefined
  )
  // Match ChatPaneGroup's visible split: an open conversation in the same workspace.
  const resolvedSession =
    session?.id === activeSessionId
      ? requestedSplitId &&
        splitSession?.id === requestedSplitId &&
        splitSession.projectId === session.projectId
        ? splitSession
        : session
      : undefined
  const targetSessionId = resolvedSession?.id ?? activeSessionId
  const projects = useProjectStore((state) => state.projects)
  const { project, root: followedRoot } = resolveSessionExecutionRoot(resolvedSession, projects)

  // A conversation bound to a lightweight SSH workspace (ADR-0082 D1.2) works
  // in a folder on another machine: its tree and editor are that folder's,
  // over SFTP, whatever this device's own filesystem backend is.
  const sshBinding = sshWorkspaceBindingOf(resolvedSession)
  if (sshBinding) {
    return (
      <RemoteWorkspacePane
        key={`${sshBinding.profileId}:${sshBinding.remoteRoot}`}
        binding={sshBinding}
        layout={layout}
      />
    )
  }

  if (!hasWorkspaceFsBackend()) {
    return (
      <WorkspaceEmpty
        testId="workspace-unavailable"
        title={t("unavailable.title")}
        description={t("unavailable.description")}
      />
    )
  }

  const revealContext =
    (workspaceRequest?.sessionId === targetSessionId ? workspaceRequest : null) ??
    (workspaceContext?.sessionId === targetSessionId ? workspaceContext : null)
  if (revealContext) {
    return (
      <WorkspaceEditorBody
        key={`${revealContext.sessionId}:${revealContext.rootPath}`}
        sessionId={revealContext.sessionId}
        workingDir={revealContext.rootPath}
        layout={layout}
      />
    )
  }

  if (!targetSessionId || !resolvedSession) {
    return (
      <WorkspaceEmpty
        testId="workspace-session-missing"
        title={t("missingSession.title")}
        description={t("missingSession.description")}
      />
    )
  }

  // The conversation's execution root, not the workspace's primary root — the
  // editor is where a user reads what the agent just wrote, and pointing it at
  // the checkout a worktree was cut from shows them a stale copy of the file.
  const executionContext = resolvedSession.executionContext ?? null
  // Worktree discovery still runs from the REPOSITORY: `git worktree list` in a
  // worktree would label that worktree "main" and skip the real one.
  const repoRoot = project ? primaryRootOf(project)?.path : undefined
  if (!project) {
    return (
      <WorkspaceEmpty
        testId="workspace-project-missing"
        title={t("missingProject.title")}
        description={t("missingProject.description")}
      />
    )
  }

  const workingDir = repoRoot ?? followedRoot
  if (!workingDir) {
    return (
      <WorkspaceEmpty
        testId="workspace-root-missing"
        title={t("missingRoot.title")}
        description={t("missingRoot.description")}
      />
    )
  }

  return (
    <WorkspaceEditorBody
      key={`${resolvedSession.id}:${workingDir}`}
      sessionId={resolvedSession.id}
      workingDir={workingDir}
      followedRoot={followedRoot}
      executionContext={executionContext}
      project={project}
      layout={layout}
    />
  )
}

function WorkspaceEditorBody({
  sessionId,
  workingDir,
  followedRoot,
  executionContext,
  project,
  layout,
}: {
  sessionId: string
  workingDir: string
  /**
   * Where the bound conversation runs; the editor follows it unless pinned.
   * Absent on the reveal path, which names a directory directly and has no
   * follow relationship to show.
   */
  followedRoot?: string | null
  /**
   * Passed down rather than re-read through `useSessionExecutionContext`: the
   * component above already holds the live session row, and a second
   * subscription to it could momentarily disagree with the root this body was
   * handed.
   */
  executionContext?: SessionExecutionContext | null
  project?: Pick<Project, "roots"> | null
  layout: "desktop" | "mobile"
}) {
  const t = useTranslations("artifacts.workspace")
  const request = useArtifactDockLayoutStore((state) => state.workspaceRevealRequest)
  const clearRequest = useArtifactDockLayoutStore((state) => state.clearWorkspaceRevealRequest)
  /**
   * The file a reveal asked a phone to show. Mobile only: the desktop dock
   * opens the editable editor directly, while a phone gets the focused
   * read-only preview (`WorkspaceFilePreview`) over the workspace surfaces,
   * with "Edit" one tap away.
   */
  const [mobilePreview, setMobilePreview] = useState<{
    root: string
    relPath: string
    line?: number
    column?: number
  } | null>(null)
  const processedRequest = useRef<string | null>(null)
  const scopeKey = `session:${sessionId}`

  // Pro IDE (code-server) is a native child webview pinned over this pane, so it
  // exists only in the desktop shell and never in the mobile dock layout.
  const persistedEngine = useProjectEditorSessionStore(
    (state) => state.sessions[scopeKey]?.editorMode
  )
  const persistedProfile = useProjectEditorSessionStore(
    (state) => state.sessions[scopeKey]?.proIdeProfile
  )
  const setEditorSession = useProjectEditorSessionStore((state) => state.setSession)
  const proIdeAllowed = hasWorkspaceFsBackend() && layout !== "mobile"
  const engine = proIdeAllowed && persistedEngine === "codeserver" ? "codeserver" : "monaco"
  const setEngine = useCallback(
    (next: "monaco" | "codeserver") => setEditorSession(scopeKey, { editorMode: next }),
    [scopeKey, setEditorSession]
  )
  const proIdeProfile: CodeServerProfile = persistedProfile === "native" ? "native" : "managed"
  const setProIdeProfile = useCallback(
    (next: CodeServerProfile) => setEditorSession(scopeKey, { proIdeProfile: next }),
    [scopeKey, setEditorSession]
  )
  const proIdeSupport = useCodeServerSupported(proIdeAllowed)

  const workbench = useProjectEditorWorkbench({
    scopeKey,
    workingDir,
    followedRoot,
    // Whichever engine is mounted owns project-editor jumps; in Pro IDE mode the
    // CodeServerPane registers the opener instead.
    registerProjectOpener: engine === "monaco",
    layout: layout === "mobile" ? "mobile" : "split",
  })
  const { gotoLine } = workbench
  const editor = workbench.editor
  const { roots, rootKey, rootPath, selectRoot, pinned, resumeFollow } = editor

  const tFiles = useTranslations("filespace")
  const fileLinks = usePort("conversation-file-links")
  const copyFileLink = useCallback(
    (root: string, relPath: string) => {
      if (!fileLinks) return
      void fileLinks
        .copyLink({ sessionId, path: joinProjectPath(root, relPath) })
        .then((result) => {
          if (result === "copied") toast.success(tFiles("toast.linkCopied"))
          else if (result === "outside") toast.error(tFiles("toast.linkOutside"))
          else toast.error(tFiles("toast.copyFailed"))
        })
    },
    [fileLinks, sessionId, tFiles]
  )

  const rootTarget = useMemo(() => {
    const target = resolvePanelRoot({
      panel: "editor",
      executionContext,
      activeProject: project,
      pinnedRoot: pinned ? rootPath : null,
    })
    if (!target.root) return { root: rootPath, source: "workspace" as const, managed: false }
    if (target.source !== "pinned" || target.managed) return target
    const selected = roots.find((candidate) => candidate.key === rootPath)
    return selected && !selected.isMain ? { ...target, managed: true } : target
  }, [executionContext, project, pinned, rootPath, roots])

  const [proIdeOpenError, setProIdeOpenError] = useState<{
    root: string
    relPath: string
    line?: number
    column?: number
  } | null>(null)
  const proIdeOpenSeqRef = useRef(0)
  const activeProIdeAttemptRef = useRef<ReturnType<typeof beginRightPanelAttempt> | null>(null)
  const proIdeContextKey = `${engine}:${rootPath}`
  const [lastProIdeContextKey, setLastProIdeContextKey] = useState(proIdeContextKey)
  if (proIdeContextKey !== lastProIdeContextKey) {
    setLastProIdeContextKey(proIdeContextKey)
    if (proIdeOpenError !== null) setProIdeOpenError(null)
  }
  useEffect(() => {
    return () => {
      proIdeOpenSeqRef.current += 1
      activeProIdeAttemptRef.current?.abandon()
      activeProIdeAttemptRef.current = null
    }
  }, [engine, rootPath])
  const openFileInProIde = useCallback(
    (relPath: string, line?: number, column?: number, entry: "message" | "header" = "message") => {
      const seq = ++proIdeOpenSeqRef.current
      const targetRoot = rootPath
      let settled = false
      activeProIdeAttemptRef.current?.settle("cancelled", { reasonCode: "superseded" })
      const attempt = beginRightPanelAttempt({
        surface: "chat-dock",
        entry,
        panelCategory: "workspace",
        layout: resolveRightPanelLayout("wide", layout),
        warmth: "warm",
      })
      activeProIdeAttemptRef.current = attempt
      queueMicrotask(() => {
        if (!settled && proIdeOpenSeqRef.current === seq) setProIdeOpenError(null)
      })
      void codeServerClient
        .driveOpen(targetRoot, joinProjectPath(targetRoot, relPath), line, column)
        .catch(() => codeServerClient.openFile(targetRoot, relPath, line, column))
        .then(
          () => {
            settled = true
            if (activeProIdeAttemptRef.current === attempt) activeProIdeAttemptRef.current = null
            if (proIdeOpenSeqRef.current === seq) {
              setProIdeOpenError(null)
              void attempt.settle("ready")
            } else {
              void attempt.settle("cancelled", { reasonCode: "superseded" })
            }
          },
          () => {
            settled = true
            if (activeProIdeAttemptRef.current === attempt) activeProIdeAttemptRef.current = null
            if (proIdeOpenSeqRef.current !== seq) {
              void attempt.settle("cancelled", { reasonCode: "superseded" })
              return
            }
            setProIdeOpenError({ root: targetRoot, relPath, line, column })
            toast.error(t("proIdeOpenFailed", { path: relPath }))
            void attempt.settle("failed", { reasonCode: "pro-ide-open-failed" })
          }
        )
    },
    [layout, rootPath, t]
  )
  const activeProIdeOpenError =
    engine === "codeserver" && proIdeOpenError?.root === rootPath ? proIdeOpenError : null

  useEffect(() => {
    if (!request || request.kind !== "file" || request.id === processedRequest.current) return
    if (request.sessionId !== sessionId) return
    const requestedRoot = roots.find((candidate) => candidate.key === request.rootPath)?.key
    if (!requestedRoot) return
    if (rootKey !== requestedRoot || rootPath !== requestedRoot) {
      selectRoot(requestedRoot)
      return
    }
    processedRequest.current = request.id
    if (layout === "mobile") {
      const preview = {
        root: rootPath,
        relPath: request.relPath,
        line: request.line,
        column: request.column,
      }
      queueMicrotask(() => {
        if (processedRequest.current === request.id) {
          setMobilePreview(preview)
        }
        clearRequest(request.id)
      })
      return
    }
    if (engine === "codeserver") {
      openFileInProIde(request.relPath, request.line, request.column)
      clearRequest(request.id)
      return
    }
    gotoLine(request.relPath, request.line, request.column)
    clearRequest(request.id)
  }, [
    request,
    sessionId,
    roots,
    rootKey,
    rootPath,
    layout,
    engine,
    selectRoot,
    gotoLine,
    openFileInProIde,
    clearRequest,
  ])

  const touch = layout === "mobile"
  const openPreviewInEditor = useCallback(() => {
    if (!mobilePreview) return
    gotoLine(mobilePreview.relPath, mobilePreview.line, mobilePreview.column)
    setMobilePreview(null)
  }, [gotoLine, mobilePreview])
  const zen = workbench.zenMode && !touch && engine === "monaco"
  const scopeLabelClass = touch ? "truncate" : "hidden @3xl/dock-ws:inline"

  return (
    <div
      className="@container/dock-ws relative flex h-full w-full min-h-0 min-w-0 max-w-full flex-col overflow-x-hidden"
      data-testid="dock-workspace"
    >
      {touch && mobilePreview ? (
        <div className="absolute inset-0 z-20 bg-background" data-testid="workspace-preview-layer">
          <WorkspaceFilePreview
            key={`${mobilePreview.root}:${mobilePreview.relPath}:${mobilePreview.line ?? ""}`}
            root={mobilePreview.root}
            relPath={mobilePreview.relPath}
            line={mobilePreview.line}
            column={mobilePreview.column}
            onBack={() => setMobilePreview(null)}
            onOpenInEditor={openPreviewInEditor}
          />
        </div>
      ) : null}
      <div
        className={cn(
          "flex min-w-0 shrink-0 items-center gap-x-2 gap-y-1 border-b bg-muted/20 px-2 py-1",
          touch ? "flex-wrap" : "flex-nowrap"
        )}
        data-testid="dock-workspace-toolbar"
        hidden={zen}
      >
        <ProjectRootSwitcher
          roots={roots}
          rootKey={rootKey}
          onSelect={selectRoot}
          followedRoot={followedRoot}
          density={touch ? "touch" : "compact"}
        />
        <PanelRootChip
          panel="editor"
          target={rootTarget}
          {...(pinned ? { onTogglePin: resumeFollow } : {})}
          className="min-w-0"
        />
        {proIdeAllowed ? (
          <div
            className={cn(
              "flex min-w-0 items-center gap-1.5",
              touch ? "w-full flex-wrap" : "ml-auto shrink-0 flex-nowrap justify-end"
            )}
            data-testid="dock-workspace-switches"
          >
            <EditorEngineToggle
              value={engine}
              onChange={setEngine}
              proIdeSupport={proIdeSupport}
              projectRoot={rootPath}
              proIdeProfile={proIdeProfile}
              onProIdeProfileChange={setProIdeProfile}
              labelClassName={scopeLabelClass}
            />
          </div>
        ) : null}
      </div>
      {engine === "codeserver" ? (
        <div
          className="flex min-h-0 flex-1 flex-col"
          data-testid="workspace-code-server-host"
          data-active="true"
        >
          {activeProIdeOpenError ? (
            <div
              role="alert"
              data-testid="workspace-pro-ide-open-error"
              className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              <AlertCircleIcon className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                {t("proIdeOpenFailed", { path: activeProIdeOpenError.relPath })}
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-xs"
                  data-testid="workspace-pro-ide-open-retry"
                  onClick={() =>
                    openFileInProIde(
                      activeProIdeOpenError.relPath,
                      activeProIdeOpenError.line,
                      activeProIdeOpenError.column,
                      "header"
                    )
                  }
                >
                  {t("proIdeOpenRetry")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-xs"
                  data-testid="workspace-pro-ide-open-fallback"
                  onClick={() => {
                    const failed = activeProIdeOpenError
                    setProIdeOpenError(null)
                    setEngine("monaco")
                    gotoLine(failed.relPath, failed.line, failed.column)
                  }}
                >
                  {t("proIdeOpenFallback")}
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="size-6"
                  aria-label={t("proIdeOpenDismiss")}
                  onClick={() => {
                    proIdeOpenSeqRef.current += 1
                    setProIdeOpenError(null)
                  }}
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            </div>
          ) : null}
          <div className="min-h-0 flex-1">
            {isTauri() ? (
              <CodeServerPane
                root={rootPath}
                ownerId={scopeKey}
                profile={proIdeProfile}
                onRevoked={() => setEngine("monaco")}
                onCancelled={() => setEngine("monaco")}
              />
            ) : (
              <CodeServerWebPane root={rootPath} profile={proIdeProfile} />
            )}
          </div>
        </div>
      ) : (
        <div
          className="min-h-0 min-w-0 max-w-full flex-1 overflow-hidden"
          data-testid="workspace-file-layout"
          onKeyDown={workbench.onKeyDown}
        >
          <ProjectEditorFileWorkbench
            workbench={workbench}
            active
            panelIdPrefix="workspace"
            onCopyFileLink={fileLinks ? copyFileLink : undefined}
          />
        </div>
      )}
    </div>
  )
}
