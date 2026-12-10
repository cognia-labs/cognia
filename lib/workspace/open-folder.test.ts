/**
 * @jest-environment jsdom
 */
import {
  openFolderAsWorkspace,
  openPathAsWorkspace,
  openPathAsWorkspaceWhenLoaded,
} from "./open-folder"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { useProjectStore } from "@/stores/project/project-store"
import { primaryRootOf } from "@/lib/workspace/roots"
import * as tauri from "@/lib/tauri"
import { open as openDialog } from "@tauri-apps/plugin-dialog"

jest.mock("@/lib/tauri")
jest.mock("@tauri-apps/plugin-dialog", () => ({ open: jest.fn() }))
jest.mock("@/lib/db/projects", () => ({
  getAllProjects: jest.fn(async () => []),
  loadActiveProjectId: jest.fn(async () => null),
  putProject: jest.fn(async () => undefined),
  deleteProjectRow: jest.fn(async () => undefined),
  persistActiveProjectId: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginEventHooks: () => ({
    dispatchProjectCreate: jest.fn(async () => undefined),
    dispatchProjectUpdate: jest.fn(async () => undefined),
    dispatchProjectSwitch: jest.fn(),
  }),
}))

const pickMock = openDialog as jest.Mock

beforeEach(() => {
  useProjectStore.setState({ projects: [], activeProjectId: null, loaded: false })
  ;(tauri.isTauri as jest.Mock).mockReturnValue(true)
  pickMock.mockReset()
})

it("returns null on Web", async () => {
  ;(tauri.isTauri as jest.Mock).mockReturnValue(false)
  expect(await openFolderAsWorkspace()).toBeNull()
})

it("returns null when the picker is cancelled", async () => {
  pickMock.mockResolvedValue(null)
  expect(await openFolderAsWorkspace()).toBeNull()
})

it("creates + activates a workspace from the picked folder", async () => {
  pickMock.mockResolvedValue("/Users/me/proj")
  const created = await openFolderAsWorkspace()
  expect(created).not.toBeNull()
  expect(primaryRootOf(created!)?.path).toBe("/Users/me/proj")
  expect(created!.name).toBe("proj")
  expect(useProjectStore.getState().activeProjectId).toBe(created!.id)
})

describe("openPathAsWorkspace", () => {
  it("returns null for a blank path", () => {
    expect(openPathAsWorkspace("   ")).toBeNull()
    expect(useProjectStore.getState().projects).toHaveLength(0)
  })

  it("creates + activates a workspace for a given path", () => {
    const created = openPathAsWorkspace("/Users/me/proj")
    expect(created).not.toBeNull()
    expect(primaryRootOf(created!)?.path).toBe("/Users/me/proj")
    expect(useProjectStore.getState().activeProjectId).toBe(created!.id)
    expect(useProjectStore.getState().projects).toHaveLength(1)
  })

  it("re-activates an existing workspace instead of duplicating it", () => {
    const first = openPathAsWorkspace("/Users/me/proj")
    useProjectStore.setState({ activeProjectId: null })
    const again = openPathAsWorkspace("/Users/me/proj")
    expect(again!.id).toBe(first!.id)
    expect(useProjectStore.getState().projects).toHaveLength(1)
    expect(useProjectStore.getState().activeProjectId).toBe(first!.id)
  })

  it("dedupes the picker flow too", async () => {
    pickMock.mockResolvedValue("/Users/me/proj")
    const first = await openFolderAsWorkspace()
    const again = await openFolderAsWorkspace()
    expect(again!.id).toBe(first!.id)
    expect(useProjectStore.getState().projects).toHaveLength(1)
  })

  it("restores an archived workspace instead of cloning it", () => {
    const first = openPathAsWorkspace("/Users/me/proj")
    useProjectStore.setState((s) => ({
      projects: s.projects.map((p) => ({ ...p, isArchived: true })),
      activeProjectId: null,
    }))
    const again = openPathAsWorkspace("/Users/me/proj")
    expect(again!.id).toBe(first!.id)
    expect(again!.isArchived).toBe(false)
    expect(useProjectStore.getState().projects).toHaveLength(1)
    expect(useProjectStore.getState().activeProjectId).toBe(first!.id)
  })

  it("prefers a live workspace over an archived one for the same folder", () => {
    const archived = openPathAsWorkspace("/Users/me/proj")!
    useProjectStore.setState((s) => ({
      projects: [
        ...s.projects.map((p) => ({ ...p, isArchived: true })),
        { ...s.projects[0], id: "live", isArchived: false },
      ],
    }))
    const again = openPathAsWorkspace("/Users/me/proj")
    expect(again!.id).toBe("live")
    expect(useProjectStore.getState().projects.find((p) => p.id === archived.id)?.isArchived).toBe(
      true
    )
  })

  it("refuses local workspace creation and local unarchive on a paired client (F13)", () => {
    const live = openPathAsWorkspace("/Users/me/live")!
    const archived = openPathAsWorkspace("/Users/me/archived")!
    useProjectStore.setState((s) => ({
      projects: s.projects.map((p) => (p.id === archived.id ? { ...p, isArchived: true } : p)),
      activeProjectId: null,
    }))
    setRuntimeSnapshot({
      target: { id: "host-1", kind: "companion", platform: "web", hostKind: "desktop" },
      vaultState: "unlocked",
      connectionState: "online",
    })
    try {
      expect(openPathAsWorkspace("/Users/me/brand-new")).toBeNull()
      expect(openPathAsWorkspace("/Users/me/archived")).toBeNull()
      expect(useProjectStore.getState().projects).toHaveLength(2)
      expect(
        useProjectStore.getState().projects.find((p) => p.id === archived.id)?.isArchived
      ).toBe(true)
      expect(openPathAsWorkspace("/Users/me/live")?.id).toBe(live.id)
      expect(useProjectStore.getState().activeProjectId).toBe(live.id)
    } finally {
      __resetRuntimeSnapshotForTesting()
    }
  })
})

describe("openPathAsWorkspaceWhenLoaded", () => {
  it("dedupes against the persisted list a cold start has not hydrated yet (F42)", async () => {
    const projectsDb = jest.requireMock("@/lib/db/projects") as {
      getAllProjects: jest.Mock
      loadActiveProjectId: jest.Mock
    }
    const stored = {
      id: "stored",
      name: "proj",
      roots: [{ id: "r", path: "/Users/me/proj", isPrimary: true }],
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      lastAccessedAt: new Date(0),
    }
    projectsDb.getAllProjects.mockResolvedValueOnce([stored])
    projectsDb.loadActiveProjectId.mockResolvedValueOnce("stored")

    const opened = await openPathAsWorkspaceWhenLoaded("/Users/me/proj")

    expect(opened?.id).toBe("stored")
    expect(useProjectStore.getState().projects.map((p) => p.id)).toContain("stored")
    expect(
      useProjectStore.getState().projects.filter((p) => primaryRootOf(p)?.path === "/Users/me/proj")
    ).toHaveLength(1)
  })
})
