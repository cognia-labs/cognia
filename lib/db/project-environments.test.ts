import "fake-indexeddb/auto"

import type { ProjectEnvironment } from "@cognia/plugin-contract/types/project-environment"
import {
  __enableDbRuntimeForTesting,
  __resetDbForTesting,
  getDb,
  LEGACY_COGNIA_DB_NAME,
} from "./schema"
import {
  deleteProjectEnvironment,
  createProjectEnvironmentVersion,
  environmentOfVersion,
  compareProjectEnvironmentVersions,
  getProjectEnvironment,
  getProjectEnvironmentVersion,
  listProjectEnvironments,
  listProjectEnvironmentVersions,
  pickProjectEnvironment,
  putProjectEnvironment,
  rollbackProjectEnvironmentVersion,
  updateProjectEnvironmentInitialization,
  versionMatchesEnvironment,
} from "./project-environments"

const environment = (overrides: Partial<ProjectEnvironment> = {}): ProjectEnvironment => ({
  id: "env-1",
  projectId: "project-1",
  name: "Development",
  isEnabled: true,
  setupScript: { default: "pnpm install" },
  actions: [],
  variables: { NODE_ENV: "development" },
  keyringReferences: [{ variable: "API_TOKEN", keyringRef: "credential-1" }],
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

describe("project environments persistence", () => {
  let disableDbRuntime: (() => void) | undefined

  beforeEach(async () => {
    disableDbRuntime = __enableDbRuntimeForTesting()
    __resetDbForTesting()
    await indexedDB.deleteDatabase(LEGACY_COGNIA_DB_NAME)
  })

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    disableDbRuntime?.()
  })

  it("stores and lists device-local definitions by project", async () => {
    await putProjectEnvironment(environment())
    await putProjectEnvironment(
      environment({ id: "env-2", name: "CI", updatedAt: 3, keyringReferences: [] })
    )
    await putProjectEnvironment(environment({ id: "other", projectId: "project-2" }))

    expect((await listProjectEnvironments("project-1")).map((row) => row.id)).toEqual([
      "env-2",
      "env-1",
    ])
    expect(await getProjectEnvironment("env-1")).toEqual(environment())
  })

  it("picks the environment a run uses", () => {
    const rows = [
      environment({ id: "off", isEnabled: false }),
      environment({ id: "first" }),
      environment({ id: "second" }),
    ]
    const pick = (named?: string, defaultId?: string) =>
      pickProjectEnvironment(rows, { named, defaultId })?.id
    expect(pick("second", "first")).toBe("second")
    expect(pick(undefined, "second")).toBe("second")
    expect(pick()).toBe("first")
    expect(pick(undefined, "gone")).toBe("first")
    // Neither one that is named nor a default that is off is replaced by another.
    expect(pick("gone", "first")).toBeUndefined()
    expect(pick("off", "first")).toBeUndefined()
    expect(pick(undefined, "off")).toBeUndefined()
  })

  it("rejects variables stored as both plain values and keyring references", async () => {
    await expect(
      putProjectEnvironment(
        environment({
          variables: { API_TOKEN: "must-not-be-stored" },
          keyringReferences: [{ variable: "API_TOKEN", keyringRef: "credential-1" }],
        })
      )
    ).rejects.toThrow(/cannot be plain and keyring-backed/)
  })

  it("updates initialization state without rewriting the definition", async () => {
    await putProjectEnvironment(environment())
    expect(
      await updateProjectEnvironmentInitialization(
        "env-1",
        {
          status: "succeeded",
          scope: "managedWorktree",
          executionRoot: "/worktree",
          startedAt: 5,
          completedAt: 6,
          exitCode: 0,
        },
        6
      )
    ).toBe(true)
    expect((await getProjectEnvironment("env-1"))?.lastInitialization?.status).toBe("succeeded")
    expect((await getProjectEnvironment("env-1"))?.initializationHistory).toHaveLength(1)

    await deleteProjectEnvironment("env-1")
    expect(await getProjectEnvironment("env-1")).toBeUndefined()
  })

  it("settles matching running attempts in place while retaining interrupted running attempts", async () => {
    await putProjectEnvironment(environment())
    await updateProjectEnvironmentInitialization(
      "env-1",
      {
        status: "running",
        scope: "local",
        executionRoot: "/repo",
        hostKey: "remote:host-a",
        attemptId: "attempt-1",
        startedAt: 10,
      },
      10
    )
    await updateProjectEnvironmentInitialization(
      "env-1",
      {
        status: "succeeded",
        scope: "local",
        executionRoot: "/repo",
        hostKey: "remote:host-a",
        attemptId: "attempt-1",
        startedAt: 10,
        completedAt: 12,
        exitCode: 0,
        fingerprint: "fp-1",
      },
      12
    )
    await updateProjectEnvironmentInitialization(
      "env-1",
      {
        status: "running",
        scope: "local",
        executionRoot: "/repo",
        hostKey: "remote:host-a",
        attemptId: "attempt-crashed",
        startedAt: 20,
      },
      20
    )
    const row = await getProjectEnvironment("env-1")
    expect(row?.initializationHistory).toHaveLength(2)
    expect(row?.initializationHistory?.[0]).toMatchObject({
      attemptId: "attempt-1",
      status: "succeeded",
      hostKey: "remote:host-a",
    })
    expect(row?.initializationHistory?.[1]).toMatchObject({
      attemptId: "attempt-crashed",
      status: "running",
      hostKey: "remote:host-a",
    })
  })

  it("creates immutable monotonically versioned environment snapshots", async () => {
    const first = await createProjectEnvironmentVersion(
      environment(),
      { requiredRuntimeCapabilities: ["filesystem"], cacheKey: "lock-v1" },
      10
    )
    const second = await createProjectEnvironmentVersion(
      environment({ setupScript: { default: "pnpm install --frozen-lockfile" } }),
      { requiredRuntimeCapabilities: ["filesystem", "process"], cacheKey: "lock-v2" },
      20
    )

    expect([first.version, second.version]).toEqual([1, 2])
    expect((await listProjectEnvironmentVersions("env-1")).map((row) => row.id)).toEqual([
      second.id,
      first.id,
    ])
    expect((await getProjectEnvironmentVersion(first.id))?.setupScript.default).toBe("pnpm install")
  })

  it("materializes a proposal idempotently without creating a second version", async () => {
    const first = await createProjectEnvironmentVersion(
      environment(),
      { requiredRuntimeCapabilities: ["filesystem"] },
      10,
      "proposal-1"
    )
    const retry = await createProjectEnvironmentVersion(
      environment({ setupScript: { default: "must not replace the first effect" } }),
      { requiredRuntimeCapabilities: ["process"] },
      20,
      "proposal-1"
    )

    expect(retry).toEqual(first)
    expect(await listProjectEnvironmentVersions("env-1")).toHaveLength(1)
  })

  it("compares versions and rolls back by creating a new immutable version", async () => {
    const first = await createProjectEnvironmentVersion(
      environment(),
      { requiredRuntimeCapabilities: ["filesystem"] },
      10
    )
    const second = await createProjectEnvironmentVersion(
      environment({ setupScript: { default: "pnpm ci" } }),
      { requiredRuntimeCapabilities: ["filesystem", "process"] },
      20
    )
    expect(compareProjectEnvironmentVersions(first, second).map((item) => item.field)).toEqual([
      "setupScript",
      "policy",
    ])

    const rollback = await rollbackProjectEnvironmentVersion(first.id, 30)
    expect(rollback).toMatchObject({
      version: 3,
      setupScript: first.setupScript,
      policy: first.policy,
    })
    expect((await getProjectEnvironmentVersion(second.id))?.setupScript.default).toBe("pnpm ci")
  })

  it("snapshots, compares and rolls back the runtime selection only when one is set", async () => {
    const runtime = {
      source: { kind: "catalog" as const, catalogEntryId: "python-3.12" },
      sizeClassId: "small",
      updatedAt: 5,
    }
    const plain = await createProjectEnvironmentVersion(
      environment(),
      { requiredRuntimeCapabilities: ["filesystem"] },
      10
    )
    expect(plain).not.toHaveProperty("runtime")

    const selected = await createProjectEnvironmentVersion(
      environment({ runtime }),
      { requiredRuntimeCapabilities: ["filesystem"] },
      20
    )
    expect(selected.runtime).toEqual(runtime)
    expect(compareProjectEnvironmentVersions(plain, selected)).toEqual([
      { field: "runtime", before: undefined, after: runtime },
    ])

    const restored = await rollbackProjectEnvironmentVersion(selected.id, 30)
    expect(restored.runtime).toEqual(runtime)
    const cleared = await rollbackProjectEnvironmentVersion(plain.id, 40)
    expect(cleared).not.toHaveProperty("runtime")
  })

  it("snapshots, compares and rolls back setup reuse only when one is set", async () => {
    const setupReuse = { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: ["node_modules"] }
    const plain = await createProjectEnvironmentVersion(
      environment(),
      { requiredRuntimeCapabilities: ["filesystem"] },
      10
    )
    expect(plain).not.toHaveProperty("setupReuse")

    const reusing = await createProjectEnvironmentVersion(
      environment({ setupReuse }),
      { requiredRuntimeCapabilities: ["filesystem"] },
      20
    )
    expect(reusing.setupReuse).toEqual(setupReuse)
    expect(compareProjectEnvironmentVersions(plain, reusing)).toEqual([
      { field: "setupReuse", before: undefined, after: setupReuse },
    ])

    expect((await rollbackProjectEnvironmentVersion(reusing.id, 30)).setupReuse).toEqual(setupReuse)
    expect(await rollbackProjectEnvironmentVersion(plain.id, 40)).not.toHaveProperty("setupReuse")
  })

  it("gives back everything a version holds", async () => {
    const policy = { requiredRuntimeCapabilities: ["filesystem" as const] }
    const source = environment({
      setupReuse: { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: [] },
    })
    const version = await createProjectEnvironmentVersion(source, policy, 10)
    const restored = environmentOfVersion(version, 20)
    expect(restored).toMatchObject({ id: source.id, isEnabled: true, policy, updatedAt: 20 })
    expect(restored).not.toHaveProperty("version")
    expect(versionMatchesEnvironment(version, restored, policy)).toBe(true)
  })

  it("tells whether a version still snapshots its environment", async () => {
    const policy = { requiredRuntimeCapabilities: ["filesystem" as const] }
    const version = await createProjectEnvironmentVersion(environment(), policy, 10)
    expect(versionMatchesEnvironment(version, environment(), policy)).toBe(true)
    expect(
      versionMatchesEnvironment(
        version,
        environment({ setupReuse: { enabled: true, inputs: [], outputs: [] } }),
        policy
      )
    ).toBe(false)
    expect(
      versionMatchesEnvironment(
        version,
        environment({ setupScript: { default: "npm ci" } }),
        policy
      )
    ).toBe(false)
    expect(
      versionMatchesEnvironment(version, environment(), { requiredRuntimeCapabilities: [] })
    ).toBe(false)
    expect(versionMatchesEnvironment(version, environment({ id: "other" }), policy)).toBe(false)
  })

  it("refuses to store a setup reuse path that leaves the execution root", async () => {
    await expect(
      putProjectEnvironment(
        environment({ setupReuse: { enabled: true, inputs: ["../secrets"], outputs: [] } })
      )
    ).rejects.toThrow(/inside the execution root/)
  })

  it("refuses to store a host-process opt-out beside required isolation", async () => {
    const runtime = { source: { kind: "auto" as const }, hostProcess: true, updatedAt: 1 }
    await expect(
      putProjectEnvironment(environment({ runtime: { ...runtime, isolationMinimum: "gvisor" } }))
    ).rejects.toThrow(/require isolation/)
    await expect(
      putProjectEnvironment(
        environment({ runtime, policy: { requireSandbox: true, requiredRuntimeCapabilities: [] } })
      )
    ).rejects.toThrow(/require isolation/)
    await putProjectEnvironment(environment({ runtime }))
    expect((await getProjectEnvironment("env-1"))?.runtime?.hostProcess).toBe(true)
  })

  it("refuses to store a malformed runtime selection", async () => {
    await expect(
      putProjectEnvironment(
        environment({
          runtime: { source: { kind: "catalog", catalogEntryId: "Not Valid" }, updatedAt: 1 },
        })
      )
    ).rejects.toThrow(/runtime\.source\.catalogEntryId/)
    await putProjectEnvironment(
      environment({ runtime: { source: { kind: "auto" }, lifecycle: "ephemeral", updatedAt: 1 } })
    )
    expect((await getProjectEnvironment("env-1"))?.runtime?.lifecycle).toBe("ephemeral")
  })

  it("persists and snapshots optional bootstrap configuration with rollback and comparison", async () => {
    const bootstrapAgent = {
      enabled: true,
      runtime: "bash" as const,
      binary: "/tools/cognia-bootstrap.sh",
      task: "Initialize",
      baseUrl: "https://api.example.com/v1",
      model: "model",
      apiKeyEnv: "API_TOKEN",
      checks: [{ name: "ready", command: "true" }],
      systemPrompt: "Repair this workspace only.",
      modelOptions: {
        auth: "header" as const,
        apiKeyHeader: "X-API-Key",
        headersEnv: { "X-Tenant": "API_TOKEN" },
        extraBody: { response_format: { type: "text" } },
        maxTokens: 2048,
      },
      context: { contextWindowTokens: 32000, compactRetries: 2 },
      tools: { profile: "dsh" as const, shellArgs: ["--norc"], environment: { LANG: "C" } },
      reuse: { inputs: ["pnpm-lock.yaml"], outputs: ["node_modules"] },
      maxResponseBytes: 2097152,
    }
    const snapshot = structuredClone(bootstrapAgent)
    const configured = environment({ bootstrapAgent })
    await putProjectEnvironment(configured)
    expect((await getProjectEnvironment(configured.id))?.bootstrapAgent).toEqual(bootstrapAgent)
    const plain = await createProjectEnvironmentVersion(
      environment(),
      { requiredRuntimeCapabilities: [] },
      10
    )
    const version = await createProjectEnvironmentVersion(
      configured,
      { requiredRuntimeCapabilities: [] },
      20
    )
    expect(version.bootstrapAgent).toEqual(bootstrapAgent)
    expect(
      versionMatchesEnvironment(version, configured, { requiredRuntimeCapabilities: [] })
    ).toBe(true)
    expect(
      versionMatchesEnvironment(version, environment(), { requiredRuntimeCapabilities: [] })
    ).toBe(false)
    expect(compareProjectEnvironmentVersions(plain, version)).toEqual([
      { field: "bootstrapAgent", before: undefined, after: bootstrapAgent },
    ])
    bootstrapAgent.modelOptions.extraBody.response_format.type = "changed"
    bootstrapAgent.tools.shellArgs.push("--noprofile")
    bootstrapAgent.reuse.inputs.push("package.json")
    expect(version.bootstrapAgent).toEqual(snapshot)
    expect((await getProjectEnvironmentVersion(version.id))?.bootstrapAgent).toEqual(snapshot)
    expect(
      versionMatchesEnvironment(version, configured, { requiredRuntimeCapabilities: [] })
    ).toBe(false)
    expect((await rollbackProjectEnvironmentVersion(version.id, 30)).bootstrapAgent).toEqual(
      snapshot
    )
    expect(await rollbackProjectEnvironmentVersion(plain.id, 40)).not.toHaveProperty(
      "bootstrapAgent"
    )
  })

  it("preserves disabled bootstrap drafts but rejects invalid enabled config and plain secrets", async () => {
    const disabled = {
      enabled: false,
      task: "",
      baseUrl: "",
      model: "",
      checks: [],
      advancedOptionsDraft: '{"tools":',
    }
    await putProjectEnvironment(environment({ bootstrapAgent: disabled }))
    expect((await getProjectEnvironment("env-1"))?.bootstrapAgent).toEqual(disabled)
    await expect(
      putProjectEnvironment(environment({ bootstrapAgent: { ...disabled, enabled: true } }))
    ).rejects.toThrow(/bootstrap Agent/)
    const valid = {
      enabled: true,
      task: "Initialize",
      baseUrl: "https://api.example.com/v1",
      model: "model",
      apiKeyEnv: "PLAIN_KEY",
      checks: [{ name: "ready", command: "true" }],
    }
    await expect(
      putProjectEnvironment(
        environment({ bootstrapAgent: valid, variables: { PLAIN_KEY: "secret" } })
      )
    ).rejects.toThrow(/keyring/)
  })

  it("reads a row saved with the retired browserSidecar toggle without it, so it saves again", async () => {
    const runtime = { source: { kind: "auto" as const }, updatedAt: 1 }
    for (const [id, retired] of [
      ["env-on", true],
      ["env-off", undefined],
    ] as const) {
      // Written straight to Dexie, as a row from before the field was deleted.
      await getDb().projectEnvironments.put(
        environment({
          id,
          runtime: { ...runtime, browserSidecar: retired } as ProjectEnvironment["runtime"],
        })
      )
      const read = await getProjectEnvironment(id)
      expect(read?.runtime).toEqual(runtime)
      expect(Object.hasOwn(read?.runtime ?? {}, "browserSidecar")).toBe(false)
      await expect(putProjectEnvironment({ ...read!, updatedAt: 2 })).resolves.toBeUndefined()
    }
    const [listed] = await listProjectEnvironments("project-1")
    expect(Object.hasOwn(listed.runtime ?? {}, "browserSidecar")).toBe(false)

    // A version snapshotted while the field existed rolls back without it.
    await getDb().projectEnvironmentVersions.put({
      id: "env-on:v1",
      environmentId: "env-on",
      projectId: "project-1",
      version: 1,
      name: "Development",
      setupScript: { default: "" },
      actions: [],
      variables: {},
      keyringReferences: [],
      policy: { requiredRuntimeCapabilities: ["filesystem"] },
      runtime: { ...runtime, browserSidecar: true } as ProjectEnvironment["runtime"],
      createdAt: 1,
    })
    expect((await getProjectEnvironmentVersion("env-on:v1"))?.runtime).toEqual(runtime)
    expect((await listProjectEnvironmentVersions("env-on"))[0]?.runtime).toEqual(runtime)
    const restored = await rollbackProjectEnvironmentVersion("env-on:v1", 30)
    expect(restored.runtime).toEqual(runtime)
  })

  it("hydrates them on read so a reader cannot throw on an absent array", async () => {
    // The type itself notes that legacy desktop definitions omit fields, and
    // rows come back from Dexie unvalidated. `Object.keys(undefined)` and
    // `undefined.map` both throw — in the settings panel, during render.
    await getDb().projectEnvironments.put({
      id: "env-legacy",
      projectId: "project-legacy",
      name: "Legacy",
      isEnabled: true,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as ProjectEnvironment)

    const one = await getProjectEnvironment("env-legacy")
    expect(one?.variables).toEqual({})
    expect(one?.keyringReferences).toEqual([])
    expect(one?.actions).toEqual([])
    expect(one?.setupScript).toEqual({ default: "" })

    const [listed] = await listProjectEnvironments("project-legacy")
    expect(Object.keys(listed.variables)).toEqual([])
    expect(listed.actions).toEqual([])

    // And the hydrated row survives a re-save, which validates both fields.
    await expect(putProjectEnvironment(listed)).resolves.toBeUndefined()
  })
})

describe("device-local by construction", () => {
  it("is excluded from Companion sync and desktop delta reads", async () => {
    const { SYNC_HANDLER_TABLES } = await import("@/lib/sync/companion-sync")
    const { readDexieDelta } = await import("@/lib/sync/desktop-sync-source")

    expect(SYNC_HANDLER_TABLES).not.toContain("projectEnvironments")
    await expect(readDexieDelta("projectEnvironments" as never, 0)).rejects.toThrow(
      /unknown sync table/
    )
  })

  it("is absent from the clearable-table surface", async () => {
    const clear = await import("@/lib/data/clear")
    expect(Object.keys(clear)).not.toContain("projectEnvironments")
  })
})
