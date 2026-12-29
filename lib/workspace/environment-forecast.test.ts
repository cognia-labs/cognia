/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { FOLLOWS_HOST } from "@/lib/project-environment/runtime-selection"

const mockRemote = jest.fn()
const mockPaired = jest.fn(() => false)
const mockForecastRun = jest.fn(async (..._args: unknown[]) => ({ next: "forecast" }))
const mockCall = jest.fn(async (..._args: unknown[]): Promise<unknown> => ({ next: "answer" }))
const mockHeld = jest.fn()
jest.mock("@/lib/tauri/transport-routing", () => ({
  ...jest.requireActual("@/lib/tauri/transport-routing"),
  getActiveRemoteTransport: () => mockRemote(),
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))
jest.mock("@/lib/workspace/project-writes", () => ({
  isPairedWorkspaceClient: () => mockPaired(),
}))
jest.mock("@/lib/workspace/environment-source", () => ({
  drivenHostEnvironments: (id: string) => mockHeld(id),
}))
jest.mock("@/lib/sandbox/run-forecast", () => ({
  forecastRun: (...args: unknown[]) => mockForecastRun(...args),
}))
const mockClones = jest.fn((_id: string): string[] => [])
jest.mock("@/lib/remote-host/code-supply/host-project-source", () => ({
  knownHostRoots: (id: string) => mockClones(id),
}))

import {
  __resetRunEnvironmentForTests,
  recordRunEnvironmentOutcome,
} from "@/lib/sandbox/run-environment"
import {
  __resetSpawnPlacementsForTests,
  recordSpawnPlacementDecision,
  withSpawnPlacement,
} from "@/lib/sandbox/spawn-placement-registry"
import { recordPlacementReport } from "@/lib/sandbox/placement-report"
import { environmentForecast, forecastHere } from "./environment-forecast"

const process = { ...FOLLOWS_HOST, target: { kind: "process" as const } }

beforeEach(async () => {
  jest.clearAllMocks()
  __resetRunEnvironmentForTests()
  __resetSpawnPlacementsForTests()
  mockForecastRun.mockResolvedValue({ next: "forecast" })
  mockCall.mockResolvedValue({ next: "answer" })
  mockRemote.mockReturnValue(null)
  mockPaired.mockReturnValue(false)
  __resetDbForTesting()
  const db = getDb()
  await Promise.all([db.projects.clear(), db.projectEnvironments.clear(), db.sessions.clear()])
  await db.projects.put({
    id: "app",
    roots: [{ id: "r", path: "/repo", isPrimary: true }],
    defaultEnvironmentId: "env",
  } as never)
  await db.projectEnvironments.put({
    id: "env",
    projectId: "app",
    isEnabled: true,
    runtime: process,
    updatedAt: 1,
  } as never)
})

describe("on the Host itself", () => {
  const folder = async (request: object) => {
    await forecastHere(request)
    return (mockForecastRun.mock.lastCall![0] as { executionRoot: string | null }).executionRoot
  }

  it("works in the workspace's folder, its clone here, or the conversation's own", async () => {
    await getDb().sessions.bulkPut([
      {
        id: "own",
        executionContext: {
          projectId: "app",
          projectRoot: "/repo",
          execution: { roots: [{ role: "primary", aliasPath: "/worktrees/1" }] },
        },
      },
      { id: "other", executionContext: { projectId: "secret", projectRoot: "/secret" } },
    ] as never)
    await expect(folder({ projectId: "app" })).resolves.toBe("/repo")
    await expect(folder({ projectId: "app", sessionId: "own" })).resolves.toBe("/worktrees/1")
    // Another workspace's conversation lends this one no folder.
    await expect(folder({ projectId: "app", sessionId: "other" })).resolves.toBe("/repo")
    mockClones.mockReturnValueOnce(["/srv/clone"])
    await expect(folder({ projectId: "app" })).resolves.toBe("/srv/clone")
    await expect(folder({})).resolves.toBeNull()
  })

  it("is asked directly, without a call to itself", async () => {
    const draft = { runtime: process }
    await expect(environmentForecast({ projectId: "app", draft })).resolves.toMatchObject({
      next: "forecast",
    })
    expect(mockForecastRun).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "app",
        draft,
        project: expect.objectContaining({ id: "app" }),
      }),
      expect.anything()
    )
    expect(mockCall).not.toHaveBeenCalled()
  })
})

describe("settings being edited", () => {
  const draft = { runtime: process }
  const environment = { kind: "environment" as const, environmentId: "env" }
  const setup = (id: string, startedAt: number, overrides: object = {}) => ({
    id,
    environmentId: "env",
    projectId: "app",
    status: "succeeded",
    scope: "local",
    executionRoot: "/repo",
    hostKey: "local",
    startedAt,
    ...overrides,
  })

  it("add the last setup in the folder the run would work in", async () => {
    await getDb().projectEnvironmentRuns.clear()
    await getDb().sessions.put({
      id: "own",
      executionContext: {
        projectId: "app",
        projectRoot: "/repo",
        location: "managedWorktree",
        execution: { roots: [{ role: "primary", aliasPath: "/worktrees/1" }] },
      },
    } as never)
    await getDb().projectEnvironmentRuns.bulkPut([
      setup("old", 1),
      setup("new", 2, { status: "failed", error: "exit 1", notices: ["miseMissing"] }),
      setup("copy", 3, { scope: "managedWorktree", executionRoot: "/worktrees/1" }),
      setup("remote", 4, { hostKey: "remote:a" }),
    ] as never)
    await expect(
      environmentForecast({ projectId: "app", environment, draft })
    ).resolves.toMatchObject({
      setup: { status: "failed", startedAt: 2, error: "exit 1", notices: ["miseMissing"] },
    })
    await expect(
      environmentForecast({ projectId: "app", sessionId: "own", environment, draft })
    ).resolves.toMatchObject({ setup: { status: "succeeded", startedAt: 3 } })
    await expect(environmentForecast({ projectId: "app", environment })).resolves.toEqual({
      next: "forecast",
    })
  })

  it("add the sandboxes that run now, also those this desktop started on the Host", async () => {
    const placement = { kind: "container", spec: { specDigest: "a", projectId: "app" } } as never
    recordSpawnPlacementDecision("codex", "/repo", placement)
    withSpawnPlacement({ config: { id: "codex", cwd: "/repo" } })
    recordPlacementReport({ agentId: "codex", kind: "sandbox", specDigest: "a" } as never)
    const next = { kind: "placed", specDigest: "b" }
    mockForecastRun.mockResolvedValue({ next } as never)
    const instances = { running: 1, outdated: 1, waiting: 0 }
    await expect(environmentForecast({ projectId: "app", draft })).resolves.toEqual({
      next,
      instances,
    })
    mockPaired.mockReturnValue(true)
    mockRemote.mockReturnValue({})
    mockHeld.mockResolvedValue({ hostProjectId: "theirs" })
    // The Host's own count is about what the Host started.
    mockCall.mockResolvedValue({ next, instances: { running: 5, outdated: 0, waiting: 0 } })
    await expect(environmentForecast({ projectId: "app", draft })).resolves.toMatchObject({
      instances: { running: 0 },
    })
  })
})

describe("how the conversation's last run went", () => {
  const asked = { projectId: "app", sessionId: "s", agentId: "codex" }
  beforeEach(async () => {
    await getDb().sessions.put({
      id: "s",
      projectId: "app",
      executionContext: { projectId: "app", projectRoot: "/repo" },
    } as never)
  })

  it("is added for the folder the conversation works in", async () => {
    await expect(environmentForecast(asked)).resolves.toEqual({ next: "forecast" })
    recordRunEnvironmentOutcome("codex", { kind: "off" }, "/elsewhere")
    await expect(environmentForecast(asked)).resolves.toEqual({ next: "forecast" })
    recordRunEnvironmentOutcome("codex", { kind: "off" }, "/repo")
    await expect(environmentForecast(asked)).resolves.toEqual({
      next: "forecast",
      last: { kind: "process" },
    })
    await expect(environmentForecast({ ...asked, agentId: undefined })).resolves.toEqual({
      next: "forecast",
    })
  })

  it("is known to the desktop that drives the Host, and else comes from the Host", async () => {
    recordRunEnvironmentOutcome("codex", { kind: "off" }, "/repo")
    mockPaired.mockReturnValue(true)
    mockCall.mockResolvedValue({ next: "answer", last: { kind: "starting" } })
    await expect(environmentForecast(asked)).resolves.toMatchObject({ last: { kind: "starting" } })
    expect(mockCall).toHaveBeenLastCalledWith("project_environment_preview", asked)
    mockRemote.mockReturnValue({})
    mockHeld.mockResolvedValue({ hostProjectId: "theirs" })
    mockCall.mockResolvedValue({ next: "answer" })
    await expect(environmentForecast(asked)).resolves.toEqual({
      next: "answer",
      last: { kind: "process" },
    })
    expect(mockCall).toHaveBeenLastCalledWith("project_environment_preview", {
      projectId: "theirs",
      sessionId: "s",
    })
  })
})

describe("from another device", () => {
  beforeEach(() => mockPaired.mockReturnValue(true))

  it("asks the Host a phone or a web page is paired with", async () => {
    const request = {
      projectId: "app",
      sessionId: "s",
      environment: { kind: "none" as const },
    }
    await expect(environmentForecast(request)).resolves.toEqual({ next: "answer" })
    expect(mockCall).toHaveBeenCalledWith("project_environment_preview", request)
    expect(mockForecastRun).not.toHaveBeenCalled()
  })

  it("asks the Host a desktop drives, by that Host's id for the workspace", async () => {
    mockRemote.mockReturnValue({})
    mockHeld.mockResolvedValue({ hostProjectId: "theirs" })
    await environmentForecast({ projectId: "app", sessionId: "s" })
    expect(mockCall).toHaveBeenCalledWith("project_environment_preview", {
      projectId: "theirs",
      sessionId: "s",
    })
  })

  it("sends the settings along that a Host without the workspace is going to get", async () => {
    mockRemote.mockReturnValue({})
    mockHeld.mockResolvedValue(null)
    await environmentForecast({ projectId: "app" })
    expect(mockCall).toHaveBeenLastCalledWith("project_environment_preview", {
      projectId: "app",
      draft: { runtime: process, policy: undefined },
    })
    const draft = { runtime: FOLLOWS_HOST }
    await environmentForecast({ projectId: "app", draft })
    expect(mockCall).toHaveBeenLastCalledWith("project_environment_preview", {
      projectId: "app",
      draft,
    })
  })
})
