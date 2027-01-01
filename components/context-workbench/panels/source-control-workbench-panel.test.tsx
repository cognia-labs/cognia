import { render, screen, fireEvent } from "@testing-library/react"
import {
  HOVER_REVEAL_FORBIDDEN_CLASSES,
  HOVER_REVEAL_REQUIRED_VARIANTS,
} from "@/lib/ui/hover-reveal"
import type { GitStatus } from "@cognia/plugin-contract/types/git/index"
import { SourceControlWorkbenchPanel } from "./source-control-workbench-panel"

const CLEAN: GitStatus = {
  branch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [],
  changes: [],
  merge: [],
  isRebasing: false,
  isMerging: false,
}

// Mock git store
const mockGitState = {
  rootDir: "/project",
  status: null as GitStatus | null,
  ops: { commit: false },
}

jest.mock("@/stores/git/git-store", () => ({
  useGitStore: (selector: (s: typeof mockGitState) => unknown) => selector(mockGitState),
  useGitStatus: () => mockGitState.status,
}))

// Mock git actions
const mockActions = {
  stage: jest.fn().mockResolvedValue(null),
  unstage: jest.fn().mockResolvedValue(null),
  discard: jest.fn().mockResolvedValue(null),
  commit: jest.fn().mockResolvedValue(null),
}

jest.mock("@/hooks/git/use-git-actions", () => ({
  useGitActions: () => mockActions,
}))

// Mock status-decoration
jest.mock("@/components/source-control/status-decoration", () => ({
  splitPath: (path: string) => {
    const idx = path.lastIndexOf("/")
    return idx < 0
      ? { dir: "", file: path }
      : { dir: path.slice(0, idx), file: path.slice(idx + 1) }
  },
  statusDecoration: (status: string) => ({
    letter: status[0]?.toUpperCase() ?? "?",
    color: "text-yellow-500",
  }),
}))

// The commit box and the discard dialog have their own suites; what this panel
// owes them is the right status, and that a discard goes through the dialog.
jest.mock("@/components/source-control/commit-box", () => ({
  CommitBox: ({
    rootDir,
    status,
    compact,
  }: {
    rootDir: string
    status: { staged: unknown[] }
    compact?: boolean
  }) => (
    <div data-testid="commit-box" data-compact={String(Boolean(compact))}>
      {`${rootDir}:${status.staged.length}`}
    </div>
  ),
}))
const mockRequestDiscard = jest.fn()
jest.mock("@/components/source-control/use-discard-flow", () => ({
  useDiscardFlow: () => ({
    requestDiscard: mockRequestDiscard,
    discardDialog: <div data-testid="discard-dialog" />,
  }),
}))

// Mock ScrollArea
jest.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div data-testid="scroll-area" className={className}>
      {children}
    </div>
  ),
}))

describe("SourceControlWorkbenchPanel", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGitState.status = null
  })

  it("shows empty state when no git repo is active", () => {
    mockGitState.status = null
    render(<SourceControlWorkbenchPanel />)
    expect(screen.getByText("No repository")).toBeInTheDocument()
  })

  it("shows clean state when no changes exist", () => {
    mockGitState.status = {
      branch: "main",
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      staged: [],
      changes: [],
      merge: [],
      isRebasing: false,
      isMerging: false,
    }
    render(<SourceControlWorkbenchPanel />)
    expect(screen.getByText("Working tree clean")).toBeInTheDocument()
  })

  it("displays the current branch name", () => {
    mockGitState.status = {
      branch: "feature/cool",
      upstream: "origin/feature/cool",
      ahead: 2,
      behind: 1,
      staged: [],
      changes: [
        { path: "src/app.ts", origPath: null, status: "modified", staged: false, group: "changes" },
      ],
      merge: [],
      isRebasing: false,
      isMerging: false,
    }
    render(<SourceControlWorkbenchPanel />)
    expect(screen.getByText("feature/cool")).toBeInTheDocument()
    expect(screen.getByText("↑2↓1")).toBeInTheDocument()
  })

  it("renders change rows for unstaged files", () => {
    mockGitState.status = {
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      changes: [
        {
          path: "src/index.ts",
          origPath: null,
          status: "modified",
          staged: false,
          group: "changes",
        },
        { path: "README.md", origPath: null, status: "added", staged: false, group: "changes" },
      ],
      merge: [],
      isRebasing: false,
      isMerging: false,
    }
    render(<SourceControlWorkbenchPanel />)
    expect(screen.getByTestId("change-row-src/index.ts")).toBeInTheDocument()
    expect(screen.getByTestId("change-row-README.md")).toBeInTheDocument()
  })

  it("shows commit box when staged files exist", () => {
    mockGitState.status = {
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [
        { path: "src/app.ts", origPath: null, status: "modified", staged: true, group: "staged" },
      ],
      changes: [],
      merge: [],
      isRebasing: false,
      isMerging: false,
    }
    render(<SourceControlWorkbenchPanel />)
    expect(screen.getByTestId("commit-box")).toHaveTextContent("/project:1")
    expect(screen.getByTestId("commit-box")).toHaveAttribute("data-compact", "true")
  })

  it("calls stage action when stage button is clicked on unstaged file", () => {
    mockGitState.status = {
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      changes: [
        { path: "src/app.ts", origPath: null, status: "modified", staged: false, group: "changes" },
      ],
      merge: [],
      isRebasing: false,
      isMerging: false,
    }
    render(<SourceControlWorkbenchPanel />)
    // The first button in the change row group (stage = CheckIcon)
    const row = screen.getByTestId("change-row-src/app.ts")
    const buttons = row.querySelectorAll("button")
    fireEvent.click(buttons[0]) // stage button
    expect(mockActions.stage).toHaveBeenCalledWith(["src/app.ts"])
  })

  it("keeps the row stage/discard actions reachable without a hover", () => {
    mockGitState.status = {
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      changes: [
        { path: "src/app.ts", origPath: null, status: "modified", staged: false, group: "changes" },
      ],
      merge: [],
      isRebasing: false,
      isMerging: false,
    }
    render(<SourceControlWorkbenchPanel />)
    const row = screen.getByTestId("change-row-src/app.ts")
    const stage = row.querySelectorAll("button")[0] as HTMLButtonElement
    const wrapper = stage.parentElement!
    for (const variant of HOVER_REVEAL_REQUIRED_VARIANTS.group) {
      expect(wrapper).toHaveClass(variant)
    }
    for (const forbidden of HOVER_REVEAL_FORBIDDEN_CLASSES) {
      expect(wrapper).not.toHaveClass(forbidden)
    }
    // The row is the nearest unnamed `group`, so its hover still reveals the actions.
    expect(wrapper.closest(".group")).toBe(row)
    stage.focus()
    expect(stage).toHaveFocus()
    fireEvent.click(stage)
    expect(mockActions.stage).toHaveBeenCalledWith(["src/app.ts"])
  })

  it("renders link to full source control page", () => {
    mockGitState.status = {
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [],
      changes: [],
      merge: [],
      isRebasing: false,
      isMerging: false,
    }
    render(<SourceControlWorkbenchPanel />)
    expect(screen.getByText("Open full source control")).toBeInTheDocument()
    const link = screen.getByText("Open full source control").closest("a")
    expect(link).toHaveAttribute("href", "/source-control")
  })

  it("names conflicted files, and offers no action that would mark them resolved", () => {
    mockGitState.status = {
      ...CLEAN,
      merge: [
        { path: "src/a.ts", origPath: null, status: "conflicted", staged: false, group: "merge" },
      ],
      isMerging: true,
    }
    render(<SourceControlWorkbenchPanel />)
    expect(screen.queryByText("Working tree clean")).not.toBeInTheDocument()
    const row = screen.getByTestId("change-row-src/a.ts")
    expect(screen.getByTestId("workbench-conflicts")).toContainElement(row)
    expect(row.querySelector("button")).toBeNull()
  })

  it("asks through the shared dialog before discarding, both sides of a rename", () => {
    mockGitState.status = {
      ...CLEAN,
      changes: [
        {
          path: "src/new.ts",
          origPath: "src/old.ts",
          status: "renamed",
          staged: false,
          group: "changes",
        },
      ],
    }
    render(<SourceControlWorkbenchPanel />)
    fireEvent.click(screen.getByRole("button", { name: "Discard Changes" }))
    expect(mockRequestDiscard).toHaveBeenCalledWith({
      fileName: "src/new.ts",
      paths: ["src/old.ts", "src/new.ts"],
    })
    expect(mockActions.discard).not.toHaveBeenCalled()
  })

  it("passes both old and new paths when unstaging a renamed file", () => {
    mockGitState.status = {
      branch: "main",
      upstream: null,
      ahead: 0,
      behind: 0,
      staged: [
        {
          path: "src/new.ts",
          origPath: "src/old.ts",
          status: "renamed",
          staged: true,
          group: "staged",
        },
      ],
      changes: [],
      merge: [],
      isRebasing: false,
      isMerging: false,
    }
    render(<SourceControlWorkbenchPanel />)
    const row = screen.getByTestId("change-row-src/new.ts")
    fireEvent.click(row.querySelector("button")!)
    expect(mockActions.unstage).toHaveBeenCalledWith(["src/old.ts", "src/new.ts"])
  })
})
