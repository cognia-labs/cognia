/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { handoffProject } from "@/lib/workspace/project-transfer"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

import { callApprovedOnHost, hostWorkspaceOf, placeWorkspaceOnHost } from "./host-workspace"

const project = {
  id: "app",
  name: "App",
  roots: [
    { id: "r2", path: "/repo/docs", isPrimary: false },
    { id: "r1", path: "/repo", isPrimary: true },
  ],
  defaultEnvironmentId: "env-1",
} as Project

const definition = {
  id: "env-1",
  projectId: "app",
  name: "Tools",
  isEnabled: true,
  setupScript: { default: "pnpm install" },
  actions: [],
  variables: {},
  keyringReferences: [],
}

function hostWith(found: string | null) {
  const call = jest.fn(async (name: string, args: Record<string, unknown> = {}) => {
    if (name === "project_environment_list") {
      return { project: found && { id: found, name: "App" }, environments: [] }
    }
    if (name === "host_admin_lease_issue") return { token: "approved" }
    return { id: "the-host's-answer", created: true, args }
  })
  return { call, host: { call } as never, names: () => call.mock.calls.map(([name]) => name) }
}

const place = (host: never) =>
  placeWorkspaceOnHost(project, handoffProject(project)!, {
    host,
    adminLease: async () => "shared",
    operationId: "op",
  })

beforeEach(async () => {
  __resetDbForTesting()
  await getDb().projectEnvironments.clear()
})

it("asks for a workspace by id and by its primary folder", async () => {
  const { call, host } = hostWith("app")
  await hostWorkspaceOf(host, project)
  await hostWorkspaceOf(host, { id: "bare", roots: [] })
  expect(call.mock.calls).toEqual([
    ["project_environment_list", { projectId: "app", rootPath: "/repo" }],
    ["project_environment_list", { projectId: "bare" }],
  ])
})

it("gets one change approved with exactly the arguments it then sends", async () => {
  const { call, host } = hostWith(null)
  await callApprovedOnHost(host, "project_environment_save", { baseRevision: null })
  expect(call.mock.calls).toEqual([
    [
      "host_admin_lease_issue",
      expect.objectContaining({
        operations: ["project_environment_save"],
        change: { baseRevision: null },
      }),
    ],
    ["project_environment_save", { baseRevision: null, adminLease: "approved" }],
  ])
})

describe("placing a workspace", () => {
  it("leaves the Host's own workspace for the folder as it is", async () => {
    const { host, names } = hostWith("theirs")
    await expect(place(host)).resolves.toBe("theirs")
    expect(names()).toEqual(["project_environment_list"])
  })

  it("updates one that came from here, and never sends its environments again", async () => {
    await getDb().projectEnvironments.put({
      ...definition,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    const { call, host, names } = hostWith("app")
    await place(host)
    expect(names()).toEqual(["project_environment_list", "project_mutate"])
    const sent = call.mock.calls[1]![1] as { project: object; adminLease: string }
    expect(sent.adminLease).toBe("shared")
    expect(sent.project).not.toHaveProperty("environments")
    expect(sent.project).not.toHaveProperty("defaultEnvironmentId")
  })

  it("makes a missing one with its environments, which are approved on their own", async () => {
    await getDb().projectEnvironments.put({
      ...definition,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    const { call, host, names } = hostWith(null)
    await expect(place(host)).resolves.toBe("the-host's-answer")
    expect(names()).toEqual([
      "project_environment_list",
      "host_admin_lease_issue",
      "project_mutate",
    ])
    expect(call.mock.calls[2]![1]).toMatchObject({
      adminLease: "approved",
      project: { environments: [definition], defaultEnvironmentId: "env-1" },
    })
  })

  it("asks nobody to approve what the Host would refuse", async () => {
    await getDb().projectEnvironments.put({
      ...definition,
      name: "n".repeat(500),
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    const { host, names } = hostWith(null)
    await expect(place(host)).rejects.toMatchObject({ code: "invalid_argument" })
    expect(names()).toEqual(["project_environment_list"])
  })
})
