/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"

const mockRemote = jest.fn()
jest.mock("@/lib/tauri/transport-routing", () => ({
  ...jest.requireActual("@/lib/tauri/transport-routing"),
  getActiveRemoteTransport: () => mockRemote(),
}))

import {
  announceDrivenHostWrite,
  conversationEnvironment,
  drivenHostEnvironments,
  subscribeDrivenHostEnvironments,
  workspaceEnvironmentChoice,
  workspaceEnvironments,
} from "./environment-source"

const row = (id: string, projectId = "app") =>
  ({
    id,
    projectId,
    name: id,
    isEnabled: true,
    setupScript: { default: "" },
    actions: [],
    variables: {},
    keyringReferences: [],
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  }) as ProjectEnvironment

const project = {
  id: "app",
  name: "App",
  roots: [{ id: "r", path: "/repo", isPrimary: true }],
  defaultEnvironmentId: "here",
} as Project

function drive(answer: unknown) {
  const call = jest.fn().mockResolvedValue(answer)
  let notify: (notice?: { table?: string }) => void = () => {}
  const unsubscribe = jest.fn()
  const subscribe = jest.fn((_channel: string, handler: typeof notify) => {
    notify = handler
    return unsubscribe
  })
  mockRemote.mockReturnValue({ call, subscribe })
  return { call, unsubscribe, notify: (notice?: { table?: string }) => notify(notice) }
}

beforeEach(async () => {
  mockRemote.mockReset().mockReturnValue(null)
  __resetDbForTesting()
  await getDb().projects.clear()
  await getDb().projectEnvironments.clear()
  await getDb().projects.put(project as never)
  await getDb().projectEnvironments.put(row("here"))
})

it("reads this database when no other Host is driven", async () => {
  await expect(drivenHostEnvironments("app")).resolves.toBeNull()
  await expect(workspaceEnvironments("app")).resolves.toMatchObject({
    defaultEnvironmentId: "here",
    environments: [{ id: "here" }],
  })
})

it("asks the driven Host, and uses this desktop's id for the workspace", async () => {
  const { call } = drive({
    project: { id: "theirs", name: "App" },
    defaultEnvironmentId: "there",
    environments: [row("there", "theirs")],
  })
  await expect(drivenHostEnvironments("app")).resolves.toMatchObject({
    hostProjectId: "theirs",
    defaultEnvironmentId: "there",
    environments: [{ id: "there", projectId: "app" }],
  })
  expect(call).toHaveBeenCalledWith("project_environment_list", {
    projectId: "app",
    rootPath: "/repo",
  })
})

it("keeps to its own rows for a workspace the driven Host does not have", async () => {
  drive({ project: null, defaultEnvironmentId: null, environments: [] })
  await expect(workspaceEnvironments("app")).resolves.toMatchObject({
    environments: [{ id: "here" }],
  })
})

it("does not read its own rows when the driven Host fails", async () => {
  const { call } = drive(null)
  call.mockRejectedValue(new Error("offline"))
  await expect(workspaceEnvironments("app")).rejects.toThrow("offline")
})

describe("what a choice stands for", () => {
  it("asks no Host for none", async () => {
    const { call } = drive(null)
    await expect(workspaceEnvironmentChoice("app", { kind: "none" })).resolves.toEqual({
      kind: "none",
    })
    expect(call).not.toHaveBeenCalled()
  })

  it("is read for the conversation's workspace, and none for a folder outside of it", async () => {
    const context = { projectId: "app" } as SessionExecutionContext
    await expect(conversationEnvironment(context)).resolves.toMatchObject({
      kind: "environment",
      environment: { id: "here" },
    })
    await expect(
      conversationEnvironment({
        ...context,
        environment: { kind: "environment", environmentId: "gone" },
      })
    ).resolves.toMatchObject({ kind: "unavailable", reason: "missing" })
    await expect(
      conversationEnvironment({
        ...context,
        workspaceBinding: { kind: "ssh" },
      } as SessionExecutionContext)
    ).resolves.toEqual({ kind: "none" })
    await expect(conversationEnvironment(undefined)).resolves.toEqual({ kind: "none" })
  })
})

it("reports what may have changed the driven Host's environments, until it is stopped", () => {
  const { notify, unsubscribe } = drive(null)
  const changed = jest.fn()
  const stop = subscribeDrivenHostEnvironments(changed)
  notify({ table: "messages" })
  expect(changed).not.toHaveBeenCalled()
  notify({ table: "projectEnvironments" })
  notify({ table: "projects" })
  notify()
  announceDrivenHostWrite()
  expect(changed).toHaveBeenCalledTimes(4)
  stop()
  announceDrivenHostWrite()
  expect(changed).toHaveBeenCalledTimes(4)
  expect(unsubscribe).toHaveBeenCalledTimes(1)
})
