import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

const headless = jest.fn(() => true)
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: () => headless(),
}))

import {
  applyProjectMutate,
  canTransferProject,
  handoffProject,
  loadProjectMutateStore,
  parseProjectMutate,
  transferredEnvironment,
  transferredProject,
  type ProjectMutateStore,
  type TransferredProject,
} from "./project-transfer"
import { getProjectEnvironment, putProjectEnvironment } from "@/lib/db/project-environments"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { useProjectStore } from "@/stores/project/project-store"

const asHostProcess = {
  id: "env-1",
  name: "Local tools",
  runtime: { source: { kind: "auto" as const }, hostProcess: true, updatedAt: 5 },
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

  it("takes how the work runs, and refuses a selection it cannot store", () => {
    const parsed = (environment: unknown) =>
      parseProjectMutate(args({}, { environment })).project.environment
    expect(parsed(asHostProcess)).toEqual(asHostProcess)
    expect(parsed(null)).toBeNull()
    expect(parseProjectMutate(args()).project).not.toHaveProperty("environment")
    expect(() => parsed({ ...asHostProcess, runtime: { hostProcess: "yes" } })).toThrow(
      /runtime\.hostProcess must be a boolean/
    )
    expect(() => parsed({ name: "no id" })).toThrow(/environment\.id/)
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
      setEnvironment: () => undefined,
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
    const environments: string[] = []
    const store: ProjectMutateStore = {
      find: () => undefined,
      findByPrimaryRoot: (path) => (path === "/Users/me/app" ? existing : undefined),
      create: (copy) => created.push(copy),
      update: () => undefined,
      setEnvironment: (id) => environments.push(id),
    }
    await expect(
      applyProjectMutate(
        args(
          {},
          {
            id: "client-proposed-id",
            roots: [{ path: "/Users/me/app/", isPrimary: true }],
            environment: asHostProcess,
          }
        ),
        store
      )
    ).resolves.toEqual({ id: "host-canonical-id", created: false })
    expect(created).toHaveLength(0)
    // The setting belongs to the workspace the host has, under the host's id.
    expect(environments).toEqual(["host-canonical-id"])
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

  describe("how the work runs (ADR-0224)", () => {
    const stored = async () => (await getDb().projects.get("project-app"))?.defaultEnvironmentId

    it("stores an always-on host's setting where a run looks for it, and clears it again", async () => {
      await applyProjectMutate(args({}, { environment: asHostProcess }))
      expect(await stored()).toBe("env-1")
      expect(await getProjectEnvironment("env-1")).toMatchObject({
        projectId: "project-app",
        isEnabled: true,
        runtime: asHostProcess.runtime,
      })
      // A copy that says nothing about it changes nothing.
      await applyProjectMutate(args())
      expect((await getProjectEnvironment("env-1"))?.runtime?.hostProcess).toBe(true)

      await applyProjectMutate(args({}, { environment: null }))
      expect(await getProjectEnvironment("env-1")).not.toHaveProperty("runtime")
      expect(await stored()).toBe("env-1")
    })

    it("follows the device to another environment", async () => {
      await applyProjectMutate(args({}, { environment: asHostProcess }))
      await applyProjectMutate(args({}, { environment: { id: "env-2", name: "Container" } }))
      expect(await stored()).toBe("env-2")
      await expect(
        transferredEnvironment({ id: "project-app", defaultEnvironmentId: await stored() })
      ).resolves.toBeUndefined()
    })

    it("leaves a desktop's own settings alone", async () => {
      headless.mockReturnValueOnce(false)
      await applyProjectMutate(args({}, { environment: asHostProcess }))
      expect(await getProjectEnvironment("env-1")).toBeUndefined()
      expect(await stored()).toBeUndefined()
    })

    it("does not touch another workspace's environment", async () => {
      await putProjectEnvironment({
        id: "env-1",
        projectId: "someone-else",
        name: "Theirs",
        isEnabled: true,
        setupScript: { default: "" },
        actions: [],
        variables: {},
        keyringReferences: [],
        createdAt: 1,
        updatedAt: 1,
      })
      await expect(
        applyProjectMutate(args({}, { environment: asHostProcess }))
      ).rejects.toMatchObject({ code: "invalid_argument" })
      expect(await getProjectEnvironment("env-1")).not.toHaveProperty("runtime")
    })

    it("sends only an environment that says how work runs", async () => {
      await applyProjectMutate(args({}, { environment: asHostProcess }))
      const row = (await getDb().projects.get("project-app"))!
      const environment = await transferredEnvironment(row)
      expect(environment).toEqual(asHostProcess)
      expect(transferredProject(row, environment)?.environment).toEqual(asHostProcess)
      expect(transferredProject(row)).not.toHaveProperty("environment")
    })
  })

  it("finds a workspace an earlier run of the Host stored", async () => {
    await getDb().projects.put(project({ id: "stored" }))
    const store = await loadProjectMutateStore()
    expect(store.findByPrimaryRoot?.("/Users/me/app/")?.id).toBe("stored")
  })
})
