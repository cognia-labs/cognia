/** @jest-environment jsdom */

/**
 * The list's own behaviour lives here. `stack-panel.test.tsx` exercises the
 * same component through the Sheet and keeps the wiring covered end to end,
 * so this file asserts only what is true of the list ITSELF: that it is inert
 * until it is the surface on screen, and that a host can size it.
 *
 * That distinction is the reason for the split. A navigator section and a
 * Sheet both mount this, and a mounted-but-hidden list that still fetched
 * would run the stack validation twice on every panel render.
 */

import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"

const denied = new Set<string>()
jest.mock("@/hooks/git/use-git-can", () => ({
  useGitCan: () => (command: string) => !denied.has(command),
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))

import type { Stack } from "@/lib/stack/model"
import type { RestackStackResult } from "@/lib/stack/restack"
import type {
  GitBranch,
  GitPendingRestack,
  GitStackLayerState,
} from "@cognia/plugin-contract/types/git/index"

import { StackList } from "./stack-list"

const STACK: Stack = {
  id: "stack:me/b",
  repositoryRoot: "/repos/app",
  trunk: "main",
  model: "branchPerLayer",
  layers: [
    { id: "me/a", branch: "me/a", title: "me/a", order: 0 },
    { id: "me/b", branch: "me/b", title: "me/b", order: 1 },
  ],
}

function makeBranch(name: string, over: Partial<GitBranch> = {}): GitBranch {
  return {
    name,
    isCurrent: false,
    isRemote: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    checkedOutIn: null,
    checkoutLocked: false,
    ...over,
  }
}

const BRANCHES = [makeBranch("main"), makeBranch("me/a", { isCurrent: true }), makeBranch("me/b")]

function state(over: Partial<GitStackLayerState> & { branch: string }): GitStackLayerState {
  return { parent: null, head: "0".repeat(40), containsParent: true, checkedOutIn: null, ...over }
}

function deps(over: Record<string, unknown> = {}) {
  return {
    discover: jest.fn(async () => ({ stacks: [STACK], loops: [] as string[][] })),
    pending: jest.fn(async (): Promise<GitPendingRestack | null> => null),
    resume: jest.fn(async () => ({ method: "replay", updates: [], conflict: null })),
    abandon: jest.fn(async () => {}),
    validate: jest.fn(async () => [
      state({ branch: "me/a", parent: "main" }),
      state({ branch: "me/b", parent: "me/a" }),
    ]),
    restack: jest.fn(async (): Promise<RestackStackResult> => ({
      status: "upToDate",
      verdict: { ok: true, problems: [], remedy: "none" },
    })),
    setParent: jest.fn(async () => {}),
    history: jest.fn(async () => [] as Array<[string, string]>),
    revert: jest.fn(async () => "0".repeat(40)),
    ...over,
  }
}

function renderList(
  active: boolean,
  className?: string,
  over: Record<string, unknown> = {},
  extra: Record<string, unknown> = {}
) {
  const injected = deps(over)
  const { container } = render(
    <StackList
      active={active}
      rootDir="/repos/app"
      branches={BRANCHES}
      deps={injected as never}
      identity={async () => ({ name: "Ada Lovelace", email: "ada@example.com" })}
      {...(className ? { className } : {})}
      {...extra}
    />
  )
  return { injected, container }
}

beforeEach(() => {
  denied.clear()
  jest.clearAllMocks()
})

describe("StackList", () => {
  it("renders the chain when it is the surface on screen", async () => {
    renderList(true)
    await waitFor(() => expect(screen.getByTestId("stack-stack:me/b")).toBeInTheDocument())
    const layers = screen.getByTestId("stack-stack:me/b").querySelectorAll("li")
    expect(layers[0]).toHaveTextContent("me/a")
    expect(layers[1]).toHaveTextContent("me/b")
  })

  /**
   * Both hosts mount this. A hidden one that still read would run discovery
   * and validation, which shell out to git, on every render of the panel
   * beside it.
   */
  it("reads nothing while it is not the surface on screen", async () => {
    const { injected } = renderList(false)
    await waitFor(() => expect(screen.queryByTestId("stack-stack:me/b")).not.toBeInTheDocument())
    expect(injected.discover).not.toHaveBeenCalled()
    expect(injected.validate).not.toHaveBeenCalled()
  })

  it("lets a host size its scroll container", () => {
    const { container } = renderList(true, "h-[20rem]")
    expect(container.querySelector(".h-\\[20rem\\]")).not.toBeNull()
  })

  it("says the stacks could not be read, and reads again when asked", async () => {
    const discover = jest
      .fn()
      .mockRejectedValueOnce(new Error("git timed out"))
      .mockResolvedValue({ stacks: [STACK], loops: [] })
    renderList(true, undefined, { discover })
    const failure = await screen.findByTestId("stack-read-error")
    expect(failure).toHaveTextContent("git timed out")
    // "No stacks recorded" would be a claim nobody checked.
    expect(screen.queryByTestId("stack-panel-empty")).not.toBeInTheDocument()

    await userEvent.click(within(failure).getByRole("button", { name: "Try again" }))
    expect(await screen.findByTestId("stack-stack:me/b")).toBeInTheDocument()
    expect(screen.queryByTestId("stack-read-error")).not.toBeInTheDocument()
  })

  it("says the layers could not be read instead of calling them missing", async () => {
    renderList(true, undefined, {
      validate: jest.fn(async () => {
        throw new Error("index locked")
      }),
    })
    expect(await screen.findByTestId("stack-row-error")).toHaveTextContent("index locked")
    expect(screen.queryByTestId("stack-problems-stack:me/b")).not.toBeInTheDocument()
    expect(screen.getByTestId("stack-publish-stack:me/b")).toBeDisabled()
    expect(screen.getByTestId("stack-land-stack:me/b")).toBeDisabled()
  })

  it("lists branches that sit on each other, with the way out", async () => {
    const { injected } = renderList(true, undefined, {
      discover: jest.fn(async () => ({ stacks: [], loops: [["me/x", "me/y"]] })),
    })
    const loop = await screen.findByTestId("stack-loop")
    expect(loop).toHaveTextContent("me/x")
    await userEvent.click(within(loop).getByTestId("stack-unstack-me/y"))
    await waitFor(() => expect(injected.setParent).toHaveBeenCalledWith("/repos/app", "me/y", null))
  })

  it("reports an unstack that failed", async () => {
    renderList(true, undefined, {
      setParent: jest.fn(async () => {
        throw new Error("config is locked")
      }),
    })
    await userEvent.click(await screen.findByTestId("stack-unstack-me/b"))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("config is locked"))
    )
  })

  describe("a restack that stopped on a conflict", () => {
    const PENDING: GitPendingRestack = {
      onto: "abc123",
      branches: ["me/a", "me/b"],
      branch: "me/b",
      worktree: "/tmp/restack",
      unresolved: ["src/a.ts"],
    }

    it("says where to resolve it, and waits until that is done", async () => {
      renderList(true, undefined, { pending: jest.fn(async () => PENDING) })
      const notice = await screen.findByTestId("stack-pending")
      expect(notice).toHaveTextContent("/tmp/restack")
      expect(notice).toHaveTextContent("src/a.ts")
      expect(screen.getByTestId("stack-pending-continue")).toBeDisabled()
    })

    it("continues once every conflict is resolved", async () => {
      const ready = { ...PENDING, unresolved: [] }
      const { injected } = renderList(true, undefined, { pending: jest.fn(async () => ready) })
      await userEvent.click(await screen.findByTestId("stack-pending-continue"))
      await waitFor(() => expect(injected.resume).toHaveBeenCalledWith("/repos/app", ready))
    })

    it("throws the resolved work away only after asking", async () => {
      const { injected } = renderList(true, undefined, { pending: jest.fn(async () => PENDING) })
      await userEvent.click(await screen.findByTestId("stack-pending-abandon"))
      expect(await screen.findByRole("alertdialog")).toHaveTextContent("/tmp/restack")
      expect(injected.abandon).not.toHaveBeenCalled()
      await userEvent.click(screen.getByTestId("stack-pending-abandon-confirm"))
      await waitFor(() => expect(injected.abandon).toHaveBeenCalledWith("/repos/app"))
    })
  })

  it("offers the earlier tip as a branch when the undo is refused", async () => {
    const ref = "refs/cognia/stack-history/me/b/1700"
    const createBranch = jest.fn(async () => {})
    renderList(
      true,
      undefined,
      {
        history: jest.fn(async (_root: string, branch: string) =>
          branch === "me/b" ? [[ref, "a".repeat(40)]] : []
        ),
        revert: jest.fn(async () => {
          throw new Error("me/b has moved since")
        }),
      },
      { createBranch }
    )
    await userEvent.click(await screen.findByTestId("stack-undo-me/b"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    const [message, options] = (toast.error as jest.Mock).mock.calls[0]
    expect(message).toContain("me/b has moved since")
    options.action.onClick()
    await waitFor(() =>
      expect(createBranch).toHaveBeenCalledWith("/repos/app", "me/b-before-restack", false, ref)
    )
  })

  it("offers only what this client may do", async () => {
    denied.add("git_stack_push")
    renderList(true)
    expect(await screen.findByTestId("stack-publish-stack:me/b")).toBeDisabled()
    expect(screen.getByTestId("stack-land-stack:me/b")).toBeDisabled()
    expect(screen.getByTestId("stack-unstack-me/b")).toBeEnabled()
  })
})
