/** @jest-environment jsdom */

import { renderHook } from "@testing-library/react"

jest.mock("dexie-react-hooks", () => ({ useLiveQuery: jest.fn() }))
jest.mock("@/hooks/scheduler/use-scheduler-host-target", () => ({
  useSchedulerHostTarget: jest.fn(),
}))
jest.mock("@/hooks/workspace/use-can-open-folder", () => ({ useCanOpenFolder: jest.fn() }))
jest.mock("@/lib/db/schema", () => ({ getDb: jest.fn() }))
jest.mock("@/lib/scheduler/scheduler-db", () => ({ schedulerDb: { getAllTasks: jest.fn() } }))
jest.mock("@/stores/project/project-store", () => {
  const state = { projects: [] as unknown[] }
  const useProjectStore = (selector: (s: typeof state) => unknown) => selector(state)
  useProjectStore.getState = () => state
  return { useProjectStore }
})

import { useLiveQuery } from "dexie-react-hooks"

import { useSchedulerHostTarget } from "@/hooks/scheduler/use-scheduler-host-target"
import { useCanOpenFolder } from "@/hooks/workspace/use-can-open-folder"
import { getDb } from "@/lib/db/schema"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { useProjectStore } from "@/stores/project/project-store"

import { useGlanceStart } from "./use-glance-start"

const useLiveQueryMock = useLiveQuery as unknown as jest.Mock
const hostTargetMock = useSchedulerHostTarget as jest.Mock
const canOpenMock = useCanOpenFolder as jest.Mock
const getDbMock = getDb as unknown as jest.Mock
const getAllTasksMock = schedulerDb.getAllTasks as jest.Mock
const projectState = (
  useProjectStore as unknown as { getState: () => { projects: unknown[] } }
).getState()

const NOW = 1_900_000_000_000

interface SessionRow {
  id: string
  kind: string
  lastMessageAt?: number
  visibility?: string
}

/** A db whose `sessions.where("kind").equals(kind)` honours the kind and the filter. */
function fakeDb({ teams, sessions }: { teams: number; sessions: SessionRow[] }) {
  const where = jest.fn((index: string) => {
    expect(index).toBe("kind")
    return {
      equals: (kind: string) => ({
        filter: (keep: (row: SessionRow) => boolean) => ({
          first: async () => sessions.filter((row) => row.kind === kind).find(keep),
        }),
      }),
    }
  })
  return { teams: { count: jest.fn(async () => teams) }, sessions: { where } }
}

let liveValue: unknown
function lastQuery() {
  const call = useLiveQueryMock.mock.calls.at(-1)!
  return { run: call[0] as () => Promise<unknown>, deps: call[1] as unknown[], fallback: call[2] }
}

beforeEach(() => {
  jest.clearAllMocks()
  liveValue = null
  useLiveQueryMock.mockImplementation(() => liveValue)
  hostTargetMock.mockReturnValue({ target: "local" })
  canOpenMock.mockReturnValue(true)
  projectState.projects = []
  getAllTasksMock.mockResolvedValue([])
  getDbMock.mockReturnValue(fakeDb({ teams: 4, sessions: [] }))
})

describe("useGlanceStart", () => {
  it("is null, and reads nothing, while disabled", async () => {
    liveValue = { hasGroupChat: true, groupChatStarted: false, hasScheduledTask: false }
    const { result } = renderHook(() => useGlanceStart(false, NOW))
    expect(result.current).toBeNull()
    await expect(lastQuery().run()).resolves.toBeNull()
    expect(getDbMock).not.toHaveBeenCalled()
  })

  it("is null until the first read lands", () => {
    const { result } = renderHook(() => useGlanceStart(true, NOW))
    expect(result.current).toBeNull()
    expect(lastQuery().fallback).toBeNull()
  })

  it("builds the slice from the reads and the live stores", () => {
    liveValue = { hasGroupChat: true, groupChatStarted: false, hasScheduledTask: true }
    projectState.projects = [
      { id: "p1", roots: [], isArchived: false },
      { id: "p2", roots: [{ id: "r", path: "/code", isPrimary: true }], isArchived: false },
    ]
    const { result } = renderHook(() => useGlanceStart(true, NOW))
    expect(result.current).toEqual({
      updatedAt: NOW,
      steps: [
        { id: "folder", done: true },
        { id: "group-chat", done: false, create: false },
        { id: "schedule", done: true },
      ],
    })
  })

  it("does not count an archived workspace's root folder", () => {
    liveValue = { hasGroupChat: true, groupChatStarted: false, hasScheduledTask: false }
    projectState.projects = [
      { id: "p2", roots: [{ id: "r", path: "/code", isPrimary: true }], isArchived: true },
    ]
    const { result } = renderHook(() => useGlanceStart(true, NOW))
    expect(result.current?.steps[0]).toEqual({ id: "folder", done: false })
  })

  it("leaves out the folder step where no folder can be opened", () => {
    liveValue = { hasGroupChat: true, groupChatStarted: false, hasScheduledTask: false }
    canOpenMock.mockReturnValue(false)
    const { result } = renderHook(() => useGlanceStart(true, NOW))
    expect(result.current?.steps.map((s) => s.id)).toEqual(["group-chat", "schedule"])
  })

  it("leaves out the schedule step and skips the scheduler read when tasks run elsewhere", async () => {
    liveValue = { hasGroupChat: true, groupChatStarted: false, hasScheduledTask: false }
    hostTargetMock.mockReturnValue({ target: "paired" })
    const { result } = renderHook(() => useGlanceStart(true, NOW))
    expect(result.current?.steps.map((s) => s.id)).toEqual(["folder", "group-chat"])
    expect(lastQuery().deps).toEqual([true, false])
    await lastQuery().run()
    expect(getAllTasksMock).not.toHaveBeenCalled()
  })

  describe("the read", () => {
    it("counts group chats, finds a started group-chat conversation, and reads the tasks", async () => {
      getDbMock.mockReturnValue(
        fakeDb({
          teams: 2,
          sessions: [
            { id: "dm", kind: "direct", lastMessageAt: 5 },
            { id: "empty-room", kind: "team" },
            { id: "room", kind: "team", lastMessageAt: 9 },
          ],
        })
      )
      getAllTasksMock.mockResolvedValue([
        { id: "task-1", type: "prompt", createdBy: { kind: "user" } },
      ])
      renderHook(() => useGlanceStart(true, NOW))
      expect(lastQuery().deps).toEqual([true, true])
      await expect(lastQuery().run()).resolves.toEqual({
        hasGroupChat: true,
        groupChatStarted: true,
        hasScheduledTask: true,
      })
    })

    it("counts only a scheduled task the user set up, not seeded upkeep or a plugin's", async () => {
      getAllTasksMock.mockResolvedValue([
        { id: "system:files-trash-purge", type: "files-trash-purge", createdBy: { kind: "user" } },
        { id: "drift", type: "plugin", createdBy: { kind: "plugin", pluginId: "gov" } },
      ])
      renderHook(() => useGlanceStart(true, NOW))
      await expect(lastQuery().run()).resolves.toMatchObject({ hasScheduledTask: false })
      getAllTasksMock.mockResolvedValue([
        { id: "system:files-trash-purge", type: "files-trash-purge", createdBy: { kind: "user" } },
        { id: "digest", type: "prompt", createdBy: { kind: "user" } },
      ])
      await expect(lastQuery().run()).resolves.toMatchObject({ hasScheduledTask: true })
    })

    it("ignores a direct conversation, an empty group chat and an embedded one", async () => {
      getDbMock.mockReturnValue(
        fakeDb({
          teams: 0,
          sessions: [
            { id: "dm", kind: "direct", lastMessageAt: 5 },
            { id: "empty-room", kind: "team" },
            { id: "side", kind: "team", lastMessageAt: 9, visibility: "embedded" },
          ],
        })
      )
      renderHook(() => useGlanceStart(true, NOW))
      await expect(lastQuery().run()).resolves.toEqual({
        hasGroupChat: false,
        groupChatStarted: false,
        hasScheduledTask: false,
      })
    })
  })
})
