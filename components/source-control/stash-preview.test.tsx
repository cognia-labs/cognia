jest.mock("@/lib/git/commands", () => ({ gitCommitFiles: jest.fn(), gitDiffCommit: jest.fn() }))
jest.mock("@/components/diff/line-diff-view", () => ({
  LineDiffView: ({
    rows,
    headerActions,
  }: {
    rows: { kind: string; key: string }[]
    headerActions?: (key: string) => React.ReactNode
  }) => (
    <div data-testid="lines">
      {rows.map((row, index) =>
        row.kind === "header" ? <div key={index}>{headerActions?.(row.key)}</div> : null
      )}
    </div>
  ),
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import { gitCommitFiles, gitDiffCommit } from "@/lib/git/commands"
import { useGitStore } from "@/stores/git/git-store"
import type { GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"
import { StashPreview } from "./stash-preview"

const filesMock = jest.mocked(gitCommitFiles)
const diffMock = jest.mocked(gitDiffCommit)

function change(path: string, extra: Partial<GitFileChange> = {}): GitFileChange {
  return { path, origPath: path, status: "modified", staged: false, group: "changes", ...extra }
}

const entry = { index: 2, oid: "aaa", untrackedOid: "bbb", message: "WIP", branch: "main" }

const restoreMock = () => jest.fn(async (): Promise<null> => null)

beforeEach(() => {
  act(() => useGitStore.getState().reset())
  filesMock
    .mockReset()
    .mockImplementation(async (_root, oid) =>
      oid === "aaa"
        ? [change("src/a.ts"), change("new.ts", { origPath: "old.ts", status: "renamed" })]
        : [change("notes.txt", { status: "added" })]
    )
  diffMock.mockReset().mockResolvedValue({
    path: "src/a.ts",
    oldContent: "",
    newContent: "",
    isBinary: false,
    hunks: [
      {
        header: "@@ -1 +1 @@",
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        patch: "P",
        lines: [
          { kind: "del", content: "a" },
          { kind: "add", content: "b" },
        ],
      },
    ],
  })
})

describe("StashPreview", () => {
  it("lists the tracked and the untracked files it holds", async () => {
    render(<StashPreview rootDir="/r" entry={entry} actions={{ restore: restoreMock() }} />)
    expect(await screen.findByTestId("stash-file-src/a.ts")).toBeInTheDocument()
    expect(screen.getByTestId("stash-file-notes.txt")).toHaveTextContent("U")
    expect(filesMock.mock.calls).toEqual([
      ["/r", "aaa"],
      ["/r", "bbb"],
    ])
  })

  it("does not look for untracked files a stash never took", async () => {
    render(
      <StashPreview
        rootDir="/r"
        entry={{ ...entry, untrackedOid: null }}
        actions={{ restore: restoreMock() }}
      />
    )
    await screen.findByTestId("stash-file-src/a.ts")
    expect(filesMock).toHaveBeenCalledTimes(1)
  })

  it("shows one file's patch, read from the old name for a renamed file", async () => {
    render(<StashPreview rootDir="/r" entry={entry} actions={{ restore: restoreMock() }} />)
    fireEvent.click(await screen.findByTestId("stash-file-new.ts"))
    expect(await screen.findByTestId("stash-diff")).toBeInTheDocument()
    expect(diffMock).toHaveBeenCalledWith("/r", "aaa", "new.ts", "old.ts")
    fireEvent.click(screen.getByTestId("stash-file-src/a.ts"))
    await act(async () => {})
    expect(diffMock).toHaveBeenLastCalledWith("/r", "aaa", "src/a.ts", undefined)
  })

  it("brings back only the picked files, each from the commit that holds it", async () => {
    const restore = restoreMock()
    render(<StashPreview rootDir="/r" entry={entry} actions={{ restore }} />)
    fireEvent.click(await screen.findByTestId("stash-pick-new.ts"))
    fireEvent.click(screen.getByTestId("stash-pick-notes.txt"))
    await act(async () => void fireEvent.click(screen.getByTestId("stash-restore-files")))
    expect(restore.mock.calls).toEqual([
      [["new.ts"], { source: "aaa", worktree: true }, "/r"],
      [["notes.txt"], { source: "bbb", worktree: true }, "/r"],
    ])
    expect(screen.getByTestId("stash-restore-files")).toBeDisabled()
  })

  it("says so before replacing a file that has changes now", async () => {
    act(() =>
      useGitStore.setState({
        status: { staged: [], merge: [], changes: [change("src/a.ts")] } as unknown as GitStatus,
      })
    )
    render(<StashPreview rootDir="/r" entry={entry} actions={{ restore: restoreMock() }} />)
    fireEvent.click(await screen.findByTestId("stash-pick-notes.txt"))
    expect(screen.queryByTestId("stash-restore-replaces")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("stash-pick-src/a.ts"))
    expect(screen.getByTestId("stash-restore-replaces")).toHaveTextContent("Recovery")
  })

  it("keeps the selection when bringing files back fails", async () => {
    const restore = jest.fn(async () => ({ kind: "commandFailed" as const, detail: "x" }))
    render(<StashPreview rootDir="/r" entry={entry} actions={{ restore }} />)
    fireEvent.click(await screen.findByTestId("stash-pick-src/a.ts"))
    await act(async () => void fireEvent.click(screen.getByTestId("stash-restore-files")))
    expect(screen.getByTestId("stash-pick-src/a.ts")).toBeChecked()
  })

  const PATCH = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-a",
    "-b",
    "+A",
    "+B",
    "",
  ].join("\n")

  function partly(patch = PATCH) {
    diffMock.mockResolvedValue({
      path: "src/a.ts",
      oldContent: "",
      newContent: "",
      isBinary: false,
      hunks: [
        {
          header: "@@ -1,2 +1,2 @@",
          oldStart: 1,
          oldLines: 2,
          newStart: 1,
          newLines: 2,
          patch,
          lines: [
            { kind: "del", content: "a" },
            { kind: "del", content: "b" },
            { kind: "add", content: "A" },
            { kind: "add", content: "B" },
          ],
        },
      ],
    })
  }

  it("brings back one part of a file as a patch and leaves the rest of it", async () => {
    partly()
    const restore = restoreMock()
    render(<StashPreview rootDir="/r" entry={entry} actions={{ restore }} />)
    fireEvent.click(await screen.findByTestId("stash-file-src/a.ts"))
    const bringBack = await screen.findByTestId("stash-hunk-restore-0")
    await act(async () => void fireEvent.click(bringBack))
    expect(restore.mock.calls).toEqual([
      [["src/a.ts"], { source: "aaa", worktree: true, hunkPatch: PATCH }, "/r"],
    ])
  })

  it("brings back chosen lines of a part", async () => {
    partly()
    const restore = restoreMock()
    render(<StashPreview rootDir="/r" entry={entry} actions={{ restore }} />)
    fireEvent.click(await screen.findByTestId("stash-file-src/a.ts"))
    fireEvent.click(await screen.findByTestId("stash-hunk-lines-0"))
    fireEvent.click(screen.getByTestId("line-stage-1"))
    fireEvent.click(screen.getByTestId("line-stage-3"))
    await act(async () => void fireEvent.click(screen.getByTestId("line-stage-confirm")))
    const [, target] = restore.mock.calls[0] as unknown as [string[], { hunkPatch: string }]
    expect(target.hunkPatch).toContain(" a\n-b\n+B\n")
    expect(target.hunkPatch).not.toContain("+A")
  })

  it("offers no part of a file that came whole, was cut short or cannot be written", async () => {
    partly("")
    const view = render(
      <StashPreview rootDir="/r" entry={entry} actions={{ restore: restoreMock() }} />
    )
    fireEvent.click(await screen.findByTestId("stash-file-src/a.ts"))
    await screen.findByTestId("stash-diff")
    expect(screen.queryByTestId("stash-hunk-restore-0")).not.toBeInTheDocument()
    view.unmount()

    partly()
    render(
      <StashPreview
        rootDir="/r"
        entry={entry}
        actions={{ restore: restoreMock(), can: () => false }}
      />
    )
    fireEvent.click(await screen.findByTestId("stash-file-src/a.ts"))
    await screen.findByTestId("stash-diff")
    expect(screen.queryByTestId("stash-hunk-restore-0")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("stash-file-new.ts"))
    await screen.findByTestId("stash-diff")
    expect(screen.queryByTestId("stash-hunk-restore-0")).not.toBeInTheDocument()
  })

  it("reports a failed read", async () => {
    filesMock.mockRejectedValueOnce(new Error("gone"))
    render(<StashPreview rootDir="/r" entry={entry} actions={{ restore: restoreMock() }} />)
    expect(await screen.findByTestId("stash-files-error")).toHaveTextContent("gone")
  })
})
