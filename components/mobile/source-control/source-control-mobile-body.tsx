"use client"

/**
 * `/source-control` on a phone.
 *
 * The desktop panel is a `ResizablePanelGroup`: changes on the left, diff on
 * the right. Two resizable panes in 375px is not a layout, it is two unusable
 * columns, which is why this route had no compact branch and rendered the
 * split anyway.
 *
 * Nothing about git is re-modelled. `BranchHeader`, `ChangesView`, `CommitBox`,
 * `DiffPane`, `ConflictResolver`, `TimelineView`, `CommitDetail`, `StashPanel`
 * and the status banners are the same components the desktop renders, reading
 * the same `useGitStore` and driven by the same `useGitActions`, so a file can
 * never be staged here and unstaged there. What changes is only which of them
 * is on screen: the change list IS the page, and a file, a conflict or a
 * commit arrives as a drawer.
 *
 * `density="touch"` on list, diff, conflict resolver and banners: the stage /
 * unstage / discard targets grow, the diff drops to a single-column hunk view,
 * and the conflict diff renders inline.
 *
 * `variant="review"` rather than `"panel"`, because `"panel"` is what makes
 * `ChangesView` render a `CommitBox` of its own at the TOP of the list. This
 * screen pins its own at the bottom, and passing `"panel"` put two live commit
 * boxes on the page: same draft, separate sign-off, identity-dialog and
 * history state, either one able to commit.
 *
 * What the phone has, beyond the list:
 *  - the merge / rebase "in progress" strip with Continue and Abort, because a
 *    rebase stopped on a conflict otherwise has no way out on this screen;
 *  - the conflict resolver for a conflicted file, not a plain diff of it;
 *  - pull (honouring the pull-rebase preference), push, or publish when the
 *    branch has no upstream yet, each carrying its count and its busy state;
 *  - Sync, the Timeline, Stashes, what can be brought back, submodules, large
 *    files and the commit identity behind a "more" menu. The timeline and
 *    stash sheets are `w-full` below 640px, i.e. full-screen here, and the
 *    timeline hides its graph view, which has no width to draw in. A picked
 *    commit closes the timeline and opens in a drawer, never behind it.
 *
 * Deliberately absent: the tools of `SOURCE_CONTROL_TOOLS`
 * (`lib/git/capabilities.ts`), such as remotes, tags, compare and interactive
 * rebase. Each is a multi-field or multi-pane editing surface, and offering a
 * trigger that opens an unusable dialog is worse than not offering it. "What
 * works here" in the "more" menu names them, and asks the desktop window to go
 * on with one, in the repository, branch and file on this screen. Worktrees and stacks
 * are here through the repository navigator, whose inventory degrades to cards
 * below 640px on its own measured width.
 */

import { useCallback, useId, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { LayoutGroup, motion } from "motion/react"
import {
  AlertTriangleIcon,
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowDownToLineIcon,
  ArrowUpFromLineIcon,
  FolderGitIcon,
  FolderOpenIcon,
  GitBranchIcon,
  HistoryIcon,
  ListChecksIcon,
  MonitorIcon,
  MoreHorizontalIcon,
  PackageIcon,
  RefreshCwIcon,
  SparklesIcon,
  UploadCloudIcon,
  UserRoundCheckIcon,
} from "lucide-react"

import { AgentChangesView } from "@/components/source-control/agent-changes/agent-changes-view"
import { BranchHeader } from "@/components/source-control/branch-header"
import { RepositoryNavigator } from "@/components/source-control/repository-navigator"
import { CapabilitiesSheet } from "@/components/source-control/capabilities/capabilities-sheet"
import { ChangesView } from "@/components/source-control/changes-view"
import { CommitBox } from "@/components/source-control/commit-box"
import { CommitDetail } from "@/components/source-control/commit-detail"
import { ConflictResolver } from "@/components/source-control/conflict-resolver"
import { DiffPane } from "@/components/source-control/diff-pane"
import { IdentityPanel } from "@/components/source-control/identity-panel"
import { LfsPanel } from "@/components/source-control/lfs-panel"
import { MultiCommitDialog } from "@/components/source-control/multi-commit-dialog"
import { PluginDiffPane } from "@/components/source-control/plugin-repositories/plugin-diff-pane"
import { hasPluginRepositories } from "@/components/source-control/plugin-repositories/plugin-repositories-view"
import {
  PluginRepositoryList,
  type PluginFileSelection,
} from "@/components/source-control/plugin-repositories/plugin-repository-list"
import { PullRequestView } from "@/components/source-control/pull-request/pull-request-view"
import { RecoveryPanel } from "@/components/source-control/recovery-panel"
import { RepositoryOverviewList } from "@/components/source-control/repository-overview"
import { RootSwitcher } from "@/components/source-control/root-switcher"
import { StashPanel } from "@/components/source-control/stash-panel"
import {
  ExpectedBranchBanner,
  NetworkOperationBanner,
  SequencerBanner,
  StaleStatusBanner,
  WriteUnavailableBanner,
} from "@/components/source-control/status-banners"
import { SubmodulePanel } from "@/components/source-control/submodule-panel"
import { TimelineView } from "@/components/source-control/timeline-view"
import { PullToRefresh } from "@/components/interactions/pull-to-refresh"
import { ResponsiveDetailSheet } from "@/components/shared/responsive-detail-sheet"
import { cn } from "@/lib/utils"
import { commitShell } from "@/lib/git/commit-shell"
import { MOBILE_SPRING, mobileTransition, useReducedMotionTransition } from "@/lib/ui/motion"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { useGitActions } from "@/hooks/git/use-git-actions"
import { useGitRepo } from "@/hooks/git/use-git-repo"
import { useHandoff } from "@/hooks/git/use-handoff"
import { useRepositoryOptions } from "@/hooks/git/use-repository-options"
import { useRepositoryOverview } from "@/hooks/git/use-repository-overview"
import { usePluginRepositories } from "@/hooks/scm/use-plugin-repositories"
import { useSourceControlPrefs } from "@/hooks/git/use-source-control-prefs"
import { useDeferredLoading } from "@/hooks/ui/use-deferred-loading"
import { useGitStore } from "@/stores/git/git-store"
import { useProjectStore } from "@/stores/project/project-store"

const VIEWS = ["changes", "pullRequest", "browse", "agents"] as const

interface SourceControlMobileBodyProps {
  /**
   * Open the diff drawer on mount for the stored selection. Set by the route
   * when it arrived with `?path=`, i.e. someone linked to one file; a plain
   * return to this screen leaves it closed (see `diffOpen` below).
   */
  initialDiffOpen?: boolean
  /** Open on Agent changes with this changeset's detail (a `?changeset=` link). */
  initialChangesetId?: string | null
  /** The branch the link was made on. */
  expectedBranch?: string | null
}

export function SourceControlMobileBody({
  initialDiffOpen = false,
  initialChangesetId = null,
  expectedBranch = null,
}: SourceControlMobileBodyProps) {
  const t = useTranslations("sourceControl")
  const {
    available,
    rootDir,
    refresh,
    openFolder,
    remote,
    remoteWorkspaces,
    selectRemoteWorkspace,
  } = useGitRepo()
  const projectId = useProjectStore((s) => s.activeProjectId)
  const actions = useGitActions(refresh)
  const can = actions.can ?? (() => true)
  const { prefs } = useSourceControlPrefs()

  const repoState = useGitStore((s) => s.repoState)
  const status = useGitStore((s) => s.status)
  const loadError = useGitStore((s) => s.loadError)
  const loadingStatus = useGitStore((s) => s.loadingStatus)
  const branches = useGitStore((s) => s.branches)
  const stashes = useGitStore((s) => s.stashes)
  const conflicts = useGitStore((s) => s.conflicts)
  const selectedPath = useGitStore((s) => s.selectedPath)
  const selectedStaged = useGitStore((s) => s.selectedStaged)
  const selectedCommit = useGitStore((s) => s.selectedCommit)
  const timelineRepo = useGitStore((s) => s.timelineRepo)
  const timelineFile = useGitStore((s) => s.timelineFile)
  const selectFile = useGitStore((s) => s.selectFile)
  const selectCommit = useGitStore((s) => s.selectCommit)
  const ops = useGitStore((s) => s.ops)
  const committing = ops.commit

  /**
   * The diff opens on a tap, not on the store's selection.
   *
   * Selection survives navigation, and the desktop reopens on it, so deriving
   * "open" from it would pop the drawer every time the user returns to this
   * page. Same reasoning as `devices-mobile-body`. The one exception is a link
   * that named the file (`initialDiffOpen`).
   */
  const [diffOpen, setDiffOpen] = useState(initialDiffOpen)
  // Which body: the change list, the repository navigator, or what agents have
  // pinned. Same three views the desktop panel offers, so a phone is not a different product.
  const [view, setView] = useState<(typeof VIEWS)[number]>(
    initialChangesetId ? "agents" : "changes"
  )
  const [timelineOpen, setTimelineOpen] = useState(false)
  // The file whose history the timeline opened on, or null for the repository.
  const [historyPath, setHistoryPath] = useState<string | null>(null)
  const [stashOpen, setStashOpen] = useState(false)
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  const [submodulesOpen, setSubmodulesOpen] = useState(false)
  const [lfsOpen, setLfsOpen] = useState(false)
  const [identityOpen, setIdentityOpen] = useState(false)
  const [commitOpen, setCommitOpen] = useState(false)
  const [capabilitiesOpen, setCapabilitiesOpen] = useState(false)
  const handoff = useHandoff()

  // Hooks before the early returns below.
  const skeletonVisible = useDeferredLoading(!status && !loadError, { key: rootDir })
  const tabGroup = useId()
  const underline = useReducedMotionTransition(MOBILE_SPRING)
  const fade = useReducedMotionTransition(mobileTransition("fast"))

  const onSelectFile = useCallback(
    (path: string, staged: boolean) => {
      selectFile(path, staged)
      setDiffOpen(true)
    },
    [selectFile]
  )
  const openTimeline = useCallback((path: string | null) => {
    setHistoryPath(path)
    setTimelineOpen(true)
  }, [])
  // A failed refresh is already on screen (the stale strip, or the error
  // state); the rejection itself has nowhere further to go.
  const pluginRepositories = usePluginRepositories()
  const withPlugins = hasPluginRepositories(pluginRepositories)
  const [pluginFile, setPluginFile] = useState<PluginFileSelection | null>(null)
  const { refresh: refreshPlugins } = pluginRepositories
  const refreshSafely = useCallback(async () => {
    await Promise.all([refresh().catch(() => undefined), refreshPlugins()])
  }, [refresh, refreshPlugins])

  const repositories = {
    remoteWorkspaces: remote ? remoteWorkspaces : undefined,
    onSelectRemoteWorkspace: selectRemoteWorkspace,
  }
  const overview = useRepositoryOverview(useRepositoryOptions(repositories), {
    enabled: available && view === "changes",
  })
  const [commitSeveralOpen, setCommitSeveralOpen] = useState(false)
  const rootSwitcher = <RootSwitcher density="touch" {...repositories} />

  const pluginRow = pluginRepositories.rows.find((row) => row.key === pluginFile?.key)
  const pluginList = (startOpen = false) => (
    <PluginRepositoryList
      repositories={pluginRepositories}
      selection={pluginFile}
      onSelect={setPluginFile}
      density="touch"
      startOpen={startOpen}
    />
  )
  const pluginDiff = (
    <ResponsiveDetailSheet
      open={pluginRow !== undefined}
      onOpenChange={(open) => {
        if (!open) setPluginFile(null)
      }}
      title={pluginFile?.path ?? t("title")}
    >
      <div className="h-[68dvh] min-h-0">
        {pluginRow && pluginFile ? (
          <PluginDiffPane row={pluginRow} selection={pluginFile} density="touch" />
        ) : null}
      </div>
    </ResponsiveDetailSheet>
  )
  // Without a Git repository those of plugins are all there is to show.
  const beside = (empty: ReactNode) =>
    withPlugins ? (
      <div className="h-full min-h-0 overflow-y-auto" data-testid="sc-mobile-plugins-only">
        {pluginList(true)}
        {empty}
        {pluginDiff}
      </div>
    ) : (
      empty
    )

  if (!available) {
    return beside(
      <Empty className="h-full border-0" data-testid="sc-mobile-unavailable">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <GitBranchIcon />
          </EmptyMedia>
          <EmptyTitle>{t("desktopOnly.title")}</EmptyTitle>
          <EmptyDescription>{t("desktopOnly.description")}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  if (!rootDir) {
    return beside(
      <Empty className="h-full border-0" data-testid="sc-mobile-no-folder">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FolderOpenIcon />
          </EmptyMedia>
          <EmptyTitle>
            {remote ? t("remote.noWorkspace") : t("emptyState.noFolder")}
          </EmptyTitle>
          {remote ? <EmptyDescription>{t("remote.noWorkspaceDescription")}</EmptyDescription> : null}
        </EmptyHeader>
        {/* A phone paired to a host has no folder picker of its own: the
            workspace is chosen on the machine holding the repository. Only the
            local case gets the button, and the remote case gets the sentence
            above instead of a control that would open nothing. */}
        {remote ? null : (
          <EmptyContent className="flex-row flex-wrap justify-center gap-2">
            <Button onClick={() => void openFolder()} data-testid="sc-mobile-open-folder">
              {t("emptyState.openFolder")}
            </Button>
          </EmptyContent>
        )}
      </Empty>
    )
  }

  if (repoState && !repoState.isRepo) {
    return beside(
      <Empty className="h-full border-0" data-testid="sc-mobile-not-a-repo">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <GitBranchIcon />
          </EmptyMedia>
          <EmptyDescription>{t("emptyState.notARepo")}</EmptyDescription>
        </EmptyHeader>
        {/* The folder is bound, so turning it into a repository is one tap
            and needs nothing a phone lacks. Same action as the desktop. */}
        <EmptyContent>
          <Button
            className="min-h-11"
            onClick={() => void actions.init()}
            disabled={ops.init || !can("git_init")}
            data-testid="sc-mobile-init"
          >
            {ops.init ? <Spinner className="size-4" /> : <SparklesIcon className="size-4" />}
            {t("emptyState.initRepo")}
          </Button>
          {rootSwitcher}
        </EmptyContent>
      </Empty>
    )
  }

  const ahead = status?.ahead ?? 0
  const behind = status?.behind ?? 0
  // A checked-out branch with no upstream pushes nowhere; publish it instead.
  // The same rule as the desktop toolbar.
  const needsPublish = status !== null && status.branch !== null && status.upstream === null
  const conflict = selectedPath ? conflicts.find((c) => c.path === selectedPath) : undefined
  const pickedCommit = selectedCommit
    ? commitShell(selectedCommit, [timelineRepo, timelineFile])
    : null

  const changes = (
<>
            {/* `status` is null until the first load resolves, and
                `ChangesView` requires it. An empty list here would read as
                "no changes", which is the one thing it must not say while it
                does not know. */}
            {status ? (
              <PullToRefresh onRefresh={refreshSafely} className="min-h-0 flex-1">
                <ChangesView
                  variant="review"
                  density="touch"
                  rootDir={rootDir}
                  status={status}
                  actions={actions}
                  committing={committing}
                  selectedPath={selectedPath}
                  onSelectFile={onSelectFile}
                  // A row's context menu (a long press on touch) reaches the
                  // file's own history, as on the desktop.
                  onViewHistory={can("git_log") ? (path) => openTimeline(path) : undefined}
                />
              </PullToRefresh>
            ) : (
              <div
                role="status"
                aria-label={t("repository.loading")}
                className="min-h-0 flex-1 px-3 py-6"
                data-testid="sc-mobile-loading"
              >
                {skeletonVisible ? (
                  <div aria-hidden>
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="mt-3 h-4 w-full" />
                    <Skeleton className="mt-2 h-4 w-2/3" />
                  </div>
                ) : null}
              </div>
            )}

            {/* The commit box is pinned rather than scrolled to. It is the one
                action the screen exists for, and a message field that walks
                off the bottom of a list is a field nobody finds. */}
            {status ? (
              <div className="shrink-0 border-t px-2 py-2">
                <CommitBox
                  rootDir={rootDir}
                  status={status}
                  committing={committing}
                  actions={actions}
                  density="touch"
                  compact
                />
              </div>
            ) : null}
          </>
  )

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="source-control-mobile-body">
      <header className="safe-area-pt flex shrink-0 items-center gap-1 border-b px-2 py-2">
        {/* Pull and push carry the counts, because on a phone the reason to
            open this screen is usually "is there anything to pull". The branch
            gives way to them, and does not say them twice. */}
        <BranchHeader
          branch={status?.branch ?? null}
          ahead={0}
          behind={0}
          branches={branches}
          actions={actions}
          className="max-w-none min-w-20 shrink"
        />
        {rootSwitcher}
        <div className="flex-1" />
        <Button
          size="sm"
          variant="ghost"
          className="h-9 gap-1 px-2 text-xs"
          disabled={ops.pull || !can("git_pull")}
          aria-label={t("actions.pull")}
          onClick={() => void actions.pull({ rebase: prefs.pullRebase })}
          data-testid="sc-mobile-pull"
        >
          {ops.pull ? <Spinner className="size-4" /> : <ArrowDownToLineIcon className="size-4" />}
          {behind > 0 ? behind : null}
        </Button>
        {needsPublish ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-9 gap-1 px-2 text-xs"
            disabled={ops.push || !can("git_push")}
            aria-label={t("actions.publish")}
            onClick={() =>
              void actions.push({
                ...(status?.branch ? { branch: status.branch } : {}),
                setUpstream: true,
              })
            }
            data-testid="sc-mobile-publish"
          >
            {ops.push ? <Spinner className="size-4" /> : <UploadCloudIcon className="size-4" />}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="h-9 gap-1 px-2 text-xs"
            disabled={ops.push || !can("git_push")}
            aria-label={t("actions.push")}
            onClick={() => void actions.push(status?.branch ? { branch: status.branch } : {})}
            data-testid="sc-mobile-push"
          >
            {ops.push ? <Spinner className="size-4" /> : <ArrowUpFromLineIcon className="size-4" />}
            {ahead > 0 ? ahead : null}
          </Button>
        )}
        <Button
          size="icon"
          variant="ghost"
          className="size-9"
          aria-label={t("actions.refresh")}
          onClick={() => void refreshSafely()}
          data-testid="sc-mobile-refresh"
        >
          <RefreshCwIcon className={cn("size-4", loadingStatus && "animate-spin")} />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon"
              variant="ghost"
              className="size-9"
              aria-label={t("actions.more")}
              data-testid="sc-mobile-more"
            >
              <MoreHorizontalIcon className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem
              className="min-h-11"
              disabled={ops.sync || !can("git_sync")}
              onSelect={() => void actions.sync()}
              data-testid="sc-mobile-sync"
            >
              <RefreshCwIcon className="size-4" />
              {t("actions.sync")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {/* preventDefault on overlay-opening items: opening a Sheet from a
                closing menu races Radix focus restore (sticky pointer-events),
                exactly as in the desktop toolbar. */}
            <DropdownMenuItem
              className="min-h-11"
              disabled={!can("git_log")}
              onSelect={(e) => {
                e.preventDefault()
                openTimeline(null)
              }}
              data-testid="sc-mobile-timeline"
            >
              <HistoryIcon className="size-4" />
              {t("timeline.title")}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-11"
              disabled={!can("git_stash_list")}
              onSelect={(e) => {
                e.preventDefault()
                setStashOpen(true)
              }}
              data-testid="sc-mobile-stash"
            >
              <ArchiveIcon className="size-4" />
              {t("stash.title")}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-11"
              disabled={!can("git_recovery_list")}
              onSelect={(e) => {
                e.preventDefault()
                setRecoveryOpen(true)
              }}
              data-testid="sc-mobile-recovery"
            >
              <ArchiveRestoreIcon className="size-4" />
              {t("recovery.title")}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-11"
              disabled={!can("git_submodules")}
              onSelect={(e) => {
                e.preventDefault()
                setSubmodulesOpen(true)
              }}
              data-testid="sc-mobile-submodules"
            >
              <FolderGitIcon className="size-4" />
              {t("submodules.title")}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-11"
              disabled={!can("git_lfs_status")}
              onSelect={(e) => {
                e.preventDefault()
                setLfsOpen(true)
              }}
              data-testid="sc-mobile-lfs"
            >
              <PackageIcon className="size-4" />
              {t("lfs.title")}
            </DropdownMenuItem>
            <DropdownMenuItem
              className="min-h-11"
              disabled={!can("git_identity_report")}
              onSelect={(e) => {
                e.preventDefault()
                setIdentityOpen(true)
              }}
              data-testid="sc-mobile-identity"
            >
              <UserRoundCheckIcon className="size-4" />
              {t("identity.panel.title")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {handoff.available ? (
              <DropdownMenuItem
                className="min-h-11"
                disabled={handoff.sending}
                onSelect={() => void handoff.offer()}
                data-testid="sc-mobile-handoff"
              >
                <MonitorIcon className="size-4" />
                {t("handoff.offer")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              className="min-h-11"
              onSelect={(e) => {
                e.preventDefault()
                setCapabilitiesOpen(true)
              }}
              data-testid="sc-mobile-capabilities"
            >
              <ListChecksIcon className="size-4" />
              {t("capabilities.title")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <SequencerBanner
        operation={repoState?.operationInProgress ?? null}
        openConflicts={status?.merge.length ?? 0}
        actions={actions}
        density="touch"
      />
      <NetworkOperationBanner actions={actions} density="touch" />
      <StaleStatusBanner
        message={loadError && status ? loadError : null}
        onRetry={() => void refreshSafely()}
        density="touch"
      />
      <WriteUnavailableBanner density="touch" onDetails={() => setCapabilitiesOpen(true)} />
      <ExpectedBranchBanner
        expected={expectedBranch}
        branch={status?.branch ?? null}
        actions={actions}
        density="touch"
      />

      <LayoutGroup id={tabGroup}>
        <div
          role="tablist"
          aria-label={t("views.label")}
          className="flex shrink-0 border-b"
          data-testid="sc-mobile-views"
        >
          {VIEWS.map((candidate) => (
            <button
              key={candidate}
              type="button"
              role="tab"
              aria-selected={view === candidate}
              onClick={() => setView(candidate)}
              className={cn(
                "relative min-h-11 flex-1 px-2 text-xs text-muted-foreground transition-colors active:bg-accent",
                view === candidate && "font-medium text-foreground"
              )}
              data-testid={`sc-mobile-view-${candidate}`}
            >
              {t(`views.${candidate}`)}
              {/* One underline that slides to the tapped tab. */}
              {view === candidate && (
                <motion.span
                  layoutId="sc-mobile-view-underline"
                  transition={underline}
                  aria-hidden
                  className="absolute inset-x-3 bottom-0 h-0.5 rounded-full bg-primary"
                  data-testid="sc-mobile-view-underline"
                />
              )}
            </button>
          ))}
        </div>
      </LayoutGroup>

      <motion.div
        key={view}
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={fade}
        className="flex min-h-0 flex-1 flex-col"
      >
        {view === "browse" ? (
          <div className="min-h-0 flex-1">
            <RepositoryNavigator
              rootDir={rootDir}
              branches={branches}
              actions={actions}
              canMutate={actions.can}
            />
          </div>
        ) : view === "pullRequest" ? (
          <PullRequestView key={rootDir} rootDir={rootDir} status={status} />
        ) : view === "agents" ? (
          <AgentChangesView
            rootDir={rootDir}
            projectId={projectId}
            initialDetailId={initialChangesetId}
          />
        ) : !status && loadError ? (
          // Nothing loaded and the read failed. The skeleton used to stay up
          // here for good, which says "still loading" about a read that is
          // over.
          <Empty className="min-h-0 flex-1 border-0" data-testid="sc-mobile-load-error">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <AlertTriangleIcon />
              </EmptyMedia>
              <EmptyTitle>{t("repository.errorTitle")}</EmptyTitle>
              <EmptyDescription className="break-words">{loadError}</EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button
                className="min-h-11"
                onClick={() => void refreshSafely()}
                data-testid="sc-mobile-load-retry"
              >
                <RefreshCwIcon className="size-4" />
                {t("repository.retry")}
              </Button>
            </EmptyContent>
          </Empty>
        ) : status && (overview.rows.length > 1 || withPlugins) ? (
          <RepositoryOverviewList
            overview={overview}
            density="touch"
            onCommitSeveral={can("git_commit") ? () => setCommitSeveralOpen(true) : undefined}
            more={withPlugins ? pluginList() : null}
          >
            <div className="flex h-full min-h-0 flex-col">{changes}</div>
          </RepositoryOverviewList>
        ) : (
          changes
        )}
      </motion.div>

      {pluginDiff}
      <MultiCommitDialog
        open={commitSeveralOpen}
        onOpenChange={setCommitSeveralOpen}
        overview={overview}
        onActiveChanged={refresh}
        density="touch"
      />
      <ResponsiveDetailSheet
        open={diffOpen && Boolean(selectedPath)}
        onOpenChange={setDiffOpen}
        title={selectedPath ?? t("title")}
      >
        {/* The drawer caps itself at 85vh and `DiffPane` is `h-full` with its
            own scroller, so a bounded box between the two gives that scroller
            something definite to resolve against. `dvh`, so the box follows
            the browser chrome collapsing instead of running under it. */}
        <div className="h-[68dvh] min-h-0">
          {selectedPath && conflict ? (
            <ConflictResolver
              rootDir={rootDir}
              conflict={conflict}
              density="touch"
              onResolve={
                can("git_resolve_conflict")
                  ? async (resolution) => {
                      const failure = await actions.resolveConflict(conflict.path, resolution)
                      if (!failure) {
                        setDiffOpen(false)
                        selectFile(null, false)
                      }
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
              density="touch"
            />
          ) : null}
        </div>
      </ResponsiveDetailSheet>

      {/* A pick closes the full-screen timeline and opens the commit in a
          drawer, so the detail is never rendered behind a modal overlay. */}
      <TimelineView
        open={timelineOpen}
        onOpenChange={setTimelineOpen}
        rootDir={rootDir}
        filePath={historyPath}
        allowGraph={false}
        onPickCommit={() => {
          setTimelineOpen(false)
          setCommitOpen(true)
        }}
      />
      <ResponsiveDetailSheet
        open={commitOpen && pickedCommit !== null}
        onOpenChange={(open) => {
          setCommitOpen(open)
          if (!open) selectCommit(null)
        }}
        title={pickedCommit?.summary || pickedCommit?.shortHash || t("timeline.title")}
        description={pickedCommit?.shortHash}
      >
        <div className="h-[68dvh] min-h-0" data-testid="sc-mobile-commit">
          {pickedCommit ? (
            <CommitDetail rootDir={rootDir} commit={pickedCommit} actions={actions} />
          ) : null}
        </div>
      </ResponsiveDetailSheet>
      <RecoveryPanel
        open={recoveryOpen}
        onOpenChange={setRecoveryOpen}
        rootDir={rootDir}
        actions={actions}
        density="touch"
        onPickCommit={(sha) => {
          selectCommit(sha)
          setRecoveryOpen(false)
          setCommitOpen(true)
        }}
      />
      <SubmodulePanel
        open={submodulesOpen}
        onOpenChange={setSubmodulesOpen}
        rootDir={rootDir}
        actions={actions}
      />
      <LfsPanel open={lfsOpen} onOpenChange={setLfsOpen} rootDir={rootDir} actions={actions} />
      <CapabilitiesSheet
        open={capabilitiesOpen}
        onOpenChange={setCapabilitiesOpen}
        layout="compact"
      />
      <IdentityPanel open={identityOpen} onOpenChange={setIdentityOpen} rootDir={rootDir} />
      <StashPanel
        open={stashOpen}
        onOpenChange={setStashOpen}
        rootDir={rootDir}
        stashes={stashes}
        actions={actions}
      />
    </div>
  )
}
