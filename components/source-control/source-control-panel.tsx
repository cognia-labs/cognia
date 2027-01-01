"use client"

/**
 * Source Control panel shell. Desktop-only; binds to the active repo, lays out
 * the changes view next to the diff/conflict/commit-detail pane, and hosts the
 * stash + timeline sheets. Mirrors the perf dashboard's desktop-only early
 * return and reuses the shared resizable split.
 */

import { useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { motion } from "motion/react"
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  BotIcon,
  DownloadIcon,
  FileDiffIcon,
  FileSearchIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  RefreshCwIcon,
  ScanSearchIcon,
  Settings2Icon,
  SparklesIcon,
  type LucideIcon,
} from "lucide-react"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { useResizableLayout } from "@/hooks/ui/use-resizable-layout"
import { useDeferredLoading } from "@/hooks/ui/use-deferred-loading"
import { useElementWidth } from "@/hooks/use-element-width"
import { mobileTransition, useReducedMotionTransition } from "@/lib/ui/motion"
import { cn } from "@/lib/utils"
import type { SourceControlTool } from "@/lib/git/capabilities"
import { commitShell } from "@/lib/git/commit-shell"
import { parseGitTarget } from "@/lib/git/target"
import { openPathAsWorkspace } from "@/lib/workspace/open-folder"
import { offeredWorkspace, useGitRepo } from "@/hooks/git/use-git-repo"
import { useGitActions } from "@/hooks/git/use-git-actions"
import { useRepositoryOptions } from "@/hooks/git/use-repository-options"
import { useRepositoryOverview } from "@/hooks/git/use-repository-overview"
import { usePluginRepositories } from "@/hooks/scm/use-plugin-repositories"
import { useSourceControlPrefs } from "@/hooks/git/use-source-control-prefs"
import { useGitStore } from "@/stores/git/git-store"
import { BranchHeader } from "./branch-header"
import { ChangesView } from "./changes-view"
import { AgentChangesView } from "./agent-changes/agent-changes-view"
import { CapabilitiesSheet } from "./capabilities/capabilities-sheet"
import { CommitDetail } from "./commit-detail"
import { CompareRefsSheet } from "./compare-refs-sheet"
import { ConflictResolver } from "./conflict-resolver"
import { BlameView } from "./blame-view"
import { DiffPane } from "./diff-pane"
import { IdentityPanel } from "./identity-panel"
import { InteractiveRebaseDialog } from "./interactive-rebase-dialog"
import { LfsPanel } from "./lfs-panel"
import { RemotePanel } from "./remote-panel"
import { RestoreDialog, type RestoreTarget } from "./restore-dialog"
import { PanelRootChip } from "@/components/workspace/panel-root-chip"
import { useGitBranchIndicator } from "@/hooks/git/use-git-branch-indicator"
import { RootSwitcher } from "./root-switcher"
import { MultiCommitDialog } from "./multi-commit-dialog"
import { RepositoryNavigator } from "./repository-navigator"
import { changeCount, RepositoryOverviewList } from "./repository-overview"
import { SshRepositoryView } from "./ssh-repository/ssh-repository-view"
import { useSshRepository } from "./ssh-repository/use-ssh-repository"
import { StackPanel } from "./stack-panel"
import { StashPanel } from "./stash-panel"
import {
  ExpectedBranchBanner,
  NetworkOperationBanner,
  SequencerBanner,
  StaleStatusBanner,
  WriteUnavailableBanner,
} from "./status-banners"
import { SubmodulePanel } from "./submodule-panel"
import { SyncToolbar } from "./sync-toolbar"
import { TagPanel } from "./tag-panel"
import { PluginDiffPane } from "./plugin-repositories/plugin-diff-pane"
import {
  hasPluginRepositories,
  PluginRepositoriesView,
} from "./plugin-repositories/plugin-repositories-view"
import {
  pluginChangeCount,
  PluginRepositoryList,
  type PluginFileSelection,
} from "./plugin-repositories/plugin-repository-list"
import { PullRequestView } from "./pull-request/pull-request-view"
import { RecoveryPanel } from "./recovery-panel"
import { TimelineView } from "./timeline-view"
import { SourceControlViewSettings } from "./view-settings"
import { WorktreePanel } from "./worktree-panel"
import { CloneRepositoryDialog } from "./clone-repository-dialog"
import { UnifiedReviewSheet } from "./unified-review-sheet"
import { useProjectStore } from "@/stores/project/project-store"
import { allRootPaths } from "@/lib/workspace/roots"

/**
 * Below this PANE width the panel stacks its two columns instead of splitting
 * them side by side, and its header collapses the root controls behind a
 * popover.
 *
 * A pane width, not a viewport width, and the distinction is the point. The
 * compact tier (`useCompactLayout`, 768px) asks "is this a phone-shaped
 * SCREEN", and `app/(app)/source-control/page.tsx` uses it to choose which body to
 * mount at all. This one asks "does this PANE have room for two columns",
 * which has a different answer wherever the panel is not the whole window.
 */
export const SOURCE_CONTROL_DENSE_WIDTH = 960

/**
 * The change list's width beside the diff, in pixels (numbers, to
 * `react-resizable-panels`). Wide enough for a commit box and a path with its
 * row actions; capped so the diff always keeps the larger share.
 */
export const SOURCE_CONTROL_LIST_WIDTH = { default: 340, min: 260, max: "50%" } as const

/** Which body the panel is showing. */
export type SourceControlView = "changes" | "pullRequest" | "browse" | "agents"

const VIEW_ICON: Record<SourceControlView, LucideIcon> = {
  changes: FileSearchIcon,
  pullRequest: GitPullRequestIcon,
  browse: GitBranchIcon,
  agents: BotIcon,
}

export const SOURCE_CONTROL_VIEWS = Object.keys(VIEW_ICON) as SourceControlView[]

export interface SourceControlPanelProps {
  /** Open on Agent changes with this changeset's detail (a `?changeset=` link). */
  initialChangesetId?: string | null
  /** Open this tool (a `?tool=` link, as a paired device hands one on). */
  initialTool?: SourceControlTool | null
  /** The branch the link was made on. */
  expectedBranch?: string | null
}

export function SourceControlPanel({
  initialChangesetId = null,
  initialTool = null,
  expectedBranch = null,
}: SourceControlPanelProps = {}) {
  const t = useTranslations("sourceControl")
  const tReview = useTranslations("unifiedReview")
  const {
    available,
    rootDir,
    refresh,
    openFolder,
    remoteWorkspaces,
    selectRemoteWorkspace,
    remote,
  } = useGitRepo()
  // The resolved target, for the header chip.
  const indicator = useGitBranchIndicator()
  const actions = useGitActions(refresh)
  const can = actions.can ?? (() => true)
  const { isDefault: prefsIsDefault } = useSourceControlPrefs()

  const repoState = useGitStore((s) => s.repoState)
  const status = useGitStore((s) => s.status)
  const loadingStatus = useGitStore((s) => s.loadingStatus)
  const loadError = useGitStore((s) => s.loadError)
  const branches = useGitStore((s) => s.branches)
  const stashes = useGitStore((s) => s.stashes)
  const conflicts = useGitStore((s) => s.conflicts)
  const selectedPath = useGitStore((s) => s.selectedPath)
  const selectedStaged = useGitStore((s) => s.selectedStaged)
  const selectedCommit = useGitStore((s) => s.selectedCommit)
  // The loaded histories, which give a picked commit its header.
  const repoHistory = useGitStore((s) => s.timelineRepo)
  const fileHistory = useGitStore((s) => s.timelineFile)
  const selectFile = useGitStore((s) => s.selectFile)
  const selectCommit = useGitStore((s) => s.selectCommit)
  const committing = useGitStore((s) => s.ops.commit)
  const initializing = useGitStore((s) => s.ops.init)
  const activeProject = useProjectStore((state) =>
    state.activeProjectId
      ? state.projects.find((project) => project.id === state.activeProjectId)
      : undefined
  )

  const [cloneOpen, setCloneOpen] = useState(initialTool === "clone")
  const [stashOpen, setStashOpen] = useState(false)
  const [stacksOpen, setStacksOpen] = useState(false)
  const [remoteOpen, setRemoteOpen] = useState(initialTool === "remotes")
  const [tagOpen, setTagOpen] = useState(initialTool === "tags")
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  const [submodulesOpen, setSubmodulesOpen] = useState(false)
  const [lfsOpen, setLfsOpen] = useState(false)
  const [identityOpen, setIdentityOpen] = useState(false)
  const [compareOpen, setCompareOpen] = useState(initialTool === "compare")
  const [worktreesOpen, setWorktreesOpen] = useState(false)
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false)
  // The page selected the file of the link before it mounted this.
  const [blameTarget, setBlameTarget] = useState<{ path: string; rev?: string } | null>(
    initialTool === "blame" && selectedPath ? { path: selectedPath } : null
  )
  const [restoreTarget, setRestoreTarget] = useState<RestoreTarget | null>(
    initialTool === "restore" && selectedPath
      ? { path: selectedPath, staged: selectedStaged }
      : null
  )
  const [rebaseBase, setRebaseBase] = useState<string | null>(null)
  const [prevPanelRoot, setPrevPanelRoot] = useState(rootDir)
  if (prevPanelRoot !== rootDir) {
    setPrevPanelRoot(rootDir)
    if (restoreTarget !== null) setRestoreTarget(null)
    if (rebaseBase !== null) setRebaseBase(null)
  }
  // A rebase starts at a commit, and the history is where one is picked.
  const [timelineOpen, setTimelineOpen] = useState(initialTool === "rebase")
  const [timelineFile, setTimelineFile] = useState<string | null>(null)
  const [reviewOpen, setReviewOpen] = useState(initialTool === "review")
  // Measured, not queried. `useMediaQuery` asked how wide the WINDOW is and
  // answered for the PANE, which is a different number wherever this panel is
  // not the whole screen: nested in a workspace tab it got a side-by-side
  // split it had no room for at a 1000px window. `useElementWidth` measures in
  // a layout effect before paint, so the first frame already has the right
  // layout. `0` means "not measured yet", so it must not read as narrow.
  // Which body: the change list and its diff, or the repository navigator.
  // Local state rather than a route param, because the two views share every
  // read and a URL that named one would have to be kept in step with the
  // panel's four other mounts.
  const [view, setView] = useState<SourceControlView>(initialChangesetId ? "agents" : "changes")
  const panelRef = useRef<HTMLDivElement>(null)
  const paneWidth = useElementWidth(panelRef)
  const isNarrow = paneWidth > 0 && paneWidth < SOURCE_CONTROL_DENSE_WIDTH
  // `-v2`: the side-by-side split moved from a 32% default to a fixed pixel
  // width, and a layout saved under the old default would keep the 640px
  // column a 2000px window gave it.
  const layout = useResizableLayout(
    isNarrow ? "cognia-git-panel-vertical" : "cognia-git-panel-horizontal-v2"
  )
  // The first status read, skeleton-first. Deferred so a warm read (the usual
  // case: the status-bar controller already loaded this repository) never
  // flashes one. Called before the early returns below, like every hook.
  const skeletonVisible = useDeferredLoading(!status && loadingStatus, { key: rootDir })
  const fade = useReducedMotionTransition(mobileTransition("fast"))
  const sshRepository = useSshRepository(indicator.ssh)
  const pluginRepositories = usePluginRepositories()
  const withPlugins = hasPluginRepositories(pluginRepositories)
  const [pluginFile, setPluginFile] = useState<PluginFileSelection | null>(null)
  const refreshSafely = () => {
    void refresh().catch(() => undefined)
    void pluginRepositories.refresh()
  }
  const selectedRemoteTarget = rootDir ? parseGitTarget(rootDir) : null
  const cloneDialog = (
    <CloneRepositoryDialog
      open={cloneOpen}
      onOpenChange={setCloneOpen}
      onCloned={remote ? (path) => useGitStore.getState().setRootDir(path) : openPathAsWorkspace}
      remoteWorkspaceId={
        selectedRemoteTarget?.kind === "remote" ? selectedRemoteTarget.workspaceId : undefined
      }
      available={can("git_clone")}
    />
  )

  const repositories = {
    taskCopies: indicator.taskCopies,
    remoteWorkspaces: remote ? remoteWorkspaces : undefined,
    onSelectRemoteWorkspace: selectRemoteWorkspace,
  }
  const overview = useRepositoryOverview(useRepositoryOptions(repositories), {
    enabled: available && view === "changes",
  })
  const several = overview.rows.length > 1 || withPlugins
  const [commitSeveralOpen, setCommitSeveralOpen] = useState(false)
  const rootSwitcher = <RootSwitcher {...repositories} />

  if (!available) {
    return (
      <PluginRepositoriesView repositories={pluginRepositories}>
        <Empty className="h-full border-0" data-testid="sc-desktop-only">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <GitBranchIcon />
            </EmptyMedia>
            <EmptyTitle>{t("desktopOnly.title")}</EmptyTitle>
            <EmptyDescription>{t("desktopOnly.description")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </PluginRepositoriesView>
    )
  }

  if (!rootDir) {
    if (sshRepository) {
      return <SshRepositoryView repository={sshRepository} repositories={pluginRepositories} />
    }
    if (remote) {
      return (
        <PluginRepositoriesView repositories={pluginRepositories}>
          <Empty className="h-full border-0" data-testid="sc-no-remote-workspace">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderOpenIcon />
              </EmptyMedia>
              <EmptyTitle>{t("remote.noWorkspace")}</EmptyTitle>
              <EmptyDescription>{t("remote.noWorkspaceDescription")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        </PluginRepositoriesView>
      )
    }
    return (
      <>
        <PluginRepositoriesView repositories={pluginRepositories}>
          <Empty className="h-full border-0" data-testid="sc-open-folder">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <FolderOpenIcon />
              </EmptyMedia>
              <EmptyTitle>{t("emptyState.noFolder")}</EmptyTitle>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center gap-2">
              <Button onClick={() => void openFolder()} data-testid="open-folder-button">
                {t("emptyState.openFolder")}
              </Button>
              <Button
                variant="outline"
                onClick={() => setCloneOpen(true)}
                disabled={!can("git_clone")}
                data-testid="clone-repo-button"
              >
                <DownloadIcon className="size-3.5" />
                {t("clone.open")}
              </Button>
            </EmptyContent>
          </Empty>
        </PluginRepositoriesView>
        {cloneDialog}
      </>
    )
  }

  if (repoState && !repoState.isRepo) {
    return (
      <>
        <PluginRepositoriesView repositories={pluginRepositories}>
          <Empty className="h-full border-0" data-testid="sc-not-a-repo">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <GitBranchIcon />
              </EmptyMedia>
              <EmptyDescription>{t("emptyState.notARepo")}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="flex-row flex-wrap justify-center gap-2">
              <Button
                // Through the action runner: a failed init toasts instead of
                // vanishing, and a successful one refreshes the panel onto the
                // repository it just created.
                onClick={() => void actions.init()}
                disabled={initializing || !can("git_init")}
                data-testid="init-repo-button"
              >
                <SparklesIcon className="size-3.5" />
                {t("emptyState.initRepo")}
              </Button>
              <Button
                variant="outline"
                onClick={() => setCloneOpen(true)}
                disabled={!can("git_clone")}
                data-testid="clone-repo-button"
              >
                <DownloadIcon className="size-3.5" />
                {t("clone.open")}
              </Button>
              {!remote && (
                <Button
                  variant="outline"
                  onClick={() => void openFolder()}
                  data-testid="open-folder-button"
                >
                  {t("emptyState.openFolder")}
                </Button>
              )}
              {rootSwitcher}
            </EmptyContent>
          </Empty>
        </PluginRepositoriesView>
        {cloneDialog}
      </>
    )
  }

  const conflict = selectedPath ? conflicts.find((c) => c.path === selectedPath) : undefined
  // What is picked in the Git repository goes first: picking a plugin's file
  // clears it.
  const pluginRow =
    selectedCommit || selectedPath
      ? undefined
      : pluginRepositories.rows.find((row) => row.key === pluginFile?.key)
  const rightPaneKind = selectedCommit
    ? "commit"
    : conflict
      ? "conflict"
      : selectedPath
        ? "diff"
        : pluginRow
          ? "plugin"
          : "empty"

  const openTimelineFor = (path: string | null) => {
    setTimelineFile(path)
    setTimelineOpen(true)
  }

  const changed = several
    ? overview.rows.reduce((sum, row) => sum + changeCount(row.status), 0) +
      pluginRepositories.rows.reduce((sum, row) => sum + pluginChangeCount(row), 0)
    : changeCount(status)
  const listShown = view === "changes" && status !== null
  const notices = (
    <>
      <SequencerBanner
        operation={repoState?.operationInProgress ?? null}
        openConflicts={status?.merge.length ?? 0}
        actions={actions}
      />
      <NetworkOperationBanner actions={actions} />
      <StaleStatusBanner message={loadError && status ? loadError : null} onRetry={refreshSafely} />
      <WriteUnavailableBanner onDetails={() => setCapabilitiesOpen(true)} />
      <ExpectedBranchBanner
        expected={expectedBranch}
        branch={status?.branch ?? null}
        actions={actions}
      />
    </>
  )

  const changes = status && (
    <div className="flex h-full min-h-0 flex-col">
      {notices}
      <div className="min-h-0 flex-1">
        <ChangesView
          rootDir={rootDir}
          status={status}
          actions={actions}
          committing={committing}
          compactCommit={isNarrow || several}
          selectedPath={selectedPath}
          onSelectFile={(path, staged) => selectFile(path, staged)}
          onViewHistory={(path) => openTimelineFor(path)}
          onViewBlame={(path) => setBlameTarget({ path })}
          onRestore={(path, staged) => setRestoreTarget({ path, staged })}
          onOpenHistory={() => openTimelineFor(null)}
        />
      </div>
    </div>
  )

  return (
    <div
      ref={panelRef}
      className="flex h-full min-h-0 flex-col"
      data-bg-target="chat"
      data-dense={isNarrow ? "true" : undefined}
      data-testid="source-control-panel"
    >
      <FeaturePageHeader
        icon={<GitBranchIcon />}
        title={t("title")}
        description={t("description")}
        tabs={{
          items: SOURCE_CONTROL_VIEWS.map((candidate) => ({
            value: candidate,
            label: t(`views.${candidate}`),
            icon: VIEW_ICON[candidate],
            ...(candidate === "changes" && changed > 0 ? { count: changed } : {}),
            testId: `sc-view-${candidate}`,
          })),
          value: view,
          onValueChange: (value) => setView(value as SourceControlView),
          ariaLabel: t("views.label"),
          testId: "sc-view-switcher",
        }}
        secondaryActions={[
          /* Not `FileSearchIcon`: that is the Changes tab's glyph, and one
             icon for two destinations made the review sheet look like a
             second way into the change list. */
          {
            id: "review",
            label: tReview("open"),
            icon: ScanSearchIcon,
            onSelect: () => setReviewOpen(true),
            testId: "sc-open-review",
          },
        ]}
        actions={
          // Which branch, and what it needs next, read as one control: the
          // branch, its sync, and the rest of what can be done to it.
          <SyncToolbar
            dense={isNarrow}
            actions={actions}
            lead={
              <BranchHeader
                variant="outline"
                branch={status?.branch ?? null}
                ahead={status?.ahead ?? 0}
                behind={status?.behind ?? 0}
                branches={branches}
                actions={actions}
                showCounts={false}
                className="h-8 max-w-52"
              />
            }
            onOpenStash={() => setStashOpen(true)}
            onOpenTimeline={() => openTimelineFor(null)}
            onOpenRemotes={() => setRemoteOpen(true)}
            onOpenTags={() => setTagOpen(true)}
            onOpenRecovery={() => setRecoveryOpen(true)}
            onOpenSubmodules={() => setSubmodulesOpen(true)}
            onOpenLfs={() => setLfsOpen(true)}
            onOpenIdentity={() => setIdentityOpen(true)}
            onOpenCompare={() => setCompareOpen(true)}
            onOpenWorktrees={() => setWorktreesOpen(true)}
            onOpenStacks={() => setStacksOpen(true)}
            onOpenCapabilities={remote ? () => setCapabilitiesOpen(true) : undefined}
            onRefresh={refreshSafely}
          />
        }
        controls={
          <>
            {/* Which tree the panel reads. A panel that silently retargets is
                worse than one that needs a click: the user reads a diff
                believing they know which tree it is, so the chip says which
                folder, whether it is a worktree alias, and whether it is
                following the conversation or pinned. */}
            <div
              // Capped against the HEADER's width (it is a size container), so
              // a long folder name truncates instead of scrolling the settings
              // button out of sight.
              className="flex min-w-0 max-w-[40cqw] items-center gap-1.5 overflow-hidden"
              data-testid="sc-repo-context"
            >
              {rootSwitcher}
              <PanelRootChip
                panel="sourceControl"
                target={indicator.target}
                // A paired host's repository has no path here, and no
                // conversation of this machine works in it.
                {...(remote
                  ? {
                      label: offeredWorkspace(rootDir, remoteWorkspaces)?.displayName ?? t("title"),
                    }
                  : {
                      followedRoot: indicator.followed.root,
                      onTogglePin: indicator.togglePin,
                    })}
              />
            </div>
            <Popover>
              <Tooltip>
                <TooltipTrigger asChild>
                  <PopoverTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="relative size-7 text-muted-foreground hover:text-foreground"
                      aria-label={t("viewSettings.label")}
                      data-testid="sc-view-settings-trigger"
                    >
                      <Settings2Icon className="size-3.5" />
                      {!prefsIsDefault && (
                        <Badge
                          className="absolute right-1 top-1 size-1.5 rounded-full p-0"
                          aria-hidden
                        />
                      )}
                    </Button>
                  </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent>{t("viewSettings.label")}</TooltipContent>
              </Tooltip>
              <PopoverContent align="end" className="w-72">
                <SourceControlViewSettings />
              </PopoverContent>
            </Popover>
          </>
        }
      />

      {/* With a list on screen the notices head that list: they are about it. */}
      {listShown ? null : (
        <div
          className={cn(
            "flex w-full max-w-3xl shrink-0 flex-col",
            (view === "agents" || view === "pullRequest") && "mx-auto"
          )}
        >
          {notices}
        </div>
      )}

      {!status && loadingStatus ? (
        <div
          role="status"
          aria-label={t("repository.loading")}
          className="min-h-0 flex-1"
          data-testid="sc-loading"
        >
          {skeletonVisible ? <PanelSkeleton narrow={isNarrow} /> : null}
        </div>
      ) : !status && loadError ? (
        <Empty className="min-h-0 flex-1 border-0" data-testid="sc-load-error">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <AlertTriangleIcon />
            </EmptyMedia>
            <EmptyTitle>{t("repository.errorTitle")}</EmptyTitle>
            <EmptyDescription>{loadError}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={refreshSafely} data-testid="sc-load-retry">
              <RefreshCwIcon className="size-3.5" />
              {t("repository.retry")}
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        // Keyed by view, so switching tabs fades the new body in instead of
        // swapping it in one frame. Also the height bound the navigator
        // needed: it is an `h-full` scroller, and as a bare flex child it took
        // the WHOLE panel's height and ran its last rows past the bottom edge.
        <motion.div
          key={view}
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={fade}
          className="flex min-h-0 flex-1 flex-col"
          data-testid={`sc-view-body-${view}`}
        >
          {view === "agents" ? (
            <AgentChangesView
              rootDir={rootDir}
              projectId={activeProject?.id ?? null}
              initialDetailId={initialChangesetId}
            />
          ) : view === "pullRequest" ? (
            <PullRequestView
              key={rootDir}
              rootDir={rootDir}
              status={status}
              onReviewChanges={() => setReviewOpen(true)}
            />
          ) : view === "browse" ? (
            <RepositoryNavigator
              rootDir={rootDir}
              branches={branches}
              actions={actions}
              canMutate={actions.can}
            />
          ) : (
            <ResizablePanelGroup
              orientation={isNarrow ? "vertical" : "horizontal"}
              defaultLayout={layout.defaultLayout}
              onLayoutChanged={layout.onLayoutChanged}
              className="min-h-0 flex-1"
            >
              <ResizablePanel
                id="sc-changes"
                // Side by side, the change list is a column of paths and
                // buttons whose useful width does not grow with the window: a
                // percentage gave it 640px of mostly empty row on a wide
                // screen. A pixel default, held at that width as the window
                // resizes, leaves the room to the diff. Stacked, the split is
                // a share of the height, which is relative by nature.
                defaultSize={isNarrow ? "42%" : SOURCE_CONTROL_LIST_WIDTH.default}
                minSize={isNarrow ? "28%" : SOURCE_CONTROL_LIST_WIDTH.min}
                maxSize={isNarrow ? undefined : SOURCE_CONTROL_LIST_WIDTH.max}
                groupResizeBehavior={isNarrow ? undefined : "preserve-pixel-size"}
              >
                {changes && several ? (
                  <RepositoryOverviewList
                    overview={overview}
                    onCommitSeveral={
                      can("git_commit") ? () => setCommitSeveralOpen(true) : undefined
                    }
                    more={
                      withPlugins ? (
                        <PluginRepositoryList
                          repositories={pluginRepositories}
                          selection={pluginRow ? pluginFile : null}
                          onSelect={(file) => {
                            selectFile(null, false)
                            setPluginFile(file)
                          }}
                        />
                      ) : null
                    }
                  >
                    {changes}
                  </RepositoryOverviewList>
                ) : (
                  changes
                )}
              </ResizablePanel>
              <ResizableHandle withHandle className="bg-border" />
              {/* Side by side the diff takes whatever the list leaves, so it
                  names no default of its own; stacked, both halves do. */}
              <ResizablePanel
                id="sc-diff"
                defaultSize={isNarrow ? "58%" : undefined}
                minSize={isNarrow ? "32%" : "30%"}
              >
                {/* Faded in per KIND of content (diff, commit, conflict, empty),
                not per file: re-keying on the path would rebuild the Monaco
                editor on every click in the change list. */}
                <motion.div
                  key={rightPaneKind}
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={fade}
                  className="h-full"
                  data-testid={`sc-right-pane-${rightPaneKind}`}
                >
                  {selectedCommit ? (
                    <div className="flex h-full min-h-0 flex-col">
                      {/* The way back. Picking a file in the list also leaves, but
                      with a clean tree, or in the stacked layout where the
                      list is out of sight, there was no way out at all. */}
                      <div className="flex shrink-0 items-center border-b px-2 py-1">
                        <Button
                          size="xs"
                          variant="ghost"
                          className="gap-1 text-muted-foreground"
                          onClick={() => selectCommit(null)}
                          data-testid="sc-commit-back"
                        >
                          <ArrowLeftIcon className="size-3" />
                          {t("commitDetail.backToChanges")}
                        </Button>
                      </div>
                      <div className="min-h-0 flex-1">
                        <CommitDetail
                          rootDir={rootDir}
                          commit={commitShell(selectedCommit, [repoHistory, fileHistory])}
                          actions={actions}
                          onViewBlame={(path, rev) => setBlameTarget({ path, rev })}
                          onInteractiveRebase={(base) => setRebaseBase(base)}
                        />
                      </div>
                    </div>
                  ) : conflict ? (
                    <ConflictResolver
                      rootDir={rootDir}
                      conflict={conflict}
                      onResolve={
                        can("git_resolve_conflict")
                          ? async (resolution) => {
                              const failure = await actions.resolveConflict(
                                conflict.path,
                                resolution
                              )
                              if (!failure) selectFile(null, false)
                              return failure
                            }
                          : undefined
                      }
                    />
                  ) : selectedPath ? (
                    <DiffPane
                      rootDir={rootDir}
                      path={selectedPath}
                      staged={selectedStaged}
                      actions={actions}
                    />
                  ) : pluginRow && pluginFile ? (
                    <PluginDiffPane row={pluginRow} selection={pluginFile} />
                  ) : (
                    <DiffPaneEmpty />
                  )}
                </motion.div>
              </ResizablePanel>
            </ResizablePanelGroup>
          )}
        </motion.div>
      )}

      {cloneDialog}
      {remote ? (
        <CapabilitiesSheet
          open={capabilitiesOpen}
          onOpenChange={setCapabilitiesOpen}
          layout="wide"
        />
      ) : null}
      <MultiCommitDialog
        open={commitSeveralOpen}
        onOpenChange={setCommitSeveralOpen}
        overview={overview}
        onActiveChanged={refresh}
      />
      <StashPanel
        open={stashOpen}
        onOpenChange={setStashOpen}
        rootDir={rootDir}
        stashes={stashes}
        actions={actions}
      />
      <RemotePanel
        open={remoteOpen}
        onOpenChange={setRemoteOpen}
        rootDir={rootDir}
        actions={actions}
      />
      <RecoveryPanel
        open={recoveryOpen}
        onOpenChange={setRecoveryOpen}
        rootDir={rootDir}
        actions={actions}
        onPickCommit={(sha) => {
          selectCommit(sha)
          setRecoveryOpen(false)
        }}
      />
      <SubmodulePanel
        open={submodulesOpen}
        onOpenChange={setSubmodulesOpen}
        rootDir={rootDir}
        actions={actions}
      />
      <LfsPanel open={lfsOpen} onOpenChange={setLfsOpen} rootDir={rootDir} actions={actions} />
      <IdentityPanel open={identityOpen} onOpenChange={setIdentityOpen} rootDir={rootDir} />
      <TagPanel open={tagOpen} onOpenChange={setTagOpen} rootDir={rootDir} actions={actions} />
      <CompareRefsSheet open={compareOpen} onOpenChange={setCompareOpen} rootDir={rootDir} />
      <WorktreePanel
        open={worktreesOpen}
        onOpenChange={setWorktreesOpen}
        rootDir={rootDir}
        canMutate={can}
      />
      <StackPanel
        open={stacksOpen}
        onOpenChange={setStacksOpen}
        rootDir={rootDir}
        branches={branches}
      />
      <RestoreDialog
        rootDir={rootDir}
        target={restoreTarget}
        onOpenChange={(open) => !open && setRestoreTarget(null)}
        actions={actions}
      />
      {/* Keyed by repository AND base: the dialog holds the user's edited
          todo list, which must not survive into another repository that
          happens to share the base name ("main"). */}
      <InteractiveRebaseDialog
        key={`rebase\u0000${rootDir}\u0000${rebaseBase ?? "none"}`}
        rootDir={rootDir}
        base={rebaseBase}
        onOpenChange={(open) => !open && setRebaseBase(null)}
        actions={actions}
      />
      <Sheet open={blameTarget !== null} onOpenChange={(open) => !open && setBlameTarget(null)}>
        <SheetContent
          side="right"
          className="flex w-full flex-col sm:max-w-2xl"
          data-testid="blame-sheet"
        >
          <SheetHeader>
            <SheetTitle className="truncate">
              {t("blame.title", { path: blameTarget?.path ?? "" })}
            </SheetTitle>
          </SheetHeader>
          <div className="min-h-0 flex-1">
            {blameTarget && (
              <BlameView
                key={`${blameTarget.path}@${blameTarget.rev ?? "wt"}`}
                rootDir={rootDir}
                path={blameTarget.path}
                rev={blameTarget.rev}
              />
            )}
          </div>
        </SheetContent>
      </Sheet>
      {/* A pick closes the sheet: the detail renders in the right pane,
          which this modal sheet otherwise covers with its overlay. Closing
          without a pick leaves whatever the pane was showing alone. */}
      <TimelineView
        open={timelineOpen}
        onOpenChange={setTimelineOpen}
        rootDir={rootDir}
        filePath={timelineFile}
        onPickCommit={() => setTimelineOpen(false)}
      />
      <UnifiedReviewSheet
        open={reviewOpen}
        onOpenChange={setReviewOpen}
        rootDir={rootDir}
        repositoryRoots={activeProject ? allRootPaths(activeProject) : [rootDir]}
        status={status}
        committing={committing}
        actions={actions}
      />
    </div>
  )
}

/**
 * The first-load placeholder, shaped like what replaces it: a change list
 * beside (or, narrow, above) a diff. Decorative; the wrapper carries the
 * `role="status"` and its label.
 */
function PanelSkeleton({ narrow }: { narrow: boolean }) {
  return (
    <div
      aria-hidden
      className={cn("flex h-full min-h-0 gap-px bg-border/40", narrow ? "flex-col" : "flex-row")}
      data-testid="sc-loading-skeleton"
    >
      <div
        className={cn(
          "flex shrink-0 flex-col gap-2 bg-background p-3",
          narrow ? "h-2/5" : "w-[32%]"
        )}
      >
        <Skeleton className="h-16 w-full" />
        <Skeleton className="mt-2 h-3 w-24" />
        {[82, 64, 90, 58, 74].map((width) => (
          <Skeleton key={width} className="h-4" style={{ width: `${width}%` }} />
        ))}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 bg-background p-3">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="min-h-0 w-full flex-1" />
      </div>
    </div>
  )
}

function DiffPaneEmpty() {
  const t = useTranslations("sourceControl")
  return (
    <Empty className="h-full border-0" data-testid="diff-pane-empty">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <FileDiffIcon />
        </EmptyMedia>
        <EmptyDescription>{t("diff.selectFile")}</EmptyDescription>
      </EmptyHeader>
    </Empty>
  )
}
