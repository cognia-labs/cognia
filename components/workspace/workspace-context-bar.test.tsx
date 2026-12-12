/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

import { WorkspaceContextBar } from "./workspace-context-bar"

// The branch picker's own suite covers checkout, create, delete and rename.
// This one is about whether the chip is reachable.
jest.mock("@/components/source-control/branch-header", () => ({
  BranchHeader: ({ branch, className }: { branch: string | null; className?: string }) => (
    <div data-testid="branch-header" data-class={className}>
      {branch}
    </div>
  ),
}))

let available = true
jest.mock("@/lib/git/commands", () => ({
  isSourceControlUiAvailable: () => available,
}))
jest.mock("@/lib/git/load", () => ({ loadGitRepo: jest.fn(async () => undefined) }))
jest.mock("@/hooks/git/use-git-actions", () => ({
  useGitActions: () => ({ can: () => true }),
}))

interface GitState {
  rootDir: string | null
  status: { branch: string | null; ahead: number; behind: number } | null
  branches: unknown[]
}
let gitState: GitState = {
  rootDir: "/repo",
  status: { branch: "feature/auth", ahead: 1, behind: 0 },
  branches: [],
}
jest.mock("@/stores/git/git-store", () => ({
  useGitStore: <T,>(selector: (s: GitState) => T) => selector(gitState),
}))

beforeEach(() => {
  available = true
  gitState = {
    rootDir: "/repo",
    status: { branch: "feature/auth", ahead: 1, behind: 0 },
    branches: [],
  }
})

describe("WorkspaceContextBar", () => {
  // ADR-0270 §2: the icon rail's switcher is the desktop's only one, so the
  // bar the sidebar projects into the title bar carries the branch alone.
  it("carries the branch and no workspace switcher", () => {
    const { container } = render(<WorkspaceContextBar />)
    expect(screen.getByTestId("branch-header")).toHaveTextContent("feature/auth")
    expect(container.querySelector("[data-testid='workspace-switcher']")).toBeNull()
    // No separator: nothing sits before the branch any more.
    expect(container.querySelector("svg")).toBeNull()
  })

  it("drops the branch where Source Control cannot run, leaving an empty bar", () => {
    available = false
    render(<WorkspaceContextBar />)
    expect(screen.queryByTestId("branch-header")).toBeNull()
    expect(screen.getByTestId("workspace-context-bar")).toBeEmptyDOMElement()
  })

  it("drops the branch when no repository is bound yet", () => {
    gitState = { ...gitState, rootDir: null }
    render(<WorkspaceContextBar />)
    expect(screen.queryByTestId("branch-header")).toBeNull()
  })

  it("drops the branch before the first status has arrived", () => {
    gitState = { ...gitState, status: null }
    render(<WorkspaceContextBar />)
    expect(screen.queryByTestId("branch-header")).toBeNull()
  })

  it("lets the branch shrink and truncate inside the bar", () => {
    render(<WorkspaceContextBar />)
    const cls = screen.getByTestId("branch-header").getAttribute("data-class") ?? ""
    expect(cls).toContain("shrink")
    expect(cls).toContain("min-w-0")
  })

  it("stacks into full-width rows on a phone, without repeating the switcher", () => {
    render(<WorkspaceContextBar layout="stacked" />)
    const bar = screen.getByTestId("workspace-context-bar")
    expect(bar).toHaveAttribute("data-layout", "stacked")
    // The drawer already renders the workspace list above this.
    expect(screen.queryByTestId("workspace-switcher")).toBeNull()
    expect(screen.getByTestId("branch-header").getAttribute("data-class")).toContain("w-full")
  })

  it("renders an empty stack rather than a heading with nothing under it", () => {
    available = false
    render(<WorkspaceContextBar layout="stacked" />)
    expect(screen.getByTestId("workspace-context-bar")).toBeEmptyDOMElement()
  })
})
