import { fireEvent, render, screen } from "@testing-library/react"
import type { RepositoryRow } from "@/hooks/git/use-repository-overview"
import type { GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"
import { RepositoryOverviewList } from "./repository-overview"

const file = (path: string) => ({ path }) as GitFileChange
const status = (over: Partial<GitStatus> = {}) =>
  ({
    branch: "main",
    ahead: 0,
    behind: 0,
    staged: [],
    changes: [],
    merge: [],
    ...over,
  }) as unknown as GitStatus

const row = (root: string, over: Partial<RepositoryRow> = {}): RepositoryRow => ({
  root,
  label: root.slice(1),
  kind: "originals",
  status: status(),
  error: null,
  active: false,
  ...over,
})

function open(rows: RepositoryRow[], onCommitSeveral?: () => void) {
  const select = jest.fn()
  render(
    <RepositoryOverviewList
      overview={{ rows, select, refresh: jest.fn() }}
      onCommitSeveral={onCommitSeveral}
    >
      <p>the open repository</p>
    </RepositoryOverviewList>
  )
  return { select }
}

describe("RepositoryOverviewList", () => {
  it("says for each repository where it is and what is to do", () => {
    open([
      row("/a", { active: true }),
      row("/b", {
        status: status({
          branch: null,
          ahead: 2,
          behind: 3,
          changes: [file("x")],
          merge: [file("y")],
        }),
      }),
      row("/c", { status: null, error: "gone" }),
    ])
    expect(screen.getByTestId("repository-row-/a")).toHaveAttribute("aria-expanded", "true")
    const other = screen.getByTestId("repository-row-/b")
    expect(other).toHaveTextContent("Detached HEAD")
    expect(screen.getByLabelText("2 commits to push")).toBeInTheDocument()
    expect(screen.getByLabelText("3 commits to pull")).toBeInTheDocument()
    expect(screen.getByLabelText("2 changed files, 1 in conflict")).toBeInTheDocument()
    expect(screen.getByTestId("repository-error-/c")).toHaveAccessibleName(
      "Could not be read just now: gone"
    )
  })

  it("opens another repository, and folds the open one", () => {
    const { select } = open([row("/a", { active: true }), row("/b")])
    expect(screen.getByText("the open repository")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("repository-row-/a"))
    expect(screen.queryByText("the open repository")).not.toBeInTheDocument()
    expect(select).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("repository-row-/b"))
    expect(select).toHaveBeenCalledWith("/b")
  })

  it("lists the repositories of plugins after its own", () => {
    render(
      <RepositoryOverviewList
        overview={{ rows: [row("/a", { active: true })], select: jest.fn(), refresh: jest.fn() }}
        more={<p>of a plugin</p>}
      >
        <p>the open repository</p>
      </RepositoryOverviewList>
    )
    expect(
      screen
        .getByText("the open repository")
        .compareDocumentPosition(screen.getByText("of a plugin"))
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it("names the two kinds only where a conversation has task copies", () => {
    open([row("/copy", { kind: "taskCopies", active: true }), row("/a"), row("/b")])
    expect(screen.getByText("Task copies")).toBeInTheDocument()
    expect(screen.getAllByText("Original checkouts")).toHaveLength(1)
  })

  it("offers to commit several only when there are several to commit", () => {
    const dirty = { status: status({ changes: [file("x")] }) }
    const onCommitSeveral = jest.fn()
    const view = open([row("/a", { active: true, ...dirty }), row("/b")], onCommitSeveral)
    expect(screen.queryByTestId("commit-several")).not.toBeInTheDocument()
    expect(view.select).not.toHaveBeenCalled()
    open([row("/a", { active: true, ...dirty }), row("/b", dirty)], onCommitSeveral)
    fireEvent.click(screen.getByTestId("commit-several"))
    expect(onCommitSeveral).toHaveBeenCalled()
  })
})
