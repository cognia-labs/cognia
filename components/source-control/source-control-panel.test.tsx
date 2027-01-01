const repoCfg: {
  available: boolean
  rootDir: string | null
  openFolder: jest.Mock
  refresh: jest.Mock
  remote: boolean
  remoteWorkspaces: unknown[]
  selectRemoteWorkspace: jest.Mock
} = {
  available: true,
  rootDir: "/repo",
  openFolder: jest.fn(),
  refresh: jest.fn().mockResolvedValue(undefined),
  remote: false,
  remoteWorkspaces: [],
  selectRemoteWorkspace: jest.fn(),
}
const actionCfg = {
  init: jest.fn(),
  resolveConflict: jest.fn(),
  sequencerContinue: jest.fn(),
  sequencerAbort: jest.fn(),
  can: jest.fn().mockReturnValue(true),
}

jest.mock("@/hooks/git/use-git-repo", () => ({
  offeredWorkspace: () => null,
  useGitRepo: () => ({
    available: repoCfg.available,
    rootDir: repoCfg.rootDir,
    refresh: repoCfg.refresh,
    openFolder: repoCfg.openFolder,
    remote: repoCfg.remote,
    remoteWorkspaces: repoCfg.remoteWorkspaces,
    selectRemoteWorkspace: repoCfg.selectRemoteWorkspace,
  }),
}))
jest.mock("@/hooks/git/use-git-actions", () => ({
  useGitActions: () => actionCfg,
}))
let mockPluginRows: unknown[] = []
const mockRefreshPlugins = jest.fn(async () => {})
jest.mock("@/hooks/scm/use-plugin-repositories", () => ({
  usePluginRepositories: () => ({
    rows: mockPluginRows,
    failures: [],
    refresh: mockRefreshPlugins,
  }),
}))
jest.mock("./plugin-repositories/plugin-diff-pane", () => ({
  PluginDiffPane: ({ selection }: { selection: { path: string } }) => (
    <div data-testid="plugin-diff-stub">{selection.path}</div>
  ),
}))
// The reading of the other repositories has a test of its own.
let mockRows: RepositoryRow[] = []
const mockSelectRepository = jest.fn()
jest.mock("@/hooks/git/use-repository-overview", () => ({
  useRepositoryOverview: () => ({
    rows: mockRows,
    select: mockSelectRepository,
    refresh: jest.fn(),
  }),
}))
jest.mock("@/lib/git/commands", () => ({
  gitInit: jest.fn().mockResolvedValue(undefined),
  isSourceControlUiAvailable: () => true,
  runGitUserAction: (_command: string, operation: () => Promise<unknown>) => operation(),
}))
const openPathAsWorkspace = jest.fn()
jest.mock("@/lib/workspace/open-folder", () => ({
  openPathAsWorkspace: (path: string) => openPathAsWorkspace(path),
}))
jest.mock("@/hooks/ui/use-resizable-layout", () => ({
  useResizableLayout: () => ({ defaultLayout: undefined, onLayoutChanged: jest.fn() }),
}))
// The panel measures its own pane rather than querying the window, so the
// layout fork is driven by a width in px. `0` is "not measured yet" and must
// read as wide, which the default here also asserts.
const elementWidthMock = jest.fn().mockReturnValue(1400)
jest.mock("@/hooks/use-element-width", () => ({
  useElementWidth: (...args: unknown[]) => elementWidthMock(...args),
}))
// Stub the resizable wrapper — the real Group measures the DOM, which jsdom
// can't satisfy. Expose size props as data attributes for unit assertions.
jest.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({
    children,
    className,
    orientation,
  }: {
    children: React.ReactNode
    className?: string
    orientation?: string
  }) => (
    <div data-testid="resizable-group" className={className} data-orientation={orientation}>
      {children}
    </div>
  ),
  ResizablePanel: ({
    children,
    id,
    defaultSize,
    minSize,
    maxSize,
    groupResizeBehavior,
  }: {
    children: React.ReactNode
    id?: string
    defaultSize?: number | string
    minSize?: number | string
    maxSize?: number | string
    groupResizeBehavior?: string
  }) => (
    <div
      data-testid={id ? `resizable-panel-${id}` : "resizable-panel"}
      data-default-size={defaultSize === undefined ? undefined : String(defaultSize)}
      data-default-size-type={typeof defaultSize}
      data-min-size={minSize === undefined ? undefined : String(minSize)}
      data-max-size={maxSize === undefined ? undefined : String(maxSize)}
      data-resize-behavior={groupResizeBehavior}
    >
      {children}
    </div>
  ),
  ResizableHandle: () => <div data-slot="resizable-handle" />,
}))
jest.mock("./changes-view", () => ({
  ChangesView: ({
    onSelectFile,
    onViewHistory,
    onViewBlame,
    onRestore,
    onOpenHistory,
  }: {
    onSelectFile: (path: string, staged: boolean) => void
    onViewHistory: (path: string) => void
    onViewBlame: (path: string) => void
    onRestore: (path: string) => void
    onOpenHistory?: () => void
  }) => (
    <div data-testid="changes-view-stub">
      <button type="button" data-testid="changes-open-history" onClick={() => onOpenHistory?.()}>
        repository history
      </button>
      <button
        type="button"
        data-testid="changes-select"
        onClick={() => onSelectFile("a.ts", false)}
      >
        select
      </button>
      <button type="button" data-testid="changes-history" onClick={() => onViewHistory("a.ts")}>
        history
      </button>
      <button type="button" data-testid="changes-blame" onClick={() => onViewBlame("a.ts")}>
        blame
      </button>
      <button type="button" data-testid="changes-restore" onClick={() => onRestore("a.ts")}>
        restore
      </button>
    </div>
  ),
}))
jest.mock("./diff-pane", () => ({ DiffPane: () => <div data-testid="diff-pane-stub" /> }))
jest.mock("./agent-changes/agent-changes-view", () => ({
  AgentChangesView: ({ rootDir, projectId }: { rootDir: string; projectId: string | null }) => (
    <div
      data-testid="agent-changes-view-stub"
      data-root={rootDir}
      data-project={projectId ?? "none"}
    />
  ),
}))
jest.mock("./pull-request/pull-request-view", () => ({
  PullRequestView: ({
    rootDir,
    status,
    onReviewChanges,
  }: {
    rootDir: string
    status: { branch: string | null }
    onReviewChanges: () => void
  }) => (
    <button data-testid="pull-request-view-stub" onClick={onReviewChanges}>
      {rootDir} {status.branch}
    </button>
  ),
}))
jest.mock("./conflict-resolver", () => ({
  ConflictResolver: ({ onResolve }: { onResolve?: (resolution: string) => void }) => (
    <button
      type="button"
      data-testid="conflict-stub"
      disabled={!onResolve}
      onClick={() => onResolve?.("ours")}
    >
      resolve
    </button>
  ),
}))
jest.mock("./commit-detail", () => ({
  CommitDetail: ({
    commit,
    onViewBlame,
    onInteractiveRebase,
  }: {
    commit: { hash: string; shortHash: string; summary: string }
    onViewBlame: (path: string, rev: string) => void
    onInteractiveRebase: (base: string) => void
  }) => (
    <div
      data-testid="commit-detail-stub"
      data-summary={commit.summary}
      data-short-hash={commit.shortHash}
    >
      <button
        type="button"
        data-testid="commit-detail-blame"
        onClick={() => onViewBlame("a.ts", "abc123")}
      >
        blame
      </button>
      <button
        type="button"
        data-testid="commit-detail-rebase"
        onClick={() => onInteractiveRebase("main")}
      >
        rebase
      </button>
    </div>
  ),
}))
jest.mock("./stash-panel", () => ({
  StashPanel: ({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) =>
    open ? (
      <button type="button" data-testid="stash-panel-stub" onClick={() => onOpenChange(false)}>
        close stash
      </button>
    ) : null,
}))
jest.mock("./timeline-view", () => ({
  TimelineView: ({
    open,
    onOpenChange,
    onPickCommit,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    onPickCommit?: (sha: string) => void
  }) =>
    open ? (
      <>
        <button type="button" data-testid="timeline-view-stub" onClick={() => onOpenChange(false)}>
          close timeline
        </button>
        <button
          type="button"
          data-testid="timeline-pick-stub"
          onClick={() => {
            // What the real sheet does on a row click: select, then hand over.
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            require("@/stores/git/git-store").useGitStore.getState().selectCommit("abc123")
            onPickCommit?.("abc123")
          }}
        >
          pick commit
        </button>
      </>
    ) : null,
}))
jest.mock("./remote-panel", () => ({
  RemotePanel: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <button type="button" data-testid="remote-panel-stub" onClick={() => onOpenChange(false)}>
        close remotes
      </button>
    ) : null,
}))
jest.mock("./tag-panel", () => ({
  TagPanel: ({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) =>
    open ? (
      <button type="button" data-testid="tag-panel-stub" onClick={() => onOpenChange(false)}>
        close tags
      </button>
    ) : null,
}))
jest.mock("./compare-refs-sheet", () => ({
  CompareRefsSheet: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <button type="button" data-testid="compare-panel-stub" onClick={() => onOpenChange(false)}>
        close compare
      </button>
    ) : null,
}))
jest.mock("./restore-dialog", () => ({
  RestoreDialog: ({
    target,
    onOpenChange,
  }: {
    target: { path: string; staged: boolean } | null
    onOpenChange: (open: boolean) => void
  }) =>
    target ? (
      <button
        type="button"
        data-testid="restore-dialog-stub"
        data-staged={String(target.staged)}
        onClick={() => onOpenChange(false)}
      >
        close restore
      </button>
    ) : null,
}))
jest.mock("./interactive-rebase-dialog", () => ({
  InteractiveRebaseDialog: ({
    base,
    onOpenChange,
  }: {
    base: string | null
    onOpenChange: (open: boolean) => void
  }) =>
    base ? (
      <button type="button" data-testid="rebase-dialog-stub" onClick={() => onOpenChange(false)}>
        close rebase
      </button>
    ) : null,
}))
jest.mock("./blame-view", () => ({ BlameView: () => <div data-testid="blame-view-stub" /> }))
jest.mock("./branch-header", () => ({
  BranchHeader: () => <div data-testid="branch-header-stub" />,
}))
jest.mock("./sync-toolbar", () => ({
  SyncToolbar: ({
    onOpenStash,
    onOpenTimeline,
    onOpenRemotes,
    onOpenTags,
    onOpenCompare,
    onOpenWorktrees,
    onOpenSubmodules,
    onOpenLfs,
    onOpenIdentity,
    onOpenCapabilities,
    onRefresh,
    lead,
  }: Record<string, () => void> & { lead?: React.ReactNode }) => (
    <div data-testid="sync-toolbar-stub">
      {lead}
      <button type="button" onClick={onOpenStash} data-testid="open-stash-stub">
        stash
      </button>
      <button type="button" onClick={onOpenTimeline} data-testid="open-timeline-stub">
        timeline
      </button>
      <button type="button" onClick={onOpenRemotes} data-testid="open-remotes-stub">
        remotes
      </button>
      <button type="button" onClick={onOpenTags} data-testid="open-tags-stub">
        tags
      </button>
      <button type="button" onClick={onOpenCompare} data-testid="open-compare-stub">
        compare
      </button>
      <button type="button" onClick={onOpenWorktrees} data-testid="open-worktrees-stub">
        worktrees
      </button>
      <button type="button" onClick={onOpenSubmodules} data-testid="open-submodules-stub" />
      <button type="button" onClick={onOpenLfs} data-testid="open-lfs-stub" />
      <button type="button" onClick={onOpenIdentity} data-testid="open-identity-stub" />
      {onOpenCapabilities ? (
        <button type="button" onClick={onOpenCapabilities} data-testid="open-capabilities-stub" />
      ) : null}
      <button type="button" onClick={onRefresh} data-testid="refresh-stub">
        refresh
      </button>
    </div>
  ),
}))
jest.mock("./submodule-panel", () => ({
  SubmodulePanel: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <button type="button" data-testid="submodule-panel-stub" onClick={() => onOpenChange(false)}>
        close
      </button>
    ) : null,
}))
jest.mock("./lfs-panel", () => ({
  LfsPanel: ({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) =>
    open ? (
      <button type="button" data-testid="lfs-panel-stub" onClick={() => onOpenChange(false)}>
        close
      </button>
    ) : null,
}))
jest.mock("./identity-panel", () => ({
  IdentityPanel: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <button type="button" data-testid="identity-panel-stub" onClick={() => onOpenChange(false)}>
        close
      </button>
    ) : null,
}))
jest.mock("./capabilities/capabilities-sheet", () => ({
  CapabilitiesSheet: ({ open, layout }: { open: boolean; layout: string }) =>
    open ? <div data-testid="capabilities-stub">{layout}</div> : null,
}))
// The reading of a folder on an SSH host has tests of its own.
let mockSsh: { binding: { remoteRoot: string } } | null = null
jest.mock("./ssh-repository/use-ssh-repository", () => ({ useSshRepository: () => mockSsh }))
jest.mock("./ssh-repository/ssh-repository-view", () => ({
  SshRepositoryView: ({ repository }: { repository: { binding: { remoteRoot: string } } }) => (
    <div data-testid="ssh-view-stub">{repository.binding.remoteRoot}</div>
  ),
}))
jest.mock("./worktree-panel", () => ({
  WorktreePanel: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
  }) =>
    open ? (
      <button type="button" data-testid="worktree-panel-stub" onClick={() => onOpenChange(false)}>
        close worktrees
      </button>
    ) : null,
}))
jest.mock("./clone-repository-dialog", () => ({
  CloneRepositoryDialog: ({
    open,
    onCloned,
  }: {
    open: boolean
    onCloned: (path: string) => void
  }) =>
    open ? (
      <button
        type="button"
        data-testid="clone-dialog-stub"
        onClick={() => onCloned("/work/cloned")}
      >
        clone
      </button>
    ) : null,
}))

import { act, fireEvent, render as rtlRender, screen, within } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import userEvent from "@testing-library/user-event"
import {
  SOURCE_CONTROL_DENSE_WIDTH,
  SOURCE_CONTROL_LIST_WIDTH,
  SourceControlPanel,
} from "./source-control-panel"
import { useGitStore } from "@/stores/git/git-store"
import { useProjectStore } from "@/stores/project/project-store"
import type { RepositoryRow } from "@/hooks/git/use-repository-overview"
import type { GitStatus } from "@cognia/plugin-contract/types/git/index"

/** Tooltips need their provider, which the app mounts in its root layout. */
const render = (ui: React.ReactElement) => rtlRender(ui, { wrapper: TooltipProvider })

const status: GitStatus = {
  branch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  changes: [{ path: "a.ts", origPath: null, status: "modified", staged: false, group: "changes" }],
  merge: [{ path: "conf.ts", origPath: null, status: "conflicted", staged: false, group: "merge" }],
  isRebasing: false,
  isMerging: true,
}

const pluginRow = {
  key: "k",
  provider: {
    id: "acme:depot",
    pluginId: "acme",
    label: "Acme VCS",
    actions: [],
    readDiff: jest.fn(),
  },
  repository: { id: "r1", label: "Engine" },
  snapshot: {
    groups: [{ id: "open", label: "Opened", changes: [{ path: "x.c", status: "modified" }] }],
  },
  error: null,
}

beforeEach(() => {
  mockRows = []
  mockSsh = null
  mockPluginRows = []
  mockRefreshPlugins.mockClear()
  mockSelectRepository.mockReset()
  repoCfg.available = true
  repoCfg.rootDir = "/repo"
  repoCfg.remote = false
  repoCfg.remoteWorkspaces = []
  repoCfg.openFolder.mockReset()
  repoCfg.refresh.mockClear()
  elementWidthMock.mockReset().mockReturnValue(1400)
  openPathAsWorkspace.mockReset()
  actionCfg.resolveConflict.mockReset().mockResolvedValue(null)
  actionCfg.sequencerContinue.mockReset().mockResolvedValue(null)
  actionCfg.sequencerAbort.mockReset().mockResolvedValue(null)
  actionCfg.can.mockReset().mockReturnValue(true)
  act(() => {
    useProjectStore.setState({ activeProjectId: null, projects: [] })
    useGitStore.getState().reset()
    useGitStore.setState({ rootDir: "/repo" })
    useGitStore.getState().setRepoState({
      isRepo: true,
      rootDir: "/repo",
      detachedHead: false,
      operationInProgress: null,
    })
    useGitStore.getState().setStatus(status)
    useGitStore.getState().setConflicts([{ path: "conf.ts", ours: "a", theirs: "b", base: null }])
  })
})

describe("SourceControlPanel", () => {
  it("opens the agent view for the panel repository and active project", () => {
    useProjectStore.setState({
      activeProjectId: "project-1",
      projects: [{ id: "project-1", roots: [] } as never],
    })
    render(<SourceControlPanel />)
    fireEvent.mouseDown(screen.getByTestId("sc-view-agents"))
    expect(screen.getByTestId("sc-view-agents")).toHaveAttribute("aria-selected", "true")
    expect(screen.getByTestId("agent-changes-view-stub")).toHaveAttribute("data-root", "/repo")
    expect(screen.getByTestId("agent-changes-view-stub")).toHaveAttribute(
      "data-project",
      "project-1"
    )
    expect(screen.getByTestId("sc-view-body-agents")).toContainElement(
      screen.getByTestId("agent-changes-view-stub")
    )
  })

  it("passes no project when none is active and hides agents without a Git bridge", () => {
    const { rerender } = render(<SourceControlPanel />)
    fireEvent.mouseDown(screen.getByTestId("sc-view-agents"))
    expect(screen.getByTestId("agent-changes-view-stub")).toHaveAttribute("data-project", "none")
    repoCfg.available = false
    rerender(<SourceControlPanel />)
    expect(screen.queryByTestId("sc-view-agents")).not.toBeInTheDocument()
    expect(screen.queryByTestId("agent-changes-view-stub")).not.toBeInTheDocument()
  })

  it("shows the desktop-only state on web", () => {
    repoCfg.available = false
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sc-desktop-only")).toBeInTheDocument()
  })

  it("shows the open-folder state with no repo bound", () => {
    repoCfg.rootDir = null
    render(<SourceControlPanel />)
    fireEvent.click(screen.getByTestId("open-folder-button"))
    expect(repoCfg.openFolder).toHaveBeenCalled()
  })

  it("shows no folder picker when a paired client has no authorized workspace", () => {
    repoCfg.rootDir = null
    repoCfg.remote = true
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sc-no-remote-workspace")).toBeInTheDocument()
    expect(screen.queryByTestId("open-folder-button")).not.toBeInTheDocument()
  })

  it("opens clone from the no-folder state and activates the cloned workspace", () => {
    repoCfg.rootDir = null
    render(<SourceControlPanel />)
    fireEvent.click(screen.getByTestId("clone-repo-button"))
    fireEvent.click(screen.getByTestId("clone-dialog-stub"))
    expect(openPathAsWorkspace).toHaveBeenCalledWith("/work/cloned")
  })

  it("shows the not-a-repo state", () => {
    act(() =>
      useGitStore.getState().setRepoState({
        isRepo: false,
        rootDir: "/repo",
        detachedHead: false,
        operationInProgress: null,
      })
    )
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sc-not-a-repo")).toBeInTheDocument()
  })

  it("initializes a repository through the action runner (which toasts a failure)", async () => {
    actionCfg.init.mockClear().mockResolvedValue(null)
    act(() =>
      useGitStore.getState().setRepoState({
        isRepo: false,
        rootDir: "/repo",
        detachedHead: false,
        operationInProgress: null,
      })
    )
    render(<SourceControlPanel />)
    await act(async () => {
      fireEvent.click(screen.getByTestId("init-repo-button"))
    })
    expect(actionCfg.init).toHaveBeenCalledTimes(1)
  })

  it("offers clone alongside init when the bound folder is not a repository", () => {
    act(() =>
      useGitStore.getState().setRepoState({
        isRepo: false,
        rootDir: "/repo",
        detachedHead: false,
        operationInProgress: null,
      })
    )
    render(<SourceControlPanel />)
    fireEvent.click(screen.getByTestId("clone-repo-button"))
    expect(screen.getByTestId("clone-dialog-stub")).toBeInTheDocument()
  })

  // The wallpaper/surface system in globals.css only frosts a subtree that
  // opts in via [data-bg-target]; without it the panel stays opaque over a
  // background image (matches PerformanceDashboard's root).
  it("opts the panel into the chat wallpaper surface scope", () => {
    render(<SourceControlPanel />)
    expect(screen.getByTestId("source-control-panel")).toHaveAttribute("data-bg-target", "chat")
  })

  it("renders the changes view + empty diff pane by default", () => {
    render(<SourceControlPanel />)
    expect(screen.getByTestId("changes-view-stub")).toBeInTheDocument()
    expect(screen.getByTestId("diff-pane-empty")).toBeInTheDocument()
  })

  it("shows a repository loading state before the first status arrives", () => {
    act(() => {
      useGitStore.getState().setStatus(null)
      useGitStore.getState().setLoadingStatus(true)
    })
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sc-loading")).toBeInTheDocument()
  })

  it("surfaces repository load errors and retries in place", () => {
    act(() => {
      useGitStore.getState().setStatus(null)
      useGitStore.getState().setLoadError("credential helper unavailable")
    })
    render(<SourceControlPanel />)
    expect(screen.getByText("credential helper unavailable")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("sc-load-retry"))
    expect(repoCfg.refresh).toHaveBeenCalledTimes(1)
  })

  it("keeps stale repository data visible with a non-blocking refresh error", () => {
    act(() => useGitStore.getState().setLoadError("network changed"))
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sc-load-error-banner")).toBeInTheDocument()
    expect(screen.getByTestId("changes-view-stub")).toBeInTheDocument()
  })

  // react-resizable-panels v4 interprets bare numbers as PIXELS, and side by
  // side that is the point: the change list is a fixed-width column held at
  // its width as the window resizes, and the diff takes the rest. A
  // percentage gave the list 640px of empty row on a 2000px window.
  it("gives the side-by-side change list a pixel width that survives window resizes", () => {
    render(<SourceControlPanel />)
    const changes = screen.getByTestId("resizable-panel-sc-changes")
    expect(changes.dataset.defaultSize).toBe(String(SOURCE_CONTROL_LIST_WIDTH.default))
    expect(changes.dataset.defaultSizeType).toBe("number")
    expect(changes.dataset.minSize).toBe(String(SOURCE_CONTROL_LIST_WIDTH.min))
    expect(changes.dataset.maxSize).toBe(SOURCE_CONTROL_LIST_WIDTH.max)
    expect(changes.dataset.resizeBehavior).toBe("preserve-pixel-size")
    const diff = screen.getByTestId("resizable-panel-sc-diff")
    expect(diff.dataset.defaultSize).toBeUndefined()
    expect(diff.dataset.minSize).toMatch(/^\d+(\.\d+)?%$/)
  })

  it("stacks the changes and diff panes when the PANE is narrow", () => {
    elementWidthMock.mockReturnValue(SOURCE_CONTROL_DENSE_WIDTH - 1)
    render(<SourceControlPanel />)
    expect(screen.getByTestId("resizable-group")).toHaveAttribute("data-orientation", "vertical")
    expect(screen.getByTestId("resizable-panel-sc-changes")).toHaveAttribute(
      "data-default-size",
      "42%"
    )
    expect(screen.getByTestId("resizable-panel-sc-diff")).toHaveAttribute(
      "data-default-size",
      "58%"
    )
    // Stacked, the split is a share of the height: relative, not pinned.
    expect(screen.getByTestId("resizable-panel-sc-changes")).not.toHaveAttribute(
      "data-resize-behavior"
    )
  })

  /**
   * `useElementWidth` returns 0 until the ref is attached. Treating that as
   * narrow would stack the panes for one frame on every mount, then snap them
   * side by side, which is a visible flash on the widest screens.
   */
  it("stays side by side while the pane has not been measured", () => {
    elementWidthMock.mockReturnValue(0)
    render(<SourceControlPanel />)
    expect(screen.getByTestId("resizable-group")).toHaveAttribute("data-orientation", "horizontal")
    expect(screen.getByTestId("source-control-panel")).not.toHaveAttribute("data-dense")
  })

  /**
   * The tier is a PANE width. `useMediaQuery("(max-width: 959.98px)")` asked
   * about the window and answered for the pane, so a 1000px window with the
   * panel nested in a workspace tab got a side-by-side split it had no room
   * for.
   */
  it("marks itself dense from its own width, not the window's", () => {
    elementWidthMock.mockReturnValue(SOURCE_CONTROL_DENSE_WIDTH - 1)
    render(<SourceControlPanel />)
    expect(screen.getByTestId("source-control-panel")).toHaveAttribute("data-dense", "true")
  })

  /**
   * Worktrees and stacks used to be two clicks deep in an overflow menu, each
   * opening a Sheet over the diff, while fetch and pull had top-level buttons.
   * The navigator is the correction, and it has to be reachable from the
   * header rather than being another thing behind a menu.
   */
  it("switches between the changes body and the repository navigator", () => {
    render(<SourceControlPanel />)
    expect(screen.getByTestId("resizable-group")).toBeInTheDocument()
    expect(screen.queryByTestId("repository-navigator")).not.toBeInTheDocument()

    fireEvent.mouseDown(screen.getByTestId("sc-view-browse"))

    expect(screen.getByTestId("repository-navigator")).toBeInTheDocument()
    expect(screen.queryByTestId("resizable-group")).not.toBeInTheDocument()

    fireEvent.mouseDown(screen.getByTestId("sc-view-changes"))
    expect(screen.getByTestId("resizable-group")).toBeInTheDocument()
  })

  it("marks the open view on the switcher", () => {
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sc-view-changes")).toHaveAttribute("aria-selected", "true")
    expect(screen.getByTestId("sc-view-browse")).toHaveAttribute("aria-selected", "false")
  })

  it("shows the sequencer banner when an operation is in progress", () => {
    act(() =>
      useGitStore.getState().setRepoState({
        isRepo: true,
        rootDir: "/repo",
        detachedHead: false,
        operationInProgress: "rebase",
      })
    )
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sequencer-banner")).toBeInTheDocument()
    expect(screen.getByTestId("sequencer-continue")).toBeInTheDocument()
    expect(screen.getByTestId("sequencer-abort")).toBeInTheDocument()
  })

  it("heads the change list with what stopped, and the page where there is no list", () => {
    act(() =>
      useGitStore.getState().setRepoState({
        isRepo: true,
        rootDir: "/repo",
        detachedHead: false,
        operationInProgress: "merge",
      })
    )
    render(<SourceControlPanel />)
    const list = screen.getByTestId("resizable-panel-sc-changes")
    expect(within(list).getByTestId("sequencer-banner")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("sc-view-browse"))
    expect(screen.getAllByTestId("sequencer-banner")).toHaveLength(1)
  })

  it("counts the changed files on the tab and keeps the branch with its sync", () => {
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sc-view-changes")).toHaveTextContent("2")
    expect(
      within(screen.getByTestId("sync-toolbar-stub")).getByTestId("branch-header-stub")
    ).toBeInTheDocument()
  })

  describe("with several repositories", () => {
    beforeEach(() => {
      const row = (root: string, active: boolean): RepositoryRow => ({
        root,
        label: root.slice(1),
        kind: "originals",
        status,
        error: null,
        active,
      })
      mockRows = [row("/repo", true), row("/other", false)]
    })

    it("lists them with the open one's changes in place, and counts all changes", () => {
      render(<SourceControlPanel />)
      const open = screen.getByTestId("repository-overview-open")
      expect(within(open).getByTestId("changes-view-stub")).toBeInTheDocument()
      expect(screen.getByTestId("sc-view-changes")).toHaveTextContent("4")
      fireEvent.click(screen.getByTestId("repository-row-/other"))
      expect(mockSelectRepository).toHaveBeenCalledWith("/other")
    })

    it("opens the dialog that commits several, unless this device may not commit", () => {
      const view = render(<SourceControlPanel />)
      fireEvent.click(screen.getByTestId("commit-several"))
      expect(screen.getByTestId("multi-commit-dialog")).toBeInTheDocument()
      view.unmount()
      actionCfg.can.mockImplementation((command: string) => command !== "git_commit")
      render(<SourceControlPanel />)
      expect(screen.queryByTestId("commit-several")).not.toBeInTheDocument()
    })
  })

  describe("with a plugin's repository", () => {
    beforeEach(() => {
      mockPluginRows = [pluginRow]
      mockRows = [
        {
          root: "/repo",
          label: "repo",
          kind: "originals",
          status,
          error: null,
          active: true,
        },
      ]
    })

    it("lists it after the Git one, counts its changes, and shows its files read only", () => {
      render(<SourceControlPanel />)
      expect(screen.getByTestId("changes-view-stub")).toBeInTheDocument()
      expect(screen.getByTestId("sc-view-changes")).toHaveTextContent("3")
      fireEvent.click(screen.getByTestId("repository-row-k"))
      fireEvent.click(screen.getByTestId("change-item-x.c"))
      expect(screen.getByTestId("plugin-diff-stub")).toHaveTextContent("x.c")
      // Picking a file of the Git repository leads back to it.
      fireEvent.click(screen.getByTestId("changes-select"))
      expect(screen.getByTestId("diff-pane-stub")).toBeInTheDocument()
      expect(screen.queryByTestId("plugin-diff-stub")).not.toBeInTheDocument()
    })

    it("looks at it again with the rest of the page", () => {
      render(<SourceControlPanel />)
      fireEvent.click(screen.getByTestId("refresh-stub"))
      expect(mockRefreshPlugins).toHaveBeenCalled()
    })

    it.each([
      ["no Git at all", "sc-desktop-only", () => void (repoCfg.available = false)],
      ["no folder", "sc-open-folder", () => void (repoCfg.rootDir = null as never)],
      [
        "a folder that is no Git repository",
        "sc-not-a-repo",
        () =>
          useGitStore.getState().setRepoState({
            isRepo: false,
            rootDir: "/repo",
            detachedHead: false,
            operationInProgress: null,
          }),
      ],
    ])("is there with %s", (_name, empty, set) => {
      act(() => set())
      render(<SourceControlPanel />)
      expect(screen.getByTestId(empty)).toBeInTheDocument()
      fireEvent.click(screen.getByTestId("change-item-x.c"))
      expect(screen.getByTestId("plugin-diff-stub")).toHaveTextContent("x.c")
    })
  })

  it("hides the sequencer banner when idle", () => {
    render(<SourceControlPanel />)
    expect(screen.queryByTestId("sequencer-banner")).not.toBeInTheDocument()
  })

  it("routes a selected file to the diff pane", () => {
    act(() => useGitStore.getState().selectFile("a.ts", false))
    render(<SourceControlPanel />)
    expect(screen.getByTestId("diff-pane-stub")).toBeInTheDocument()
  })

  it("routes a selected conflicted file to the conflict resolver", () => {
    act(() => useGitStore.getState().selectFile("conf.ts", false))
    render(<SourceControlPanel />)
    expect(screen.getByTestId("conflict-stub")).toBeInTheDocument()
  })

  it("routes a selected commit to the commit detail", () => {
    act(() => useGitStore.getState().selectCommit("abc123"))
    render(<SourceControlPanel />)
    expect(screen.getByTestId("commit-detail-stub")).toBeInTheDocument()
  })

  it("opens the view-settings gear popover from the header", async () => {
    const user = userEvent.setup()
    render(<SourceControlPanel />)
    const trigger = screen.getByTestId("sc-view-settings-trigger")
    expect(trigger).toBeInTheDocument()
    await user.click(trigger)
    expect(await screen.findByTestId("sc-view-settings")).toBeInTheDocument()
  })

  it("wires the toolbar worktree action to the worktree panel", () => {
    render(<SourceControlPanel />)
    fireEvent.click(screen.getByTestId("open-worktrees-stub"))
    expect(screen.getByTestId("worktree-panel-stub")).toBeInTheDocument()
  })

  it("wires toolbar actions and closes every auxiliary panel", () => {
    render(<SourceControlPanel />)
    for (const trigger of [
      "open-stash-stub",
      "open-timeline-stub",
      "open-remotes-stub",
      "open-tags-stub",
      "open-compare-stub",
      "open-worktrees-stub",
      "open-submodules-stub",
      "open-lfs-stub",
      "open-identity-stub",
    ]) {
      fireEvent.click(screen.getByTestId(trigger))
    }
    fireEvent.click(screen.getByTestId("refresh-stub"))
    expect(repoCfg.refresh).toHaveBeenCalled()

    for (const panel of [
      "stash-panel-stub",
      "timeline-view-stub",
      "remote-panel-stub",
      "tag-panel-stub",
      "compare-panel-stub",
      "worktree-panel-stub",
      "submodule-panel-stub",
      "lfs-panel-stub",
      "identity-panel-stub",
    ]) {
      fireEvent.click(screen.getByTestId(panel))
      expect(screen.queryByTestId(panel)).not.toBeInTheDocument()
    }
  })

  it("wires changes, history, blame, restore, and conflict resolution callbacks", async () => {
    render(<SourceControlPanel />)
    fireEvent.click(screen.getByTestId("changes-select"))
    expect(screen.getByTestId("diff-pane-stub")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("changes-history"))
    expect(screen.getByTestId("timeline-view-stub")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("timeline-view-stub"))

    fireEvent.click(screen.getByTestId("changes-blame"))
    expect(screen.getByTestId("blame-view-stub")).toBeInTheDocument()
    fireEvent.keyDown(document, { key: "Escape" })

    fireEvent.click(screen.getByTestId("changes-restore"))
    expect(screen.getByTestId("restore-dialog-stub")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("restore-dialog-stub"))

    act(() => useGitStore.getState().selectFile("conf.ts", false))
    await act(async () => {
      fireEvent.click(screen.getByTestId("conflict-stub"))
    })
    expect(actionCfg.resolveConflict).toHaveBeenCalledWith("conf.ts", "ours")
  })

  it("keeps a conflict selected when resolution fails", async () => {
    actionCfg.resolveConflict.mockResolvedValue({
      kind: "commandFailed",
      detail: "file changed while resolving",
    })
    act(() => useGitStore.getState().selectFile("conf.ts", false))
    render(<SourceControlPanel />)

    await act(async () => {
      fireEvent.click(screen.getByTestId("conflict-stub"))
    })

    expect(useGitStore.getState().selectedPath).toBe("conf.ts")
  })

  it("wires commit detail blame and interactive rebase callbacks", () => {
    act(() => useGitStore.getState().selectCommit("abc123"))
    render(<SourceControlPanel />)

    fireEvent.click(screen.getByTestId("commit-detail-blame"))
    expect(screen.getByTestId("blame-view-stub")).toBeInTheDocument()
    fireEvent.keyDown(document, { key: "Escape" })

    fireEvent.click(screen.getByTestId("commit-detail-rebase"))
    expect(screen.getByTestId("rebase-dialog-stub")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("rebase-dialog-stub"))
  })

  describe("timeline to commit detail", () => {
    it("closes the sheet on a pick and shows the commit in the right pane", () => {
      render(<SourceControlPanel />)
      fireEvent.click(screen.getByTestId("open-timeline-stub"))
      fireEvent.click(screen.getByTestId("timeline-pick-stub"))
      // The modal sheet is gone, so the detail behind it is reachable.
      expect(screen.queryByTestId("timeline-view-stub")).not.toBeInTheDocument()
      expect(screen.getByTestId("commit-detail-stub")).toBeInTheDocument()
      expect(useGitStore.getState().selectedCommit).toBe("abc123")
    })

    it("leaves the right pane alone when the sheet closes without a pick", () => {
      act(() => useGitStore.getState().selectCommit("abc123"))
      render(<SourceControlPanel />)
      fireEvent.click(screen.getByTestId("open-timeline-stub"))
      fireEvent.click(screen.getByTestId("timeline-view-stub"))
      expect(useGitStore.getState().selectedCommit).toBe("abc123")
      expect(screen.getByTestId("commit-detail-stub")).toBeInTheDocument()
    })

    it("offers a way back from a commit to the change list", () => {
      act(() => useGitStore.getState().selectCommit("abc123"))
      render(<SourceControlPanel />)
      fireEvent.click(screen.getByTestId("sc-commit-back"))
      expect(useGitStore.getState().selectedCommit).toBeNull()
      expect(screen.getByTestId("diff-pane-empty")).toBeInTheDocument()
    })
  })

  it("fades the right pane per kind of content, not per file", () => {
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sc-right-pane-empty")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("changes-select"))
    expect(screen.getByTestId("sc-right-pane-diff")).toBeInTheDocument()
  })

  it("gives the browse view a bounded body", () => {
    render(<SourceControlPanel />)
    fireEvent.mouseDown(screen.getByTestId("sc-view-browse"))
    const body = screen.getByTestId("sc-view-body-browse")
    expect(body.className).toMatch(/\bmin-h-0\b/)
    expect(body.className).toMatch(/\bflex-1\b/)
  })

  it("shows the branch's pull request, whose change opens in the review sheet", () => {
    render(<SourceControlPanel />)
    fireEvent.mouseDown(screen.getByTestId("sc-view-pullRequest"))
    const view = screen.getByTestId("pull-request-view-stub")
    expect(view).toHaveTextContent("/repo main")
    fireEvent.click(view)
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("draws the views as the header's tab set in its view bar", () => {
    render(<SourceControlPanel />)
    const header = document.querySelector('[data-slot="feature-page-header"]')
    expect(header).toHaveAttribute("data-variant", "management")
    const tablist = screen.getByRole("tablist")
    expect(tablist.closest('[data-slot="feature-header-view-bar"]')).not.toBeNull()
    expect(screen.getAllByRole("tab").map((tab) => tab.dataset.tab)).toEqual([
      "changes",
      "pullRequest",
      "browse",
      "agents",
    ])
    expect(screen.getByRole("tab", { selected: true })).toBe(screen.getByTestId("sc-view-changes"))
    // The old sliding pill is gone with the bespoke switcher.
    expect(screen.queryByTestId("sc-view-pill")).not.toBeInTheDocument()
  })

  it("names the repository after the title, not before it", () => {
    render(<SourceControlPanel />)
    const context = screen.getByTestId("sc-repo-context")
    const heading = screen.getByRole("heading", { level: 1 })
    expect(heading.compareDocumentPosition(context) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("opens the repository history from the clean-tree state", () => {
    render(<SourceControlPanel />)
    fireEvent.click(screen.getByTestId("changes-open-history"))
    expect(screen.getByTestId("timeline-view-stub")).toBeInTheDocument()
  })

  it("opens the unified review sheet from its header control", async () => {
    const user = userEvent.setup()
    render(<SourceControlPanel />)
    const trigger = screen.getByTestId("sc-open-review")
    expect(trigger).toHaveAccessibleName(/\S/)
    await user.click(trigger)
    expect(await screen.findByRole("dialog")).toBeInTheDocument()
  })

  it("heads a picked commit with its loaded timeline entry, else a short-hash stub", () => {
    act(() => {
      useGitStore.getState().setTimeline("repo", [
        {
          hash: "abc123",
          shortHash: "abc123",
          summary: "feat: from the timeline",
          body: "",
          authorName: "A",
          authorEmail: "a@x",
          authoredAtMs: 1,
          parents: [],
        },
      ])
      useGitStore.getState().selectCommit("abc123")
    })
    const { unmount } = render(<SourceControlPanel />)
    expect(screen.getByTestId("commit-detail-stub")).toHaveAttribute(
      "data-summary",
      "feat: from the timeline"
    )
    unmount()

    act(() => useGitStore.getState().selectCommit("ffffffffff"))
    render(<SourceControlPanel />)
    expect(screen.getByTestId("commit-detail-stub")).toHaveAttribute("data-short-hash", "fffffff")
  })

  it("disables the init button while an init is running", () => {
    act(() => {
      useGitStore.getState().setRepoState({
        isRepo: false,
        rootDir: "/repo",
        detachedHead: false,
        operationInProgress: null,
      })
      useGitStore.getState().beginOp("init", "/repo")
    })
    render(<SourceControlPanel />)
    expect(screen.getByTestId("init-repo-button")).toBeDisabled()
  })

  it("draws the two-pane skeleton once a first load outlasts the delay", () => {
    jest.useFakeTimers()
    try {
      act(() => {
        useGitStore.getState().setStatus(null)
        useGitStore.getState().setLoadingStatus(true)
      })
      render(<SourceControlPanel />)
      // A warm read settles long before this; nothing flashes for it.
      expect(screen.queryByTestId("sc-loading-skeleton")).not.toBeInTheDocument()
      act(() => {
        jest.advanceTimersByTime(250)
      })
      expect(screen.getByTestId("sc-loading-skeleton")).toBeInTheDocument()
    } finally {
      jest.useRealTimers()
    }
  })

  it("wires sequencer controls to their actions", () => {
    act(() =>
      useGitStore.getState().setRepoState({
        isRepo: true,
        rootDir: "/repo",
        detachedHead: false,
        operationInProgress: "rebase",
      })
    )
    render(<SourceControlPanel />)
    // A file is still conflicted: Git would refuse, so Continue waits for it.
    expect(screen.getByTestId("sequencer-continue")).toBeDisabled()
    act(() => {
      const { status, setStatus } = useGitStore.getState()
      setStatus({ ...status!, merge: [] })
    })
    fireEvent.click(screen.getByTestId("sequencer-continue"))
    fireEvent.click(screen.getByTestId("sequencer-abort"))
    expect(actionCfg.sequencerContinue).toHaveBeenCalled()
    expect(actionCfg.sequencerAbort).toHaveBeenCalled()
  })

  it("disables sequencer and conflict mutations when their commands are unavailable", () => {
    actionCfg.can.mockReturnValue(false)
    act(() => {
      useGitStore.getState().setRepoState({
        isRepo: true,
        rootDir: "/repo",
        detachedHead: false,
        operationInProgress: "rebase",
      })
      useGitStore.getState().selectFile("conf.ts", false)
    })
    render(<SourceControlPanel />)
    expect(screen.getByTestId("sequencer-continue")).toBeDisabled()
    expect(screen.getByTestId("sequencer-abort")).toBeDisabled()
    expect(screen.getByTestId("conflict-stub")).toBeDisabled()
  })

  it.each([
    ["clone", "clone-dialog-stub"],
    ["remotes", "remote-panel-stub"],
    ["tags", "tag-panel-stub"],
    ["compare", "compare-panel-stub"],
    // A rebase starts at a commit, which the history is where to pick.
    ["rebase", "timeline-view-stub"],
  ] as const)("opens on the %s a link names", (tool, testId) => {
    render(<SourceControlPanel initialTool={tool} />)
    expect(screen.getByTestId(testId)).toBeInTheDocument()
  })

  it("opens a file's tool for the file the link selected, and nothing without one", () => {
    const { unmount } = render(<SourceControlPanel initialTool="restore" />)
    expect(screen.queryByTestId("restore-dialog-stub")).not.toBeInTheDocument()
    unmount()
    act(() => useGitStore.getState().selectFile("a.ts", true))
    const restore = render(<SourceControlPanel initialTool="restore" />)
    expect(screen.getByTestId("restore-dialog-stub")).toHaveAttribute("data-staged", "true")
    restore.unmount()
    render(<SourceControlPanel initialTool="blame" />)
    expect(screen.getByTestId("blame-view-stub")).toBeInTheDocument()
  })

  it("offers the branch of the link while the checkout is on another", () => {
    act(() => useGitStore.getState().setStatus(status))
    render(<SourceControlPanel expectedBranch="feat/a" />)
    expect(screen.getByTestId("sc-expected-branch")).toHaveTextContent("feat/a")
  })

  it("says what works here only while it is connected to another machine", () => {
    act(() => useGitStore.getState().setStatus(status))
    const { unmount } = render(<SourceControlPanel />)
    expect(screen.queryByTestId("open-capabilities-stub")).not.toBeInTheDocument()
    unmount()
    repoCfg.remote = true
    render(<SourceControlPanel />)
    fireEvent.click(screen.getByTestId("open-capabilities-stub"))
    expect(screen.getByTestId("capabilities-stub")).toHaveTextContent("wide")
  })

  it("shows the folder on an SSH host of the conversation while no repository is open", () => {
    mockSsh = { binding: { remoteRoot: "/srv/app" } }
    const { unmount } = render(<SourceControlPanel />)
    expect(screen.queryByTestId("ssh-view-stub")).not.toBeInTheDocument()
    unmount()
    repoCfg.rootDir = null
    render(<SourceControlPanel />)
    expect(screen.getByTestId("ssh-view-stub")).toHaveTextContent("/srv/app")
  })
})
