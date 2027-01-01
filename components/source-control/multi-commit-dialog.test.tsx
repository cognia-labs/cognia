const mockRun = jest.fn()
jest.mock("@/lib/git/multi-commit", () => ({
  ...jest.requireActual("@/lib/git/multi-commit"),
  runRepositoryCommit: (...args: unknown[]) => mockRun(...args),
}))
jest.mock("./git-identity-dialog", () => ({
  GitIdentityDialog: ({
    open,
    repoPath,
    onSaved,
  }: {
    open: boolean
    repoPath: string
    onSaved: () => void
  }) =>
    open ? (
      <button type="button" onClick={onSaved}>
        identity of {repoPath}
      </button>
    ) : null,
}))

import { act, fireEvent, render, screen, within } from "@testing-library/react"
import type { RepositoryRow } from "@/hooks/git/use-repository-overview"
import type { RepositoryCommitPlan, RepositoryCommitProgress } from "@/lib/git/multi-commit"
import { useGitStore } from "@/stores/git/git-store"
import type { GitFileChange, GitStatus } from "@cognia/plugin-contract/types/git/index"
import { MultiCommitDialog } from "./multi-commit-dialog"

const file = (path: string): GitFileChange => ({
  path,
  origPath: null,
  status: "modified",
  staged: false,
  group: "changes",
})
const row = (root: string, over: Partial<GitStatus> = {}): RepositoryRow => ({
  root,
  label: root.slice(1),
  kind: "originals",
  error: null,
  active: root === "/a",
  status: {
    branch: "main",
    headOid: `head of ${root}`,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
    staged: [],
    changes: [file(`${root.slice(1)}.ts`)],
    merge: [],
    isRebasing: false,
    isMerging: false,
    ...over,
  },
})

/** What each repository's run ends with, in the order it is run. */
function answers(results: Record<string, RepositoryCommitProgress[]>) {
  mockRun.mockImplementation(
    async (plan: RepositoryCommitPlan, onProgress: (p: RepositoryCommitProgress) => void) => {
      const result = results[plan.root].shift()!
      onProgress(result)
      return result
    }
  )
}

const refresh = jest.fn(async () => undefined)
const onActiveChanged = jest.fn(async () => undefined)
const ui = (rows: RepositoryRow[]) => (
  <MultiCommitDialog
    open
    onOpenChange={() => undefined}
    overview={{ rows, select: jest.fn(), refresh }}
    onActiveChanged={onActiveChanged}
  />
)
const write = (testId: string, value: string) =>
  fireEvent.change(screen.getByTestId(testId), { target: { value } })
const press = async (element: HTMLElement) => act(async () => void fireEvent.click(element))

beforeEach(() => {
  jest.clearAllMocks()
  act(() => useGitStore.setState({ commitDraft: {}, changeLists: {} }))
})

describe("MultiCommitDialog", () => {
  it("commits each repository on its own, with its own message where it has one", async () => {
    answers({
      "/a": [{ step: "commit", state: "done", sha: "aaaaaaaaaa" }],
      "/b": [{ step: "commit", state: "done", sha: "bbbbbbbbbb" }],
    })
    act(() => useGitStore.setState({ commitDraft: { "/b": "typed in b" } }))
    render(ui([row("/a"), row("/b")]))
    expect(screen.getByTestId("multi-commit-start")).toBeDisabled()
    write("multi-commit-message", "for all")
    await press(screen.getByTestId("multi-commit-start"))
    expect(mockRun.mock.calls.map(([plan]) => plan)).toEqual([
      expect.objectContaining({
        root: "/a",
        message: "for all",
        paths: ["a.ts"],
        push: false,
        expected: { branch: "main", head: "head of /a" },
      }),
      expect.objectContaining({ root: "/b", message: "typed in b", paths: ["b.ts"] }),
    ])
    expect(screen.getByText("Committed aaaaaaa")).toBeInTheDocument()
    expect(useGitStore.getState().commitDraft).toEqual({})
    expect(onActiveChanged).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith("/b")
    expect(screen.queryByTestId("multi-commit-start")).not.toBeInTheDocument()
  })

  it("leaves out what was not picked and what is in conflict", async () => {
    answers({ "/b": [{ step: "commit", state: "done", sha: "b" }] })
    render(ui([row("/a"), row("/b"), row("/c", { merge: [file("x")] })]))
    expect(screen.getByTestId("multi-commit-pick-/c")).toBeDisabled()
    await press(screen.getByTestId("multi-commit-pick-/a"))
    write("multi-commit-message", "m")
    await press(screen.getByTestId("multi-commit-start"))
    expect(mockRun).toHaveBeenCalledTimes(1)
    expect(mockRun.mock.calls[0][0]).toMatchObject({ root: "/b" })
  })

  it("runs again only what failed, and continues from there", async () => {
    const failed: RepositoryCommitProgress = {
      step: "push",
      state: "failed",
      sha: "bbbbbbbbbb",
      error: { kind: "networkFailed", detail: "offline" },
    }
    answers({
      "/a": [{ step: "push", state: "done", sha: "a" }],
      "/b": [failed, { ...failed, state: "done", error: undefined }],
    })
    render(ui([row("/a"), row("/b")]))
    write("multi-commit-message", "m")
    await press(screen.getByTestId("multi-commit-push"))
    await press(screen.getByTestId("multi-commit-start"))
    expect(screen.getByText("Committed bbbbbbb, not pushed")).toBeInTheDocument()
    expect(screen.getByText("offline")).toBeInTheDocument()
    expect(screen.getByTestId("multi-commit-start")).toHaveTextContent("Retry 1")
    await press(screen.getByTestId("multi-commit-start"))
    expect(mockRun).toHaveBeenCalledTimes(3)
    expect(mockRun.mock.calls[2][0]).toMatchObject({ root: "/b", push: true })
    expect(mockRun.mock.calls[2][2]).toEqual(failed)
  })

  it("shows a repository again that changed in the meantime, instead of committing it", async () => {
    answers({
      "/a": [{ step: "commit", state: "failed", error: { kind: "targetChanged" } }],
      "/b": [{ step: "commit", state: "done", sha: "b" }],
    })
    const view = render(ui([row("/a"), row("/b")]))
    write("multi-commit-message", "m")
    await press(screen.getByTestId("multi-commit-start"))
    expect(screen.queryByTestId("multi-commit-start")).not.toBeInTheDocument()
    view.rerender(ui([row("/a", { headOid: "moved", changes: [file("other.ts")] }), row("/b")]))
    await press(screen.getByText("Look Again"))
    await press(screen.getByTestId("multi-commit-files-/a"))
    expect(screen.getByTitle("other.ts")).toBeInTheDocument()
    answers({ "/a": [{ step: "commit", state: "done", sha: "a" }] })
    await press(screen.getByTestId("multi-commit-start"))
    expect(mockRun.mock.calls[2][0]).toMatchObject({
      expected: { head: "moved" },
      paths: ["other.ts"],
    })
  })

  it("asks for a name and email, then commits that repository", async () => {
    answers({
      "/a": [
        { step: "commit", state: "failed", error: { kind: "identityRequired" } },
        { step: "commit", state: "done", sha: "a" },
      ],
      "/b": [{ step: "commit", state: "done", sha: "b" }],
    })
    render(ui([row("/a"), row("/b")]))
    write("multi-commit-message", "m")
    await press(screen.getByTestId("multi-commit-start"))
    await press(screen.getByText("Set Name and Email…"))
    await press(screen.getByText("identity of /a"))
    expect(mockRun).toHaveBeenCalledTimes(3)
    expect(
      within(screen.getByTestId("multi-commit-list")).getAllByTestId("multi-commit-state")
    ).toHaveLength(2)
  })
})
