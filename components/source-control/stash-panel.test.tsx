jest.mock("./stash-preview", () => ({
  StashPreview: ({ entry }: { entry: { oid: string } }) => (
    <div data-testid="stash-preview-stub">{entry.oid}</div>
  ),
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import { StashPanel } from "./stash-panel"
import type { GitStashEntry } from "@cognia/plugin-contract/types/git/index"

const stashes: GitStashEntry[] = [
  { index: 0, oid: "0000aaaa", message: "WIP on main: abc tweak", branch: "main" },
  { index: 1, oid: "1111bbbb", message: "WIP on dev: def fix", branch: "dev" },
]

function makeActions() {
  return {
    stashPush: jest.fn().mockResolvedValue(undefined),
    stashPop: jest.fn().mockResolvedValue(undefined),
    stashApply: jest.fn().mockResolvedValue(undefined),
    stashDrop: jest.fn().mockResolvedValue(undefined),
    restore: jest.fn().mockResolvedValue(undefined),
  }
}

describe("StashPanel", () => {
  it("pushes a stash with message + options", async () => {
    const actions = makeActions()
    render(<StashPanel open rootDir="/r" onOpenChange={() => {}} stashes={[]} actions={actions} />)
    fireEvent.change(screen.getByTestId("stash-message"), { target: { value: "wip" } })
    fireEvent.click(screen.getByTestId("stash-untracked"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("stash-push"))
    })
    expect(actions.stashPush).toHaveBeenCalledWith({
      message: "wip",
      includeUntracked: true,
      keepIndex: false,
    })
  })

  it("keeps the stash message when the backend rejects the push", async () => {
    const actions = makeActions()
    actions.stashPush.mockResolvedValue({ kind: "commandFailed", detail: "nothing to stash" })
    render(<StashPanel open rootDir="/r" onOpenChange={() => {}} stashes={[]} actions={actions} />)
    fireEvent.change(screen.getByTestId("stash-message"), { target: { value: "keep this" } })

    await act(async () => {
      fireEvent.click(screen.getByTestId("stash-push"))
    })

    expect(screen.getByTestId("stash-message")).toHaveValue("keep this")
  })

  it("pops and applies the entry that was shown, by its commit", () => {
    const actions = makeActions()
    render(
      <StashPanel open rootDir="/r" onOpenChange={() => {}} stashes={stashes} actions={actions} />
    )
    fireEvent.click(screen.getByTestId("stash-pop-0"))
    expect(actions.stashPop).toHaveBeenCalledWith(0, "0000aaaa")
    fireEvent.click(screen.getByTestId("stash-apply-1"))
    expect(actions.stashApply).toHaveBeenCalledWith(1, "1111bbbb")
  })

  it("asks before dropping, and drops the entry it asked about", () => {
    const actions = makeActions()
    const view = render(
      <StashPanel open rootDir="/r" onOpenChange={() => {}} stashes={stashes} actions={actions} />
    )
    fireEvent.click(screen.getByTestId("stash-drop-0"))
    expect(actions.stashDrop).not.toHaveBeenCalled()
    expect(screen.getByTestId("stash-drop-confirm")).toHaveTextContent("WIP on main: abc tweak")
    // Somebody pushes a stash meanwhile: number 0 is another entry now.
    view.rerender(
      <StashPanel
        open
        rootDir="/r"
        onOpenChange={() => {}}
        stashes={[{ index: 0, oid: "2222cccc", message: "newer", branch: "main" }]}
        actions={actions}
      />
    )
    fireEvent.click(screen.getByTestId("stash-drop-confirm-action"))
    expect(actions.stashDrop).toHaveBeenCalledWith(0, "0000aaaa")
  })

  it("opens an entry to what it holds", () => {
    render(
      <StashPanel
        open
        rootDir="/r"
        onOpenChange={() => {}}
        stashes={stashes}
        actions={makeActions()}
      />
    )
    expect(screen.queryByTestId("stash-preview-stub")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("stash-open-1"))
    expect(screen.getByTestId("stash-preview-stub")).toHaveTextContent("1111bbbb")
  })

  it("shows empty state with no stashes", () => {
    render(
      <StashPanel open rootDir="/r" onOpenChange={() => {}} stashes={[]} actions={makeActions()} />
    )
    expect(screen.getByTestId("stash-panel")).toBeInTheDocument()
  })

  it("disables every unavailable stash mutation", () => {
    render(
      <StashPanel
        open
        rootDir="/r"
        onOpenChange={() => {}}
        stashes={stashes}
        actions={{ ...makeActions(), can: () => false }}
      />
    )
    expect(screen.getByTestId("stash-push")).toBeDisabled()
    expect(screen.getByTestId("stash-pop-0")).toBeDisabled()
    expect(screen.getByTestId("stash-apply-0")).toBeDisabled()
    expect(screen.getByTestId("stash-drop-0")).toBeDisabled()
  })
})
