import { act, fireEvent, render as rtlRender, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TooltipProvider } from "@/components/ui/tooltip"
import { CommitBox } from "./commit-box"
import { useGitStore } from "@/stores/git/git-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import type {
  GitFileChange,
  GitPushTarget,
  GitStatus,
} from "@cognia/plugin-contract/types/git/index"

const mockLog = jest.fn()
jest.mock("@/lib/git/commands", () => ({
  ...jest.requireActual("@/lib/git/commands"),
  gitLog: (...args: unknown[]) => mockLog(...args),
}))

/** Tooltips need their provider, which the app mounts in its root layout. */
const render = (ui: React.ReactElement) => rtlRender(ui, { wrapper: TooltipProvider })

const mockGenerate = jest.fn().mockResolvedValue("feat: ai message")
const mockCancel = jest.fn()
let mockAi: { generating: boolean; preview: string; agentName: string | null }
jest.mock("@/hooks/git/use-ai-commit-message", () => ({
  useAiCommitMessage: () => ({
    ...mockAi,
    error: null,
    generate: mockGenerate,
    cancel: mockCancel,
  }),
}))
jest.mock("./git-identity-dialog", () => ({
  GitIdentityDialog: ({ open, onSaved }: { open: boolean; onSaved: () => void | Promise<void> }) =>
    open ? (
      <button type="button" data-testid="identity-dialog-stub" onClick={() => void onSaved()}>
        save identity
      </button>
    ) : null,
}))

jest.mock("./identity-panel", () => ({
  IdentityPanel: ({
    open,
    signingFailure,
    onRetry,
  }: {
    open: boolean
    signingFailure: string | null
    onRetry: () => void
  }) =>
    open ? (
      <button type="button" data-testid="identity-panel-stub" onClick={onRetry}>
        {signingFailure}
      </button>
    ) : null,
}))

const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToast.success(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))
const mockOpenBranchPullRequest = jest.fn()
jest.mock("@/lib/scm/pull-request", () => ({
  ...jest.requireActual("@/lib/scm/pull-request"),
  openBranchPullRequest: (...args: unknown[]) => mockOpenBranchPullRequest(...args),
}))
const mockOpenExternal = jest.fn()
jest.mock("@/lib/tauri/opener", () => ({
  openExternal: (url: string) => mockOpenExternal(url),
}))

function makeActions() {
  return {
    commit: jest.fn().mockResolvedValue({ error: null, value: COMMITTED }),
    push: jest.fn().mockResolvedValue({ error: null, value: { target: PUSHED, upToDate: false } }),
    sync: jest.fn().mockResolvedValue(null),
    stage: jest.fn().mockResolvedValue(null),
  }
}

const HEAD = "a".repeat(40)
const COMMITTED = "b".repeat(40)
const PUSHED: GitPushTarget = {
  remote: "origin",
  url: "https://github.com/o/n.git",
  remoteId: "id",
  branch: "main",
  sourceOid: COMMITTED,
  targetRef: "refs/heads/main",
  remoteOid: HEAD,
}

function change(path: string, over: Partial<GitFileChange> = {}): GitFileChange {
  return { path, origPath: null, status: "modified", staged: false, group: "changes", ...over }
}

/** A repository with `staged` files in the index, on `main` at {@link HEAD}. */
function repoStatus(staged = 0, over: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: "main",
    headOid: HEAD,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: Array.from({ length: staged }, (_, index) =>
      change(`staged-${index}.ts`, { staged: true, group: "staged" })
    ),
    changes: [],
    merge: [],
    isRebasing: false,
    isMerging: false,
    ...over,
  }
}

const ON_HEAD = { branch: "main", head: HEAD }

function setAiEnabled(enabled: boolean) {
  act(() => {
    useSettingsStore.setState({
      settings: {
        gitSettings: { commitMessageAI: { enabled, conventionalCommits: true } },
      } as never,
    })
  })
}

/** Seed the panel prefs (smart commit / post-commit) on the settings singleton. */
function setPanelPrefs(panel: Record<string, unknown>) {
  act(() => {
    useSettingsStore.setState({
      settings: {
        gitSettings: { commitMessageAI: { enabled: false, conventionalCommits: true }, panel },
      } as never,
    })
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLog.mockResolvedValue([{ summary: "feat: the last one" }])
  mockAi = { generating: false, preview: "", agentName: null }
  window.localStorage.clear()
  act(() => {
    useGitStore.getState().reset()
    useGitStore.setState({ rootDir: "/r", commitDraft: {}, status: repoStatus() })
  })
  setAiEnabled(false)
})

describe("CommitBox", () => {
  it("stays one line in compact mode until focused or filled", () => {
    render(
      <CommitBox
        rootDir="/r"
        status={repoStatus(1)}
        committing={false}
        actions={makeActions()}
        compact
      />
    )
    const box = screen.getByTestId("commit-message")
    expect(box).toHaveAttribute("data-expanded", "false")
    expect(box).toHaveAttribute("rows", "1")
    fireEvent.focus(box)
    expect(box).toHaveAttribute("data-expanded", "true")
    fireEvent.blur(box)
    expect(box).toHaveAttribute("data-expanded", "false")
    fireEvent.change(box, { target: { value: "fix: y" } })
    expect(box).toHaveAttribute("data-expanded", "true")
  })

  it("is always expanded outside compact mode", () => {
    render(
      <CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={makeActions()} />
    )
    expect(screen.getByTestId("commit-message")).toHaveAttribute("data-expanded", "true")
  })

  it("sizes its controls for touch", () => {
    render(
      <CommitBox
        rootDir="/r"
        status={repoStatus(1)}
        committing={false}
        actions={makeActions()}
        density="touch"
      />
    )
    expect(screen.getByTestId("commit-button")).toHaveClass("h-11")
    expect(screen.getByTestId("commit-more")).toHaveClass("h-11")
    expect(screen.getByTestId("commit-message")).toHaveClass("text-base")
  })

  it("disables commit with no message and no staged files", () => {
    render(
      <CommitBox rootDir="/r" status={repoStatus(0)} committing={false} actions={makeActions()} />
    )
    expect(screen.getByTestId("commit-button")).toBeDisabled()
  })

  it("enables and commits when message + staged present", async () => {
    const actions = makeActions()
    render(<CommitBox rootDir="/r" status={repoStatus(2)} committing={false} actions={actions} />)
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: x" } })
    expect(screen.getByTestId("commit-button")).not.toBeDisabled()
    await act(async () => {
      fireEvent.click(screen.getByTestId("commit-button"))
    })
    expect(actions.commit).toHaveBeenCalledWith("feat: x", {
      amend: false,
      signoff: false,
      expected: ON_HEAD,
    })
    expect(useGitStore.getState().commitDraft["/r"]).toBeUndefined()
  })

  it("commits on Ctrl+Enter", async () => {
    const actions = makeActions()
    act(() => useGitStore.getState().setCommitDraft("/r", "msg"))
    render(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId("commit-message"), { key: "Enter", ctrlKey: true })
    })
    expect(actions.commit).toHaveBeenCalled()
  })

  it("opens identity recovery and retries the same commit after identity is saved", async () => {
    const actions = makeActions()
    actions.commit
      .mockResolvedValueOnce({
        error: { kind: "identityRequired", detail: "Author identity unknown" },
      })
      .mockResolvedValueOnce({ error: null, value: COMMITTED })
    render(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    fireEvent.change(screen.getByTestId("commit-message"), {
      target: { value: "feat: recover identity" },
    })

    await act(async () => {
      fireEvent.click(screen.getByTestId("commit-button"))
    })
    expect(screen.getByTestId("identity-dialog-stub")).toBeInTheDocument()
    expect(useGitStore.getState().commitDraft["/r"]).toBe("feat: recover identity")

    await act(async () => {
      fireEvent.click(screen.getByTestId("identity-dialog-stub"))
    })
    expect(actions.commit).toHaveBeenCalledTimes(2)
    expect(actions.commit).toHaveBeenLastCalledWith("feat: recover identity", {
      amend: false,
      signoff: false,
      expected: ON_HEAD,
    })
    expect(useGitStore.getState().commitDraft["/r"]).toBeUndefined()
  })

  it("shows why a commit could not be signed, and makes the same one again", async () => {
    const actions = makeActions()
    actions.commit.mockResolvedValueOnce({
      error: { kind: "signingFailed", detail: "gpg: no secret key" },
    })
    render(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: signed" } })
    await act(async () => void fireEvent.click(screen.getByTestId("commit-button")))
    expect(screen.getByTestId("identity-panel-stub")).toHaveTextContent("gpg: no secret key")
    expect(useGitStore.getState().commitDraft["/r"]).toBe("feat: signed")

    await act(async () => void fireEvent.click(screen.getByTestId("identity-panel-stub")))
    expect(actions.commit).toHaveBeenCalledTimes(2)
    expect(actions.commit.mock.calls[1]).toEqual(actions.commit.mock.calls[0])
    expect(screen.queryByTestId("identity-panel-stub")).not.toBeInTheDocument()
    expect(useGitStore.getState().commitDraft["/r"]).toBeUndefined()
  })

  it("recalls a prior commit message with ArrowUp on the first line", async () => {
    const actions = makeActions()
    act(() => useGitStore.getState().setCommitDraft("/r", "feat: one"))
    render(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId("commit-message"), { key: "Enter", ctrlKey: true })
    })
    expect(actions.commit).toHaveBeenCalledWith("feat: one", expect.anything())
    expect(useGitStore.getState().commitDraft["/r"]).toBeUndefined() // cleared after commit
    fireEvent.keyDown(screen.getByTestId("commit-message"), { key: "ArrowUp" })
    expect(useGitStore.getState().commitDraft["/r"]).toBe("feat: one")
  })

  it("leaves caret line-navigation intact: ArrowUp on a lower line doesn't recall", async () => {
    const actions = makeActions()
    // Seed history with one committed message.
    act(() => useGitStore.getState().setCommitDraft("/r", "feat: seed"))
    const { rerender } = render(
      <CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />
    )
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId("commit-message"), { key: "Enter", ctrlKey: true })
    })
    // New multi-line draft; place the caret on the SECOND line.
    act(() => useGitStore.getState().setCommitDraft("/r", "line1\nline2"))
    rerender(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    const ta = screen.getByTestId("commit-message") as HTMLTextAreaElement
    ta.setSelectionRange(11, 11) // end of "line2"
    fireEvent.keyDown(ta, { key: "ArrowUp" })
    // Not on the first line → history is NOT engaged; draft is untouched.
    expect(useGitStore.getState().commitDraft["/r"]).toBe("line1\nline2")
  })

  it("shows the amend label when amend is active and allows committing with no staged files", async () => {
    act(() => useGitStore.getState().setAmend(true))
    render(
      <CommitBox rootDir="/r" status={repoStatus(0)} committing={false} actions={makeActions()} />
    )
    expect(await screen.findByText(/feat: the last one/)).toBeInTheDocument()
    expect(screen.getByTestId("commit-button")).not.toBeDisabled()
  })

  it("hides the AI generate button when the feature is disabled", () => {
    setAiEnabled(false)
    render(
      <CommitBox rootDir="/r" status={repoStatus(2)} committing={false} actions={makeActions()} />
    )
    expect(screen.queryByTestId("commit-ai-generate")).not.toBeInTheDocument()
  })

  it("shows and triggers the AI generate button when enabled", async () => {
    setAiEnabled(true)
    render(
      <TooltipProvider>
        <CommitBox rootDir="/r" status={repoStatus(2)} committing={false} actions={makeActions()} />
      </TooltipProvider>
    )
    const btn = screen.getByTestId("commit-ai-generate")
    expect(btn).not.toBeDisabled()
    await act(async () => {
      fireEvent.click(btn)
    })
    expect(mockGenerate).toHaveBeenCalled()
  })

  it("disables the AI generate button with no staged files", () => {
    setAiEnabled(true)
    render(
      <TooltipProvider>
        <CommitBox rootDir="/r" status={repoStatus(0)} committing={false} actions={makeActions()} />
      </TooltipProvider>
    )
    expect(screen.getByTestId("commit-ai-generate")).toBeDisabled()
  })

  it("shows the AI button by default, before settings load", () => {
    act(() => useSettingsStore.setState({ settings: null }))
    render(
      <CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={makeActions()} />
    )
    expect(screen.getByTestId("commit-ai-generate")).toBeInTheDocument()
  })

  it("names the agent that will write the message", () => {
    setAiEnabled(true)
    mockAi = { generating: false, preview: "", agentName: "Codex" }
    render(
      <CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={makeActions()} />
    )
    expect(screen.getByTestId("commit-ai-agent")).toHaveTextContent("Codex")
    expect(screen.getByTestId("commit-ai-generate")).toHaveAccessibleName(
      "Generate a message with Codex"
    )
  })

  it("shows the streaming message read-only, and offers Stop instead of Generate", () => {
    setAiEnabled(true)
    act(() => useGitStore.getState().setCommitDraft("/r", "my notes"))
    mockAi = { generating: true, preview: "feat: half a mess", agentName: "Codex" }
    render(
      <CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={makeActions()} />
    )
    const box = screen.getByTestId("commit-message")
    expect(box).toHaveValue("feat: half a mess")
    expect(box).toHaveAttribute("readonly")
    expect(screen.queryByTestId("commit-ai-generate")).not.toBeInTheDocument()
    expect(screen.getByTestId("commit-button")).toBeDisabled()
    fireEvent.click(screen.getByTestId("commit-ai-stop"))
    expect(mockCancel).toHaveBeenCalled()
    expect(screen.getByTestId("commit-ai-stop")).toHaveTextContent("Codex is writing…")
  })

  it("says how many files a click commits", () => {
    render(
      <CommitBox rootDir="/r" status={repoStatus(3)} committing={false} actions={makeActions()} />
    )
    expect(screen.getByTestId("commit-button")).toHaveTextContent("Commit 3 files")
  })

  it("says it commits everything when smart commit will stage the tree", () => {
    setPanelPrefs({ smartCommit: true })
    render(
      <CommitBox
        rootDir="/r"
        status={repoStatus(0, { changes: [change("a.ts"), change("b.ts")] })}
        committing={false}
        actions={makeActions()}
      />
    )
    expect(screen.getByTestId("commit-button")).toHaveTextContent("Commit all 2 files")
  })

  it("stages only what a filtered view lists, and says so", async () => {
    setPanelPrefs({ smartCommit: true })
    const listed = [change("a.ts"), change("b.ts")]
    const actions = makeActions()
    act(() => useGitStore.getState().setCommitDraft("/r", "feat: listed"))
    render(
      <CommitBox
        rootDir="/r"
        status={repoStatus(0, { changes: [...listed, change("hidden.ts")] })}
        listedChanges={listed}
        committing={false}
        actions={actions}
      />
    )
    const button = screen.getByTestId("commit-button")
    expect(button).toHaveTextContent("Commit the 2 files listed here")
    await act(async () => {
      fireEvent.click(button)
    })
    expect(actions.stage).toHaveBeenCalledWith(["a.ts", "b.ts"])
  })

  it("dims the menu half with the commit half, but keeps it usable", async () => {
    const user = userEvent.setup()
    render(
      <CommitBox rootDir="/r" status={repoStatus(0)} committing={false} actions={makeActions()} />
    )
    expect(screen.getByTestId("commit-button")).toBeDisabled()
    const more = screen.getByTestId("commit-more")
    expect(more).toHaveClass("opacity-50")
    expect(more).not.toBeDisabled()
    await user.click(more)
    expect(await screen.findByTestId("commit-amend-toggle")).toBeInTheDocument()
  })

  it("prints the commit chord, outside touch density", () => {
    const { unmount } = render(
      <CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={makeActions()} />
    )
    expect(screen.getByTestId("commit-shortcut-hint")).toHaveTextContent(/Enter/)
    unmount()
    render(
      <CommitBox
        rootDir="/r"
        status={repoStatus(1)}
        committing={false}
        actions={makeActions()}
        density="touch"
      />
    )
    expect(screen.queryByTestId("commit-shortcut-hint")).not.toBeInTheDocument()
  })

  it("publishes after a plain commit when the branch has no upstream", async () => {
    setPanelPrefs({ postCommit: "push" })
    const actions = makeActions()
    render(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: x" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("commit-button"))
    })
    expect(actions.commit).toHaveBeenCalled()
    expect(actions.push).toHaveBeenCalledWith({
      branch: "main",
      source: COMMITTED,
      setUpstream: true,
    })
  })

  it("pushes to the configured upstream without republishing it", async () => {
    setPanelPrefs({ postCommit: "push" })
    const actions = makeActions()
    render(
      <CommitBox
        rootDir="/r"
        status={repoStatus(1, { upstream: "upstream/main" })}
        committing={false}
        actions={actions}
      />
    )
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: x" } })

    await act(async () => {
      fireEvent.click(screen.getByTestId("commit-button"))
    })

    expect(actions.push).toHaveBeenCalledWith({ branch: "main", source: COMMITTED })
  })

  it("supports commit-and-sync plus amend and signoff menu actions", async () => {
    const user = userEvent.setup()
    const actions = makeActions()
    render(
      <CommitBox
        rootDir="/r"
        status={repoStatus(1, { upstream: "origin/main" })}
        committing={false}
        actions={actions}
      />
    )
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: menu" } })

    await user.click(screen.getByTestId("commit-more"))
    await user.click(screen.getByTestId("commit-amend-toggle"))
    await user.click(screen.getByTestId("commit-more"))
    await user.click(screen.getByTestId("commit-signoff-toggle"))
    await user.click(screen.getByTestId("commit-more"))
    await user.click(screen.getByTestId("commit-and-sync"))

    expect(actions.commit).toHaveBeenCalledWith("feat: menu", {
      amend: true,
      signoff: true,
      expected: ON_HEAD,
    })
    expect(actions.sync).toHaveBeenCalled()
  })

  it("publishes instead of running sync when commit-and-sync has no upstream", async () => {
    const user = userEvent.setup()
    const actions = makeActions()
    render(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    fireEvent.change(screen.getByTestId("commit-message"), {
      target: { value: "feat: publish" },
    })

    await user.click(screen.getByTestId("commit-more"))
    await user.click(screen.getByTestId("commit-and-sync"))

    expect(actions.push).toHaveBeenCalledWith({
      branch: "main",
      source: COMMITTED,
      setUpstream: true,
    })
    expect(actions.sync).not.toHaveBeenCalled()
  })

  it("supports the explicit commit-and-push menu action", async () => {
    const user = userEvent.setup()
    const actions = makeActions()
    render(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: push" } })

    await user.click(screen.getByTestId("commit-more"))
    await user.click(screen.getByTestId("commit-and-push"))

    expect(actions.push).toHaveBeenCalledWith({
      branch: "main",
      source: COMMITTED,
      setUpstream: true,
    })
  })

  describe("commit, push and open pull request", () => {
    const opened = {
      outcome: "opened",
      pullRequest: {
        number: 12,
        url: "https://github.com/o/n/pull/12",
        headSha: "h",
        repository: "o/n",
        branch: "feat/login",
        baseBranch: "main",
      },
    }
    const pushed = { ...PUSHED, branch: "feat/login", targetRef: "refs/heads/feat/login" }
    const commitForPr = async (
      props: { sessionId?: string } = {},
      over: Partial<GitStatus> = {},
      actions = makeActions()
    ) => {
      const user = userEvent.setup()
      actions.push.mockResolvedValueOnce({ error: null, value: { target: pushed } })
      render(
        <CommitBox
          rootDir="/r"
          status={repoStatus(1, { branch: "feat/login", ...over })}
          committing={false}
          actions={actions}
          openPullRequest={props}
        />
      )
      fireEvent.change(screen.getByTestId("commit-message"), {
        target: { value: "feat: add login\n\nAdds the form." },
      })
      await user.click(screen.getByTestId("commit-more"))
      await user.click(screen.getByTestId("commit-and-pull-request"))
      return actions
    }

    it("is offered only where the box is given a pull request target", async () => {
      const user = userEvent.setup()
      render(
        <CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={makeActions()} />
      )
      await user.click(screen.getByTestId("commit-more"))
      expect(screen.queryByTestId("commit-and-pull-request")).not.toBeInTheDocument()
    })

    it("publishes the branch and opens its pull request for the conversation", async () => {
      mockOpenBranchPullRequest.mockResolvedValue(opened)
      const actions = await commitForPr({ sessionId: "s1" })

      expect(actions.commit).toHaveBeenCalled()
      expect(actions.push).toHaveBeenCalledWith({
        branch: "feat/login",
        source: COMMITTED,
        setUpstream: true,
      })
      expect(mockOpenBranchPullRequest).toHaveBeenCalledWith({
        repoPath: "/r",
        pushed,
        title: "feat: add login",
        body: "Adds the form.",
        surface: "commit-box",
        sessionId: "s1",
      })
      expect(mockToast.success).toHaveBeenCalled()
      const [, options] = mockToast.success.mock.calls[0] as [
        string,
        { action: { onClick: () => void } },
      ]
      options.action.onClick()
      expect(mockOpenExternal).toHaveBeenCalledWith("https://github.com/o/n/pull/12")
    })

    it("pushes to an existing upstream and says why a pull request was refused", async () => {
      mockOpenBranchPullRequest.mockResolvedValue({ outcome: "refused", reason: "no_credentials" })
      const actions = await commitForPr({}, { upstream: "origin/feat/login" })

      expect(actions.push).toHaveBeenCalledWith({ branch: "feat/login", source: COMMITTED })
      expect(mockOpenBranchPullRequest).toHaveBeenCalledWith(
        expect.not.objectContaining({ sessionId: expect.anything() })
      )
      expect(mockToast.error).toHaveBeenCalledWith(
        "Connect a GitHub account, or sign in with the gh CLI, to open pull requests."
      )
    })

    it("opens nothing when the push failed", async () => {
      const actions = makeActions()
      actions.push.mockResolvedValueOnce({ error: { kind: "commandFailed" } })
      await commitForPr({}, {}, actions)
      expect(mockOpenBranchPullRequest).not.toHaveBeenCalled()
    })

    it("commits on a detached HEAD and says there is nothing to push", async () => {
      const actions = await commitForPr({}, { branch: null })
      expect(actions.commit).toHaveBeenCalled()
      expect(actions.push).not.toHaveBeenCalled()
      expect(mockOpenBranchPullRequest).not.toHaveBeenCalled()
      expect(mockToast.error).toHaveBeenCalledWith(
        "Committed, but no branch is checked out, so there is nothing to push."
      )
    })
  })

  it("does not chain a post-commit action by default", async () => {
    const actions = makeActions()
    render(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: x" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("commit-button"))
    })
    expect(actions.push).not.toHaveBeenCalled()
    expect(actions.sync).not.toHaveBeenCalled()
  })

  it("smart commit stages all changes when nothing is staged, then commits", async () => {
    setPanelPrefs({ smartCommit: true })
    const actions = makeActions()
    render(
      <CommitBox
        rootDir="/r"
        status={repoStatus(0, {
          changes: [change("a.ts"), change("new.ts", { origPath: "old.ts", status: "renamed" })],
        })}
        committing={false}
        actions={actions}
      />
    )
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: all" } })
    expect(screen.getByTestId("commit-button")).not.toBeDisabled()
    await act(async () => {
      fireEvent.click(screen.getByTestId("commit-button"))
    })
    // Both sides of the rename, or the commit keeps the old file.
    expect(actions.stage).toHaveBeenCalledWith(["a.ts", "old.ts", "new.ts"])
    expect(actions.commit).toHaveBeenCalledWith("feat: all", {
      amend: false,
      signoff: false,
      expected: ON_HEAD,
    })
  })

  it("does not commit or clear the draft when smart staging fails", async () => {
    setPanelPrefs({ smartCommit: true })
    const actions = makeActions()
    actions.stage.mockResolvedValue({ kind: "lockHeld", detail: "index.lock exists" })
    render(
      <CommitBox
        rootDir="/r"
        status={repoStatus(0, { changes: [change("a.ts")] })}
        committing={false}
        actions={actions}
      />
    )
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: keep me" } })

    await act(async () => {
      fireEvent.click(screen.getByTestId("commit-button"))
    })

    expect(actions.commit).not.toHaveBeenCalled()
    expect(useGitStore.getState().commitDraft["/r"]).toBe("feat: keep me")
  })

  describe("one commit is one flow", () => {
    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((done) => {
        resolve = done
      })
      return { promise, resolve }
    }

    /** As the hosts mount it: busy state comes from the store. */
    function Host(props: Omit<React.ComponentProps<typeof CommitBox>, "committing">) {
      return <CommitBox {...props} committing={useGitStore((s) => s.ops.commit)} />
    }

    it("takes one commit however often the chord is pressed while it stages", async () => {
      setPanelPrefs({ smartCommit: true })
      act(() => useGitStore.getState().setCommitDraft("/r", "feat: once"))
      const actions = makeActions()
      const staging = deferred<null>()
      actions.stage.mockReturnValue(staging.promise)
      render(
        <Host
          rootDir="/r"
          status={repoStatus(0, { changes: [change("a.ts")] })}
          actions={actions}
        />
      )
      const box = screen.getByTestId("commit-message")
      act(() => {
        fireEvent.keyDown(box, { key: "Enter", ctrlKey: true })
        fireEvent.keyDown(box, { key: "Enter", ctrlKey: true })
      })
      expect(screen.getByTestId("commit-button")).toBeDisabled()
      fireEvent.keyDown(box, { key: "Enter", ctrlKey: true })
      await act(async () => staging.resolve(null))
      expect(actions.stage).toHaveBeenCalledTimes(1)
      expect(actions.commit).toHaveBeenCalledTimes(1)
      expect(useGitStore.getState().running).toEqual([])
    })

    it("keeps what was typed while the commit was under way", async () => {
      act(() => useGitStore.getState().setCommitDraft("/r", "feat: first"))
      const actions = makeActions()
      const committing = deferred<{ error: null; value: string }>()
      actions.commit.mockReturnValue(committing.promise)
      render(<Host rootDir="/r" status={repoStatus(1)} actions={actions} />)
      fireEvent.click(screen.getByTestId("commit-button"))
      fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: second" } })
      await act(async () => committing.resolve({ error: null, value: COMMITTED }))
      expect(useGitStore.getState().commitDraft["/r"]).toBe("feat: second")
    })

    it("finishes in the repository it started in after the panel moves on", async () => {
      setPanelPrefs({ smartCommit: true, postCommit: "push" })
      act(() => useGitStore.getState().setCommitDraft("/r", "feat: A only"))
      const first = makeActions()
      const second = makeActions()
      const staging = deferred<null>()
      first.stage.mockReturnValue(staging.promise)
      const { rerender } = render(
        <Host rootDir="/r" status={repoStatus(0, { changes: [change("a.ts")] })} actions={first} />
      )
      fireEvent.click(screen.getByTestId("commit-button"))
      act(() => useGitStore.getState().setRootDir("/other"))
      rerender(<Host rootDir="/other" status={repoStatus(1)} actions={second} />)
      await act(async () => staging.resolve(null))

      expect(first.commit).toHaveBeenCalledWith("feat: A only", expect.anything())
      expect(first.push).toHaveBeenCalledWith(expect.objectContaining({ source: COMMITTED }))
      expect(second.commit).not.toHaveBeenCalled()
      expect(second.push).not.toHaveBeenCalled()
    })

    it("commits nothing while a message is being generated", () => {
      setAiEnabled(true)
      act(() => useGitStore.getState().setCommitDraft("/r", "old message"))
      mockAi = { generating: true, preview: "feat: new", agentName: null }
      const actions = makeActions()
      render(<Host rootDir="/r" status={repoStatus(1)} actions={actions} />)
      fireEvent.keyDown(screen.getByTestId("commit-message"), { key: "Enter", ctrlKey: true })
      fireEvent.keyDown(screen.getByTestId("commit-message"), { key: "ArrowUp" })
      expect(actions.commit).not.toHaveBeenCalled()
      expect(useGitStore.getState().commitDraft["/r"]).toBe("old message")
    })
  })

  describe("amending", () => {
    it("names the commit it replaces and commits against exactly that one", async () => {
      act(() => useGitStore.getState().setAmend(true))
      const actions = makeActions()
      render(<CommitBox rootDir="/r" status={repoStatus()} committing={false} actions={actions} />)
      expect(await screen.findByText(`Replaces ${HEAD.slice(0, 7)} feat: the last one`)).toBe(
        screen.getByTestId("commit-amend-target")
      )
      await act(async () => {
        fireEvent.click(screen.getByTestId("commit-button"))
      })
      expect(actions.commit).toHaveBeenCalledWith("", {
        amend: true,
        signoff: false,
        expected: ON_HEAD,
      })
    })

    it("stages nothing by itself", async () => {
      setPanelPrefs({ smartCommit: true })
      act(() => useGitStore.getState().setAmend(true))
      const actions = makeActions()
      render(
        <CommitBox
          rootDir="/r"
          status={repoStatus(0, { changes: [change("a.ts")] })}
          committing={false}
          actions={actions}
        />
      )
      await act(async () => {
        fireEvent.click(screen.getByTestId("commit-button"))
      })
      expect(actions.stage).not.toHaveBeenCalled()
      expect(actions.commit).toHaveBeenCalled()
    })

    it("ends when the repository is on another branch", () => {
      act(() => useGitStore.getState().setAmend(true))
      const elsewhere = repoStatus(1, { branch: "topic" })
      act(() => useGitStore.getState().setStatus(elsewhere))
      render(
        <CommitBox rootDir="/r" status={elsewhere} committing={false} actions={makeActions()} />
      )
      expect(screen.queryByTestId("commit-amend-target")).not.toBeInTheDocument()
      expect(screen.getByTestId("commit-button")).toHaveTextContent("Commit 1 file")
    })
  })

  it("gates commit and post-commit actions by exact command availability", async () => {
    const user = userEvent.setup()
    const actions = {
      ...makeActions(),
      can: jest.fn((command: string) => command === "git_commit"),
    }
    render(<CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={actions} />)
    fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "feat: gate" } })
    expect(screen.getByTestId("commit-button")).not.toBeDisabled()
    await user.click(screen.getByTestId("commit-more"))
    expect(await screen.findByTestId("commit-and-push")).toHaveAttribute("data-disabled")
    expect(screen.getByTestId("commit-and-sync")).toHaveAttribute("data-disabled")
  })

  describe("with named change lists", () => {
    const LISTS = {
      head: HEAD,
      target: null,
      lists: [
        { id: "a", name: "Login", paths: ["a.ts"] },
        { id: "b", name: "Docs", paths: ["old.md"] },
      ],
    }
    const working = (over: Partial<GitStatus> = {}) =>
      repoStatus(0, {
        changes: [
          change("a.ts"),
          change("new.md", { origPath: "old.md", status: "renamed" }),
          change("c.ts"),
        ],
        ...over,
      })

    const choose = async (id: string) => {
      const user = userEvent.setup()
      await user.click(screen.getByTestId("commit-target"))
      await user.click(await screen.findByTestId(`commit-target-${id}`))
    }

    beforeEach(() => act(() => useGitStore.setState({ changeLists: { "/r": LISTS } })))

    it("commits the files of the chosen list and nothing else, both names of a moved one", async () => {
      const actions = makeActions()
      render(<CommitBox rootDir="/r" status={working()} committing={false} actions={actions} />)
      await choose("b")
      fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "docs: y" } })
      await act(async () => void fireEvent.click(screen.getByTestId("commit-button")))
      expect(actions.stage).not.toHaveBeenCalled()
      expect(actions.commit).toHaveBeenCalledWith("docs: y", {
        amend: false,
        signoff: false,
        expected: ON_HEAD,
        paths: ["old.md", "new.md"],
      })
    })

    it("keeps one message per list", async () => {
      render(
        <CommitBox rootDir="/r" status={working()} committing={false} actions={makeActions()} />
      )
      fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "the rest" } })
      await choose("a")
      expect(screen.getByTestId("commit-message")).toHaveValue("")
      fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "login" } })
      await choose("staged")
      expect(screen.getByTestId("commit-message")).toHaveValue("the rest")
      await choose("a")
      expect(screen.getByTestId("commit-message")).toHaveValue("login")
    })

    it("leaves listed files out of a smart commit", async () => {
      setPanelPrefs({ smartCommit: true })
      const actions = makeActions()
      render(<CommitBox rootDir="/r" status={working()} committing={false} actions={actions} />)
      expect(screen.getByTestId("commit-target")).toHaveTextContent("Files in no list")
      fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "rest" } })
      await act(async () => void fireEvent.click(screen.getByTestId("commit-button")))
      expect(actions.stage).toHaveBeenCalledWith(["c.ts"])
    })

    it("says that a partly staged file goes along whole", async () => {
      const status = working({ staged: [change("a.ts", { staged: true, group: "staged" })] })
      render(<CommitBox rootDir="/r" status={status} committing={false} actions={makeActions()} />)
      expect(screen.queryByTestId("commit-partly-staged")).not.toBeInTheDocument()
      await choose("a")
      expect(screen.getByTestId("commit-partly-staged")).toHaveTextContent("whole file")
    })

    it("commits a merge as a whole, whatever list was chosen", async () => {
      act(() => useGitStore.setState({ changeLists: { "/r": { ...LISTS, target: "a" } } }))
      const actions = makeActions()
      const status = working({
        isMerging: true,
        staged: [change("m.ts", { staged: true, group: "staged" })],
      })
      render(<CommitBox rootDir="/r" status={status} committing={false} actions={actions} />)
      expect(screen.getByTestId("commit-target")).toHaveTextContent("Staged changes")
      fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "merge" } })
      await act(async () => void fireEvent.click(screen.getByTestId("commit-button")))
      expect(actions.commit).toHaveBeenCalledWith(
        "merge",
        expect.not.objectContaining({ paths: expect.anything() })
      )
    })

    it("cannot commit an empty list", async () => {
      render(
        <CommitBox rootDir="/r" status={repoStatus(1)} committing={false} actions={makeActions()} />
      )
      await choose("a")
      fireEvent.change(screen.getByTestId("commit-message"), { target: { value: "x" } })
      expect(screen.getByTestId("commit-button")).toBeDisabled()
    })
  })
})
