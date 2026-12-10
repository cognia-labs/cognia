/**
 * @jest-environment jsdom
 */

import { act, fireEvent, render, screen } from "@testing-library/react"
import type { ReactNode } from "react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))
jest.mock("@/hooks/ui/use-resizable-layout", () => ({
  useResizableLayout: () => ({ defaultLayout: undefined, onLayoutChanged: jest.fn() }),
}))
jest.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => (
    <div data-testid="split-group">{children}</div>
  ),
  ResizablePanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => <div />,
}))
jest.mock("@/components/shared/file-type-icon", () => ({ FileTypeIcon: () => null }))
jest.mock("@/components/source-control/diff-viewer", () => ({
  DiffToolbar: ({ start }: { start?: ReactNode }) => <div data-testid="diff-toolbar">{start}</div>,
  DiffViewer: ({
    diff,
    readOnly,
    toolbarStart,
  }: {
    diff: { path: string; newContent?: string } | null
    readOnly?: boolean
    toolbarStart?: ReactNode
  }) => (
    <div data-testid="diff" data-path={diff?.path ?? ""} data-readonly={String(Boolean(readOnly))}>
      {toolbarStart}
      {diff?.newContent}
    </div>
  ),
}))

const listReviewScopeFiles = jest.fn()
const loadReviewScopeDiff = jest.fn()
jest.mock("@/lib/review/scope", () => ({
  ...jest.requireActual("@/lib/review/scope"),
  listReviewScopeFiles: (...args: unknown[]) => listReviewScopeFiles(...args),
  loadReviewScopeDiff: (...args: unknown[]) => loadReviewScopeDiff(...args),
}))

import { isSnapshotSelection, SnapshotReview, type SnapshotSelection } from "./snapshot-review"

const ref = (path: string, status = "modified") => ({
  repositoryRoot: "/repo",
  path,
  source: "lastTurn",
  status,
  reviewKey: path,
})
const turn: SnapshotSelection = { scope: "lastTurn", runId: "run:1" }

function renderSnapshot(props: Partial<Parameters<typeof SnapshotReview>[0]> = {}) {
  return render(
    <SnapshotReview
      rootPath="/repo"
      selection={turn}
      stacked={false}
      touch={false}
      header={<div data-testid="header" />}
      {...props}
    />
  )
}

async function settle() {
  await act(async () => {})
}

beforeEach(() => {
  listReviewScopeFiles.mockReset().mockResolvedValue({
    files: [ref("src/a.ts"), ref("b.ts", "added")],
    unavailable: [],
  })
  loadReviewScopeDiff
    .mockReset()
    .mockImplementation(async (_request: unknown, file: { path: string }) => ({
      path: file.path,
      hunks: [],
    }))
})

describe("isSnapshotSelection", () => {
  it("is true for turn, commit and branch only", () => {
    expect(isSnapshotSelection(turn)).toBe(true)
    expect(isSnapshotSelection({ scope: "commit", commitSha: "s" })).toBe(true)
    expect(isSnapshotSelection({ scope: "branch", baseRef: "m", targetRef: "HEAD" })).toBe(true)
    expect(isSnapshotSelection({ scope: "staged" })).toBe(false)
    expect(isSnapshotSelection({ scope: "conversation" })).toBe(false)
  })
})

describe("SnapshotReview", () => {
  it("lists the scope's files with the refs it needs and opens the first one read-only", async () => {
    renderSnapshot()
    expect(screen.getByTestId("snapshot-review-loading")).toBeInTheDocument()
    await settle()
    expect(listReviewScopeFiles).toHaveBeenCalledWith({
      scope: "lastTurn",
      repositoryRoots: ["/repo"],
      defaults: { lastTurnRunId: "run:1" },
    })
    expect(screen.getByTestId("header")).toBeInTheDocument()
    expect(screen.getByTestId("snapshot-review-file-b.ts")).toHaveTextContent("A")
    expect(screen.getByTestId("diff")).toHaveAttribute("data-path", "src/a.ts")
    expect(screen.getByTestId("diff")).toHaveAttribute("data-readonly", "true")
  })

  it("opens the focused file and steps between files", async () => {
    renderSnapshot({ focusPath: "b.ts" })
    await settle()
    expect(screen.getByTestId("diff")).toHaveAttribute("data-path", "b.ts")
    expect(screen.getByTestId("snapshot-review-next-file")).toBeDisabled()
    fireEvent.click(screen.getByTestId("snapshot-review-prev-file"))
    await settle()
    expect(screen.getByTestId("diff")).toHaveAttribute("data-path", "src/a.ts")
  })

  it("takes turns when stacked: list first, then the picked file's diff and back", async () => {
    renderSnapshot({ stacked: true })
    await settle()
    expect(screen.queryByTestId("diff")).toBeNull()
    fireEvent.click(screen.getByTestId("snapshot-review-file-b.ts"))
    await settle()
    expect(screen.getByTestId("diff")).toHaveAttribute("data-path", "b.ts")
    fireEvent.click(screen.getByTestId("snapshot-review-back"))
    expect(screen.getByTestId("snapshot-review-files")).toBeInTheDocument()
  })

  it("says so when the scope has no files", async () => {
    listReviewScopeFiles.mockResolvedValue({ files: [], unavailable: [] })
    renderSnapshot()
    await settle()
    expect(screen.getByTestId("snapshot-review-empty")).toHaveTextContent("snapshot.empty")
  })

  it("explains a root the scope could not be applied to", async () => {
    listReviewScopeFiles.mockResolvedValue({
      files: [],
      unavailable: [{ repositoryRoot: "/repo", reason: "missing-run" }],
    })
    renderSnapshot()
    await settle()
    expect(screen.getByTestId("snapshot-review-unavailable")).toHaveTextContent(
      "snapshot.unavailable.missing-run"
    )
  })

  it("reports a listing failure and a diff failure", async () => {
    listReviewScopeFiles.mockRejectedValueOnce(new Error("git broke"))
    const { unmount } = renderSnapshot()
    await settle()
    expect(screen.getByTestId("snapshot-review-error")).toHaveTextContent("git broke")
    unmount()

    loadReviewScopeDiff.mockRejectedValue(new Error("no diff"))
    renderSnapshot()
    await settle()
    expect(screen.getByTestId("snapshot-review-diff-error")).toHaveTextContent("no diff")
  })

  it("never keeps another run's same-path body while the new body is pending", async () => {
    loadReviewScopeDiff.mockResolvedValueOnce({
      path: "src/a.ts",
      newContent: "Turn A body",
      hunks: [],
    })
    const { rerender } = renderSnapshot()
    await settle()
    expect(screen.getByText("Turn A body")).toBeInTheDocument()
    loadReviewScopeDiff.mockImplementation(() => new Promise(() => {}))
    rerender(
      <SnapshotReview
        rootPath="/other"
        selection={{ scope: "lastTurn", runId: "B" }}
        stacked={false}
        touch={false}
        header={null}
      />
    )
    await settle()
    expect(screen.queryByText("Turn A body")).not.toBeInTheDocument()
  })

  it("requests each captured root using its own run and Host identity", async () => {
    const origin = { kind: "remote" as const, hostId: "host-a" }
    listReviewScopeFiles.mockResolvedValue({
      files: [ref("a.ts"), { ...ref("a.ts"), repositoryRoot: "/other" }],
      unavailable: [],
    })
    renderSnapshot({
      selection: {
        scope: "lastTurn",
        runId: "A",
        runs: [
          { runId: "A", workspaceRoot: "/repo", origin },
          { runId: "B", workspaceRoot: "/other", origin },
        ],
      },
    })
    await settle()
    expect(listReviewScopeFiles).toHaveBeenCalledWith({
      scope: "lastTurn",
      repositoryRoots: ["/repo", "/other"],
      refsByRoot: {
        "/repo": { lastTurnRunId: "A", origin },
        "/other": { lastTurnRunId: "B", origin },
      },
    })
    expect(screen.getByText("/repo")).toBeInTheDocument()
    expect(screen.getByText("/other")).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole("button", { name: /a.ts/ })[1])
    await settle()
    expect(loadReviewScopeDiff).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ repositoryRoot: "/other", path: "a.ts" })
    )
  })

  it("reads a commit's diff with the commit's refs", async () => {
    renderSnapshot({ selection: { scope: "commit", commitSha: "abc" } })
    await settle()
    expect(loadReviewScopeDiff).toHaveBeenCalledWith(
      expect.objectContaining({ scope: "commit", defaults: { commitSha: "abc" } }),
      expect.objectContaining({ path: "src/a.ts" })
    )
  })
  // A02: a named file the scope does not list is reported, never replaced.
  describe("a named file the scope does not list", () => {
    it("says so beside the list instead of opening the first file", async () => {
      renderSnapshot({ focusPath: "requested.ts" })
      await settle()
      expect(screen.queryByTestId("diff")).toBeNull()
      expect(loadReviewScopeDiff).not.toHaveBeenCalled()
      expect(screen.getByTestId("snapshot-review-focus-missing")).toHaveTextContent(
        'reviewTargetMissing:{"path":"requested.ts"}'
      )
      expect(screen.getByTestId("snapshot-review-files")).toBeInTheDocument()
    })

    it("says so above the stacked list, and opens what the reader picks", async () => {
      renderSnapshot({ focusPath: "requested.ts", stacked: true })
      await settle()
      expect(screen.getByTestId("snapshot-review-focus-missing")).toBeInTheDocument()
      expect(screen.getByTestId("snapshot-review-files")).toBeInTheDocument()
      fireEvent.click(screen.getByTestId("snapshot-review-file-b.ts"))
      await settle()
      expect(screen.getByTestId("diff")).toHaveAttribute("data-path", "b.ts")
      fireEvent.click(screen.getByTestId("snapshot-review-back"))
      expect(screen.queryByTestId("snapshot-review-focus-missing")).toBeNull()
    })

    it("opens the named file in the reveal's own repository when a turn spans several", async () => {
      listReviewScopeFiles.mockResolvedValue({
        files: [{ ...ref("a.ts"), repositoryRoot: "/other" }, ref("a.ts")],
        unavailable: [],
      })
      renderSnapshot({
        focusPath: "a.ts",
        selection: {
          scope: "lastTurn",
          runId: "A",
          runs: [
            { runId: "B", workspaceRoot: "/other" },
            { runId: "A", workspaceRoot: "/repo" },
          ],
        },
      })
      await settle()
      expect(loadReviewScopeDiff).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ repositoryRoot: "/repo", path: "a.ts" })
      )
    })
  })

  // A06: a stacked reader on a file whose diff cannot be shown keeps the way
  // back to the list and the scope bar above it.
  describe("a picked file without a diff", () => {
    it.each([
      ["binary", "snapshot-review-diff-unavailable", "snapshot.diffUnavailable.binary"],
      ["read failure", "snapshot-review-diff-error", "no diff"],
    ])("keeps Back and the file navigation on a stacked %s", async (kind, testId, text) => {
      if (kind === "binary") {
        listReviewScopeFiles.mockResolvedValue({
          files: [{ ...ref("sample.png"), availability: "binary" }, ref("src/a.ts")],
          unavailable: [],
        })
      } else {
        listReviewScopeFiles.mockResolvedValue({
          files: [ref("sample.png"), ref("src/a.ts")],
          unavailable: [],
        })
        loadReviewScopeDiff.mockRejectedValue(new Error("no diff"))
      }
      renderSnapshot({ focusPath: "sample.png", stacked: true, touch: true })
      await settle()

      expect(screen.getByTestId(testId)).toHaveTextContent(text)
      expect(screen.getByTestId("snapshot-review-file-message")).toHaveTextContent("sample.png")
      expect(screen.getByTestId("snapshot-review-next-file")).not.toBeDisabled()
      fireEvent.click(screen.getByRole("button", { name: "reviewBack" }))
      expect(screen.getByTestId("snapshot-review-files")).toBeInTheDocument()
      expect(screen.getByTestId("header")).toBeInTheDocument()
    })
  })

  it("reports missing baseline blobs instead of showing an empty diff (F03)", async () => {
    listReviewScopeFiles.mockResolvedValue({
      files: [],
      unavailable: [],
      missingBaselinePaths: ["evicted.ts", "gone.ts"],
    })
    renderSnapshot({ selection: { scope: "sessionNet", sessionId: "s1" } })
    await settle()

    expect(screen.getByTestId("snapshot-review-missing-baselines")).toHaveTextContent(
      'missingBaselines:{"count":2}'
    )
    expect(screen.queryByTestId("snapshot-review-empty")).not.toBeInTheDocument()
  })
})
