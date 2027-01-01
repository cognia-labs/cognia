const mockVirtualCounts: number[] = []
// jsdom has no layout: render every windowed entry and record the count.
jest.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => {
    mockVirtualCounts.push(count)
    return {
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({
          index,
          key: index,
          start: index * 24,
          size: 24,
          end: (index + 1) * 24,
          lane: 0,
        })),
      getTotalSize: () => count * 24,
      measureElement: () => {},
    }
  },
}))

import { act, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TooltipProvider } from "@/components/ui/tooltip"
import { ChangesView, ROW_MOTION_LIMIT } from "./changes-view"
import { useGitStore } from "@/stores/git/git-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import type { GitDiscardPreview, GitStatus } from "@cognia/plugin-contract/types/git/index"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"

/** Tooltips need their provider, which the app mounts in its root layout. */
const render = (ui: React.ReactElement) => rtlRender(ui, { wrapper: TooltipProvider })

/** Set the confirm-discard panel preference (defaults to on when unset). */
function setConfirmDiscard(confirmDiscard: boolean) {
  act(() => {
    useSettingsStore.setState({
      settings: {
        gitSettings: {
          commitMessageAI: { enabled: false, conventionalCommits: true },
          panel: { confirmDiscard },
        },
      } as never,
    })
  })
}

const renderView = (actions: UseGitActionsResult, s: GitStatus = status) =>
  render(
    <ChangesView
      rootDir="/r"
      status={s}
      actions={actions}
      committing={false}
      selectedPath={null}
      onSelectFile={() => {}}
      onViewHistory={() => {}}
      onViewBlame={() => {}}
      onRestore={() => {}}
    />
  )

const status: GitStatus = {
  branch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [
    { path: "staged.ts", origPath: null, status: "modified", staged: true, group: "staged" },
  ],
  changes: [
    { path: "work.ts", origPath: null, status: "modified", staged: false, group: "changes" },
  ],
  merge: [{ path: "conf.ts", origPath: null, status: "conflicted", staged: false, group: "merge" }],
  isRebasing: false,
  isMerging: true,
}

const previewOf = (paths: string[]): GitDiscardPreview => ({
  expected: { branch: "main", head: "h" },
  targets: paths.map((path) => ({ path, tracked: true, stamp: `stamp of ${path}` })),
})

function makeActions(): UseGitActionsResult {
  return {
    // The capability probe every action row consults before enabling itself.
    can: jest.fn(() => true),
    init: jest.fn().mockResolvedValue(undefined),
    stage: jest.fn().mockResolvedValue(undefined),
    unstage: jest.fn().mockResolvedValue(undefined),
    discard: jest.fn().mockResolvedValue(null),
    restoreDiscarded: jest.fn(),
    dropRecovery: jest.fn(),
    previewDiscard: jest.fn(async (paths?: string[]) => ({
      error: null,
      value: previewOf(paths ?? []),
    })),
    commit: jest.fn().mockResolvedValue(undefined),
    checkout: jest.fn(),
    createBranch: jest.fn(),
    deleteBranch: jest.fn(),
    renameBranch: jest.fn(),
    fetch: jest.fn(),
    pull: jest.fn(),
    push: jest.fn(),
    pushTarget: jest.fn(),
    stopOperation: jest.fn(),
    sync: jest.fn(),
    stashPush: jest.fn(),
    stashPop: jest.fn(),
    stashApply: jest.fn(),
    stashDrop: jest.fn(),
    resolveConflict: jest.fn(),
    merge: jest.fn(),
    updateSubmodules: jest.fn(),
    lfsInstall: jest.fn(),
    lfsPull: jest.fn(),
    ignorePath: jest.fn().mockResolvedValue(undefined),
    mergeAbort: jest.fn(),
    remoteAdd: jest.fn().mockResolvedValue(undefined),
    remoteRemove: jest.fn().mockResolvedValue(undefined),
    createTag: jest.fn().mockResolvedValue(undefined),
    deleteTag: jest.fn().mockResolvedValue(undefined),
    pushTag: jest.fn().mockResolvedValue(undefined),
    reset: jest.fn().mockResolvedValue(undefined),
    restore: jest.fn().mockResolvedValue(undefined),
    rebase: jest.fn().mockResolvedValue(undefined),
    cherryPick: jest.fn().mockResolvedValue(undefined),
    revert: jest.fn().mockResolvedValue(undefined),
    sequencerContinue: jest.fn().mockResolvedValue(undefined),
    sequencerAbort: jest.fn().mockResolvedValue(undefined),
    interactiveRebase: jest.fn().mockResolvedValue(undefined),
  }
}

beforeEach(() => {
  act(() => {
    useGitStore.getState().reset()
    useGitStore.setState({ expandedGroups: { merge: true, staged: true, changes: true } })
    useSettingsStore.setState({ settings: null as never })
  })
})

describe("ChangesView", () => {
  it("propagates touch density to changed-file actions", () => {
    render(
      <ChangesView
        density="touch"
        rootDir="/r"
        status={status}
        actions={makeActions()}
        committing={false}
        selectedPath={null}
        onSelectFile={jest.fn()}
      />
    )

    expect(screen.getByTestId("stage-work.ts")).toHaveClass("size-11")
    expect(screen.getByTestId("group-toggle-changes")).toHaveClass("min-h-11")
  })

  it("renders all three groups", () => {
    render(
      <ChangesView
        rootDir="/r"
        status={status}
        actions={makeActions()}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
        onViewHistory={() => {}}
        onViewBlame={() => {}}
        onRestore={() => {}}
      />
    )
    expect(screen.getByTestId("change-group-merge")).toBeInTheDocument()
    expect(screen.getByTestId("change-group-staged")).toBeInTheDocument()
    expect(screen.getByTestId("change-group-changes")).toBeInTheDocument()
  })

  it("hides the commit box in compact review mode", () => {
    render(
      <ChangesView
        variant="review"
        rootDir="/r"
        status={status}
        actions={makeActions()}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
      />
    )

    expect(screen.queryByTestId("commit-box")).not.toBeInTheDocument()
    expect(screen.getByTestId("change-group-changes")).toBeInTheDocument()
  })

  it("stages all unstaged changes", () => {
    const actions = makeActions()
    render(
      <ChangesView
        rootDir="/r"
        status={status}
        actions={actions}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
        onViewHistory={() => {}}
        onViewBlame={() => {}}
        onRestore={() => {}}
      />
    )
    fireEvent.click(screen.getByTestId("group-action-changes-stage-all"))
    expect(actions.stage).toHaveBeenCalledWith(["work.ts"])
  })

  it("wires Add to .gitignore for untracked files in the changes group", async () => {
    const actions = makeActions()
    const withUntracked: GitStatus = {
      ...status,
      changes: [
        { path: "tmp.log", origPath: null, status: "untracked", staged: false, group: "changes" },
      ],
    }
    render(
      <ChangesView
        rootDir="/r"
        status={withUntracked}
        actions={actions}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
        onViewHistory={() => {}}
        onViewBlame={() => {}}
        onRestore={() => {}}
      />
    )
    fireEvent.contextMenu(screen.getByTestId("change-item-tmp.log"))
    fireEvent.click(await screen.findByTestId("gitignore-tmp.log"))
    expect(actions.ignorePath).toHaveBeenCalledWith("tmp.log")
  })

  it("does nothing to a submodule that is only meant for files", async () => {
    const actions = makeActions()
    const submodule = { commitChanged: true, modified: true, untracked: false }
    render(
      <ChangesView
        rootDir="/r"
        status={{
          ...status,
          changes: [
            ...status.changes,
            {
              path: "vendor/lib",
              origPath: null,
              status: "modified",
              staged: false,
              group: "changes",
              submodule,
            },
          ],
        }}
        actions={actions}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
        onViewHistory={() => {}}
        onViewBlame={() => {}}
        onRestore={() => {}}
      />
    )
    expect(screen.getByTestId("stage-vendor/lib")).toBeInTheDocument()
    expect(screen.queryByTestId("discard-vendor/lib")).not.toBeInTheDocument()
    fireEvent.contextMenu(screen.getByTestId("change-item-vendor/lib"))
    expect(await screen.findByText("View File History")).toBeInTheDocument()
    expect(screen.queryByTestId("blame-vendor/lib")).not.toBeInTheDocument()
    expect(screen.queryByTestId("restore-vendor/lib")).not.toBeInTheDocument()

    // Staging all takes its commit; discarding all leaves its folder alone.
    fireEvent.click(screen.getByTestId("group-action-changes-stage-all"))
    expect(actions.stage).toHaveBeenCalledWith(["work.ts", "vendor/lib"])
    await act(
      async () => void fireEvent.click(screen.getByTestId("group-action-changes-discard-all"))
    )
    expect(actions.previewDiscard).toHaveBeenCalledWith(["work.ts"])
  })

  it("selects a file with the correct staged flag", () => {
    const onSelectFile = jest.fn()
    render(
      <ChangesView
        rootDir="/r"
        status={status}
        actions={makeActions()}
        committing={false}
        selectedPath={null}
        onSelectFile={onSelectFile}
        onViewHistory={() => {}}
        onViewBlame={() => {}}
        onRestore={() => {}}
      />
    )
    fireEvent.click(screen.getByTestId("change-item-staged.ts"))
    expect(onSelectFile).toHaveBeenCalledWith("staged.ts", true)
    fireEvent.click(screen.getByTestId("change-item-work.ts"))
    expect(onSelectFile).toHaveBeenCalledWith("work.ts", false)
  })

  it("shows empty state with no changes", () => {
    const empty: GitStatus = { ...status, staged: [], changes: [], merge: [] }
    render(
      <ChangesView
        rootDir="/r"
        status={empty}
        actions={makeActions()}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
        onViewHistory={() => {}}
        onViewBlame={() => {}}
        onRestore={() => {}}
      />
    )
    expect(screen.getByTestId("no-changes")).toHaveTextContent("Working tree clean")
    // Nothing to offer without a history handler.
    expect(screen.queryByTestId("no-changes-history")).not.toBeInTheDocument()
  })

  it("offers the repository history from a clean tree", () => {
    const empty: GitStatus = { ...status, staged: [], changes: [], merge: [] }
    const onOpenHistory = jest.fn()
    render(
      <ChangesView
        rootDir="/r"
        status={empty}
        actions={makeActions()}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
        onOpenHistory={onOpenHistory}
      />
    )
    fireEvent.click(screen.getByTestId("no-changes-history"))
    expect(onOpenHistory).toHaveBeenCalledTimes(1)
  })

  it("confirms before discarding a file when the pref is on (default)", async () => {
    setConfirmDiscard(true)
    const actions = makeActions()
    renderView(actions)
    fireEvent.click(screen.getByTestId("discard-work.ts"))
    const confirm = await screen.findByTestId("discard-confirm-action")
    await waitFor(() => expect(confirm).toBeEnabled())
    // Dialog intercepts — nothing discarded yet.
    expect(actions.discard).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(confirm)
    })
    expect(actions.discard).toHaveBeenCalledWith(["work.ts"], {
      confirmed: previewOf(["work.ts"]),
      expectedRootDir: "/r",
    })
  })

  it("discards all of what is listed, and only that", async () => {
    setConfirmDiscard(true)
    const actions = makeActions()
    renderView(actions)
    fireEvent.click(screen.getByTestId("group-action-changes-discard-all"))
    const confirm = await screen.findByTestId("discard-confirm-action")
    await waitFor(() => expect(confirm).toBeEnabled())
    await act(async () => {
      fireEvent.click(confirm)
    })
    // By name: a file this view hides, or one written since, is not among them.
    expect(actions.previewDiscard).toHaveBeenCalledWith(["work.ts"])
    expect(actions.discard).toHaveBeenCalledWith(["work.ts"], expect.anything())
  })

  it("sends both old and new paths when unstaging a renamed file", () => {
    const actions = makeActions()
    const renamedStatus = {
      ...status,
      staged: [
        {
          path: "after.ts",
          origPath: "before.ts",
          status: "renamed" as const,
          staged: true,
          group: "staged" as const,
        },
      ],
    }
    render(
      <ChangesView
        rootDir="/r"
        status={renamedStatus}
        actions={actions}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
      />
    )
    fireEvent.click(screen.getByTestId("unstage-after.ts"))
    expect(actions.unstage).toHaveBeenCalledWith(["before.ts", "after.ts"])
  })

  it("closes a pending discard dialog if rootDir changes", async () => {
    setConfirmDiscard(true)
    const actions = makeActions()
    const { rerender } = render(
      <ChangesView
        rootDir="/repo-a"
        status={status}
        actions={actions}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
      />
    )
    fireEvent.click(screen.getByTestId("discard-work.ts"))
    expect(await screen.findByTestId("discard-confirm")).toBeInTheDocument()
    rerender(
      <ChangesView
        rootDir="/repo-b"
        status={status}
        actions={actions}
        committing={false}
        selectedPath={null}
        onSelectFile={() => {}}
      />
    )
    expect(screen.queryByTestId("discard-confirm")).not.toBeInTheDocument()
    expect(actions.discard).not.toHaveBeenCalled()
  })

  it("wires every group and file action", async () => {
    setConfirmDiscard(false)
    const actions = makeActions()
    const onSelectFile = jest.fn()
    const onViewHistory = jest.fn()
    const onViewBlame = jest.fn()
    const onRestore = jest.fn()
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    render(
      <ChangesView
        rootDir="/r"
        status={status}
        actions={actions}
        committing={false}
        selectedPath="conf.ts"
        onSelectFile={onSelectFile}
        onViewHistory={onViewHistory}
        onViewBlame={onViewBlame}
        onRestore={onRestore}
      />
    )

    for (const group of ["merge", "staged", "changes"]) {
      fireEvent.click(screen.getByTestId(`group-toggle-${group}`))
      fireEvent.click(screen.getByTestId(`group-toggle-${group}`))
    }
    fireEvent.click(screen.getByTestId("group-action-staged-unstage-all"))
    fireEvent.click(screen.getByTestId("unstage-staged.ts"))
    fireEvent.click(screen.getByTestId("stage-work.ts"))
    fireEvent.click(screen.getByTestId("change-item-conf.ts"))

    const chooseMenuAction = async (path: string, name: string) => {
      fireEvent.contextMenu(screen.getByTestId(`change-item-${path}`))
      fireEvent.click(await screen.findByRole("menuitem", { name }))
    }

    for (const path of ["conf.ts", "staged.ts", "work.ts"]) {
      await chooseMenuAction(path, "Copy Path")
      await chooseMenuAction(path, "View File History")
      await chooseMenuAction(path, "View Blame")
    }
    for (const path of ["staged.ts", "work.ts"]) {
      fireEvent.contextMenu(screen.getByTestId(`change-item-${path}`))
      fireEvent.click(await screen.findByTestId(`restore-${path}`))
      fireEvent.keyDown(document, { key: "Escape" })
    }

    expect(actions.unstage).toHaveBeenCalledWith(["staged.ts"])
    expect(actions.stage).toHaveBeenCalledWith(["work.ts"])
    expect(onSelectFile).toHaveBeenCalledWith("conf.ts", false)
    expect(writeText).toHaveBeenCalledTimes(3)
    expect(onViewHistory).toHaveBeenCalledTimes(3)
    expect(onViewBlame).toHaveBeenCalledTimes(3)
    expect(onRestore.mock.calls).toEqual([
      ["staged.ts", true],
      ["work.ts", false],
    ])
  })

  it("removes or disables unavailable file mutations", () => {
    const actions = makeActions()
    actions.can = () => false
    renderView(actions)

    expect(screen.getByTestId("group-action-staged-unstage-all")).toBeDisabled()
    expect(screen.getByTestId("group-action-changes-stage-all")).toBeDisabled()
    expect(screen.getByTestId("group-action-changes-discard-all")).toBeDisabled()
    expect(screen.queryByTestId("unstage-staged.ts")).not.toBeInTheDocument()
    expect(screen.queryByTestId("stage-work.ts")).not.toBeInTheDocument()
    expect(screen.queryByTestId("discard-work.ts")).not.toBeInTheDocument()
  })

  describe("row motion", () => {
    it("wraps each row in an enter/exit animation for an ordinary change set", () => {
      renderView(makeActions())
      // merge + staged + changes: one animated row each.
      expect(screen.getAllByTestId("change-row-motion")).toHaveLength(3)
    })

    it("renders plain rows past the limit, and they still act", () => {
      const many: GitStatus = {
        ...status,
        merge: [],
        staged: [],
        changes: Array.from({ length: ROW_MOTION_LIMIT + 1 }, (_, i) => ({
          path: `f${i}.ts`,
          origPath: null,
          status: "modified" as const,
          staged: false,
          group: "changes" as const,
        })),
      }
      const actions = makeActions()
      mockVirtualCounts.length = 0
      renderView(actions, many)
      expect(screen.queryByTestId("change-row-motion")).not.toBeInTheDocument()
      // Windowed: one header plus every row go through the virtualizer.
      expect(screen.getByTestId("changes-windowed")).toBeInTheDocument()
      expect(mockVirtualCounts.at(-1)).toBe(ROW_MOTION_LIMIT + 2)
      expect(screen.getByText("f0.ts")).toBeInTheDocument()
      expect(screen.getByText(`f${ROW_MOTION_LIMIT}.ts`)).toBeInTheDocument()
      fireEvent.click(screen.getByTestId(`stage-f${ROW_MOTION_LIMIT}.ts`))
      expect(actions.stage).toHaveBeenCalledWith([`f${ROW_MOTION_LIMIT}.ts`])
      // Group actions still work from the windowed header.
      fireEvent.click(screen.getByTestId("group-action-changes-stage-all"))
      expect(actions.stage).toHaveBeenLastCalledWith(many.changes.map((c) => c.path))
      // Collapsing the group leaves only its header in the window.
      fireEvent.click(screen.getByTestId("group-toggle-changes"))
      expect(mockVirtualCounts.at(-1)).toBe(1)
      expect(screen.queryByText("f0.ts")).not.toBeInTheDocument()
      fireEvent.click(screen.getByTestId("group-toggle-changes"))
    })

    it("keeps small lists out of the window", () => {
      renderView(makeActions())
      expect(screen.queryByTestId("changes-windowed")).not.toBeInTheDocument()
    })

    it("keeps rows to the pane's width instead of the longest path's", () => {
      renderView(makeActions())
      expect(screen.getByTestId("changes-scroll")).toHaveClass(
        "[&_[data-slot=scroll-area-viewport]>div]:!block"
      )
    })

    it("renders plain rows under reduced motion, and they still act", () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const motionModule = require("motion/react") as { useReducedMotion: () => boolean }
      const spy = jest.spyOn(motionModule, "useReducedMotion").mockReturnValue(true)
      try {
        const actions = makeActions()
        renderView(actions)
        expect(screen.queryByTestId("change-row-motion")).not.toBeInTheDocument()
        fireEvent.click(screen.getByTestId("stage-work.ts"))
        expect(actions.stage).toHaveBeenCalledWith(["work.ts"])
      } finally {
        spy.mockRestore()
      }
    })
  })

  describe("named change lists", () => {
    const tree: GitStatus = {
      ...status,
      merge: [],
      isMerging: false,
      changes: ["a.ts", "b.ts"].map((path) => ({
        path,
        origPath: null,
        status: "modified" as const,
        staged: false,
        group: "changes" as const,
      })),
    }
    const lists = () => useGitStore.getState().changeLists["/r"]

    beforeEach(() => act(() => useGitStore.setState({ changeLists: {} })))

    const useLists = () =>
      act(() =>
        useGitStore.setState({
          changeLists: {
            "/r": {
              head: null,
              target: null,
              lists: [{ id: "l", name: "Login", paths: ["a.ts"] }],
            },
          },
        })
      )

    it("puts a file into a new list from its menu", async () => {
      renderView(makeActions(), tree)
      const user = userEvent.setup()
      await user.pointer({
        keys: "[MouseRight]",
        target: screen.getByTestId("change-item-a.ts"),
      })
      // By keyboard: jsdom has no layout, so the pointer's way into the submenu closes it.
      const menu = await screen.findByTestId("list-menu-a.ts")
      act(() => menu.focus())
      await user.keyboard("{ArrowRight}")
      await waitFor(() => expect(screen.getByTestId("list-new-a.ts")).toHaveFocus())
      await user.keyboard("{Enter}")
      await user.type(await screen.findByTestId("change-list-name"), "Login")
      await user.click(screen.getByTestId("change-list-confirm"))
      expect(lists().lists).toMatchObject([{ name: "Login", paths: ["a.ts"] }])
    })

    it("acts on the files of a list, and on the others without them", async () => {
      useLists()
      const actions = makeActions()
      renderView(actions, tree)
      fireEvent.click(screen.getByTestId("group-action-list:l-stage-all"))
      expect(actions.stage).toHaveBeenLastCalledWith(["a.ts"])
      fireEvent.click(screen.getByTestId("group-action-changes-stage-all"))
      expect(actions.stage).toHaveBeenLastCalledWith(["b.ts"])
      await act(async () => {
        fireEvent.click(screen.getByTestId("group-action-list:l-discard-all"))
      })
      expect(actions.previewDiscard).toHaveBeenCalledWith(["a.ts"])
    })

    it("sets the commit box to a list, folds it and removes it without its files", async () => {
      useLists()
      renderView(makeActions(), tree)
      fireEvent.click(screen.getByTestId("group-action-list:l-commit"))
      expect(screen.getByTestId("commit-target")).toHaveTextContent("Login")
      fireEvent.click(screen.getByTestId("group-toggle-list:l"))
      await waitFor(() => expect(screen.queryByTestId("change-item-a.ts")).not.toBeInTheDocument())
      const user = userEvent.setup()
      await user.click(screen.getByTestId("list-more-l"))
      await user.click(await screen.findByTestId("list-remove-l"))
      expect(lists()).toBeUndefined()
      expect(screen.getByTestId("change-item-a.ts")).toBeInTheDocument()
    })

    it("keeps an empty list on screen", () => {
      useLists()
      renderView(makeActions(), { ...tree, changes: [] })
      expect(screen.getByTestId("change-group-list:l")).toHaveTextContent("No changed files")
    })
  })
})
