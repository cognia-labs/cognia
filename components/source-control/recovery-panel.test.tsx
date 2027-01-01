jest.mock("@/lib/git/commands", () => ({ gitRecoveryList: jest.fn(), gitReflog: jest.fn() }))

import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { gitRecoveryList, gitReflog } from "@/lib/git/commands"
import type { GitRecoveryEntry, GitReflogEntry } from "@cognia/plugin-contract/types/git/index"
import { RecoveryPanel } from "./recovery-panel"

const listMock = jest.mocked(gitRecoveryList)
const reflogMock = jest.mocked(gitReflog)

function kept(id: string, extra: Partial<GitRecoveryEntry>): GitRecoveryEntry {
  return {
    id,
    kind: "discard",
    createdAtMs: Date.now() - 60_000,
    expiresAtMs: Date.now() + 86_400_000,
    rootDir: "/r",
    branch: "main",
    oid: null,
    subject: null,
    files: [],
    ...extra,
  }
}

const place = (oid: string, subject: string | null = "a commit"): GitReflogEntry => ({
  oid,
  action: "reset: moving to HEAD~1",
  subject,
  atMs: Date.now() - 5_000,
})

function makeActions() {
  return {
    restoreDiscarded: jest.fn(async (_id: string, _paths?: string[]): Promise<null> => null),
    dropRecovery: jest.fn(async (): Promise<null> => null),
    createBranch: jest.fn(async (): Promise<null> => null),
  }
}

async function open(
  actions: ReturnType<typeof makeActions> & { can?: (command: string) => boolean } = makeActions(),
  onPickCommit?: (sha: string) => void
) {
  render(
    <RecoveryPanel
      open
      onOpenChange={() => {}}
      rootDir="/r"
      actions={actions}
      onPickCommit={onPickCommit}
    />
  )
  await act(async () => {})
}

const click = (id: string) => act(async () => void fireEvent.click(screen.getByTestId(id)))

beforeEach(() => {
  listMock.mockReset().mockResolvedValue([])
  reflogMock.mockReset().mockResolvedValue([])
})

describe("RecoveryPanel", () => {
  it("puts discarded files back, all or one, and reads the list again", async () => {
    listMock.mockResolvedValue([
      kept("1", {
        files: [
          { path: "a.ts", kind: "modified" },
          { path: "b.ts", kind: "untracked" },
        ],
      }),
    ])
    const actions = makeActions()
    await open(actions)
    await click("recovery-files-1")
    await click("recovery-restore-file-b.ts")
    expect(actions.restoreDiscarded).toHaveBeenLastCalledWith("1", ["b.ts"])
    await click("recovery-restore-1")
    expect(actions.restoreDiscarded).toHaveBeenLastCalledWith("1", undefined)
    expect(listMock).toHaveBeenCalledTimes(3)
  })

  it("brings a deleted branch back under its name, at its last commit", async () => {
    listMock.mockResolvedValue([
      kept("2", {
        kind: "branchDelete",
        branch: "topic",
        oid: "abcdef1234",
        subject: "last work",
      }),
    ])
    const actions = makeActions()
    await open(actions)
    expect(screen.getByTestId("recovery-entry-2")).toHaveTextContent("last work")
    expect(screen.queryByTestId("recovery-restore-2")).not.toBeInTheDocument()
    await click("recovery-branch-abcdef1")
    expect(screen.getByTestId("recovery-branch-name-abcdef1")).toHaveValue("topic")
    await act(
      async () =>
        void fireEvent.submit(screen.getByTestId("recovery-branch-name-abcdef1").closest("form")!)
    )
    expect(actions.createBranch).toHaveBeenCalledWith("topic", false, "abcdef1234")
    expect(screen.queryByTestId("recovery-branch-name-abcdef1")).not.toBeInTheDocument()
  })

  it("keeps the name on screen when the branch could not be created", async () => {
    listMock.mockResolvedValue([kept("3", { kind: "reset", oid: "1234567890" })])
    const actions = makeActions()
    actions.createBranch.mockResolvedValue({ kind: "commandFailed" } as never)
    await open(actions)
    await click("recovery-branch-1234567")
    await click("recovery-branch-create-1234567")
    expect(screen.getByTestId("recovery-branch-name-1234567")).toHaveValue("recovered-1234567")
  })

  it("puts a dropped stash back on the list", async () => {
    listMock.mockResolvedValue([kept("4", { kind: "stashDrop", oid: "9", subject: "On main: x" })])
    const actions = makeActions()
    await open(actions)
    await click("recovery-restore-4")
    expect(actions.restoreDiscarded).toHaveBeenCalledWith("4", undefined)
  })

  it("asks before deleting a copy for good", async () => {
    listMock.mockResolvedValue([kept("5", { files: [{ path: "a", kind: "modified" }] })])
    const actions = makeActions()
    await open(actions)
    await click("recovery-forget-5")
    expect(actions.dropRecovery).not.toHaveBeenCalled()
    await click("recovery-forget-action")
    expect(actions.dropRecovery).toHaveBeenCalledWith("5")
  })

  it("names the worktree an entry came from when it is not this one", async () => {
    listMock.mockResolvedValue([kept("6", { rootDir: "/work/trees/topic" })])
    await open()
    expect(screen.getByTestId("recovery-entry-6")).toHaveTextContent("topic")
  })

  it("shows where HEAD has been, opens a commit and can branch from it", async () => {
    reflogMock.mockResolvedValue([place("aaaaaaaaaa", "left behind"), place("bbbbbbbbbb", null)])
    const onPick = jest.fn()
    const actions = makeActions()
    await open(actions, onPick)
    await click("recovery-show-aaaaaaa")
    expect(onPick).toHaveBeenCalledWith("aaaaaaaaaa")
    await click("recovery-branch-aaaaaaa")
    await click("recovery-branch-create-aaaaaaa")
    expect(actions.createBranch).toHaveBeenCalledWith("recovered-aaaaaaa", false, "aaaaaaaaaa")
    // A commit Git has already removed has nothing to open or to branch from.
    const [, gone] = screen.getAllByTestId("recovery-place")
    expect(within(gone).queryByRole("button")).not.toBeInTheDocument()
  })

  it("reads further back on request", async () => {
    reflogMock.mockImplementation(async (_root, max) =>
      Array.from({ length: Math.min(max, 70) }, (_, i) => place(`${i}`.padStart(8, "0")))
    )
    await open()
    await click("recovery-more")
    expect(reflogMock).toHaveBeenLastCalledWith("/r", 100)
    expect(screen.getAllByTestId("recovery-place")).toHaveLength(70)
    expect(screen.queryByTestId("recovery-more")).not.toBeInTheDocument()
  })

  it("keeps the two reads apart: one failing does not hide the other", async () => {
    listMock.mockRejectedValue(new Error("no store"))
    reflogMock.mockResolvedValue([place("aaaaaaaaaa")])
    await open()
    expect(screen.getByTestId("recovery-kept-error")).toHaveTextContent("no store")
    expect(screen.getAllByTestId("recovery-place")).toHaveLength(1)
  })

  it("only shows when this device may not change anything", async () => {
    listMock.mockResolvedValue([kept("7", { files: [{ path: "a", kind: "modified" }] })])
    reflogMock.mockResolvedValue([place("aaaaaaaaaa")])
    await open({ ...makeActions(), can: () => false })
    expect(screen.getByTestId("recovery-restore-7")).toBeDisabled()
    expect(screen.getByTestId("recovery-forget-7")).toBeDisabled()
    expect(screen.getByTestId("recovery-branch-aaaaaaa")).toBeDisabled()
  })

  it("reads nothing while closed", () => {
    render(
      <RecoveryPanel open={false} onOpenChange={() => {}} rootDir="/r" actions={makeActions()} />
    )
    expect(listMock).not.toHaveBeenCalled()
  })
})
