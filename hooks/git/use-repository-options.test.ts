import { act, renderHook } from "@testing-library/react"
import { gitTargetFromRemote } from "@/lib/git/target"
import type { RemoteGitWorkspace } from "@/lib/git/commands"
import { useGitStore } from "@/stores/git/git-store"
import { useProjectStore } from "@/stores/project/project-store"
import type { WorkspaceRoot } from "@cognia/plugin-contract/types/workspace/index"
import { useRepositoryOptions, type RepositorySources } from "./use-repository-options"

const root = (path: string, extra: Partial<WorkspaceRoot> = {}) =>
  ({ id: path, path, isPrimary: false, ...extra }) as WorkspaceRoot

const summary = (sources: RepositorySources) => {
  const { result } = renderHook(() => useRepositoryOptions(sources))
  return result.current.map((group) => [
    group.kind,
    group.options.map((option) => [option.label, option.active]),
  ])
}

beforeEach(() =>
  act(() => {
    useGitStore.getState().reset()
    useGitStore.setState({ rootDir: "/work/app" })
    useProjectStore.setState({
      activeProjectId: "p",
      projects: [{ id: "p", roots: [root("/work/app"), root("/work/docs/")] }] as never,
    })
  })
)

describe("useRepositoryOptions", () => {
  it("offers the folders of the active workspace, named by their folder", () => {
    expect(summary({})).toEqual([
      [
        "originals",
        [
          ["app", true],
          ["docs", false],
        ],
      ],
    ])
  })

  it("marks the folder the open repository was found from, not its neighbour", () => {
    act(() => useGitStore.getState().setRootDir("/work", "/work/docs/"))
    expect(summary({})).toEqual([
      [
        "originals",
        [
          ["app", false],
          ["docs", true],
        ],
      ],
    ])
  })

  it("puts a conversation's own copies first, and explicit roots before the workspace's", () => {
    expect(
      summary({ taskCopies: [root("/tasks/1/app")], roots: [root("C:\\work\\api", { label: "" })] })
    ).toEqual([
      ["taskCopies", [["app", false]]],
      ["originals", [["api", false]]],
    ])
  })

  it("lists the machine's workspaces instead while paired, a worktree of one included", () => {
    const workspaces = [
      { workspaceId: "a", displayName: "App", repositoryState: { isRepo: true, rootDir: "" } },
      { workspaceId: "b", displayName: "Docs", repositoryState: { isRepo: true, rootDir: "" } },
    ] as unknown as RemoteGitWorkspace[]
    act(() => useGitStore.setState({ rootDir: gitTargetFromRemote("a", "") }))
    const onSelectRemoteWorkspace = jest.fn()
    const { result } = renderHook(() =>
      useRepositoryOptions({ remoteWorkspaces: workspaces, onSelectRemoteWorkspace })
    )
    expect(result.current).toHaveLength(1)
    expect(result.current[0].options.map((o) => [o.label, o.active])).toEqual([
      ["App", true],
      ["Docs", false],
    ])
    result.current[0].options[1].select()
    expect(onSelectRemoteWorkspace).toHaveBeenCalledWith(workspaces[1])
  })

  it("binds the folder that is picked", () => {
    const { result } = renderHook(() => useRepositoryOptions({}))
    act(() => result.current[0].options[1].select())
    expect(useGitStore.getState().rootDir).toBe("/work/docs/")
  })

  it("has no group for what there is none of", () => {
    act(() => useProjectStore.setState({ activeProjectId: null }))
    expect(summary({ taskCopies: [] })).toEqual([])
  })
})
