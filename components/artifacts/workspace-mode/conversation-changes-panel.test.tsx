/** @jest-environment jsdom */

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ReactNode } from "react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}))

jest.mock("@/components/ui/dropdown-menu", () => {
  const React = jest.requireActual<typeof import("react")>("react")
  const RadioValue = React.createContext<string | undefined>(undefined)
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  return {
    DropdownMenu: Pass,
    DropdownMenuTrigger: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    DropdownMenuContent: ({ children }: { children?: React.ReactNode }) => (
      <div role="menu">{children}</div>
    ),
    DropdownMenuSub: Pass,
    DropdownMenuSubTrigger: ({ children }: { children?: React.ReactNode }) => (
      <div role="menuitem">{children}</div>
    ),
    DropdownMenuSubContent: ({ children }: { children?: React.ReactNode }) => (
      <div role="menu">{children}</div>
    ),
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuRadioGroup: ({
      value,
      children,
    }: {
      value: string
      children?: React.ReactNode
    }) => (
      <RadioValue.Provider value={value}>
        <div role="radiogroup">{children}</div>
      </RadioValue.Provider>
    ),
    DropdownMenuRadioItem: function MockRadioItem({
      value,
      children,
      onSelect,
      disabled,
    }: {
      value: string
      children?: React.ReactNode
      onSelect?: () => void
      disabled?: boolean
    }) {
      const current = React.useContext(RadioValue)
      return (
        <button
          type="button"
          role="menuitemradio"
          aria-checked={current === value}
          disabled={disabled}
          onClick={() => onSelect?.()}
        >
          {children}
        </button>
      )
    },
  }
})

jest.mock("@/hooks/use-element-width", () => ({
  useElementWidth: jest.fn(() => 900),
}))

jest.mock("@/hooks/git/use-session-turn-reviews", () => ({
  useSessionTurnReviews: jest.fn(() => []),
}))

jest.mock("@/hooks/task-workspace/use-session-ledger-runs", () => ({
  useSessionLedgerRuns: jest.fn(() => ({
    runs: [],
    loading: false,
    error: null,
    refresh: jest.fn(),
  })),
}))

jest.mock("@/lib/scm/host", () => ({
  createScmHost: jest.fn(),
}))

jest.mock("@/lib/task-workspace/client", () => ({
  applyTaskWorkspace: jest.fn(),
  getTaskPatchSet: jest.fn(),
  undoTaskWorkspace: jest.fn(),
}))

jest.mock("@/stores/chat", () => ({
  useChatStore: jest.fn(),
}))

jest.mock("./ledger-files-view", () => ({
  LedgerFilesView: ({
    scope,
    layout,
    revision,
  }: {
    scope: { taskIds: string[]; runIds?: string[]; origin?: unknown }
    layout: string
    revision?: number
  }) => (
    <section
      aria-label="ledger-files-view"
      data-scope={JSON.stringify(scope)}
      data-layout={layout}
      data-revision={String(revision ?? 0)}
    />
  ),
}))

jest.mock("./ledger-activity-view", () => ({
  LedgerActivityView: ({
    runIds,
    layout,
    revision,
    origin,
  }: {
    runIds: string[]
    layout: string
    revision?: number
    origin?: unknown
  }) => (
    <section
      aria-label="ledger-activity-view"
      data-run-ids={JSON.stringify(runIds)}
      data-layout={layout}
      data-revision={String(revision ?? 0)}
      data-origin={origin ? JSON.stringify(origin) : ""}
    />
  ),
}))

jest.mock("./ledger-run-actions", () => {
  const actual = jest.requireActual<typeof import("./ledger-run-actions")>("./ledger-run-actions")
  return {
    ...actual,
    LedgerRunActions: ({
      run,
      patch,
      showRoot,
      onChanged,
    }: {
      run: { runId: string; workspaceRoot: string }
      patch: { state: string } | null
      showRoot?: boolean
      onChanged: () => void
    }) => (
      <div
        aria-label={`run-actions:${run.runId}`}
        data-state={patch?.state ?? "none"}
        data-show-root={String(Boolean(showRoot))}
      >
        <button type="button" onClick={onChanged}>
          trigger-changed:{run.runId}
        </button>
      </div>
    ),
  }
})

jest.mock("./snapshot-review", () => ({
  REVIEW_SPLIT_MIN_WIDTH: 720,
  SnapshotReview: ({
    rootPath,
    selection,
    focusPath,
    onOpenInEditor,
    onSendToChat,
    fileActions,
    hunkActions,
  }: {
    rootPath: string
    selection: unknown
    focusPath?: string | null
    onOpenInEditor?: (
      file: {
        repositoryRoot: string
        path: string
        source: string
        status: string
        reviewKey: string
      },
      line: number
    ) => void
    onSendToChat?: (payload: {
      path: string
      diffText: string
      range?: { startLine: number; endLine: number }
    }) => void
    fileActions?: (file: {
      repositoryRoot: string
      path: string
      source: string
      status: string
      reviewKey: string
    }) => ReactNode
    hunkActions?: (
      file: {
        repositoryRoot: string
        path: string
        source: string
        status: string
        reviewKey: string
      },
      diff: {
        path: string
        status: "modified"
        hunks: Array<{
          oldStart: number
          oldCount: number
          newStart: number
          newCount: number
          header: string
          lines: Array<{ type: "add"; content: string; newLineNumber: number }>
        }>
      }
    ) => Array<{ icon: string; label: string; onClick: (hunk: unknown) => void }>
  }) => {
    const sampleFile = {
      repositoryRoot: rootPath || "/repo",
      path: "src/app.ts",
      source: "lastTurn",
      status: "modified",
      reviewKey: "src/app.ts",
    }
    const sampleHunk = {
      oldStart: 1,
      oldCount: 1,
      newStart: 1,
      newCount: 2,
      header: "@@ -1,1 +1,2 @@",
      lines: [{ type: "add" as const, content: "const x = 1", newLineNumber: 2 }],
    }
    const sampleDiff = {
      path: "src/app.ts",
      status: "modified" as const,
      hunks: [sampleHunk],
    }
    const resolvedHunkActions = hunkActions ? hunkActions(sampleFile, sampleDiff) : []
    return (
      <section
        aria-label="snapshot-review"
        data-root-path={rootPath}
        data-selection={JSON.stringify(selection)}
        data-focus-path={focusPath ?? ""}
      >
        {fileActions ? fileActions(sampleFile) : null}
        {resolvedHunkActions.map((action) => (
          <button key={action.label} type="button" onClick={() => action.onClick(sampleHunk)}>
            {action.label}
          </button>
        ))}
        <button type="button" onClick={() => onOpenInEditor?.(sampleFile, 14)}>
          open-in-workspace
        </button>
        <button
          type="button"
          onClick={() =>
            onSendToChat?.({
              path: "src/app.ts",
              diffText: "+const x = 1",
              range: { startLine: 1, endLine: 2 },
            })
          }
        >
          send-to-chat
        </button>
      </section>
    )
  },
}))

import { toast } from "sonner"

import { useSessionTurnReviews, type TurnReviewOption } from "@/hooks/git/use-session-turn-reviews"
import {
  useSessionLedgerRuns,
  type SessionLedgerRun,
} from "@/hooks/task-workspace/use-session-ledger-runs"
import { createScmHost } from "@/lib/scm/host"
import type { AgentChangeset } from "@/lib/scm/types"
import { applyTaskWorkspace, getTaskPatchSet, undoTaskWorkspace } from "@/lib/task-workspace/client"
import type { PatchSet } from "@/lib/task-workspace/types"
import { useArtifactDockLayoutStore } from "@/stores/artifact/artifact-dock-layout-store"
import { useDockTabsStore } from "@/stores/artifact/dock-tabs-store"
import { useChatStore } from "@/stores/chat"

import {
  conversationChangeset,
  ConversationChangesPanel,
  runsForSource,
  snapshotSelectionFor,
} from "./conversation-changes-panel"
import { LEDGER_CAPACITY_REFUSAL } from "./ledger-run-actions"

const useTurnsMock = jest.mocked(useSessionTurnReviews)
const useLedgerMock = jest.mocked(useSessionLedgerRuns)
const createScmHostMock = jest.mocked(createScmHost)
const getPatchSetMock = jest.mocked(getTaskPatchSet)
const applyTaskMock = jest.mocked(applyTaskWorkspace)
const undoTaskMock = jest.mocked(undoTaskWorkspace)
const useChatStoreMock = jest.mocked(useChatStore)
const toastSuccessMock = jest.mocked(toast.success)

function makeLedgerEntry(
  runId: string,
  taskId: string,
  workspaceRoot: string,
  createdAt = 100
): SessionLedgerRun {
  return {
    task: {
      taskId,
      sessionId: "s1",
      workspaceRoot,
      state: "applied",
      revision: 1,
      createdAt,
      expiresAt: createdAt + 1000,
      pinned: false,
    },
    run: {
      runId,
      taskId,
      parentRunId: null,
      agentId: "agent-1",
      agentKind: "chat",
      executionRoot: `/exec/${runId}`,
      isolationKind: "shadow",
      isolationRef: null,
      workspaceId: null,
      base: { kind: "localHead" },
      workspaceKey: null,
      executionRunId: null,
      traceId: null,
      turnId: null,
      attemptId: null,
      providerAttemptId: null,
      surface: null,
      trackingPolicy: { generatedOutputRoots: [], autoDetect: true },
      baselineRevision: 0,
      state: "ready",
      createdAt,
      settledAt: createdAt + 5,
    },
  }
}

function makeTurn(ordinal: number, over: Partial<TurnReviewOption> = {}): TurnReviewOption {
  return {
    runId: `run-${ordinal}`,
    workspaceRoot: "/repo",
    ordinal,
    ts: ordinal * 1000,
    files: 1,
    added: 2,
    removed: 0,
    prompt: `Turn ${ordinal}`,
    ...over,
  }
}

function makeReadyPatch(runId: string): PatchSet {
  return {
    patchId: `patch-${runId}`,
    taskId: "task-1",
    runId,
    state: "ready",
    baseRevision: 1,
    appliedRevision: null,
    reversible: true,
    files: [
      {
        path: "src/app.ts",
        origin: "agent",
        oldPath: null,
        kind: "modified",
        resourceKind: "file",
        beforeHash: "a",
        afterHash: "b",
        beforeMode: 0o644,
        afterMode: 0o644,
        binary: false,
        hunks: [
          {
            id: "hunk-1",
            header: "@@ -1,1 +1,2 @@",
            forwardPatchHash: "fh",
            inversePatchHash: "ih",
          },
        ],
      },
    ],
    createdAt: 100,
  }
}

function makeChangeset(over: Partial<AgentChangeset> = {}): AgentChangeset {
  return {
    changesetId: "cs-1",
    runId: "run-1",
    taskId: "task-1",
    sessionId: "s1",
    agentId: "agent-1",
    agentKind: "chat",
    ownerRef: null,
    workspaceId: "ws-1",
    executionRoot: "/exec/run-1",
    repoCommonDir: "/repo/.git",
    sourceRoot: "/repo",
    targetRef: "main",
    baseSha: "aaa",
    headSha: "bbb",
    changeRef: "refs/cognia/changesets/cs-1",
    title: "Refactor auth",
    files: [],
    dependsOn: [],
    state: "ready",
    review: null,
    checks: [],
    requiredChecks: [],
    approval: null,
    pullRequest: null,
    integrationId: null,
    mergedSha: null,
    version: 1,
    createdAt: 100,
    updatedAt: 200,
    ...over,
  }
}

describe("conversation-changes-panel pure helpers", () => {
  it("resolves runsForSource for conversation, multi-root turn, and single-run turn sources", () => {
    const entry1 = makeLedgerEntry("run-1", "task-1", "/repo/a", 100)
    const entry2 = makeLedgerEntry("run-2", "task-2", "/repo/b", 200)
    const origin = { kind: "remote" as const, hostId: "host-1" }

    // Conversation source returns every ledger run with its taskId and root.
    expect(runsForSource({ kind: "conversation" }, [entry1, entry2])).toEqual([
      { runId: "run-1", taskId: "task-1", workspaceRoot: "/repo/a" },
      { runId: "run-2", taskId: "task-2", workspaceRoot: "/repo/b" },
    ])

    // Multi-root turn enriches taskId from ledger and preserves origin + workspaceRoot.
    expect(
      runsForSource(
        {
          kind: "turn",
          runId: "run-1",
          runs: [
            { runId: "run-1", workspaceRoot: "/override/a", origin },
            { runId: "run-untracked", workspaceRoot: "/repo/c", origin },
          ],
        },
        [entry1, entry2]
      )
    ).toEqual([
      { runId: "run-1", taskId: "task-1", workspaceRoot: "/override/a", origin },
      { runId: "run-untracked", workspaceRoot: "/repo/c", origin },
    ])

    // Single-run turn falls back from turnRoot to ledger workspaceRoot to empty string.
    expect(runsForSource({ kind: "turn", runId: "run-2", origin }, [entry1, entry2])).toEqual([
      { runId: "run-2", taskId: "task-2", workspaceRoot: "/repo/b", origin },
    ])
    expect(runsForSource({ kind: "turn", runId: "run-missing" }, [entry1], "/turn/root")).toEqual([
      { runId: "run-missing", workspaceRoot: "/turn/root" },
    ])
  })

  it("maps source to SnapshotSelection and selects newest non-terminal changeset first", () => {
    expect(snapshotSelectionFor({ kind: "conversation" }, "s1")).toEqual({
      scope: "sessionNet",
      sessionId: "s1",
    })
    expect(snapshotSelectionFor({ kind: "turn", runId: "r1" }, "s1")).toEqual({
      scope: "lastTurn",
      runId: "r1",
    })

    const mergedNewer = makeChangeset({ changesetId: "cs-merged", state: "merged", updatedAt: 500 })
    const readyOlder = makeChangeset({ changesetId: "cs-ready", state: "ready", updatedAt: 200 })
    expect(conversationChangeset([mergedNewer, readyOlder])?.changesetId).toBe("cs-ready")
    expect(conversationChangeset([mergedNewer])?.changesetId).toBe("cs-merged")
    expect(conversationChangeset([])).toBeNull()
  })
})

describe("ConversationChangesPanel", () => {
  let listChangesetsMock: jest.Mock
  let addContextSelectionMock: jest.Mock
  let refreshLedgerMock: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    useArtifactDockLayoutStore.setState({ workspaceRevealRequest: null })
    useDockTabsStore.setState({ bySession: {} })
    listChangesetsMock = jest.fn().mockResolvedValue([])
    createScmHostMock.mockReturnValue({
      listChangesets: listChangesetsMock,
    } as unknown as ReturnType<typeof createScmHost>)
    addContextSelectionMock = jest.fn()
    useChatStoreMock.mockImplementation((selector) =>
      selector({ addContextSelection: addContextSelectionMock } as never)
    )
    refreshLedgerMock = jest.fn()
    useTurnsMock.mockReturnValue([])
    useLedgerMock.mockReturnValue({
      runs: [],
      loading: false,
      error: null,
      refresh: refreshLedgerMock,
    })
    getPatchSetMock.mockResolvedValue(null)
    applyTaskMock.mockResolvedValue({ state: "applied", revision: 2, conflicts: [] })
  })

  it("renders empty state when a conversation has no recorded turns or ledger runs", async () => {
    render(<ConversationChangesPanel sessionId="s1" layout="desktop" />)

    await waitFor(() => expect(screen.getByText("empty.title")).toBeInTheDocument())
    expect(screen.getByText("empty.description")).toBeInTheDocument()
    expect(screen.queryByLabelText("snapshot-review")).toBeNull()
  })

  it("switches between Changes, Files, and Activity views and between turn and conversation net sources", async () => {
    const user = userEvent.setup()
    const entry1 = makeLedgerEntry("run-1", "task-1", "/repo", 100)
    useTurnsMock.mockReturnValue([makeTurn(1, { runId: "run-1", workspaceRoot: "/repo" })])
    useLedgerMock.mockReturnValue({
      runs: [entry1],
      loading: false,
      error: null,
      refresh: refreshLedgerMock,
    })
    getPatchSetMock.mockResolvedValue(makeReadyPatch("run-1"))

    render(<ConversationChangesPanel sessionId="s1" layout="desktop" />)

    // Default view is Changes on the latest turn.
    const snapshot = await screen.findByLabelText("snapshot-review")
    expect(snapshot).toHaveAttribute(
      "data-selection",
      JSON.stringify({ scope: "lastTurn", runId: "run-1" })
    )
    expect(screen.getByLabelText("run-actions:run-1")).toBeInTheDocument()

    // Switch to Files view -> scoped to the turn's taskIds and runIds.
    await user.click(screen.getByRole("radio", { name: "view.files" }))
    const filesView = await screen.findByLabelText("ledger-files-view")
    expect(filesView).toHaveAttribute(
      "data-scope",
      JSON.stringify({ taskIds: ["task-1"], runIds: ["run-1"] })
    )

    // Switch to Activity view -> passes runIds.
    await user.click(screen.getByRole("radio", { name: "view.activity" }))
    const activityView = await screen.findByLabelText("ledger-activity-view")
    expect(activityView).toHaveAttribute("data-run-ids", JSON.stringify(["run-1"]))

    // Switch source to whole conversation -> shows netNote and passes sessionNet to SnapshotReview.
    await user.click(screen.getByRole("radio", { name: "view.changes" }))
    await user.click(screen.getByRole("menuitemradio", { name: "conversation" }))

    expect(screen.getByText("netNote")).toBeInTheDocument()
    expect(screen.queryByLabelText("run-actions:run-1")).toBeNull()
    expect(screen.getByLabelText("snapshot-review")).toHaveAttribute(
      "data-selection",
      JSON.stringify({ scope: "sessionNet", sessionId: "s1" })
    )
  })

  it("displays the pinned changeset banner with a /source-control?changeset=... link", async () => {
    const entry1 = makeLedgerEntry("run-1", "task-1", "/repo", 100)
    useTurnsMock.mockReturnValue([makeTurn(1, { runId: "run-1" })])
    useLedgerMock.mockReturnValue({
      runs: [entry1],
      loading: false,
      error: null,
      refresh: refreshLedgerMock,
    })
    listChangesetsMock.mockResolvedValue([
      makeChangeset({
        changesetId: "cs-42",
        sourceRoot: "/repo/app",
        state: "ready",
        title: "Add ledger tab",
      }),
    ])

    render(<ConversationChangesPanel sessionId="s1" layout="desktop" />)

    const link = await screen.findByRole("link", { name: "openChangeset" })
    expect(link).toHaveAttribute("href", "/source-control?root=%2Frepo%2Fapp&changeset=cs-42")
    expect(
      screen.getByText('changeset:{"state":"ready","title":"Add ledger tab"}')
    ).toBeInTheDocument()
  })

  it("invokes per-file apply, per-hunk apply (including irreversible confirm), open-in-workspace, and send-to-chat", async () => {
    const user = userEvent.setup()
    const origin = { kind: "remote" as const, hostId: "host-a" }
    const entry1 = makeLedgerEntry("run-1", "task-1", "/repo", 100)
    useTurnsMock.mockReturnValue([makeTurn(1, { runId: "run-1", workspaceRoot: "/repo", origin })])
    useLedgerMock.mockReturnValue({
      runs: [entry1],
      loading: false,
      error: null,
      refresh: refreshLedgerMock,
    })
    getPatchSetMock.mockResolvedValue(makeReadyPatch("run-1"))

    const revealSpy = jest.spyOn(useArtifactDockLayoutStore.getState(), "revealWorkspaceFile")
    try {
      render(<ConversationChangesPanel sessionId="s1" layout="desktop" />)

      // Wait until ready patch loads so fileActions and hunkActions appear.
      const applyFileBtn = await screen.findByRole("button", { name: "applyFile" })
      await user.click(applyFileBtn)

      await waitFor(() =>
        expect(applyTaskMock).toHaveBeenCalledWith(
          "run-1",
          [{ path: "src/app.ts", hunkIds: [] }],
          false,
          origin
        )
      )
      expect(toastSuccessMock).toHaveBeenCalledWith('appliedPath:{"path":"src/app.ts"}')
      expect(refreshLedgerMock).toHaveBeenCalled()

      // Per-hunk apply with capacity refusal -> confirms irreversible and retries with true.
      applyTaskMock
        .mockRejectedValueOnce(new Error(`${LEDGER_CAPACITY_REFUSAL} full`))
        .mockResolvedValueOnce({ state: "applied", revision: 3, conflicts: [] })

      await user.click(screen.getByRole("button", { name: "applyChange" }))
      const dialog = await screen.findByRole("alertdialog")
      await user.click(
        within(dialog).getByRole("button", { name: "irreversibleApplyConfirmAction" })
      )

      await waitFor(() =>
        expect(applyTaskMock).toHaveBeenLastCalledWith(
          "run-1",
          [{ path: "src/app.ts", hunkIds: ["hunk-1"] }],
          true,
          origin
        )
      )

      // Open in workspace reveals the file at line 14.
      await user.click(screen.getByRole("button", { name: "open-in-workspace" }))
      expect(revealSpy).toHaveBeenCalledWith({
        sessionId: "s1",
        rootPath: "/repo",
        relPath: "src/app.ts",
        line: 14,
      })

      // Send diff selection to chat.
      await user.click(screen.getByRole("button", { name: "send-to-chat" }))
      expect(addContextSelectionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "file",
          relPath: "src/app.ts",
          title: "app.ts:1-2",
          snapshot: "+const x = 1",
          range: { startLine: 1, endLine: 2 },
        }),
        "s1"
      )
    } finally {
      revealSpy.mockRestore()
    }
  })

  it("supports per-file and per-hunk revert on applied patches and reapply on reverted patches (F02, A06)", async () => {
    const user = userEvent.setup()
    const origin = { kind: "remote" as const, hostId: "host-a" }
    const entry1 = makeLedgerEntry("run-1", "task-1", "/repo", 100)
    useTurnsMock.mockReturnValue([makeTurn(1, { runId: "run-1", workspaceRoot: "/repo", origin })])
    useLedgerMock.mockReturnValue({
      runs: [entry1],
      loading: false,
      error: null,
      refresh: refreshLedgerMock,
    })
    undoTaskMock.mockResolvedValue({ state: "reverted", revision: 4, conflicts: [] })
    getPatchSetMock.mockResolvedValue({
      ...makeReadyPatch("run-1"),
      state: "applied",
      appliedSelection: [],
      appliedSelectionKnown: true,
    })

    const { unmount: unmountApplied } = render(
      <ConversationChangesPanel sessionId="s1" layout="desktop" />
    )

    const revertFileBtn = await screen.findByRole("button", { name: "revertFile" })
    await user.click(revertFileBtn)
    await waitFor(() =>
      expect(undoTaskMock).toHaveBeenCalledWith("run-1", origin, [
        { path: "src/app.ts", hunkIds: [] },
      ])
    )

    await user.click(screen.getByRole("button", { name: "revertChange" }))
    await waitFor(() =>
      expect(undoTaskMock).toHaveBeenLastCalledWith("run-1", origin, [
        { path: "src/app.ts", hunkIds: ["hunk-1"] },
      ])
    )
    unmountApplied()

    // Reverted patch offers reapplyFile.
    getPatchSetMock.mockResolvedValue({
      ...makeReadyPatch("run-1"),
      state: "reverted",
      appliedFiles: [],
    })
    render(<ConversationChangesPanel sessionId="s1" layout="desktop" />)
    expect(await screen.findByRole("button", { name: "reapplyFile" })).toBeInTheDocument()
  })

  it("re-fetches the patch set when a selected run transitions running -> ready (F01)", async () => {
    const runningEntry = makeLedgerEntry("run-1", "task-1", "/repo", 100)
    runningEntry.run.state = "running"
    runningEntry.run.settledAt = null
    useTurnsMock.mockReturnValue([makeTurn(1, { runId: "run-1", workspaceRoot: "/repo" })])
    useLedgerMock.mockReturnValue({
      runs: [runningEntry],
      loading: false,
      error: null,
      refresh: refreshLedgerMock,
    })
    getPatchSetMock.mockResolvedValueOnce(null).mockResolvedValueOnce(makeReadyPatch("run-1"))

    const { rerender } = render(<ConversationChangesPanel sessionId="s1" layout="desktop" />)
    await waitFor(() => expect(getPatchSetMock).toHaveBeenCalledTimes(1))

    const settledEntry = makeLedgerEntry("run-1", "task-1", "/repo", 100)
    settledEntry.run.state = "ready"
    settledEntry.run.settledAt = 500
    useLedgerMock.mockReturnValue({
      runs: [settledEntry],
      loading: false,
      error: null,
      refresh: refreshLedgerMock,
    })
    rerender(<ConversationChangesPanel sessionId="s1" layout="desktop" />)

    await waitFor(() => expect(getPatchSetMock).toHaveBeenCalledTimes(2))
    expect(await screen.findByRole("button", { name: "applyFile" })).toBeInTheDocument()
  })

  it("shows an explicit error with retry instead of No changes when ledger listing fails (F03)", async () => {
    const user = userEvent.setup()
    useTurnsMock.mockReturnValue([])
    useLedgerMock.mockReturnValue({
      runs: [],
      loading: false,
      error: "host offline",
      refresh: refreshLedgerMock,
    })

    render(<ConversationChangesPanel sessionId="s1" layout="desktop" />)
    expect(screen.getByTestId("changes-error")).toHaveTextContent("host offline")
    expect(screen.queryByTestId("changes-empty")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "loadError.retry" }))
    expect(refreshLedgerMock).toHaveBeenCalledTimes(1)
  })

  it("keeps explicit historical reveal visible on empty current Host, switches back to changes view, and forwards origin (A12, A14, F07)", async () => {
    const user = userEvent.setup()
    const oldOrigin = { kind: "remote" as const, hostId: "old-host" }
    useTurnsMock.mockReturnValue([])
    useLedgerMock.mockReturnValue({
      runs: [],
      loading: false,
      error: null,
      refresh: refreshLedgerMock,
    })
    getPatchSetMock.mockResolvedValue(makeReadyPatch("run-old"))

    // Explicit historical reveal pointing to old-host while current host has 0 runs.
    useArtifactDockLayoutStore.getState().revealConversationChanges({
      sessionId: "s1",
      rootPath: "/old-repo",
      relPath: "src/app.ts",
      source: { kind: "turn", runId: "run-old", origin: oldOrigin },
    })

    const { rerender } = render(<ConversationChangesPanel sessionId="s1" layout="desktop" />)
    expect(screen.queryByTestId("changes-empty")).not.toBeInTheDocument()
    expect(screen.getByTestId("conversation-changes-panel")).toHaveAttribute("data-view", "changes")

    // Switch to Activity view and verify origin is forwarded (F07).
    await user.click(screen.getByTestId("changes-view-activity"))
    expect(screen.getByLabelText("ledger-activity-view")).toHaveAttribute(
      "data-origin",
      JSON.stringify(oldOrigin)
    )

    // Switch to Files view and verify origin AND patch-derived taskIds are forwarded (F07, R3-P1 #4).
    await user.click(screen.getByTestId("changes-view-files"))
    await waitFor(() =>
      expect(
        JSON.parse(screen.getByLabelText("ledger-files-view").getAttribute("data-scope") || "{}")
      ).toMatchObject({ origin: oldOrigin, taskIds: ["task-1"] })
    )

    // Triggering a new "View changes" reveal while on Files must switch back to Changes (A14).
    act(() => {
      useArtifactDockLayoutStore.getState().revealConversationChanges({
        sessionId: "s1",
        rootPath: "/old-repo",
        relPath: "src/app.ts",
        source: { kind: "turn", runId: "run-old", origin: oldOrigin },
      })
    })
    rerender(<ConversationChangesPanel sessionId="s1" layout="desktop" />)
    await waitFor(() =>
      expect(screen.getByTestId("conversation-changes-panel")).toHaveAttribute(
        "data-view",
        "changes"
      )
    )
  })

  it("renders a non-blocking retry banner when ledger listing fails alongside existing turns (R3-P2 #6)", async () => {
    const user = userEvent.setup()
    useTurnsMock.mockReturnValue([makeTurn(1, { runId: "run-1", workspaceRoot: "/repo" })])
    useLedgerMock.mockReturnValue({
      runs: [],
      loading: false,
      error: "companion timeout",
      refresh: refreshLedgerMock,
    })
    getPatchSetMock.mockResolvedValue(makeReadyPatch("run-1"))

    render(<ConversationChangesPanel sessionId="s1" layout="desktop" />)
    const alert = screen.getByTestId("changes-partial-error")
    expect(alert).toHaveTextContent("companion timeout")
    await user.click(within(alert).getByRole("button", { name: "loadError.retry" }))
    expect(refreshLedgerMock).toHaveBeenCalledTimes(1)
  })
})
