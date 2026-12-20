import { act, renderHook } from "@testing-library/react"
import { useEffectiveCwd } from "./use-effective-cwd"
import { useProjectStore } from "@/stores/project/project-store"
import { useSettingsStore } from "@/stores/settings"
import { useCharacter } from "@/lib/data-hooks/context"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { AppSettings } from "@cognia/agent-config-types"

jest.mock("@/lib/data-hooks/context", () => ({ useCharacter: jest.fn() }))

const useCharacterMock = useCharacter as jest.Mock

function makeProject(path: string): Project {
  return {
    id: "proj-1",
    name: "Workspace",
    roots: [{ id: "r1", path, isPrimary: true }],
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    isArchived: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    lastAccessedAt: new Date(),
  } as Project
}

function seedStores(opts: {
  project?: Project | null
  active?: boolean
  defaultWorkingDir?: string
}) {
  const projects = opts.project ? [opts.project] : []
  useProjectStore.setState({
    projects,
    activeProjectId: opts.active && opts.project ? opts.project.id : null,
    loaded: false,
  })
  useSettingsStore.setState({
    settings: { defaultWorkingDir: opts.defaultWorkingDir } as AppSettings,
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  useCharacterMock.mockReturnValue(undefined)
  seedStores({})
})

describe("useEffectiveCwd", () => {
  it("returns the session workingDir when set", () => {
    seedStores({ project: makeProject("/ws"), active: true, defaultWorkingDir: "/def" })
    const { result } = renderHook(() => useEffectiveCwd({ workingDir: "/session" }))
    expect(result.current).toBe("/session")
  })

  it("falls back to the active workspace primary root", () => {
    seedStores({ project: makeProject("/ws"), active: true, defaultWorkingDir: "/def" })
    const { result } = renderHook(() => useEffectiveCwd({}))
    expect(result.current).toBe("/ws")
  })

  it("ignores a workspace that exists but is not active", () => {
    seedStores({ project: makeProject("/ws"), active: false, defaultWorkingDir: "/def" })
    const { result } = renderHook(() => useEffectiveCwd({}))
    expect(result.current).toBe("/def")
  })

  it("uses the character default between workspace and app default", () => {
    seedStores({ defaultWorkingDir: "/def" })
    useCharacterMock.mockReturnValue({ id: "char-1", workingDir: "/char" })
    const { result } = renderHook(() => useEffectiveCwd({ characterId: "char-1" }))
    expect(useCharacterMock).toHaveBeenCalledWith("char-1")
    expect(result.current).toBe("/char")
  })

  it("re-renders when the app default changes", () => {
    seedStores({ defaultWorkingDir: "/def" })
    const { result, rerender } = renderHook(() => useEffectiveCwd({}))
    expect(result.current).toBe("/def")
    act(() => seedStores({ defaultWorkingDir: "/next" }))
    rerender()
    expect(result.current).toBe("/next")
  })

  it("returns null when nothing in the chain resolves", () => {
    const { result } = renderHook(() => useEffectiveCwd(null))
    expect(result.current).toBeNull()
  })

  it("answers no directory for a conversation in a lightweight SSH workspace", () => {
    seedStores({ project: makeProject("/ws"), active: true, defaultWorkingDir: "/def" })
    useCharacterMock.mockReturnValue({ id: "char-1", workingDir: "/char" })
    const { result } = renderHook(() =>
      useEffectiveCwd({
        projectId: "proj-1",
        characterId: "char-1",
        workingDir: "/session",
        executionContext: {
          location: "local",
          workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
          projectId: "",
          projectRoot: "",
          taskWorkspace: { taskId: "task-workspace:1", workspaceKey: "ssh:1" },
        },
      })
    )
    expect(result.current).toBeNull()
  })
})
