import "fake-indexeddb/auto"

import type { SessionExecutionContext } from "@cognia/plugin-contract/types/execution-context"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type {
  ProjectEnvironment,
  ProjectEnvironmentRun,
} from "@cognia/plugin-contract/types/project-environment"
import { FOLLOWS_HOST } from "@/lib/project-environment/runtime-selection"
import type { SetupPlace } from "@/lib/project-environment/setup-reuse"
import {
  __enableDbRuntimeForTesting,
  __resetDbForTesting,
  getDb,
  LEGACY_COGNIA_DB_NAME,
} from "./schema"
import {
  chosenEnvironment,
  compareProjectEnvironmentVersions,
  contextEnvironment,
  createProjectEnvironmentVersion,
  deleteProjectEnvironment,
  environmentDefinition,
  environmentOfVersion,
  environmentOutline,
  getProjectEnvironment,
  getProjectEnvironmentVersion,
  insertProjectEnvironments,
  lastEnvironmentRuns,
  listEnvironmentRuns,
  listProjectEnvironments,
  listProjectEnvironmentVersions,
  mirrorEnvironmentWrite,
  recordEnvironmentRun,
  rollbackProjectEnvironmentVersion,
  saveProjectEnvironment,
  storedWorkspaceEnvironments,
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
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

const run = (overrides: Partial<ProjectEnvironmentRun> = {}): ProjectEnvironmentRun => ({
  id: "run-1",
  environmentId: "env-1",
  projectId: "project-1",
  status: "succeeded",
  scope: "local",
  executionRoot: "/repo",
  hostKey: "local",
  startedAt: 10,
  completedAt: 12,
  ...overrides,
})

/** Save what `overrides` says over the environment as it is stored. */
async function save(
  overrides: Partial<ProjectEnvironment> = {},
  write: { baseRevision?: number | null; defaultEnvironmentId?: string | null } = {}
) {
  const definition = environmentDefinition(environment(overrides))
  const stored = await getProjectEnvironment(definition.id)
  return saveProjectEnvironment({
    environment: definition,
    baseRevision: stored?.revision ?? null,
    ...write,
  })
}

const defaultOf = async (projectId = "project-1") =>
  (await getDb().projects.get(projectId))?.defaultEnvironmentId

describe("project environments persistence", () => {
  let disableDbRuntime: (() => void) | undefined

  beforeEach(async () => {
    disableDbRuntime = __enableDbRuntimeForTesting()
    __resetDbForTesting()
    await indexedDB.deleteDatabase(LEGACY_COGNIA_DB_NAME)
    await getDb().projects.bulkPut(
      ["project-1", "project-2"].map((id) => ({ id, name: id }) as unknown as Project)
    )
  })

  afterEach(async () => {
    await getDb().delete()
    __resetDbForTesting()
    disableDbRuntime?.()
  })

  it("stores a definition with a revision and lists it by project", async () => {
    expect(await save()).toMatchObject({
      ok: true,
      environment: { id: "env-1", revision: 1 },
      defaultEnvironmentId: "env-1",
    })
    await save({ id: "env-2", name: "CI", keyringReferences: [] })
    await save({ id: "other", projectId: "project-2" })

    expect((await listProjectEnvironments("project-1")).map((row) => row.id)).toEqual([
      "env-2",
      "env-1",
    ])
    expect(await getProjectEnvironment("env-1")).toEqual({
      ...environment(),
      createdAt: expect.any(Number),
      updatedAt: expect.any(Number),
    })
  })

  it("refuses a save that started from another version and says what is stored", async () => {
    await save()
    await save({ name: "Saved on the desktop" })
    const late = await save({ name: "Saved on the phone" }, { baseRevision: 1 })
    expect(late).toMatchObject({
      ok: false,
      reason: "stale",
      current: { name: "Saved on the desktop", revision: 2 },
    })
    // One that somebody deleted is stale too, and can be created again.
    await deleteProjectEnvironment({
      projectId: "project-1",
      environmentId: "env-1",
      baseRevision: 2,
      defaultEnvironmentId: null,
    })
    expect(await save({}, { baseRevision: 2 })).toEqual({
      ok: false,
      reason: "stale",
      current: null,
    })
    expect(await save({}, { baseRevision: null })).toMatchObject({ ok: true })
  })

  it("keeps the edits of two devices to different environments", async () => {
    await save()
    await save({ id: "env-2" })
    // Both started from what was stored before either saved.
    await save({ name: "First" }, { baseRevision: 1 })
    await save({ id: "env-2", name: "Second" }, { baseRevision: 1 })
    expect((await listProjectEnvironments("project-1")).map((row) => row.name).sort()).toEqual([
      "First",
      "Second",
    ])
  })

  it("answers a resent save with what is stored and makes nobody else's edit stale", async () => {
    await save()
    const saved = await save({ name: "Renamed" }, { baseRevision: 1 })
    expect(await save({ name: "Renamed" }, { baseRevision: 1 })).toEqual(saved)
    expect((await getProjectEnvironment("env-1"))?.revision).toBe(2)
  })

  describe("the project's default", () => {
    it("is the first environment, and stays when others follow", async () => {
      await save()
      await save({ id: "env-2" })
      expect(await defaultOf()).toBe("env-1")
      expect(await save({ id: "env-2" }, { defaultEnvironmentId: "env-2" })).toMatchObject({
        ok: true,
        defaultEnvironmentId: "env-2",
      })
      expect(await defaultOf()).toBe("env-2")
    })

    it("is not a first environment that is switched off", async () => {
      await save({ isEnabled: false })
      expect(await defaultOf()).toBeUndefined()
    })

    it("has to be replaced before it is switched off or deleted", async () => {
      await save()
      await save({ id: "env-2" })
      const required = { ok: false, reason: "default_required" }
      expect(await save({ isEnabled: false })).toEqual(required)
      const remove = { projectId: "project-1", environmentId: "env-1", baseRevision: 1 }
      expect(await deleteProjectEnvironment(remove)).toEqual(required)
      expect((await getProjectEnvironment("env-1"))?.isEnabled).toBe(true)

      expect(await save({ isEnabled: false }, { defaultEnvironmentId: "env-2" })).toMatchObject({
        ok: true,
        defaultEnvironmentId: "env-2",
      })
      expect(
        await deleteProjectEnvironment({
          projectId: "project-1",
          environmentId: "env-2",
          baseRevision: 1,
          defaultEnvironmentId: null,
        })
      ).toEqual({ ok: true, environment: null, defaultEnvironmentId: null })
      expect(await defaultOf()).toBeUndefined()
    })

    it("is not changed by what a write of another environment says about the next one", async () => {
      await save()
      await save({ id: "env-2" })
      await save({ id: "env-2", isEnabled: false }, { defaultEnvironmentId: null })
      expect(await defaultOf()).toBe("env-1")
    })

    it("must be an enabled environment of the project, or nothing is written", async () => {
      await save()
      await save({ id: "foreign", projectId: "project-2" })
      for (const next of ["foreign", "gone"]) {
        await expect(save({ isEnabled: false }, { defaultEnvironmentId: next })).rejects.toThrow(
          /enabled environment of the project/
        )
      }
      expect((await getProjectEnvironment("env-1"))?.isEnabled).toBe(true)
    })
  })

  it("refuses an unknown project and the id of another project's environment", async () => {
    await expect(save({ projectId: "gone" })).rejects.toThrow(/Unknown project/)
    await save()
    await expect(save({ projectId: "project-2" })).rejects.toThrow(/belongs to another project/)
  })

  it("stores the set a new project arrives with, all of it or none", async () => {
    const [first, second] = ["env-1", "env-2"].map((id) =>
      environmentDefinition(environment({ id, projectId: "project-2" }))
    )
    await expect(
      insertProjectEnvironments("project-2", [first, { ...second, name: " " }])
    ).rejects.toThrow(/requires id, projectId, and name/)
    expect(await listProjectEnvironments("project-2")).toEqual([])

    await insertProjectEnvironments("project-2", [first, second])
    expect(await listProjectEnvironments("project-2")).toHaveLength(2)

    await save({ id: "mine" })
    const taken = environmentDefinition(environment({ id: "mine", projectId: "project-2" }))
    await expect(insertProjectEnvironments("project-2", [taken])).rejects.toThrow(
      /belongs to another project/
    )
  })

  it("tells paired devices about a save and a delete", async () => {
    const { readTombstonesFrom } = await import("./tombstones")
    await save()
    const saved = await getProjectEnvironment("env-1")
    await save({ name: "Renamed" })
    expect((await getProjectEnvironment("env-1"))!.updatedAt).toBeGreaterThan(saved!.updatedAt)
    await deleteProjectEnvironment({
      projectId: "project-1",
      environmentId: "env-1",
      baseRevision: 2,
      defaultEnvironmentId: null,
    })
    const deleted = await readTombstonesFrom(getDb(), "projectEnvironments", 0)
    expect(JSON.stringify(deleted)).toContain("env-1")
  })

  describe("what a choice stands for", () => {
    beforeEach(async () => {
      await save()
      await save({ id: "env-2", name: "CI" })
      await save({ id: "off", name: "Old", isEnabled: false })
    })

    it("reads the project's default anew, and none is none", async () => {
      expect(await chosenEnvironment("project-1", undefined)).toMatchObject({
        kind: "environment",
        environment: { id: "env-1" },
      })
      await save({ id: "env-2", name: "CI" }, { defaultEnvironmentId: "env-2" })
      expect(await chosenEnvironment("project-1", { kind: "default" })).toMatchObject({
        environment: { id: "env-2" },
      })
      expect(await chosenEnvironment("project-1", { kind: "none" })).toEqual({ kind: "none" })
      // A project without a default uses none, however many it has.
      await insertProjectEnvironments("project-2", [
        environmentDefinition(environment({ id: "only", projectId: "project-2" })),
      ])
      expect(await chosenEnvironment("project-2", undefined)).toEqual({ kind: "none" })
    })

    it("reports one that is gone, disabled or another project's, and takes no other", async () => {
      const chosen = (environmentId: string, projectId = "project-1") =>
        chosenEnvironment(projectId, { kind: "environment", environmentId })
      expect(await chosen("env-2")).toMatchObject({ kind: "environment" })
      expect(await chosen("off")).toEqual({
        kind: "unavailable",
        environmentId: "off",
        reason: "disabled",
        name: "Old",
      })
      const missing = { kind: "unavailable", environmentId: "env-1", reason: "missing" }
      expect(await chosen("env-1", "project-2")).toEqual(missing)
      expect(await chosen("gone")).toEqual({ ...missing, environmentId: "gone" })
    })

    it("T041 preserves queued legacy choices after upgrade and respects a current choice", async () => {
      const choose = (fields: Record<string, unknown>) =>
        contextEnvironment({
          location: "local",
          projectId: "project-1",
          ...fields,
        } as SessionExecutionContext)
      expect(await choose({ environmentId: "__none__" })).toEqual({ kind: "none" })
      expect(await choose({ environmentId: "", execution: { environmentId: "env-1" } })).toEqual({
        kind: "none",
      })
      expect(await choose({ execution: { environmentId: "gone" } })).toEqual({
        kind: "unavailable",
        reason: "missing",
        environmentId: "gone",
      })
      expect(await choose({ environment: { kind: "none" }, environmentId: "env-2" })).toEqual({
        kind: "none",
      })
      expect(
        await choose({
          environment: { kind: "environment", environmentId: "env-2" },
          environmentId: "__none__",
        })
      ).toMatchObject({ kind: "environment", environment: { id: "env-2" } })
    })

    it("applies to the checkout of a project only", async () => {
      const context = { location: "local", projectId: "project-1" } as SessionExecutionContext
      expect(await contextEnvironment(context)).toMatchObject({ kind: "environment" })
      expect(await contextEnvironment(undefined)).toEqual({ kind: "none" })
      for (const kind of ["managed", "ssh"]) {
        const workspaceBinding = { kind } as SessionExecutionContext["workspaceBinding"]
        expect(await contextEnvironment({ ...context, workspaceBinding })).toEqual({ kind: "none" })
      }
    })
  })

  describe("the copy a paired device keeps", () => {
    it("takes over what the Host stored, with the default", async () => {
      const stored = environment({ revision: 7, updatedAt: 70 })
      await mirrorEnvironmentWrite("project-1", "env-1", {
        ok: true,
        environment: stored,
        defaultEnvironmentId: "env-1",
      })
      expect(await getProjectEnvironment("env-1")).toEqual({ ...stored, syncedFromHostAt: 70 })
      expect(await defaultOf()).toBe("env-1")
      expect(environmentDefinition((await getProjectEnvironment("env-1"))!)).not.toHaveProperty(
        "syncedFromHostAt"
      )

      await mirrorEnvironmentWrite("project-1", "env-1", {
        ok: true,
        environment: null,
        defaultEnvironmentId: null,
      })
      expect(await getProjectEnvironment("env-1")).toBeUndefined()
      expect(await defaultOf()).toBeUndefined()
    })

    it("learns the stored one from a refusal and nothing from an open question", async () => {
      await mirrorEnvironmentWrite("project-1", "env-1", {
        ok: false,
        reason: "stale",
        current: environment({ name: "Newer", revision: 3 }),
      })
      expect((await getProjectEnvironment("env-1"))?.name).toBe("Newer")
      await mirrorEnvironmentWrite("project-1", "env-1", { ok: false, reason: "default_required" })
      expect((await getProjectEnvironment("env-1"))?.name).toBe("Newer")
      expect(await defaultOf()).toBeUndefined()
    })
  })

  it("shows another member that an environment exists, not what is in it", () => {
    const runtime = FOLLOWS_HOST
    const outline = environmentOutline(
      environment({ runtime, actions: [{ id: "a", name: "Dev", script: { default: "secret" } }] })
    )
    expect(outline).toMatchObject({ id: "env-1", name: "Development", isEnabled: true, runtime })
    expect(JSON.stringify(outline)).not.toMatch(/secret|pnpm|NODE_ENV|credential/)
  })

  describe("recorded setups", () => {
    it("never change the definition, so no save becomes stale", async () => {
      await save()
      const before = await getProjectEnvironment("env-1")
      await recordEnvironmentRun(run())
      expect(await getProjectEnvironment("env-1")).toEqual(before)
    })

    it("hold one row per attempt, whose end replaces its start", async () => {
      await save()
      await recordEnvironmentRun(run({ status: "running", completedAt: undefined }))
      await recordEnvironmentRun(run({ fingerprint: "fp" }))
      await recordEnvironmentRun(
        run({ id: "crashed", status: "running", startedAt: 20, completedAt: undefined })
      )
      expect((await listEnvironmentRuns("env-1")).map(({ id, status }) => [id, status])).toEqual([
        ["crashed", "running"],
        ["run-1", "succeeded"],
      ])
    })

    it("count for one folder on one Host, the last hundred of them", async () => {
      await save()
      const at = (id: string, startedAt: number, place: Partial<ProjectEnvironmentRun> = {}) =>
        recordEnvironmentRun(run({ id, startedAt, completedAt: startedAt + 1, ...place }))
      for (let index = 0; index < 102; index++) {
        await at(`run-${index}`, index)
      }
      await at("remote", 500, { hostKey: "remote:a" })
      expect(await listEnvironmentRuns("env-1")).toHaveLength(100)
      await at("worktree", 600, { scope: "managedWorktree", executionRoot: "/copy" })
      const { executionRoot } = run()
      const last = async (place: Partial<SetupPlace>, projectId = "project-1") =>
        (
          await lastEnvironmentRuns(projectId, {
            hostKey: "local",
            executionRoot,
            scope: "local",
            ...place,
          })
        ).get("env-1")?.id
      expect(await last({})).toBe("run-101")
      expect(await last({ hostKey: "remote:a" })).toBe("remote")
      expect(await last({ scope: "managedWorktree", executionRoot: "/copy/" })).toBe("worktree")
      expect(await last({ executionRoot: "/copy" })).toBeUndefined()
      expect(await last({}, "project-2")).toBeUndefined()
    })

    it("go with their environment, and none is kept for one that is gone", async () => {
      await save()
      await recordEnvironmentRun(run())
      await deleteProjectEnvironment({
        projectId: "project-1",
        environmentId: "env-1",
        baseRevision: 1,
        defaultEnvironmentId: null,
      })
      expect(await listEnvironmentRuns("env-1")).toEqual([])
      await recordEnvironmentRun(run())
      expect(await getDb().projectEnvironmentRuns.count()).toBe(0)
    })
  })

  it("reads a project's environments together with its default", async () => {
    await save()
    expect(await storedWorkspaceEnvironments("project-1")).toMatchObject({
      defaultEnvironmentId: "env-1",
      environments: [{ id: "env-1" }],
    })
    expect(await storedWorkspaceEnvironments("gone")).toEqual({
      defaultEnvironmentId: null,
      environments: [],
    })
  })

  it("rejects variables stored as both plain values and keyring references", async () => {
    await expect(save({ variables: { API_TOKEN: "must-not-be-stored" } })).rejects.toThrow(
      /cannot be plain and keyring-backed/
    )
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
      ...FOLLOWS_HOST,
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
      save({ setupReuse: { enabled: true, inputs: ["../secrets"], outputs: [] } })
    ).rejects.toThrow(/inside the execution root/)
  })

  it("refuses to store a Host process beside required isolation", async () => {
    const runtime = { ...FOLLOWS_HOST, target: { kind: "process" as const } }
    await expect(save({ runtime: { ...runtime, isolationMinimum: "gvisor" } })).rejects.toThrow(
      /require isolation/
    )
    await expect(
      save({ runtime, policy: { requireSandbox: true, requiredRuntimeCapabilities: [] } })
    ).rejects.toThrow(/require isolation/)
    await save({ runtime })
    expect((await getProjectEnvironment("env-1"))?.runtime?.target).toEqual({
      kind: "process",
    })
  })

  it("refuses to store a malformed runtime selection", async () => {
    await expect(
      save({
        runtime: {
          ...FOLLOWS_HOST,
          source: { kind: "catalog", catalogEntryId: "Not Valid" },
        },
      })
    ).rejects.toThrow(/runtime\.source\.catalogEntryId/)
    await save({ runtime: { ...FOLLOWS_HOST, lifecycle: "ephemeral" } })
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
    await save({ bootstrapAgent })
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
    await save({ bootstrapAgent: disabled })
    expect((await getProjectEnvironment("env-1"))?.bootstrapAgent).toEqual(disabled)
    await expect(save({ bootstrapAgent: { ...disabled, enabled: true } })).rejects.toThrow(
      /bootstrap Agent/
    )
    const valid = {
      enabled: true,
      task: "Initialize",
      baseUrl: "https://api.example.com/v1",
      model: "model",
      apiKeyEnv: "PLAIN_KEY",
      checks: [{ name: "ready", command: "true" }],
    }
    await expect(
      save({ bootstrapAgent: valid, variables: { PLAIN_KEY: "secret" } })
    ).rejects.toThrow(/keyring/)
  })
})

it("is absent from the clearable-table surface", async () => {
  const clear = await import("@/lib/data/clear")
  expect(Object.keys(clear)).not.toContain("projectEnvironments")
})
