/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

const mockStore = { loaded: true, adoptPersistedProjects: jest.fn() }
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => mockStore },
}))

const mockForecastHere = jest.fn(async (_request: unknown) => "forecast")
jest.mock("@/lib/workspace/environment-forecast", () => ({
  forecastHere: (request: unknown) => mockForecastHere(request),
}))

import { handleEnvironmentCommand, type HostEnvironments } from "./environment-host-rpc"

const environment = {
  id: "env",
  projectId: "app",
  name: "Tools",
  isEnabled: true,
  setupScript: { default: "pnpm install" },
  actions: [{ id: "test", name: "Test", script: { default: "pnpm test" } }],
  variables: { NODE_ENV: "development" },
  keyringReferences: [{ variable: "TOKEN", keyringRef: "credential" }],
}
const save = (payload: object = {}) =>
  handleEnvironmentCommand("project_environment_save", {
    environment,
    baseRevision: null,
    adminLease: "token",
    ...payload,
  })
const list = (payload: object) =>
  handleEnvironmentCommand("project_environment_list", payload) as Promise<HostEnvironments>

beforeEach(async () => {
  mockStore.loaded = true
  mockStore.adoptPersistedProjects.mockReset()
  __resetDbForTesting()
  const db = getDb()
  await Promise.all([db.projects.clear(), db.projectEnvironments.clear()])
  await db.projects.put({
    id: "app",
    name: "App",
    roots: [{ id: "r", path: "/repo", isPrimary: true }],
  } as Project as never)
})

it("stores what a device sent and tells a Host without a window about the new default", async () => {
  await expect(save()).resolves.toMatchObject({
    ok: true,
    environment: { ...environment, revision: 1 },
    defaultEnvironmentId: "env",
  })
  expect(mockStore.adoptPersistedProjects).toHaveBeenCalledWith([
    expect.objectContaining({ id: "app", defaultEnvironmentId: "env" }),
  ])
})

it("leaves a store alone that has not read its projects yet", async () => {
  mockStore.loaded = false
  await save()
  expect(mockStore.adoptPersistedProjects).not.toHaveBeenCalled()
})

it("answers with what is stored when a newer save came first", async () => {
  await save()
  mockStore.adoptPersistedProjects.mockClear()
  await expect(save({ environment: { ...environment, name: "Mine" } })).resolves.toMatchObject({
    ok: false,
    reason: "stale",
    current: { name: "Tools", revision: 1 },
  })
  expect(mockStore.adoptPersistedProjects).not.toHaveBeenCalled()
})

it("deletes only after the next default is named", async () => {
  await save()
  const remove = { projectId: "app", environmentId: "env", baseRevision: 1 }
  await expect(handleEnvironmentCommand("project_environment_delete", remove)).resolves.toEqual({
    ok: false,
    reason: "default_required",
  })
  await expect(
    handleEnvironmentCommand("project_environment_delete", {
      ...remove,
      defaultEnvironmentId: null,
    })
  ).resolves.toEqual({ ok: true, environment: null, defaultEnvironmentId: null })
  await expect(getDb().projectEnvironments.count()).resolves.toBe(0)
})

it.each([
  ["a field no Host knows", { ...environment, secretValues: {} }],
  ["a workspace this Host does not have", { ...environment, projectId: "other" }],
  ["a variable that is both plain and secret", { ...environment, variables: { TOKEN: "1" } }],
])("calls %s an invalid request, and stores nothing", async (_what, sent) => {
  await expect(save({ environment: sent })).rejects.toThrow(/^\[REQUEST_INVALID\] /)
  await expect(getDb().projectEnvironments.count()).resolves.toBe(0)
})

describe("listing", () => {
  beforeEach(() => save())

  it("finds the workspace by its id or by the folder it works in", async () => {
    const found = {
      project: { id: "app", name: "App" },
      defaultEnvironmentId: "env",
      environments: [{ id: "env" }],
    }
    await expect(list({ projectId: "app" })).resolves.toMatchObject(found)
    await expect(list({ projectId: "made-elsewhere", rootPath: "/repo/" })).resolves.toMatchObject(
      found
    )
    await expect(list({ projectId: "other", rootPath: "/other" })).resolves.toEqual({
      project: null,
      defaultEnvironmentId: null,
      environments: [],
    })
  })

  it("shows the definition only to the owner's own devices", async () => {
    const [own] = (await list({ projectId: "app", pairedReader: "owner" })).environments
    expect(own).toMatchObject(environment)
    for (const pairedReader of ["member", undefined]) {
      const [seen] = (await list({ projectId: "app", pairedReader })).environments
      expect(seen).toMatchObject({ id: "env", name: "Tools", isEnabled: true })
      expect(JSON.stringify(seen)).not.toMatch(/pnpm|development|credential|TOKEN/)
    }
  })
})

it("works out what a run would do from exactly what the request may hold", async () => {
  const preview = (payload: object) =>
    handleEnvironmentCommand("project_environment_preview", payload)
  const request = {
    projectId: "app",
    sessionId: "s",
    environment: { kind: "environment", environmentId: "env" },
    draft: {
      runtime: { target: { kind: "auto" }, source: { kind: "auto" }, updatedAt: 1 },
      policy: { requiredRuntimeCapabilities: [], requireSandbox: true },
    },
  }
  await expect(preview({ ...request, pairedReader: "member" })).resolves.toBe("forecast")
  expect(mockForecastHere).toHaveBeenCalledWith(request)
  // A device names no folder of the Host.
  await expect(preview({ projectId: "app", executionRoot: "/etc" })).rejects.toThrow(
    /\[REQUEST_INVALID\]/
  )
  await expect(preview({ environment: { kind: "other" } })).rejects.toThrow(/environment\.kind/)
})
