import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

import {
  applyProjectMutate,
  canTransferProject,
  findProjectByRoot,
  handoffProject,
  loadProjectMutateStore,
  parseProjectMutate,
  transferredEnvironments,
  transferredProject,
  type ProjectMutateStore,
  type TransferredProject,
} from "./project-transfer"
import {
  environmentDefinition,
  getProjectEnvironment,
  listProjectEnvironments,
  type ProjectEnvironmentDefinition,
} from "@/lib/db/project-environments"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { REQUEST_INVALID_SENTINEL } from "@/lib/project-environment/environment-request"
import { useProjectStore } from "@/stores/project/project-store"

const tools: ProjectEnvironmentDefinition = {
  id: "env-1",
  projectId: "project-app",
  name: "Local tools",
  isEnabled: true,
  setupScript: { default: "pnpm install", byOs: { windows: "pnpm.cmd install" } },
  actions: [{ id: "dev", name: "Dev", script: { default: "pnpm dev" } }],
  variables: { NODE_ENV: "development" },
  keyringReferences: [{ variable: "TOKEN", keyringRef: "project:token" }],
  runtime: { source: { kind: "auto" }, target: { kind: "process" }, updatedAt: 5 },
}
const plain: ProjectEnvironmentDefinition = {
  id: "env-2",
  projectId: "project-app",
  name: "Container",
  isEnabled: true,
  setupScript: { default: "" },
  actions: [],
  variables: {},
  keyringReferences: [],
}
const repository = { remoteUrl: "https://github.com/acme/app.git", capturedAt: 7 }

function project(extra: Partial<Project> = {}): Project {
  return {
    id: "project-app",
    name: "App",
    description: "the app",
    roots: [
      { id: "r1", path: "/Users/me/app", isPrimary: true, label: "app" },
      { id: "r2", path: "/Users/me/docs", isPrimary: false },
    ],
    repository,
    knowledgeBase: [{ id: "k" } as never],
    sessionIds: ["s1"],
    sessionCount: 1,
    messageCount: 0,
    customInstructions: "secret prompt",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastAccessedAt: new Date(0),
    ...extra,
  }
}

function args(
  overrides: Record<string, unknown> = {},
  projectOverrides: Record<string, unknown> = {}
) {
  return {
    operation: "upsert",
    operationId: "op-1",
    project: { ...transferredProject(project()), ...projectOverrides },
    ...overrides,
  }
}

describe("transferredProject", () => {
  it("carries only what locating the code needs", () => {
    expect(transferredProject(project())).toEqual({
      id: "project-app",
      name: "App",
      description: "the app",
      roots: [
        { path: "/Users/me/app", label: "app", isPrimary: true },
        { path: "/Users/me/docs", isPrimary: false },
      ],
      repository,
    })
  })

  it("never moves a workspace without a repository, or the Default one", () => {
    expect(transferredProject(project({ repository: undefined }))).toBeNull()
    expect(canTransferProject(project({ id: "project-default" }))).toBe(false)
    expect(canTransferProject(null)).toBe(false)
    expect(canTransferProject(project())).toBe(true)
  })
})

describe("parseProjectMutate", () => {
  it("accepts what a device sends", () => {
    expect(parseProjectMutate(args()).project.id).toBe("project-app")
  })

  it("refuses anything else", () => {
    for (const bad of [
      args({ operation: "remove" }),
      args({ operationId: "" }),
      args({}, { id: "project-default" }),
      args({}, { name: "  " }),
      args({}, { roots: "not a list" }),
      args({}, { roots: [{ path: "" }] }),
      args({}, { repository: { remoteUrl: "git@github.com:acme/app.git", capturedAt: 1 } }),
      args({}, { repository: { remoteUrl: "https://tok@github.com/acme/app.git", capturedAt: 1 } }),
      args({}, { repository: { remoteUrl: "https://github.com/acme/app.git" } }),
      args({}, { repository: "https://github.com/acme/app.git" }),
    ]) {
      expect(() => parseProjectMutate(bad)).toThrow()
    }
  })

  it("takes the environments of the workspace whole, with the default out of them", () => {
    const sent = { environments: [tools, plain], defaultEnvironmentId: "env-1" }
    expect(parseProjectMutate(args({}, sent)).project).toMatchObject(sent)
    expect(parseProjectMutate(args()).project).not.toHaveProperty("environments")
  })

  it.each<[string, Record<string, unknown>]>([
    ["no list", { environments: null }],
    ["an environment without its parts", { environments: [{ id: "env-1", name: "x" }] }],
    ["one of another workspace", { environments: [{ ...tools, projectId: "other" }] }],
    ["what only this device stamps", { environments: [{ ...tools, revision: 3 }] }],
    ["a default that is not listed", { environments: [plain], defaultEnvironmentId: "env-1" }],
    [
      "a default that is off",
      { environments: [{ ...tools, isEnabled: false }], defaultEnvironmentId: "env-1" },
    ],
    ["a default without a list", { defaultEnvironmentId: "env-1" }],
  ])("refuses %s", (_what, sent) => {
    expect(() => parseProjectMutate(args({}, sent))).toThrow(REQUEST_INVALID_SENTINEL)
  })

  it("accepts the copy a continued conversation takes, which may have no repository", () => {
    const parsed = parseProjectMutate(args({}, { repository: undefined }))
    expect(parsed.project.repository).toBeUndefined()
    expect(parsed.project).not.toHaveProperty("repository")
  })
})

describe("handoffProject", () => {
  it("copies any workspace but the Default one, with or without a repository", () => {
    expect(handoffProject(project({ repository: undefined }))).toEqual(
      expect.objectContaining({ id: "project-app", roots: expect.any(Array) })
    )
    expect(handoffProject(project({ repository: undefined }))).not.toHaveProperty("repository")
    expect(handoffProject(project())?.repository).toEqual(repository)
    expect(handoffProject(project({ id: "project-default" }))).toBeNull()
  })
})

describe("applyProjectMutate", () => {
  function memoryStore(existing?: Project) {
    const created: TransferredProject[] = []
    const updated: TransferredProject[] = []
    const store: ProjectMutateStore = {
      find: (id) => (existing?.id === id ? existing : undefined),
      create: (copy) => created.push(copy),
      update: (copy) => updated.push(copy),
    }
    return { store, created, updated }
  }

  it("creates the copy once and brings it up to date on a resend", async () => {
    const fresh = memoryStore()
    await expect(applyProjectMutate(args(), fresh.store)).resolves.toEqual({
      id: "project-app",
      created: true,
    })
    expect(fresh.created[0]?.repository).toEqual(repository)

    const again = memoryStore(project())
    await expect(applyProjectMutate(args(), again.store)).resolves.toEqual({
      id: "project-app",
      created: false,
    })
    expect(again.updated).toHaveLength(1)
    expect(again.created).toHaveLength(0)
  })
  it("never clears a repository the host has when the copy carries none", async () => {
    const again = memoryStore(project())
    await applyProjectMutate(args({}, { repository: undefined }), again.store)
    expect(again.updated[0]).not.toHaveProperty("repository")
  })

  it("dedupes remote workspace creation by primary root path (ignoring trailing slashes) and returns the canonical Host id (C05)", async () => {
    const existing = project({ id: "host-canonical-id" })
    const created: TransferredProject[] = []
    const updated: TransferredProject[] = []
    const store: ProjectMutateStore = {
      find: () => undefined,
      findByPrimaryRoot: (path) => findProjectByRoot([existing], path),
      create: (copy) => created.push(copy),
      update: (copy) => updated.push(copy),
    }
    await expect(
      applyProjectMutate(
        args(
          {},
          {
            id: "client-proposed-id",
            roots: [{ path: "/Users/me/app/", isPrimary: true }],
            environments: [{ ...tools, projectId: "client-proposed-id" }],
          }
        ),
        store
      )
    ).resolves.toEqual({ id: "host-canonical-id", created: false })
    expect(created).toHaveLength(0)
    // The conversation joins the workspace the host has. Nothing in it changes.
    expect(updated).toHaveLength(0)
  })
})

describe("loadProjectMutateStore", () => {
  const fixture = createDbTestFixture()
  const initial = useProjectStore.getState()
  beforeAll(fixture.initialize)
  afterAll(fixture.dispose)
  beforeEach(async () => {
    await fixture.restore()
    // A headless Host: no UI has hydrated the store.
    useProjectStore.setState({ ...initial, projects: [], loaded: false }, true)
  })

  it("has written the workspace by the time it answers that it was created", async () => {
    await expect(applyProjectMutate(args())).resolves.toEqual({ id: "project-app", created: true })
    expect(await getDb().projects.get("project-app")).toMatchObject({ name: "App", repository })

    await expect(applyProjectMutate(args({}, { name: "Renamed" }))).resolves.toEqual({
      id: "project-app",
      created: false,
    })
    expect(await getDb().projects.get("project-app")).toMatchObject({ name: "Renamed" })
  })

  describe("the environments of a workspace (ADR-0281)", () => {
    const defaultId = async () => (await getDb().projects.get("project-app"))?.defaultEnvironmentId
    const sent = { environments: [tools, plain], defaultEnvironmentId: "env-1" }

    it("arrive with a workspace the host does not have", async () => {
      await applyProjectMutate(args({}, sent))
      const stored = await listProjectEnvironments("project-app")
      expect(stored.map(environmentDefinition)).toEqual(expect.arrayContaining([tools, plain]))
      expect(stored).toHaveLength(2)
      expect(stored.every((row) => row.revision === 1)).toBe(true)
      expect(await defaultId()).toBe("env-1")
    })

    it("stay as the host has them when the workspace comes again", async () => {
      await applyProjectMutate(args({}, sent))
      await applyProjectMutate(
        args(
          {},
          {
            name: "Renamed",
            environments: [
              { ...tools, name: "Theirs" },
              { ...plain, id: "env-3" },
            ],
            defaultEnvironmentId: "env-3",
          }
        )
      )
      expect(await getDb().projects.get("project-app")).toMatchObject({ name: "Renamed" })
      expect((await getProjectEnvironment("env-1"))?.name).toBe("Local tools")
      expect(await getProjectEnvironment("env-3")).toBeUndefined()
      expect(await defaultId()).toBe("env-1")
    })

    it("leave no workspace behind when one of them cannot be stored", async () => {
      await getDb().projectEnvironments.put({
        ...plain,
        projectId: "someone-else",
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      })
      for (const environments of [
        [tools, plain],
        [{ ...tools, variables: { TOKEN: "plain and secret" } }],
      ]) {
        await expect(applyProjectMutate(args({}, { environments }))).rejects.toMatchObject({
          code: "invalid_argument",
        })
      }
      expect(await listProjectEnvironments("project-app")).toEqual([])
      expect(await getDb().projects.get("project-app")).toBeUndefined()
    })

    it("are sent as they are stored, with a default that can be used", async () => {
      const sending = (defaultEnvironmentId?: string) =>
        transferredEnvironments({ id: "project-app", defaultEnvironmentId })
      expect(await sending("env-1")).toBeUndefined()

      const stamps = { revision: 4, createdAt: 1, syncedFromHostAt: 9 }
      await getDb().projectEnvironments.bulkPut([
        { ...tools, ...stamps, updatedAt: 2 },
        { ...plain, ...stamps, updatedAt: 1, isEnabled: false },
      ])
      const environments = [tools, { ...plain, isEnabled: false }]
      expect(await sending("env-1")).toEqual({ environments, defaultEnvironmentId: "env-1" })
      // No default, one that is off and one of another device are no default there.
      for (const id of [undefined, "env-2", "env-of-the-phone"]) {
        expect(await sending(id)).toEqual({ environments })
      }
    })
  })

  it("finds a workspace an earlier run of the Host stored", async () => {
    await getDb().projects.put(project({ id: "stored" }))
    const store = await loadProjectMutateStore()
    expect(store.findByPrimaryRoot?.("/Users/me/app/")?.id).toBe("stored")
  })
})
