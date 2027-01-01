jest.mock("../diff-viewer", () => ({
  DiffLoading: () => <div data-testid="diff-loading" />,
  DiffViewer: ({
    diff,
    readOnly,
    toolbarStart,
  }: {
    diff: { oldContent: string; newContent: string; isBinary: boolean }
    readOnly: boolean
    toolbarStart: React.ReactNode
  }) => (
    <div data-testid="viewer" data-read-only={readOnly} data-binary={diff.isBinary}>
      {toolbarStart}
      <span data-testid="sides">{`${diff.oldContent}>${diff.newContent}`}</span>
    </div>
  ),
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import type { ScmProvider } from "@/lib/scm/provider-registry"
import type { PluginRepositoryRow } from "@/lib/scm/provider-watch"
import { PluginDiffPane } from "./plugin-diff-pane"

const readDiff = jest.fn()
const row = (snapshot: PluginRepositoryRow["snapshot"] = { groups: [] }): PluginRepositoryRow => ({
  key: "k",
  provider: { id: "p:x", label: "X", readDiff } as unknown as ScmProvider,
  repository: { id: "r1", label: "Engine" },
  snapshot,
  error: null,
})
const selection = { key: "k", groupId: "open", path: "src/a.c" }

beforeEach(() => readDiff.mockReset().mockResolvedValue({ before: "old", after: "new" }))

describe("PluginDiffPane", () => {
  it("shows both sides, to read only", async () => {
    render(<PluginDiffPane row={row()} selection={selection} />)
    expect(await screen.findByTestId("sides")).toHaveTextContent("old>new")
    expect(screen.getByTestId("viewer")).toHaveAttribute("data-read-only", "true")
    expect(readDiff).toHaveBeenCalledWith(
      { repositoryId: "r1", groupId: "open", path: "src/a.c" },
      expect.any(AbortSignal)
    )
  })

  it("has an empty side for a file that came or went, and says what is not text", async () => {
    readDiff.mockResolvedValue({ before: null, after: "new", binary: true })
    render(<PluginDiffPane row={row()} selection={selection} />)
    expect(await screen.findByTestId("sides")).toHaveTextContent(/^>new$/)
    expect(screen.getByTestId("viewer")).toHaveAttribute("data-binary", "true")
  })

  it("takes a whole diff from a provider that has one", async () => {
    readDiff.mockResolvedValue({
      path: "src/a.c",
      oldContent: "was",
      newContent: "is",
      hunks: [],
      isBinary: false,
    })
    render(<PluginDiffPane row={row()} selection={selection} />)
    expect(await screen.findByTestId("sides")).toHaveTextContent("was>is")
  })

  it("reads the file again after its repository was read again", async () => {
    const { rerender } = render(<PluginDiffPane row={row()} selection={selection} />)
    await screen.findByTestId("sides")
    readDiff.mockResolvedValue({ before: "old", after: "newer" })
    await act(async () =>
      rerender(<PluginDiffPane row={row({ groups: [] })} selection={selection} />)
    )
    expect(screen.getByTestId("sides")).toHaveTextContent("old>newer")
  })

  it("keeps the file's name while it cannot be read, and tries again", async () => {
    readDiff.mockRejectedValueOnce(new Error("X: a file's contents: too large"))
    render(
      <PluginDiffPane row={row()} selection={selection} leading={<button data-testid="lead" />} />
    )
    expect(await screen.findByText(/too large/)).toBeInTheDocument()
    expect(screen.getByTestId("diff-file-identity")).toHaveTextContent("a.c")
    expect(screen.getByTestId("lead")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /retry/i }))
    expect(await screen.findByTestId("sides")).toBeInTheDocument()
  })
})
