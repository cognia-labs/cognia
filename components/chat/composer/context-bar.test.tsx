/** @jest-environment jsdom */
import { WebStatusProvider } from "@/components/shell/web-status"

jest.mock("@/components/shell/use-bar-layout", () => ({
  useBarLayout: () => ({
    resolved: {
      zones: {
        start: [{ id: "connectivity" }],
        center: [{ id: "runStatus" }],
        end: [],
      },
    },
  }),
}))
jest.mock("@/components/desktop/status-bar-zone", () => ({
  StatusBarZone: ({ items }: { items: { id: string }[] }) =>
    items.map(({ id }) => <span key={id} data-testid={`segment-${id}`} />),
}))
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { useState } from "react"

import { ContextBar } from "./context-bar"
import type { NewChatExecutionSelection } from "@/components/chat/new-chat-execution-picker"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

const gitBranches = jest.fn()
const gitRefs = jest.fn()
const gitCheckoutBranch = jest.fn()

// `gitCheckoutBranch` is mocked only to prove the bar never calls it: a branch
// pick is a draft field, applied at send (`useDraftCheckout`).
jest.mock("@/lib/git/commands", () => ({
  gitBranches: (...a: unknown[]) => gitBranches(...a),
  gitRefs: (...a: unknown[]) => gitRefs(...a),
  gitCheckoutBranch: (...a: unknown[]) => gitCheckoutBranch(...a),
}))

let mockEnvironments: ProjectEnvironment[] = []
let mockDefaultEnvironmentId: string | null = null
const mockAskedFor: (string | undefined)[] = []
jest.mock("@/hooks/workspace/use-project-environments", () => ({
  useProjectEnvironments: (projectId: string | undefined) => {
    mockAskedFor.push(projectId)
    return {
      status: "ready",
      environments: mockEnvironments,
      defaultEnvironmentId: mockDefaultEnvironmentId,
      retry: jest.fn(),
    }
  },
}))

// Which conversations count as running in the checkout is the hook's suite.
let mockLocalPeers = 0
const mockPeersRoots: (string | undefined)[] = []
jest.mock("@/hooks/chat/use-local-checkout-peers", () => ({
  useLocalCheckoutPeers: (root: string | undefined) => {
    mockPeersRoots.push(root)
    return mockLocalPeers
  },
}))

const EXEC: NewChatExecutionSelection = {
  location: "managedWorktree",
  base: { kind: "workingState" },
}

const PROJECT = {
  id: "p1",
  name: "Backend",
  roots: [{ id: "r1", path: "/repo", isPrimary: true }],
} as unknown as Project

const MULTI_ROOT = {
  id: "p1",
  name: "Backend",
  roots: [
    { id: "r1", path: "/repo/app", isPrimary: true, label: "app" },
    { id: "r2", path: "/repo/api", label: "api" },
  ],
} as unknown as Project

function Harness({
  project = PROJECT,
  initial = EXEC,
  onChange,
}: {
  project?: Project
  initial?: NewChatExecutionSelection
  onChange?: (value: NewChatExecutionSelection) => void
}) {
  const [execution, setExecution] = useState(initial)
  return (
    <ContextBar
      execution={execution}
      onExecutionChange={(value) => {
        onChange?.(value)
        setExecution(value)
      }}
      project={project}
    />
  )
}

async function renderBar(props?: Parameters<typeof Harness>[0]) {
  let result!: ReturnType<typeof render>
  await act(async () => {
    result = render(<Harness {...props} />)
  })
  return result
}

const branch = (name: string, isCurrent = false) => ({
  name,
  isCurrent,
  isRemote: false,
})

const env = (id: string, name: string, isEnabled = true): ProjectEnvironment => ({
  id,
  projectId: "p1",
  name,
  isEnabled,
  setupScript: { default: "echo ok" },
  actions: [],
  variables: {},
  keyringReferences: [],
  revision: 1,
  updatedAt: 0,
  createdAt: 0,
})

beforeEach(() => {
  localStorage.clear()
  jest.clearAllMocks()
  mockLocalPeers = 0
  mockPeersRoots.length = 0
  gitBranches.mockResolvedValue([branch("main", true), branch("dev")])
  gitRefs.mockResolvedValue([
    { name: "v1.0", kind: "tag" },
    { name: "origin/main", kind: "remote" },
  ])
  gitCheckoutBranch.mockResolvedValue(undefined)
  mockEnvironments = []
  mockDefaultEnvironmentId = null
  mockAskedFor.length = 0
})

describe("ContextBar", () => {
  it("fuses onto the borderless card by fill and an inset ring, not a border", async () => {
    const { container } = await renderBar()
    const bar = screen.getByTestId("context-bar")
    expect(bar).toHaveClass("bg-card/80")
    expect(bar.className).not.toMatch(/(^|\s)border(\s|-)/)
    const css = container.querySelector("style")?.textContent ?? ""
    expect(css).toContain("[data-ctxbar-fused]{--ctxbar-edge:")
    expect(css).toMatch(/:focus-within \[data-ctxbar-fused\]\{[^}]*0 -4px 0 0 var\(--ctxbar-halo\)/)
  })

  it("renders repository · worktree tokens fused on the composer's top edge", async () => {
    await renderBar()
    const bar = screen.getByTestId("context-bar")
    expect(within(bar).getByTestId("ctxbar-repo")).toBeInTheDocument()
    expect(within(bar).getByTestId("ctxbar-worktree")).toBeInTheDocument()
    // IM notify is a flag on the conversation, in the composer's More
    // (ADR-0270 §6), not a token of where it runs.
    expect(within(bar).queryByTestId("im-notify-control")).not.toBeInTheDocument()
    // Repository sits left of the worktree token.
    const repo = within(bar).getByTestId("ctxbar-repo")
    const worktree = within(bar).getByTestId("ctxbar-worktree")
    expect(repo.compareDocumentPosition(worktree) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("leads with the workspace name, read-only, ahead of every execution token", async () => {
    await renderBar()
    const bar = screen.getByTestId("context-bar")
    const workspace = within(bar).getByTestId("ctxbar-workspace")
    expect(workspace).toHaveTextContent("Backend")
    expect(workspace).toHaveAttribute("title", "Backend")
    // A name, not a door: switching workspaces is the rail's job.
    expect(workspace.tagName).toBe("SPAN")
    expect(within(workspace).queryByRole("button")).not.toBeInTheDocument()
    expect(bar.querySelector("button, [data-testid]")).toBe(workspace)
    expect(
      workspace.compareDocumentPosition(within(bar).getByTestId("ctxbar-repo")) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("keeps the workspace name when the workspace has no folder yet", async () => {
    await renderBar({ project: { id: "p1", name: "Scratch", roots: [] } as unknown as Project })
    const workspace = screen.getByTestId("ctxbar-workspace")
    expect(workspace).toHaveTextContent("Scratch")
    expect(
      workspace.compareDocumentPosition(screen.getByTestId("ctxbar-open-folder")) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("names no workspace when there is none", async () => {
    await act(async () => {
      render(<ContextBar execution={EXEC} onExecutionChange={jest.fn()} />)
    })
    expect(screen.getByTestId("ctxbar-workspace")).toHaveTextContent("No active workspace")
  })

  it("hides the environment token when the workspace defines none", async () => {
    await renderBar()
    expect(screen.queryByTestId("ctxbar-env")).not.toBeInTheDocument()
  })

  it("offers the default, none and the environments, and writes the pick into the selection", async () => {
    mockEnvironments = [env("e1", "Full dev"), env("e2", "Minimal"), env("e3", "Old", false)]
    mockDefaultEnvironmentId = "e1"
    const onChange = jest.fn()
    await renderBar({ onChange })
    expect(mockAskedFor).toContain("p1")
    expect(screen.getByTestId("ctxbar-env")).toHaveTextContent("Default · Full dev")
    fireEvent.click(screen.getByTestId("ctxbar-env"))
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Default · Full dev",
      "No environment",
      "Full dev",
      "Minimal",
    ])
    fireEvent.click(screen.getByText("Minimal"))
    expect(screen.getByTestId("ctxbar-env")).toHaveTextContent("Minimal")
    expect(onChange).toHaveBeenLastCalledWith({
      ...EXEC,
      environment: { kind: "environment", environmentId: "e2" },
    })
  })

  it("writes working without an environment as a choice of its own", async () => {
    mockEnvironments = [env("e1", "Full dev")]
    const onChange = jest.fn()
    await renderBar({ onChange })
    fireEvent.click(await screen.findByTestId("ctxbar-env"))
    fireEvent.click(await screen.findByText("No environment"))
    expect(screen.getByTestId("ctxbar-env")).toHaveTextContent("No environment")
    expect(onChange).toHaveBeenLastCalledWith({ ...EXEC, environment: { kind: "none" } })
  })

  it("keeps showing a chosen environment that is gone, so it can be corrected", async () => {
    // It must not be hidden: the choice still goes into the new conversation.
    await renderBar({
      initial: { ...EXEC, environment: { kind: "environment", environmentId: "gone-env" } },
    })
    fireEvent.click(screen.getByTestId("ctxbar-env"))
    const gone = await screen.findByRole("option", { name: "Deleted environment" })
    expect(gone).toHaveAttribute("aria-disabled", "true")
    fireEvent.click(await screen.findByText("Workspace default"))
    expect(screen.queryByTestId("ctxbar-env")).not.toBeInTheDocument()
  })

  it("lets a multi-root workspace pick the repository root", async () => {
    await renderBar({ project: MULTI_ROOT })
    fireEvent.click(screen.getByTestId("ctxbar-repo"))
    const panel = await screen.findByTestId("ctxbar-repo-panel")
    // Switching roots refires the git fetch — keep the resolution in act.
    await act(async () => {
      fireEvent.click(within(panel).getByText("api"))
    })
    expect(screen.getByTestId("ctxbar-repo")).toHaveTextContent("api")
    // The selected root owns the git queries.
    expect(gitBranches).toHaveBeenLastCalledWith("/repo/api")
  })

  it("degrades the repo token to a label for a single root in worktree mode", async () => {
    await renderBar()
    const repo = screen.getByTestId("ctxbar-repo")
    expect(repo.tagName).toBe("SPAN")
    expect(repo).toHaveTextContent("repo")
  })

  it("records a branch pick in the draft and never checks out on the click", async () => {
    const onChange = jest.fn()
    await renderBar({ initial: { location: "local", base: { kind: "localHead" } }, onChange })
    fireEvent.click(screen.getByTestId("ctxbar-repo"))
    const list = await screen.findByTestId("ctxbar-branch-list")
    // The checkout's own branch is marked current and starts checked.
    expect(within(list).getByRole("radio", { name: /main/ })).toHaveAttribute(
      "aria-checked",
      "true"
    )
    expect(within(list).getByRole("radio", { name: /main/ })).toHaveTextContent("current")
    fireEvent.click(within(list).getByRole("radio", { name: /dev/ }))

    expect(gitCheckoutBranch).not.toHaveBeenCalled()
    expect(onChange).toHaveBeenLastCalledWith({
      location: "local",
      base: { kind: "localHead" },
      checkoutBranch: "dev",
    })
    expect(within(list).getByRole("radio", { name: /dev/ })).toHaveAttribute("aria-checked", "true")
    // The pending pick is named on the token and explained in the list.
    expect(screen.getByTestId("ctxbar-pending-branch")).toHaveTextContent("dev")
    expect(
      within(list).getByText("The checkout switches when you send the first message.")
    ).toBeInTheDocument()
  })

  it("picking the checkout's own branch again clears the pick", async () => {
    const onChange = jest.fn()
    await renderBar({
      initial: { location: "local", base: { kind: "localHead" }, checkoutBranch: "dev" },
      onChange,
    })
    expect(screen.getByTestId("ctxbar-pending-branch")).toHaveTextContent("dev")
    fireEvent.click(screen.getByTestId("ctxbar-repo"))
    const list = await screen.findByTestId("ctxbar-branch-list")
    fireEvent.click(within(list).getByRole("radio", { name: /main/ }))
    expect(onChange).toHaveBeenLastCalledWith({ location: "local", base: { kind: "localHead" } })
    expect(screen.queryByTestId("ctxbar-pending-branch")).not.toBeInTheDocument()
  })

  it("shows no branch list without a git bridge, and no made-up branches", async () => {
    // Off-bridge `gitBranches` answers an empty list.
    gitBranches.mockResolvedValue([])
    await renderBar({ initial: { location: "local", base: { kind: "localHead" } } })
    const repo = screen.getByTestId("ctxbar-repo")
    // A single root with nothing to pick is a passive label.
    expect(repo.tagName).toBe("SPAN")
    expect(screen.queryByTestId("ctxbar-branch-list")).not.toBeInTheDocument()
    expect(screen.queryByText("dev")).not.toBeInTheDocument()
  })

  it("drops a branch pick when another root is chosen", async () => {
    const onChange = jest.fn()
    await renderBar({
      project: MULTI_ROOT,
      initial: { location: "local", base: { kind: "localHead" }, checkoutBranch: "dev" },
      onChange,
    })
    fireEvent.click(screen.getByTestId("ctxbar-repo"))
    const panel = await screen.findByTestId("ctxbar-repo-panel")
    await act(async () => {
      fireEvent.click(within(panel).getByText("api"))
    })
    expect(onChange).toHaveBeenLastCalledWith({
      location: "local",
      base: { kind: "localHead" },
      rootId: "r2",
    })
  })

  it("hides a pending pick outside local mode, where it does not apply", async () => {
    await renderBar({ initial: { ...EXEC, checkoutBranch: "dev" } })
    expect(screen.queryByTestId("ctxbar-pending-branch")).not.toBeInTheDocument()
  })

  it("worktree off maps to local execution", async () => {
    await renderBar()
    fireEvent.click(screen.getByTestId("ctxbar-worktree"))
    fireEvent.click(await screen.findByTestId("ctxbar-worktree-off"))
    // Local mode unlocks the branch section inside the repo popover.
    fireEvent.click(screen.getByTestId("ctxbar-repo"))
    const panel = await screen.findByTestId("ctxbar-repo-panel")
    expect(within(panel).getByText("dev")).toBeInTheDocument()
  })

  it("warns, with worktree off, that other conversations run in the same checkout", async () => {
    mockLocalPeers = 2
    await renderBar({ initial: { location: "local", base: { kind: "workingState" } } })
    const trigger = screen.getByTestId("ctxbar-worktree")
    expect(within(trigger).getByTestId("ctxbar-worktree-shared")).toBeInTheDocument()
    expect(trigger).toHaveTextContent("2 other conversations are running in this checkout")
    fireEvent.click(trigger)
    expect(await screen.findByTestId("ctxbar-worktree-shared-hint")).toHaveTextContent(
      "A worktree keeps this one's changes apart."
    )
    expect(mockPeersRoots).toContain("/repo")
  })

  it("says nothing about the checkout once the conversation gets a worktree", async () => {
    mockLocalPeers = 2
    await renderBar()
    expect(screen.queryByTestId("ctxbar-worktree-shared")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("ctxbar-worktree"))
    await screen.findByTestId("ctxbar-worktree-panel")
    expect(screen.queryByTestId("ctxbar-worktree-shared-hint")).not.toBeInTheDocument()
  })

  it("worktree auto clears any manual name", async () => {
    await renderBar({
      initial: { location: "managedWorktree", worktreeName: "feat/x", base: { kind: "localHead" } },
    })
    fireEvent.click(screen.getByTestId("ctxbar-worktree"))
    fireEvent.click(await screen.findByTestId("ctxbar-worktree-auto"))
    // The name input unmounts the moment the mode flips.
    expect(screen.queryByTestId("ctxbar-worktree-name")).not.toBeInTheDocument()
  })

  it("worktree manual exposes the name input and stores the draft", async () => {
    await renderBar()
    fireEvent.click(screen.getByTestId("ctxbar-worktree"))
    fireEvent.click(await screen.findByTestId("ctxbar-worktree-manual"))
    const input = await screen.findByTestId("ctxbar-worktree-name")
    fireEvent.change(input, { target: { value: "feat/login" } })
    // Reopen to read the trigger label — the draft shows on the token.
    fireEvent.keyDown(document.body, { key: "Escape" })
    expect(screen.getByTestId("ctxbar-worktree")).toHaveTextContent("feat/login")
  })

  it("flags an invalid worktree name inside the panel", async () => {
    await renderBar({
      initial: { location: "managedWorktree", worktreeName: "", base: { kind: "localHead" } },
    })
    fireEvent.click(screen.getByTestId("ctxbar-worktree"))
    const input = await screen.findByTestId("ctxbar-worktree-name")
    fireEvent.change(input, { target: { value: "bad name" } })
    expect(await screen.findByText("Not a valid branch name")).toBeInTheDocument()
  })

  it("flags a worktree name that collides with an existing branch", async () => {
    await renderBar({
      initial: { location: "managedWorktree", worktreeName: "", base: { kind: "localHead" } },
    })
    fireEvent.click(screen.getByTestId("ctxbar-worktree"))
    const input = await screen.findByTestId("ctxbar-worktree-name")
    fireEvent.change(input, { target: { value: "dev" } })
    expect(await screen.findByText("A branch with this name already exists")).toBeInTheDocument()
  })

  it("keeps the base kind picker inside the worktree panel", async () => {
    await renderBar()
    fireEvent.click(screen.getByTestId("ctxbar-worktree"))
    fireEvent.click(await screen.findByTestId("ctxbar-base"))
    fireEvent.click(await screen.findByText("Git ref"))
    expect(await screen.findByTestId("ctxbar-gitref")).toBeInTheDocument()
  })

  it("edits the pull-request base without accepting an invalid request number", async () => {
    await renderBar()
    fireEvent.click(screen.getByTestId("ctxbar-worktree"))
    fireEvent.click(await screen.findByTestId("ctxbar-base"))
    fireEvent.click(await screen.findByText("Pull request"))
    const repository = screen.getByRole("textbox", { name: "Repository" })
    fireEvent.change(repository, { target: { value: "owner/repo" } })
    expect(repository).toHaveValue("owner/repo")
    const number = screen.getByRole("spinbutton", { name: "Pull request number" })
    fireEvent.change(number, { target: { value: "12" } })
    expect(number).toHaveValue(12)
    fireEvent.change(number, { target: { value: "0" } })
    expect(number).toHaveValue(12)
    fireEvent.click(screen.getByTestId("ctxbar-base"))
    fireEvent.click(await screen.findByText("Local HEAD"))
    expect(screen.queryByRole("spinbutton")).toBeNull()
  })

  it("shows the rootless hint with the door to open a folder", async () => {
    await renderBar({ project: { id: "p1", roots: [] } as unknown as Project })
    expect(screen.queryByTestId("ctxbar-repo")).not.toBeInTheDocument()
    expect(screen.getByTestId("ctxbar-managed-hint")).toHaveTextContent("Worktree")
    // Folder first, worktree after: the worktree is cut from the folder, the
    // same order as the repository · worktree sentence once a root exists.
    expect(
      screen
        .getByTestId("ctxbar-open-folder")
        .compareDocumentPosition(screen.getByTestId("ctxbar-managed-hint")) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    const seen: string[] = []
    const onReq = (e: Event) => seen.push((e as CustomEvent<{ kind: string }>).detail.kind)
    window.addEventListener("cognia:workspace-dialog:request", onReq)
    fireEvent.click(screen.getByTestId("ctxbar-open-folder"))
    window.removeEventListener("cognia:workspace-dialog:request", onReq)
    expect(seen).toEqual(["openFolder"])
  })
})

it("mounts session status inside the context strip", async () => {
  await act(async () => {
    render(
      <WebStatusProvider enabled>
        <Harness />
      </WebStatusProvider>
    )
  })
  expect(screen.getByTestId("context-bar")).toContainElement(
    screen.getByTestId("segment-connectivity")
  )
  expect(screen.queryByTestId("segment-runStatus")).toBeNull()
})
