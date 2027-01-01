import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { InteractiveRebaseDialog } from "./interactive-rebase-dialog"
import { useGitStore } from "@/stores/git/git-store"
import type { GitCommit } from "@cognia/plugin-contract/types/git/index"

const gitRebaseCommits = jest.fn<Promise<GitCommit[]>, [string, string]>()
jest.mock("@/lib/git/commands", () => ({
  gitRebaseCommits: (rp: string, base: string) => gitRebaseCommits(rp, base),
}))

function c(hash: string, summary: string): GitCommit {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    summary,
    body: "",
    authorName: "T",
    authorEmail: "t@e.com",
    authoredAtMs: 0,
    parents: [],
  }
}

function makeActions() {
  return { interactiveRebase: jest.fn().mockResolvedValue(undefined) }
}

beforeEach(() => {
  jest.clearAllMocks()
  act(() => useGitStore.setState({ status: { branch: "main" } as never }))
  gitRebaseCommits.mockResolvedValue([c("aaaaaaa1", "first"), c("bbbbbbb2", "second")])
})

describe("InteractiveRebaseDialog", () => {
  it("stays closed when base is null", () => {
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base={null}
        onOpenChange={() => {}}
        actions={makeActions()}
      />
    )
    expect(screen.queryByTestId("interactive-rebase-dialog")).not.toBeInTheDocument()
  })

  it("lists the commits in base..HEAD", async () => {
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="HEAD~2"
        onOpenChange={() => {}}
        actions={makeActions()}
      />
    )
    await waitFor(() => expect(gitRebaseCommits).toHaveBeenCalledWith("/r", "HEAD~2"))
    expect(await screen.findByTestId("irebase-row-aaaaaaa1")).toBeInTheDocument()
    expect(screen.getByTestId("irebase-row-bbbbbbb2")).toBeInTheDocument()
  })

  it("applies a plain pick plan in order", async () => {
    const actions = makeActions()
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="HEAD~2"
        onOpenChange={() => {}}
        actions={actions}
      />
    )
    await screen.findByTestId("irebase-row-aaaaaaa1")
    await act(async () => {
      fireEvent.click(screen.getByTestId("irebase-apply"))
    })
    expect(actions.interactiveRebase).toHaveBeenCalledWith(
      "HEAD~2",
      [
        { sha: "aaaaaaa1", action: "pick", message: undefined },
        { sha: "bbbbbbb2", action: "pick", message: undefined },
      ],
      {
        expected: { branch: "main", head: "bbbbbbb2" },
        expectedRootDir: "/r",
      }
    )
  })

  it("warns and disables apply when the range contains a merge commit", async () => {
    gitRebaseCommits.mockResolvedValueOnce([
      c("aaaaaaa1", "first"),
      { ...c("mmmmmmm2", "Merge branch 'feat'"), parents: ["aaaaaaa1", "ccccccc3"] },
    ])
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="HEAD~2"
        onOpenChange={() => {}}
        actions={makeActions()}
      />
    )
    expect(await screen.findByTestId("irebase-merge-warning")).toBeInTheDocument()
    expect(screen.getByTestId("irebase-apply")).toBeDisabled()
  })

  it("stays open when starting the rebase fails", async () => {
    const actions = makeActions()
    actions.interactiveRebase.mockResolvedValue({ kind: "dirtyWorkingTree", detail: "stash first" })
    const onOpenChange = jest.fn()
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="HEAD~2"
        onOpenChange={onOpenChange}
        actions={actions}
      />
    )
    await screen.findByTestId("irebase-row-aaaaaaa1")

    await act(async () => {
      fireEvent.click(screen.getByTestId("irebase-apply"))
    })

    expect(onOpenChange).not.toHaveBeenCalledWith(false)
    expect(screen.getByTestId("interactive-rebase-dialog")).toBeInTheDocument()
  })

  it("reorders rows before applying", async () => {
    const actions = makeActions()
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="HEAD~2"
        onOpenChange={() => {}}
        actions={actions}
      />
    )
    await screen.findByTestId("irebase-row-aaaaaaa1")
    fireEvent.click(screen.getByTestId("irebase-down-aaaaaaa1")) // move first down
    await act(async () => {
      fireEvent.click(screen.getByTestId("irebase-apply"))
    })
    const plan = actions.interactiveRebase.mock.calls[0][1]
    expect(plan.map((e: { sha: string }) => e.sha)).toEqual(["bbbbbbb2", "aaaaaaa1"])
  })

  it("includes the reword message when reword is selected", async () => {
    const user = userEvent.setup()
    const actions = makeActions()
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="HEAD~2"
        onOpenChange={() => {}}
        actions={actions}
      />
    )
    await screen.findByTestId("irebase-row-aaaaaaa1")
    // Switch the first row to reword via the native select (Radix Select needs
    // userEvent; here the trigger opens a listbox).
    await user.click(screen.getByTestId("irebase-action-aaaaaaa1"))
    await user.click(await screen.findByRole("option", { name: "reword" }))
    const input = await screen.findByTestId("irebase-message-aaaaaaa1")
    fireEvent.change(input, { target: { value: "reworded subject" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("irebase-apply"))
    })
    const plan = actions.interactiveRebase.mock.calls[0][1]
    expect(plan[0]).toEqual({ sha: "aaaaaaa1", action: "reword", message: "reworded subject" })
  })

  it("keeps the whole message when only the title is changed", async () => {
    const body = "Why it was needed.\n\nFixes: #42\nReviewed-by: T <t@e.com>"
    gitRebaseCommits.mockResolvedValue([{ ...c("aaaaaaa1", "first"), body }])
    const user = userEvent.setup()
    const actions = makeActions()
    render(
      <InteractiveRebaseDialog rootDir="/r" base="abc" onOpenChange={() => {}} actions={actions} />
    )
    await user.click(await screen.findByTestId("irebase-action-aaaaaaa1"))
    await user.click(await screen.findByRole("option", { name: "reword" }))
    const field = screen.getByTestId("irebase-message-aaaaaaa1")
    expect(field).toHaveValue(`first\n\n${body}`)
    fireEvent.change(field, { target: { value: `better title\n\n${body}` } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("irebase-apply"))
    })
    expect(actions.interactiveRebase.mock.calls[0][1][0].message).toBe(`better title\n\n${body}`)

    fireEvent.change(field, { target: { value: "  " } })
    expect(screen.getByTestId("irebase-apply")).toBeDisabled()
    expect(screen.getByRole("alert")).toHaveTextContent(/message/)
  })

  it("names the branch the list was read from, not the one checked out by then", async () => {
    const actions = makeActions()
    render(
      <InteractiveRebaseDialog rootDir="/r" base="abc" onOpenChange={() => {}} actions={actions} />
    )
    await screen.findByTestId("irebase-row-aaaaaaa1")
    act(() => useGitStore.setState({ status: { branch: "other" } as never }))
    await act(async () => {
      fireEvent.click(screen.getByTestId("irebase-apply"))
    })
    expect(actions.interactiveRebase.mock.calls[0][2]).toMatchObject({
      expected: { branch: "main" },
    })
  })

  it("disables apply when every commit is dropped", async () => {
    const user = userEvent.setup()
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="HEAD~2"
        onOpenChange={() => {}}
        actions={makeActions()}
      />
    )
    await screen.findByTestId("irebase-row-aaaaaaa1")
    for (const sha of ["aaaaaaa1", "bbbbbbb2"]) {
      await user.click(screen.getByTestId(`irebase-action-${sha}`))
      await user.click(await screen.findByRole("option", { name: "drop" }))
    }
    expect(screen.getByTestId("irebase-apply")).toBeDisabled()
  })

  it("disables apply when interactive rebase is unavailable", async () => {
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="HEAD~2"
        onOpenChange={() => {}}
        actions={{ ...makeActions(), can: () => false }}
      />
    )
    await screen.findByTestId("irebase-row-aaaaaaa1")
    expect(screen.getByTestId("irebase-apply")).toBeDisabled()
  })

  it("reports a failed todo read and keeps apply disabled", async () => {
    gitRebaseCommits.mockRejectedValueOnce(new Error("bad base"))
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="abc"
        onOpenChange={() => {}}
        actions={makeActions()}
      />
    )
    expect(await screen.findByTestId("irebase-load-error")).toHaveTextContent("bad base")
    expect(screen.getByTestId("irebase-apply")).toBeDisabled()
    fireEvent.click(screen.getByTestId("irebase-load-error-retry"))
    expect(await screen.findByTestId("irebase-row-aaaaaaa1")).toBeInTheDocument()
  })

  it("says it is loading before the todo list arrives", () => {
    gitRebaseCommits.mockReturnValueOnce(new Promise(() => {}))
    render(
      <InteractiveRebaseDialog
        rootDir="/r"
        base="abc"
        onOpenChange={() => {}}
        actions={makeActions()}
      />
    )
    expect(screen.getByTestId("irebase-loading")).toBeInTheDocument()
  })
})
