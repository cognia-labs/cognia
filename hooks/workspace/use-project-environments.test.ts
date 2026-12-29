/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { act, renderHook, waitFor } from "@testing-library/react"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import type { WorkspaceEnvironments } from "@/lib/project-environment/environment-choice"
import type {
  ProjectEnvironment,
  ProjectEnvironmentRun,
} from "@cognia/plugin-contract/types/project-environment"

let mockDriven: object | null = null
const mockDrivenListeners = new Set<() => void>()
jest.mock("@/lib/tauri/transport-routing", () => ({
  ...jest.requireActual("@/lib/tauri/transport-routing"),
  getActiveRemoteTransport: () => mockDriven,
  subscribeActiveRemoteTransport: (listener: () => void) => {
    mockDrivenListeners.add(listener)
    return () => mockDrivenListeners.delete(listener)
  },
}))
const mockRead = jest.fn<Promise<WorkspaceEnvironments>, [string]>()
const mockHostListeners = new Set<() => void>()
jest.mock("@/lib/workspace/environment-source", () => ({
  workspaceEnvironments: (projectId: string) => mockRead(projectId),
  subscribeDrivenHostEnvironments: (listener: () => void) => {
    mockHostListeners.add(listener)
    return () => mockHostListeners.delete(listener)
  },
}))

import { useLastEnvironmentRuns, useProjectEnvironments } from "./use-project-environments"

const row = (id: string, projectId = "app") =>
  ({ id, projectId, name: id, isEnabled: true, updatedAt: 1 }) as ProjectEnvironment
const of = (...ids: string[]): WorkspaceEnvironments => ({
  defaultEnvironmentId: ids[0] ?? null,
  environments: ids.map((id) => row(id)),
})
const drive = (host: object | null) =>
  act(() => {
    mockDriven = host
    mockDrivenListeners.forEach((listener) => listener())
  })

beforeEach(async () => {
  mockDriven = null
  mockRead.mockReset()
  __resetDbForTesting()
  const db = getDb()
  await Promise.all([
    db.projects.clear(),
    db.projectEnvironments.clear(),
    db.projectEnvironmentRuns.clear(),
  ])
  await db.projects.put({ id: "app", name: "App", defaultEnvironmentId: "one" } as never)
  await db.projectEnvironments.put(row("one"))
})

it("shows this database's environments and follows a save in another window", async () => {
  const { result } = renderHook(() => useProjectEnvironments("app"))
  expect(result.current).toMatchObject({
    status: "loading",
    environments: [],
    defaultEnvironmentId: null,
  })
  await waitFor(() => expect(result.current.status).toBe("ready"))
  expect(result.current).toMatchObject({
    defaultEnvironmentId: "one",
    environments: [{ id: "one" }],
  })
  await act(() => getDb().projectEnvironments.put({ ...row("two"), updatedAt: 2 }))
  await waitFor(() =>
    expect(result.current.environments.map(({ id }) => id)).toEqual(["two", "one"])
  )
})

it("never shows one workspace's environments for another, nor anything without one", async () => {
  const { result, rerender } = renderHook(({ id }) => useProjectEnvironments(id), {
    initialProps: { id: "app" as string | undefined },
  })
  await waitFor(() => expect(result.current.environments).toHaveLength(1))
  rerender({ id: "other" })
  expect(result.current).toMatchObject({ status: "loading", environments: [] })
  await waitFor(() => expect(result.current.status).toBe("ready"))
  expect(result.current.environments).toEqual([])
  rerender({ id: undefined })
  expect(result.current).toMatchObject({ status: "loading", environments: [] })
})

describe("with another Host driven", () => {
  it("reads there, again on every change, and never shows an answer that came too late", async () => {
    const answers: Array<(value: WorkspaceEnvironments) => void> = []
    mockRead.mockImplementation(() => new Promise((resolve) => answers.push(resolve)))
    const { result, unmount } = renderHook(() => useProjectEnvironments("app"))
    await waitFor(() => expect(result.current.status).toBe("ready"))

    drive({})
    expect(result.current).toMatchObject({ status: "loading", environments: [] })
    act(() => mockHostListeners.forEach((listener) => listener()))
    await act(async () => answers[1]!(of("new")))
    await act(async () => answers[0]!(of("old")))
    expect(result.current.environments.map(({ id }) => id)).toEqual(["new"])

    drive(null)
    await waitFor(() => expect(result.current.environments.map(({ id }) => id)).toEqual(["one"]))
    expect(mockHostListeners.size).toBe(0)
    unmount()
    expect(mockDrivenListeners.size).toBe(0)
  })

  it("says that it could not read, and reads again when asked", async () => {
    mockRead.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(of("there"))
    drive({})
    const { result } = renderHook(() => useProjectEnvironments("app"))
    await waitFor(() => expect(result.current.status).toBe("error"))
    expect(result.current).toMatchObject({ error: "offline", environments: [] })
    act(() => result.current.retry())
    await waitFor(() => expect(result.current.status).toBe("ready"))
    expect(result.current.environments.map(({ id }) => id)).toEqual(["there"])
  })
})

it("gives the last setup of each environment in one place", async () => {
  const run = (id: string, hostKey: string, startedAt: number) =>
    ({
      id,
      environmentId: "one",
      projectId: "app",
      status: "succeeded",
      scope: "local",
      executionRoot: "/repo",
      hostKey,
      startedAt,
    }) as ProjectEnvironmentRun
  await getDb().projectEnvironmentRuns.bulkPut([
    run("first", "local", 1),
    run("last", "local", 2),
    run("elsewhere", "other", 3),
  ])
  const { result } = renderHook(() =>
    useLastEnvironmentRuns("app", { hostKey: "local", executionRoot: "/repo/", scope: "local" })
  )
  expect(result.current.size).toBe(0)
  await waitFor(() => expect(result.current.get("one")?.id).toBe("last"))
})
