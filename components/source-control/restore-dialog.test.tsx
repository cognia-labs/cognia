import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { RestoreDialog } from "./restore-dialog"
import type { GitRef } from "@cognia/plugin-contract/types/git/index"

const gitRefs = jest.fn<Promise<GitRef[]>, [string]>()
jest.mock("@/lib/git/commands", () => ({
  gitRefs: (rp: string) => gitRefs(rp),
}))

const WORKTREE = { path: "a.ts", staged: false }
const STAGED = { path: "a.ts", staged: true }

function makeActions() {
  return { restore: jest.fn().mockResolvedValue(undefined) }
}

beforeEach(() => {
  jest.clearAllMocks()
  gitRefs.mockResolvedValue([
    { name: "main", kind: "branch", targetHash: "a" },
    { name: "v1", kind: "tag", targetHash: "b" },
  ])
})

describe("RestoreDialog", () => {
  it("stays closed when path is null", () => {
    render(
      <RestoreDialog rootDir="/r" target={null} onOpenChange={() => {}} actions={makeActions()} />
    )
    expect(screen.queryByTestId("restore-dialog")).not.toBeInTheDocument()
  })

  it("opens for a path and loads source refs", async () => {
    render(
      <RestoreDialog
        rootDir="/r"
        target={WORKTREE}
        onOpenChange={() => {}}
        actions={makeActions()}
      />
    )
    expect(await screen.findByTestId("restore-dialog")).toBeInTheDocument()
    await waitFor(() => expect(gitRefs).toHaveBeenCalledWith("/r"))
  })

  it("restores from HEAD by default", async () => {
    const actions = makeActions()
    render(
      <RestoreDialog rootDir="/r" target={WORKTREE} onOpenChange={() => {}} actions={actions} />
    )
    await screen.findByTestId("restore-dialog")
    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm"))
    })
    expect(actions.restore).toHaveBeenCalledWith(
      ["a.ts"],
      { staged: false, worktree: true, source: "HEAD" },
      "/r"
    )
  })

  it("opened from a staged row, replaces the staged copy and not the file on disk", async () => {
    const actions = makeActions()
    render(<RestoreDialog rootDir="/r" target={STAGED} onOpenChange={() => {}} actions={actions} />)
    expect(await screen.findByTestId("restore-layer-index")).toBeChecked()
    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm"))
    })
    expect(actions.restore).toHaveBeenCalledWith(
      ["a.ts"],
      { staged: true, worktree: false, source: "HEAD" },
      "/r"
    )
  })

  it("replaces both copies only when asked to", async () => {
    const actions = makeActions()
    render(<RestoreDialog rootDir="/r" target={STAGED} onOpenChange={() => {}} actions={actions} />)
    fireEvent.click(await screen.findByTestId("restore-layer-both"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm"))
    })
    expect(actions.restore).toHaveBeenCalledWith(
      ["a.ts"],
      { staged: true, worktree: true, source: "HEAD" },
      "/r"
    )
  })

  it("starts over for the next file", async () => {
    const props = { rootDir: "/r", onOpenChange: () => {}, actions: makeActions() }
    const { rerender } = render(<RestoreDialog {...props} target={STAGED} />)
    fireEvent.click(await screen.findByTestId("restore-layer-both"))
    rerender(<RestoreDialog {...props} target={null} />)
    rerender(<RestoreDialog {...props} target={WORKTREE} />)
    expect(await screen.findByTestId("restore-layer-worktree")).toBeChecked()
  })

  it("restores from a chosen source ref", async () => {
    const actions = makeActions()
    render(
      <RestoreDialog rootDir="/r" target={WORKTREE} onOpenChange={() => {}} actions={actions} />
    )
    await screen.findByTestId("restore-dialog")
    fireEvent.change(screen.getByTestId("restore-source-input"), { target: { value: "v1" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm"))
    })
    expect(actions.restore).toHaveBeenCalledWith(
      ["a.ts"],
      { staged: false, worktree: true, source: "v1" },
      "/r"
    )
  })

  it("closes if the active repository changes while the restore dialog is open", async () => {
    const actions = makeActions()
    const { rerender } = render(
      <RestoreDialog rootDir="/r1" target={WORKTREE} onOpenChange={() => {}} actions={actions} />
    )
    expect(await screen.findByTestId("restore-dialog")).toBeInTheDocument()
    rerender(
      <RestoreDialog rootDir="/r2" target={WORKTREE} onOpenChange={() => {}} actions={actions} />
    )
    expect(screen.queryByTestId("restore-dialog")).not.toBeInTheDocument()
    expect(actions.restore).not.toHaveBeenCalled()
  })

  it("closes after a successful restore", async () => {
    const onOpenChange = jest.fn()
    render(
      <RestoreDialog
        rootDir="/r"
        target={WORKTREE}
        onOpenChange={onOpenChange}
        actions={makeActions()}
      />
    )
    await screen.findByTestId("restore-dialog")
    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm"))
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("stays open after a failed restore so the source can be corrected", async () => {
    const actions = makeActions()
    actions.restore.mockResolvedValue({ kind: "notFound", detail: "unknown revision" })
    const onOpenChange = jest.fn()
    render(
      <RestoreDialog rootDir="/r" target={WORKTREE} onOpenChange={onOpenChange} actions={actions} />
    )
    await screen.findByTestId("restore-dialog")

    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm"))
    })

    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(screen.getByTestId("restore-dialog")).toBeInTheDocument()
  })

  it("disables restore when the exact command is unavailable", async () => {
    render(
      <RestoreDialog
        rootDir="/r"
        target={WORKTREE}
        onOpenChange={() => {}}
        actions={{ ...makeActions(), can: () => false }}
      />
    )
    expect(await screen.findByTestId("restore-confirm")).toBeDisabled()
  })

  it("keeps restore usable when the ref suggestions fail, and says so", async () => {
    gitRefs.mockRejectedValueOnce(new Error("refs unavailable"))
    const actions = makeActions()
    render(
      <RestoreDialog rootDir="/r" target={WORKTREE} onOpenChange={() => {}} actions={actions} />
    )
    expect(await screen.findByTestId("restore-refs-error")).toHaveTextContent("refs unavailable")
    await act(async () => {
      fireEvent.click(screen.getByTestId("restore-confirm"))
    })
    expect(actions.restore).toHaveBeenCalledWith(
      ["a.ts"],
      { staged: false, worktree: true, source: "HEAD" },
      "/r"
    )
  })
})
