import type { PluginRow } from "@/lib/db/plugin-types"
import type { PiPackagesSnapshot } from "@/lib/pi-packages/host"
import type { PiMutationRequest } from "@/lib/pi-packages/mutate"
import type {
  CogpackAgentPackage,
  CogpackInstallRow,
  CogsetMember,
  CogsetRow,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { putCogpackInstall } from "@/lib/db/cogpack-installs"
import {
  cogsetTransaction,
  createCogset,
  deleteCogset,
  getCogset,
  updateCogset,
} from "@/lib/db/plugin-cogsets"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { isUnrecordedConfigWrite } from "@/lib/plugin/cogset/config-writes"
import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"
import { PluginServiceRegistry } from "@/lib/plugin/core/service-registry"
import { previewImportedCogset } from "./effective-plan"
import {
  applyCogpackImport,
  CogpackImportConflictError,
  CogpackImportIncompleteError,
  CogpackRefusedError,
  planCogpackImport,
  type CogpackImportApplyDeps,
  type CogpackImportPlanDeps,
} from "./import"
import { exportCogpack, inspectCogpack } from "./package"
import type { MemberResolution } from "./resolvers"

const SHA = "0123456789abcdef0123456789abcdef01234567"
const text = (value: string) => new TextEncoder().encode(value)

const PI_GUARDRAILS = "npm:@aliou/pi-guardrails@0.17.0"
const PI_MEMORY = "npm:pi-memory@0.4.2"

const AGENT_PACKAGES: CogpackAgentPackage[] = [
  { host: "pi", name: "guardrails", scope: "user", source: { kind: "npm", spec: PI_GUARDRAILS } },
  { host: "pi", name: "memory", scope: "user", source: { kind: "npm", spec: PI_MEMORY } },
  { host: "pi", name: "memory", scope: "project", source: { kind: "npm", spec: PI_MEMORY } },
  {
    host: "claude-code",
    name: "review",
    scope: "user",
    source: { kind: "marketplace", spec: "review@acme", marketplace: "acme/plugins" },
    enabled: true,
  },
  {
    host: "cursor",
    name: "style",
    scope: "user",
    source: { kind: "marketplace", spec: "style@cursor" },
  },
]

function piSnapshot(overrides: Partial<PiPackagesSnapshot> = {}): PiPackagesSnapshot {
  return {
    user: { packages: [PI_MEMORY], unparseable: false, missing: false, warnings: [] },
    project: { packages: [], unparseable: false, missing: true, warnings: [] },
    cli: { available: true, version: "0.84.1" },
    projectCwd: null,
    userBaseDir: "/h/.pi/agent",
    ...overrides,
  }
}

async function cogpackBytes(agentPackages: CogpackAgentPackage[] = []) {
  return (
    await exportCogpack({
      agentPackages,
      id: "deep-writer",
      version: "2.0.0",
      name: "Deep writer",
      description: "Long form",
      minHostVersion: "0.1.0",
      members: [
        {
          id: "same",
          name: "Same",
          version: "1.0.0",
          optional: false,
          source: { kind: "builtin" },
        },
        {
          id: "older",
          name: "Older",
          version: "2.0.0",
          optional: false,
          source: { kind: "github", owner: "acme", repo: "older", commit: SHA },
          config: { mode: "fast" },
          secretFields: ["token"],
        },
        {
          id: "fresh",
          name: "Fresh",
          version: "1.0.0",
          optional: true,
          source: { kind: "embedded" },
        },
        {
          id: "shipped",
          name: "Shipped",
          version: "1.0.0",
          optional: false,
          source: { kind: "builtin" },
        },
        {
          id: "wasm-git",
          name: "Wasm git",
          version: "1.0.0",
          optional: false,
          source: { kind: "git", url: "https://git.example/w.git", commit: SHA },
        },
      ],
      embedded: new Map([["fresh", [{ path: "plugin.json", bytes: text('{"id":"fresh"}') }]]]),
    })
  ).bytes
}

function row(id: string, version: string, extra: Partial<PluginRow> = {}): PluginRow {
  return {
    id,
    name: id,
    version,
    status: "installed",
    source: "local",
    type: "frontend",
    enabled: true,
    capabilities: [],
    path: `/plugins/${id}`,
    manifest: { id },
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  }
}

const installers: Record<string, jest.Mock> = {}

function planDeps(overrides: Partial<CogpackImportPlanDeps> = {}): CogpackImportPlanDeps {
  const resolutions: Record<string, MemberResolution> = {
    same: { manifest: { id: "same" } as PluginManifest },
    older: {
      manifest: {
        id: "older",
        permissions: ["network:fetch"],
        dependencies: { "not-here": "^1.0.0", "too-old": "^2.0.0" },
        configSchema: { properties: { token: { type: "string", secret: true } } },
      } as unknown as PluginManifest,
      install: (installers.older = jest.fn(async () => undefined)),
    },
    fresh: {
      manifest: {
        id: "fresh",
        type: "wasm",
        permissions: ["clipboard:read"],
      } as unknown as PluginManifest,
      install: (installers.fresh = jest.fn(async () => undefined)),
    },
    shipped: { unavailable: { reason: "builtin-missing" } },
    "wasm-git": {
      install: (installers["wasm-git"] = jest.fn(async () => undefined)),
    },
  }
  return {
    inspect: inspectCogpack,
    resolveTrust: async () => ({ trust: "unsigned" }),
    resolveMember: async (member) => resolutions[member.id],
    listInstalled: async () => [
      row("same", "1.0.0"),
      row("older", "1.0.0"),
      row("too-old", "1.5.0"),
      row("games", "1.0.0"),
    ],
    // By default every installed copy is the revision its member pins.
    installedRevision: async (member, installed) =>
      member.source.kind === "embedded"
        ? {
            row: installed,
            record: undefined,
            files: new Map(
              member.source.files.map((file) => [
                file.path.slice(`${(member.source as { root: string }).root}/`.length),
                file.sha256,
              ])
            ),
          }
        : {
            row: installed,
            record: {
              pluginId: installed.id,
              version: installed.version,
              origin: member.source,
              recordedAt: 1,
            },
          },
    getState: async () => ({ id: "host", alwaysOn: [], updatedAt: 1 }),
    isBlocked: () => false,
    services: new PluginServiceRegistry(),
    detectConflicts: async (pluginId) =>
      pluginId === "older"
        ? {
            pluginId,
            reasons: [
              { severity: "high", message: "alreadyInstalled:1.0.0" },
              { severity: "medium", message: "command:clash" },
            ],
          }
        : null,
    missingBinaries: async (manifest) =>
      manifest.id === "older" ? [{ name: "rg", minVersion: "13.0.0" }] : [],
    listPreviousInstalls: async () => [],
    getCogset: async () => undefined,
    appVersion: "0.4.0",
    loadPi: async () => piSnapshot(),
    osFamily: "macos",
    ...overrides,
  }
}

describe("planCogpackImport", () => {
  it("reuses a verified catalog inspection but still resolves the host trust policy", async () => {
    const verified = await inspectCogpack(await cogpackBytes())
    const inspect = jest.fn(inspectCogpack)
    const resolveTrust = jest.fn(planDeps().resolveTrust)
    const plan = await planCogpackImport(verified, planDeps({ inspect, resolveTrust }))
    expect(plan.inspected).toBe(verified)
    expect(inspect).not.toHaveBeenCalled()
    expect(resolveTrust).toHaveBeenCalledWith(verified.manifest.signature)
  })
  it("classifies members and gathers what the review shows", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const byId = Object.fromEntries(plan.members.map((m) => [m.member.id, m]))
    expect(byId.same).toMatchObject({ status: "same", installByDefault: false, permissions: [] })
    expect(byId.older).toMatchObject({
      status: "different-version",
      installedVersion: "1.0.0",
      installByDefault: true,
      permissions: ["network:fetch"],
      missingBinaries: [{ name: "rg", minVersion: "13.0.0" }],
      conflicts: [{ severity: "medium", message: "command:clash" }],
      secretFields: ["token"],
    })
    expect(byId.fresh).toMatchObject({ status: "new", installByDefault: true })
    expect(byId.shipped).toMatchObject({ status: "unavailable", installByDefault: false })
    expect(byId["wasm-git"]).toMatchObject({ status: "new", reviewAfterInstall: true })
    expect(plan.missingDependencies).toEqual([
      { pluginId: "older", dependencyId: "not-here", constraint: "^1.0.0" },
      {
        pluginId: "older",
        dependencyId: "too-old",
        constraint: "^2.0.0",
        installedVersion: "1.5.0",
      },
    ])
    // `older` 2.0.0 needs a newer `too-old`, so installing it takes itself out.
    const selection = { mode: "new" as const, useNext: new Set<string>() }
    expect(
      previewImportedCogset(plan, { ...selection, install: new Set(["older"]) }).turnsOff.sort()
    ).toEqual(["games", "older"])
    expect(
      previewImportedCogset(plan, { ...selection, install: new Set() }).turnsOff.sort()
    ).toEqual(["games", "too-old"])
    expect(plan.compatibility).toEqual({
      minHostVersion: "0.1.0",
      hostVersion: "0.4.0",
      satisfied: true,
    })
    expect(plan.update).toBeUndefined()
  })

  it("flags an app older than the cogpack needs", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps({ appVersion: "0.0.9" }))
    expect(plan.compatibility.satisfied).toBe(false)
  })

  it("offers to update the cogset an earlier import created", async () => {
    const bytes = await cogpackBytes()
    const previous = (await inspectCogpack(bytes)).manifest
    const cogset: CogsetRow = {
      id: "c1",
      name: "Deep writer",
      members: [{ pluginId: "same", expectedVersion: "1.0.0" }],
      source: {
        kind: "cogpack",
        cogpackId: "deep-writer",
        version: "1.0.0",
        fingerprint: "f",
        installId: "i1",
      },
      createdAt: 1,
      updatedAt: 1,
    }
    const install = { id: "i1", cogsetId: "c1", manifest: previous } as CogpackInstallRow
    const plan = await planCogpackImport(
      bytes,
      planDeps({
        listPreviousInstalls: async () => [install],
        getCogset: async (id) => (id === "c1" ? cogset : undefined),
      })
    )
    expect(plan.update?.cogset.id).toBe("c1")
    expect(plan.update?.entries.length).toBeGreaterThan(0)
  })
})

/** What `getPlugin` reads back after the import's rescan. */
const tokenSchema = {
  configSchema: { type: "object", properties: { token: { type: "string", secret: true } } },
}
let rowsAfterImport: Record<string, PluginRow> = {}
beforeEach(() => {
  rowsAfterImport = {
    older: row("older", "2.0.0", {
      config: { mode: "slow" },
      manifest: { id: "older", ...tokenSchema } as PluginRow["manifest"],
    }),
  }
})

/** `cogset` is the one an update finds when it reads it again. */
function applyDeps(cogset?: CogsetRow) {
  const created: Array<{ name: string; members: CogsetMember[]; source: CogsetRow["source"] }> = []
  const updated: Array<{ id: string; patch: unknown }> = []
  const installs: CogpackInstallRow[] = []
  const deps: CogpackImportApplyDeps & {
    installEmbedded: jest.Mock
    rescan: jest.Mock
    applyConfig: jest.Mock
    getPlugin: jest.Mock
    trustSigner: jest.Mock
  } = {
    installEmbedded: jest.fn(async () => []),
    rescan: jest.fn(async () => undefined),
    getPlugin: jest.fn(async (id: string) => rowsAfterImport[id]),
    applyConfig: jest.fn(async () => undefined),
    getCogset: async () => cogset,
    transaction: (work) => work(),
    settleWriteThrough: async () => undefined,
    createCogset: async (draft) => {
      created.push(draft)
      return { id: "new-cogset", createdAt: 1, updatedAt: 1, ...draft }
    },
    updateCogset: async (id, patch) => {
      updated.push({ id, patch })
    },
    putInstall: async (installRow) => {
      installs.push(installRow)
    },
    trustSigner: jest.fn(async () => undefined),
    defaultGrant: (manifest) => ({
      pluginId: manifest.id,
      grantedPermissions: ["clipboard:read"],
      grantedPreopens: [],
    }),
    newInstallId: () => "install-1",
    now: () => 99,
    installPiPackage: jest.fn(async (request: PiMutationRequest) => ({
      ok: request.spec !== "fail",
      plan: { strategy: "pi-cli" as const, command: `pi install ${request.spec}` },
      output: "installed",
    })),
  }
  return { deps, created, updated, installs }
}

describe("applyCogpackImport", () => {
  it("installs what was chosen, writes secrets to the plugin, and creates the cogset", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    const progress: number[] = []
    const reviewStagedWasm = jest.fn(async () => null)
    installers.fresh.mockRejectedValueOnce(new Error("disk full"))
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(["older", "fresh", "wasm-git"]),
        secrets: { older: { token: "s3cret" }, fresh: { token: "" } },
        trustSigner: false,
        mode: "new",
        useNext: new Set(),
      },
      { deps: a.deps, onProgress: (p) => progress.push(p.done), reviewStagedWasm }
    )
    expect(progress).toEqual([0, 1, 2, 3])
    expect(installers.older).toHaveBeenCalledWith({
      viaCogpack: {
        cogpackId: "deep-writer",
        version: "2.0.0",
        fingerprint: plan.inspected.fingerprint,
      },
      reviewStagedWasm,
    })
    // A WASM member is installed with the grant the review showed.
    expect(installers.fresh.mock.calls[0][0].grantDecision).toEqual({
      pluginId: "fresh",
      grantedPermissions: ["clipboard:read"],
      grantedPreopens: [],
    })
    expect(result.installed).toEqual(["older", "wasm-git"])
    expect(result.failed).toEqual([{ pluginId: "fresh", message: "disk full" }])
    // A git member gets the reviewer, which runs against its staged package.
    expect(installers["wasm-git"].mock.calls[0][0].reviewStagedWasm).toBe(reviewStagedWasm)
    expect(installers.older.mock.calls[0][0].reviewStagedWasm).toBe(reviewStagedWasm)
    expect(a.deps.rescan).toHaveBeenCalledTimes(1)
    expect(a.deps.applyConfig).toHaveBeenCalledWith("older", { mode: "slow", token: "s3cret" })
    expect(a.deps.applyConfig).toHaveBeenCalledTimes(1)
    expect(result.missing).toEqual([
      { pluginId: "fresh", reason: "install-failed" },
      { pluginId: "shipped", reason: "builtin-missing" },
    ])
    expect(a.created[0]).toMatchObject({
      name: "Deep writer",
      description: "Long form",
      source: {
        kind: "cogpack",
        cogpackId: "deep-writer",
        version: "2.0.0",
        installId: "install-1",
      },
    })
    // The secret never lands in the cogset.
    expect(a.created[0].members.find((m) => m.pluginId === "older")).toEqual({
      pluginId: "older",
      expectedVersion: "2.0.0",
      config: { mode: "fast" },
    })
    expect(a.installs[0]).toMatchObject({
      id: "install-1",
      cogsetId: "new-cogset",
      trust: "unsigned",
      installedAt: 99,
    })
    expect(result.cogsetId).toBe("new-cogset")
  })

  it("never hands entered secrets to a version the import did not put in place", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    // The upgrade fails: the previous 1.0.0 is still installed, and it does
    // not keep `token` as a secret.
    installers.older.mockRejectedValueOnce(new Error("checksum mismatch"))
    rowsAfterImport.older = row("older", "1.0.0", { config: { mode: "slow" } })
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(["older"]),
        secrets: { older: { token: "s3cret" } },
        trustSigner: false,
        mode: "new",
        useNext: new Set(),
      },
      { deps: a.deps }
    )
    expect(a.deps.applyConfig).not.toHaveBeenCalled()
    expect(a.deps.getPlugin).not.toHaveBeenCalledWith("older")
    expect(result.unappliedSecrets).toEqual([
      { pluginId: "older", fields: ["token"], reason: "not-installed" },
    ])
    expect(JSON.stringify(a.created)).not.toContain("s3cret")
  })

  it("keeps a secret out of a kept version that would store it as plain config", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    rowsAfterImport.older = row("older", "1.0.0", { config: { mode: "slow" } })
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(),
        secrets: { older: { token: "s3cret" } },
        trustSigner: false,
        mode: "new",
        useNext: new Set(),
      },
      { deps: a.deps }
    )
    expect(a.deps.applyConfig).not.toHaveBeenCalled()
    expect(result.unappliedSecrets).toEqual([
      { pluginId: "older", fields: ["token"], reason: "not-secret" },
    ])
  })

  it("saves a secret to a kept version that declares it", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    rowsAfterImport.older = row("older", "1.0.0", {
      config: { mode: "slow" },
      manifest: { id: "older", ...tokenSchema } as PluginRow["manifest"],
    })
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(),
        secrets: { older: { token: "s3cret" } },
        trustSigner: false,
        mode: "new",
        useNext: new Set(),
      },
      { deps: a.deps }
    )
    expect(a.deps.applyConfig).toHaveBeenCalledWith("older", { mode: "slow", token: "s3cret" })
    expect(result.unappliedSecrets).toEqual([])
  })

  it("pins the kept version when the user keeps their own, and lists skipped members", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    const result = await applyCogpackImport(
      plan,
      { install: new Set(), secrets: {}, trustSigner: false, mode: "new", useNext: new Set() },
      { deps: a.deps }
    )
    expect(a.deps.rescan).not.toHaveBeenCalled()
    expect(a.created[0].members.find((m) => m.pluginId === "older")?.expectedVersion).toBe("1.0.0")
    expect(result.missing.map((m) => m.pluginId).sort()).toEqual(["fresh", "shipped", "wasm-git"])
  })

  it("refuses what the policy refuses, and an update with nothing to update", async () => {
    const refused = await planCogpackImport(
      await cogpackBytes(),
      planDeps({
        resolveTrust: async () => ({ trust: "unsigned", refusedBy: "signature-required" }),
      })
    )
    const choices = {
      install: new Set<string>(),
      secrets: {},
      trustSigner: false,
      mode: "new" as const,
      useNext: new Set<string>(),
    }
    await expect(
      applyCogpackImport(refused, choices, { deps: applyDeps().deps })
    ).rejects.toBeInstanceOf(CogpackRefusedError)
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    await expect(
      applyCogpackImport(plan, { ...choices, mode: "update" }, { deps: applyDeps().deps })
    ).rejects.toThrow("nothing to update")
  })

  it("updates the earlier cogset and trusts the signer when asked", async () => {
    const bytes = await cogpackBytes()
    const previous = (await inspectCogpack(bytes)).manifest
    const cogset: CogsetRow = {
      id: "c1",
      name: "Deep writer",
      members: [],
      source: { kind: "manual" },
      createdAt: 1,
      updatedAt: 1,
    }
    const plan = await planCogpackImport(
      bytes,
      planDeps({
        listPreviousInstalls: async () => [
          { id: "i1", cogsetId: "c1", manifest: previous } as CogpackInstallRow,
        ],
        getCogset: async () => cogset,
      })
    )
    plan.inspected.manifest.signature = {
      algorithm: "ed25519",
      publisher: "Ada",
      publicKey: "K",
      signature: "S",
    }
    const a = applyDeps(cogset)
    const result = await applyCogpackImport(
      plan,
      { install: new Set(), secrets: {}, trustSigner: true, mode: "update", useNext: new Set() },
      { deps: a.deps }
    )
    expect(result.cogsetId).toBe("c1")
    expect(a.updated[0]).toMatchObject({
      id: "c1",
      patch: { source: { kind: "cogpack", installId: "install-1" } },
    })
    expect(a.deps.trustSigner).toHaveBeenCalledWith(plan.inspected.manifest.signature)
    expect(a.installs[0]).toMatchObject({ signerPublicKey: "K", signerName: "Ada" })
  })
})

describe("updating a cogset the user changed (I03)", () => {
  const cogset = (members: CogsetMember[], extra: Partial<CogsetRow> = {}): CogsetRow => ({
    id: "c1",
    name: "Deep writer",
    members,
    source: { kind: "manual" },
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  })
  /** The cogpack's 1.0.0 of `older`, then the 2.0.0 the file carries. */
  async function updatePlan(current: CogsetRow) {
    const bytes = await cogpackBytes()
    const previous = structuredClone((await inspectCogpack(bytes)).manifest)
    const older = previous.members.find((item) => item.id === "older")!
    older.version = "1.0.0"
    return planCogpackImport(
      bytes,
      planDeps({
        listPreviousInstalls: async () => [
          { id: "i1", cogsetId: "c1", manifest: previous } as CogpackInstallRow,
        ],
        getCogset: async () => current,
      })
    )
  }
  const apply = async (current: CogsetRow, install: string[], useNext: string[] = []) => {
    const plan = await updatePlan(current)
    const a = applyDeps(current)
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(install),
        secrets: { older: { token: "s3cret" } },
        trustSigner: false,
        mode: "update",
        useNext: new Set(useNext),
      },
      { deps: a.deps }
    )
    const patch = a.updated[0].patch as Pick<CogsetRow, "members" | "lastApplied">
    return { a, result, patch, older: patch.members.find((m) => m.pluginId === "older") }
  }
  const edited = { pluginId: "older", expectedVersion: "1.0.0", config: { mode: "mine" } }

  it("never installs one version and pins another", async () => {
    const kept = await apply(cogset([edited]), [])
    expect(installers.older).not.toHaveBeenCalled()
    expect(kept.older).toEqual(edited)
    const installed = await apply(cogset([edited]), ["older"])
    expect(installers.older).toHaveBeenCalledTimes(1)
    expect(installed.older).toEqual({ ...edited, expectedVersion: "2.0.0" })
    const next = await apply(cogset([edited]), ["older"], ["older"])
    expect(next.older).toEqual({ ...edited, expectedVersion: "2.0.0", config: { mode: "fast" } })
  })

  it("does not install, list or configure a plugin the user removed", async () => {
    const { a, result, older } = await apply(cogset([]), ["older"])
    expect(installers.older).not.toHaveBeenCalled()
    expect(older).toBeUndefined()
    expect(result.missing.map((entry) => entry.pluginId)).not.toContain("older")
    expect(a.deps.applyConfig).not.toHaveBeenCalled()
    expect(result.unappliedSecrets).toEqual([
      { pluginId: "older", fields: ["token"], reason: "not-installed" },
    ])
  })

  it("marks the config it changed as not applied, so switching away keeps it (I02)", async () => {
    const lastApplied = { status: "applied" as const, at: 1, outcomes: [] }
    const running = cogset([edited, { pluginId: "mine", config: { a: 1 } }], { lastApplied })
    expect((await apply(running, ["older"], ["older"])).patch.lastApplied).toEqual({
      ...lastApplied,
      configNotApplied: ["older"],
    })
    // Nothing changed for the running plugins: they hold what the cogset asks for.
    expect((await apply(running, ["older"])).patch.lastApplied).toEqual(lastApplied)
    expect((await apply(cogset([edited]), [], ["older"])).patch).not.toHaveProperty("lastApplied")
  })
})

describe("recording an import (C03, C04, C05)", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  const upstream = { pluginId: "older", expectedVersion: "1.0.0", config: { mode: "fast" } }
  const choices = (install: string[] = ["older"]) => ({
    install: new Set(install),
    secrets: {},
    trustSigner: false,
    mode: "update" as const,
    useNext: new Set<string>(),
  })
  /** The import's own writes, against the database. */
  function dbDeps() {
    const a = applyDeps()
    return {
      ...a.deps,
      getCogset,
      transaction: cogsetTransaction,
      createCogset: (draft: Parameters<typeof createCogset>[0]) => createCogset(draft),
      updateCogset: (id: string, patch: Parameters<typeof updateCogset>[1]) =>
        updateCogset(id, patch),
      putInstall: putCogpackInstall,
    }
  }
  /** The cogset an earlier import made, and the plan that updates it to the file's version. */
  async function reviewed() {
    const bytes = await cogpackBytes()
    const previous = structuredClone((await inspectCogpack(bytes)).manifest)
    previous.members.find((item) => item.id === "older")!.version = "1.0.0"
    const cogset = await createCogset({
      name: "Deep writer",
      members: [upstream, { pluginId: "mine" }],
      source: { kind: "manual" },
    })
    await putCogpackInstall({
      id: "i1",
      cogpackId: "deep-writer",
      cogsetId: cogset.id,
      manifest: previous,
      installedAt: 1,
    } as CogpackInstallRow)
    const plan = await planCogpackImport(
      bytes,
      planDeps({
        listPreviousInstalls: () => getDb().cogpackInstalls.toArray(),
        getCogset,
      })
    )
    return { cogset, plan }
  }
  const older = async (id: string) =>
    (await getCogset(id))?.members.find((member) => member.pluginId === "older")
  const installIds = async () => (await getDb().cogpackInstalls.toArray()).map((row) => row.id)

  it("installs nothing when a plugin it updates changed since the review", async () => {
    const { cogset, plan } = await reviewed()
    const mine = { ...upstream, config: { mode: "new-local" } }
    await updateCogset(cogset.id, { members: [mine, { pluginId: "mine" }] })
    const error = await applyCogpackImport(plan, choices(), { deps: dbDeps() }).catch((e) => e)
    expect(error).toBeInstanceOf(CogpackImportConflictError)
    expect(error).toMatchObject({ reason: "changed", pluginIds: ["older"] })
    expect(installers.older).not.toHaveBeenCalled()
    expect(await older(cogset.id)).toEqual(mine)
    expect(await installIds()).toEqual(["i1"])
  })

  it("does not overwrite an edit made while it installs, and says what it installed", async () => {
    const { cogset, plan } = await reviewed()
    const mine = { ...upstream, config: { mode: "new-local" } }
    installers.older.mockImplementationOnce(async () => {
      await updateCogset(cogset.id, { members: [mine, { pluginId: "mine" }] })
    })
    const error = await applyCogpackImport(plan, choices(), { deps: dbDeps() }).catch((e) => e)
    expect(error).toBeInstanceOf(CogpackImportIncompleteError)
    expect(error.installed).toEqual(["older"])
    expect(error.cause).toMatchObject({ reason: "changed", pluginIds: ["older"] })
    expect(await older(cogset.id)).toEqual(mine)
    expect(await installIds()).toEqual(["i1"])
  })

  it("carries over what changed outside the cogpack", async () => {
    const { cogset, plan } = await reviewed()
    const lastApplied = { status: "applied" as const, at: 7, outcomes: [] }
    installers.older.mockImplementationOnce(async () => {
      await updateCogset(cogset.id, {
        name: "Renamed",
        members: [upstream, { pluginId: "mine", config: { a: 1 } }, { pluginId: "added" }],
        lastApplied,
      })
    })
    const result = await applyCogpackImport(plan, choices(), { deps: dbDeps() })
    const stored = (await getCogset(cogset.id))!
    expect(stored).toMatchObject({ name: "Renamed", source: { installId: result.installId } })
    expect(stored.lastApplied).toEqual(lastApplied)
    expect(stored.members).toEqual(
      expect.arrayContaining([
        { pluginId: "added" },
        { pluginId: "mine", config: { a: 1 } },
        { ...upstream, expectedVersion: "2.0.0" },
      ])
    )
    expect((await installIds()).sort()).toEqual(["i1", "install-1"])
  })

  it("never records an import for a cogset that was deleted", async () => {
    const before = await reviewed()
    await deleteCogset(before.cogset.id)
    await expect(
      applyCogpackImport(before.plan, choices(), { deps: dbDeps() })
    ).rejects.toMatchObject({ name: "CogpackImportConflictError", reason: "deleted" })
    expect(installers.older).not.toHaveBeenCalled()

    const during = await reviewed()
    installers.older.mockImplementationOnce(() => deleteCogset(during.cogset.id))
    await expect(
      applyCogpackImport(during.plan, choices(), { deps: dbDeps() })
    ).rejects.toMatchObject({ installed: ["older"], cause: { reason: "deleted" } })
    expect(await getDb().pluginCogsets.toArray()).toEqual([])
    expect(await installIds()).toEqual([])
  })

  it("keeps the cogset and its record together, and imports again without installing twice", async () => {
    const bytes = await cogpackBytes()
    const plan = await planCogpackImport(bytes, planDeps())
    const create = { ...choices(), mode: "new" as const }
    const error = await applyCogpackImport(plan, create, {
      deps: {
        ...dbDeps(),
        putInstall: async () => {
          throw new Error("quota")
        },
      },
    }).catch((e) => e)
    expect(error).toBeInstanceOf(CogpackImportIncompleteError)
    expect(error).toMatchObject({ message: "quota", installed: ["older"] })
    expect(await getDb().pluginCogsets.toArray()).toEqual([])

    // Planned again, the plugin is there at the cogpack's revision.
    const again = await planCogpackImport(
      bytes,
      planDeps({ listInstalled: async () => [row("same", "1.0.0"), row("older", "2.0.0")] })
    )
    expect(again.members.find((item) => item.member.id === "older")).toMatchObject({
      status: "same",
      installByDefault: false,
    })
    const result = await applyCogpackImport(
      again,
      { ...create, install: new Set() },
      { deps: dbDeps() }
    )
    expect(installers.older).not.toHaveBeenCalled()
    expect(await getCogset(result.cogsetId!)).toMatchObject({
      source: { installId: result.installId },
    })
    expect(await installIds()).toEqual([result.installId])
  })

  it("names what it installed when discovery fails afterwards", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const deps = dbDeps()
    deps.rescan.mockRejectedValueOnce(new Error("no discovery"))
    await expect(
      applyCogpackImport(plan, { ...choices(), mode: "new" }, { deps })
    ).rejects.toMatchObject({ message: "no discovery", installed: ["older"] })
    expect(await getDb().pluginCogsets.toArray()).toEqual([])
    expect(await installIds()).toEqual([])
  })

  it("saves secrets without it reading as an edit of the running cogset (C08)", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const deps = dbDeps()
    let own: boolean | undefined
    deps.applyConfig.mockImplementationOnce(async (id, config) => {
      own = isUnrecordedConfigWrite(id, config)
    })
    await applyCogpackImport(
      plan,
      { ...choices(), mode: "new", secrets: { older: { token: "s3cret" } } },
      { deps }
    )
    expect(own).toBe(true)
  })
})

describe("embedded members (P06)", () => {
  it("install as one batch, and leave discovery to it", async () => {
    const embedded = { pluginId: "fresh", pluginName: "Fresh", version: "1.0.0", files: new Map() }
    const base = planDeps()
    const plan = await planCogpackImport(await cogpackBytes(), {
      ...base,
      resolveMember: async (member, files) =>
        member.id === "fresh"
          ? { manifest: { id: "fresh" } as PluginManifest, install: embedded }
          : member.id === "same"
            ? {
                manifest: { id: "same" } as PluginManifest,
                install: { ...embedded, pluginId: "same" },
              }
            : base.resolveMember(member, files),
      listInstalled: async () => [],
    })
    const choices = {
      secrets: {},
      trustSigner: false,
      mode: "new" as const,
      useNext: new Set<string>(),
    }
    const run = async (install: string[]) => {
      const a = applyDeps()
      a.deps.installEmbedded.mockImplementation(async (plugins, _via, onSettled) => {
        onSettled("fresh")
        // `same` never got as far as writing its files.
        return plugins.map(({ pluginId }: { pluginId: string }) =>
          pluginId === "same"
            ? { pluginId, error: new Error("in use") }
            : { pluginId, warnings: [] }
        )
      })
      const progress: number[] = []
      const result = await applyCogpackImport(
        plan,
        { ...choices, install: new Set(install) },
        { deps: a.deps, onProgress: (p) => progress.push(p.done) }
      )
      return { a, result, progress }
    }
    const alone = await run(["fresh", "same"])
    expect(alone.a.deps.installEmbedded).toHaveBeenCalledTimes(1)
    expect(alone.a.deps.installEmbedded).toHaveBeenCalledWith(
      [embedded, { ...embedded, pluginId: "same" }],
      { cogpackId: "deep-writer", version: "2.0.0", fingerprint: plan.inspected.fingerprint },
      expect.any(Function),
      undefined
    )
    expect(alone.result.installed).toEqual(["fresh"])
    expect(alone.result.failed).toEqual([{ pluginId: "same", message: "in use" }])
    expect(alone.a.deps.rescan).not.toHaveBeenCalled()

    const mixed = await run(["fresh", "same", "older"])
    expect(mixed.result.installed).toEqual(["fresh", "older"])
    expect(mixed.progress).toEqual([0, 1, 3])
    expect(mixed.a.deps.rescan).toHaveBeenCalledTimes(1)
  })
})

describe("cancelling an import (ADR-0258)", () => {
  const choices = {
    install: new Set(["older", "fresh", "wasm-git"]),
    secrets: { older: { token: "s3cret" }, fresh: { token: "t" } },
    trustSigner: true,
    mode: "new" as const,
    useNext: new Set<string>(),
  }

  it("records nothing when nothing was installed", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    await expect(
      applyCogpackImport(plan, choices, { deps: a.deps, signal: AbortSignal.abort() })
    ).rejects.toBeInstanceOf(PluginInstallCancelledError)
    expect(installers.older).not.toHaveBeenCalled()
    expect(a.deps.rescan).not.toHaveBeenCalled()
    expect(a.deps.applyConfig).not.toHaveBeenCalled()
    expect(a.deps.trustSigner).not.toHaveBeenCalled()
    expect([a.created, a.updated, a.installs]).toEqual([[], [], []])
  })

  it("writes nothing when it was cancelled before it began, without installs too (C06)", async () => {
    const cogset: CogsetRow = {
      id: "c1",
      name: "Deep writer",
      members: [],
      source: { kind: "manual" },
      createdAt: 1,
      updatedAt: 1,
    }
    const bytes = await cogpackBytes()
    const { manifest } = await inspectCogpack(bytes)
    const plan = await planCogpackImport(
      bytes,
      planDeps({
        listPreviousInstalls: async () => [
          { id: "i1", cogsetId: "c1", manifest } as CogpackInstallRow,
        ],
        getCogset: async () => cogset,
      })
    )
    for (const mode of ["new", "update"] as const) {
      const a = applyDeps(cogset)
      await expect(
        applyCogpackImport(
          plan,
          { ...choices, install: new Set(), mode },
          { deps: a.deps, signal: AbortSignal.abort() }
        )
      ).rejects.toBeInstanceOf(PluginInstallCancelledError)
      expect(a.deps.applyConfig).not.toHaveBeenCalled()
      expect(a.deps.trustSigner).not.toHaveBeenCalled()
      expect([a.created, a.updated, a.installs]).toEqual([[], [], []])
    }
  })

  it("writes nothing when every install failed before the cancel (C06)", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    const controller = new AbortController()
    installers.older.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error("disk full")
    })
    await expect(
      applyCogpackImport(
        plan,
        { ...choices, install: new Set(["older"]) },
        { deps: a.deps, signal: controller.signal }
      )
    ).rejects.toBeInstanceOf(PluginInstallCancelledError)
    expect([a.created, a.installs]).toEqual([[], []])
  })

  it("keeps and records what was installed, and lists the rest as cancelled", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    const controller = new AbortController()
    rowsAfterImport.fresh = row("fresh", "1.0.0", {
      manifest: { id: "fresh", ...tokenSchema } as PluginRow["manifest"],
    })
    installers.fresh.mockImplementationOnce(async ({ signal }) => {
      expect(signal).toBe(controller.signal)
      controller.abort()
    })
    const result = await applyCogpackImport(plan, choices, {
      deps: a.deps,
      signal: controller.signal,
    })
    expect(result).toMatchObject({ cancelled: true, installed: ["fresh"], failed: [] })
    expect(result.missing).toEqual([
      { pluginId: "older", reason: "cancelled" },
      { pluginId: "shipped", reason: "builtin-missing" },
      { pluginId: "wasm-git", reason: "cancelled" },
    ])
    expect(installers.older).not.toHaveBeenCalled()
    // The installed one works as after any import; the one that kept its
    // earlier version gets no secret meant for the version it did not get.
    expect(a.deps.applyConfig.mock.calls.map(([id]) => id)).toEqual(["fresh"])
    expect(result.unappliedSecrets).toEqual([
      { pluginId: "older", fields: ["token"], reason: "not-installed" },
    ])
    expect(a.installs[0]).toMatchObject({ cogsetId: "new-cogset", missing: result.missing })
    expect(a.deps.trustSigner).not.toHaveBeenCalled()
  })

  it("is not cancelled by a cancel that came after the last install", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    const controller = new AbortController()
    installers.older.mockImplementationOnce(async () => controller.abort())
    const result = await applyCogpackImport(
      plan,
      { ...choices, install: new Set(["older"]), secrets: {} },
      { deps: a.deps, signal: controller.signal }
    )
    expect(result.cancelled).toBeUndefined()
    expect(result.cogsetId).toBe("new-cogset")
  })

  it("tells a cancelled member from a failed one in either kind of install", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), planDeps())
    const a = applyDeps()
    installers.older.mockResolvedValueOnce(undefined)
    installers.fresh.mockRejectedValueOnce(new PluginInstallCancelledError())
    const result = await applyCogpackImport(plan, choices, { deps: a.deps })
    expect(result.failed).toEqual([])
    expect(result.missing).toContainEqual({ pluginId: "fresh", reason: "cancelled" })
  })

  it("starts no agent package after the cancel", async () => {
    const plan = await planCogpackImport(await cogpackBytes(AGENT_PACKAGES), planDeps(), {
      workspaceRoot: "/proj",
    })
    const a = applyDeps()
    const controller = new AbortController()
    installers.older.mockImplementationOnce(async () => controller.abort())
    const result = await applyCogpackImport(
      plan,
      {
        ...choices,
        install: new Set(["older"]),
        secrets: {},
        installAgentPackages: new Set(["pi|user|npm:@aliou/pi-guardrails"]),
      },
      { deps: a.deps, signal: controller.signal }
    )
    expect(a.deps.installPiPackage).not.toHaveBeenCalled()
    expect(result.cancelled).toBe(true)
    expect(result.agentPackages).toContainEqual({
      key: "pi|user|npm:@aliou/pi-guardrails",
      outcome: "skipped",
    })
  })
})

describe("cogpack agent packages", () => {
  it("plans Pi packages as install steps and other hosts as manual commands", async () => {
    const loadPi = jest.fn(async () => piSnapshot())
    const plan = await planCogpackImport(await cogpackBytes(AGENT_PACKAGES), planDeps({ loadPi }), {
      workspaceRoot: "  ",
    })
    expect(loadPi).toHaveBeenCalledWith(null)
    expect(plan.piContext).toEqual({ cwd: null, cli: { available: true, version: "0.84.1" } })
    const byName = plan.agentPackages.map((item) => [
      item.entry.host,
      item.entry.scope,
      item.action,
    ])
    expect(byName).toEqual([
      ["pi", "project", "needs-workspace"],
      ["pi", "user", "install"],
      ["pi", "user", "installed"],
      ["claude-code", "user", "manual"],
      ["cursor", "user", "manual"],
    ])
    const guardrails = plan.agentPackages[1]
    expect(guardrails).toMatchObject({
      command: `pi install ${PI_GUARDRAILS}`,
      degraded: false,
      installByDefault: true,
      key: "pi|user|npm:@aliou/pi-guardrails",
    })
    expect(plan.agentPackages[3].command).toBe(
      "claude plugin marketplace add acme/plugins && claude plugin install review@acme -s user"
    )
    // Cursor has no CLI: the user installs it in the app.
    expect(plan.agentPackages[4].command).toBeNull()
  })

  it("installs project Pi packages into the open workspace, degraded without Pi's CLI", async () => {
    const plan = await planCogpackImport(
      await cogpackBytes(AGENT_PACKAGES),
      planDeps({ loadPi: async () => piSnapshot({ cli: { available: false } }) }),
      { workspaceRoot: "/proj" }
    )
    const project = plan.agentPackages.find((item) => item.entry.scope === "project")!
    expect(project).toMatchObject({ action: "install", command: null, degraded: true })
    expect(plan.piContext).toEqual({ cwd: "/proj", cli: { available: false } })
  })

  it("turns Pi packages into manual steps when Pi cannot be read", async () => {
    const plan = await planCogpackImport(
      await cogpackBytes(AGENT_PACKAGES.slice(0, 1)),
      planDeps({
        loadPi: async () => {
          throw new Error("not on desktop")
        },
      })
    )
    expect(plan.piContext).toBeNull()
    expect(plan.agentPackages[0]).toMatchObject({
      action: "manual",
      command: `pi install ${PI_GUARDRAILS}`,
      installByDefault: false,
    })
  })

  it("never reads Pi for a cogpack without Pi packages", async () => {
    const loadPi = jest.fn(async () => piSnapshot())
    const plan = await planCogpackImport(await cogpackBytes(), planDeps({ loadPi }))
    expect(loadPi).not.toHaveBeenCalled()
    expect(plan.agentPackages).toEqual([])
    expect(plan.piContext).toBeNull()
  })

  it("installs only the selected Pi packages and reports every outcome", async () => {
    const plan = await planCogpackImport(await cogpackBytes(AGENT_PACKAGES), planDeps(), {
      workspaceRoot: "/proj",
    })
    const a = applyDeps()
    const progress: Array<{ done: number; total: number; agentPackage?: string }> = []
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(),
        secrets: {},
        trustSigner: false,
        mode: "new",
        useNext: new Set(),
        installAgentPackages: new Set(["pi|user|npm:@aliou/pi-guardrails"]),
      },
      { deps: a.deps, onProgress: (p) => progress.push(p) }
    )
    expect(a.deps.installPiPackage).toHaveBeenCalledTimes(1)
    expect(a.deps.installPiPackage).toHaveBeenCalledWith(
      { kind: "install", spec: PI_GUARDRAILS, scope: "user" },
      { cwd: "/proj", cli: { available: true, version: "0.84.1" } }
    )
    expect(progress.at(-1)).toEqual({
      done: 1,
      total: 1,
      agentPackage: "pi|user|npm:@aliou/pi-guardrails",
    })
    expect(result.agentPackages).toEqual([
      { key: "pi|project|npm:pi-memory", outcome: "skipped" },
      { key: "pi|user|npm:@aliou/pi-guardrails", outcome: "installed", output: "installed" },
      { key: "pi|user|npm:pi-memory", outcome: "already-installed" },
      { key: "claude-code|user|marketplace:review@acme", outcome: "manual" },
      { key: "cursor|user|marketplace:style@cursor", outcome: "manual" },
    ])
    // The manifest kept for update diffs carries the agent packages.
    expect(a.installs[0].manifest.agentPackages).toHaveLength(5)
  })

  it("reports a failed Pi install without failing the import", async () => {
    const plan = await planCogpackImport(await cogpackBytes(AGENT_PACKAGES.slice(0, 1)), planDeps())
    const a = applyDeps()
    a.deps.installPiPackage = jest.fn(async () => ({
      ok: false,
      plan: { strategy: "pi-cli" as const, command: "pi install x" },
      error: "`pi install x` exited 1.",
    }))
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(),
        secrets: {},
        trustSigner: false,
        mode: "new",
        useNext: new Set(),
        installAgentPackages: new Set([plan.agentPackages[0].key]),
      },
      { deps: a.deps }
    )
    expect(result.agentPackages).toEqual([
      {
        key: plan.agentPackages[0].key,
        outcome: "failed",
        message: "`pi install x` exited 1.",
      },
    ])
    expect(result.cogsetId).toBe("new-cogset")
  })

  it("installs no agent package when the choice is omitted", async () => {
    const plan = await planCogpackImport(await cogpackBytes(AGENT_PACKAGES.slice(0, 1)), planDeps())
    const a = applyDeps()
    const result = await applyCogpackImport(
      plan,
      { install: new Set(), secrets: {}, trustSigner: false, mode: "new", useNext: new Set() },
      { deps: a.deps }
    )
    expect(a.deps.installPiPackage).not.toHaveBeenCalled()
    expect(result.agentPackages).toEqual([{ key: plan.agentPackages[0].key, outcome: "skipped" }])
  })
})

describe("agent-only cogpacks", () => {
  async function agentOnlyBytes() {
    return (
      await exportCogpack({
        id: "deep-writer",
        version: "3.0.0",
        name: "Deep writer agents",
        minHostVersion: "0.1.0",
        members: [],
        embedded: new Map(),
        agentPackages: AGENT_PACKAGES.slice(0, 2),
      })
    ).bytes
  }

  it("plans no activation and no cogset update", async () => {
    const getState = jest.fn(async () => ({ id: "host" as const, alwaysOn: [], updatedAt: 1 }))
    const listPreviousInstalls = jest.fn(async () => [
      { id: "i1", cogsetId: "c1", manifest: {} } as CogpackInstallRow,
    ])
    const plan = await planCogpackImport(
      await agentOnlyBytes(),
      planDeps({ getState, listPreviousInstalls })
    )
    expect(plan.members).toEqual([])
    // Activating an empty cogset would turn every installed plugin off; there is none to activate.
    expect(plan.activation).toBeUndefined()
    expect(plan.update).toBeUndefined()
    expect(getState).not.toHaveBeenCalled()
    expect(listPreviousInstalls).not.toHaveBeenCalled()
    expect(plan.agentPackages.map((item) => item.action)).toEqual(["install", "installed"])
  })

  it("records the import without creating a cogset", async () => {
    const plan = await planCogpackImport(await agentOnlyBytes(), planDeps())
    const a = applyDeps()
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(),
        secrets: {},
        trustSigner: false,
        mode: "new",
        useNext: new Set(),
        installAgentPackages: new Set([plan.agentPackages[0].key]),
      },
      { deps: a.deps }
    )
    expect(result.cogsetId).toBeNull()
    expect(a.created).toEqual([])
    expect(a.updated).toEqual([])
    expect(a.deps.rescan).not.toHaveBeenCalled()
    expect(a.installs).toHaveLength(1)
    expect(a.installs[0]).not.toHaveProperty("cogsetId")
    expect(a.installs[0].manifest.members).toEqual([])
    expect(result.agentPackages.map((entry) => entry.outcome)).toEqual([
      "installed",
      "already-installed",
    ])
  })

  it("skips an earlier agent-only import when looking for the cogset to update", async () => {
    const bytes = await cogpackBytes()
    const previous = (await inspectCogpack(bytes)).manifest
    const cogset: CogsetRow = {
      id: "c1",
      name: "Deep writer",
      members: [{ pluginId: "same", expectedVersion: "1.0.0" }],
      source: {
        kind: "cogpack",
        cogpackId: "deep-writer",
        version: "1.0.0",
        fingerprint: "f",
        installId: "i1",
      },
      createdAt: 1,
      updatedAt: 1,
    }
    const getCogset = jest.fn(async (id: string) => (id === "c1" ? cogset : undefined))
    const plan = await planCogpackImport(
      bytes,
      planDeps({
        listPreviousInstalls: async () => [
          { id: "i2", manifest: previous } as CogpackInstallRow,
          { id: "i1", cogsetId: "c1", manifest: previous } as CogpackInstallRow,
        ],
        getCogset,
      })
    )
    expect(getCogset).toHaveBeenCalledTimes(1)
    expect(plan.update?.install.id).toBe("i1")
  })
})

describe("a member installed at its pinned version from elsewhere", () => {
  // `older` is installed at the cogpack's 2.0.0, from a local folder.
  const localCopy = (overrides: Partial<CogpackImportPlanDeps> = {}) =>
    planDeps({
      listInstalled: async () => [row("same", "1.0.0"), row("older", "2.0.0")],
      installedRevision: async (member, installed) => ({
        row: installed,
        record: {
          pluginId: installed.id,
          version: installed.version,
          origin:
            member.id === "older" ? { kind: "local", via: "directory" } : (member.source as never),
          recordedAt: 1,
        },
      }),
      ...overrides,
    })

  it("is not called installed: the review shows the difference and offers the pinned revision", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), localCopy())
    const older = plan.members.find((m) => m.member.id === "older")!
    expect(older).toMatchObject({
      status: "different-source",
      installedVersion: "2.0.0",
      revisionDifference: "source",
      installedOrigin: { kind: "local", via: "directory" },
      // The pinned version is already there, so replacing it is not pre-selected.
      installByDefault: false,
      permissions: ["network:fetch"],
      conflicts: [{ severity: "medium", message: "command:clash" }],
    })
    expect(older.install).toBe(installers.older)
    expect(plan.members.find((m) => m.member.id === "same")?.status).toBe("same")
  })

  it("names another commit of the same repository", async () => {
    const plan = await planCogpackImport(
      await cogpackBytes(),
      localCopy({
        installedRevision: async (member, installed) => ({
          row: installed,
          record: {
            pluginId: installed.id,
            version: installed.version,
            origin:
              member.source.kind === "github"
                ? { ...member.source, commit: "f".repeat(40) }
                : (member.source as never),
            recordedAt: 1,
          },
        }),
      })
    )
    expect(plan.members.find((m) => m.member.id === "older")).toMatchObject({
      status: "different-source",
      revisionDifference: "commit",
      installedOrigin: { kind: "github", commit: "f".repeat(40) },
    })
  })

  it("compares an embedded member's files", async () => {
    const installed = (files: Map<string, string>) =>
      planDeps({
        listInstalled: async () => [row("fresh", "1.0.0")],
        installedRevision: async (_member, plugin) => ({ row: plugin, record: undefined, files }),
      })
    const bytes = await cogpackBytes()
    const pinned = (await inspectCogpack(bytes)).manifest.members.find((m) => m.id === "fresh")!
    const digest = (pinned.source as { files: Array<{ sha256: string }> }).files[0].sha256
    const same = await planCogpackImport(bytes, installed(new Map([["plugin.json", digest]])))
    expect(same.members.find((m) => m.member.id === "fresh")?.status).toBe("same")
    const edited = await planCogpackImport(
      bytes,
      installed(new Map([["plugin.json", "0".repeat(64)]]))
    )
    expect(edited.members.find((m) => m.member.id === "fresh")).toMatchObject({
      status: "different-source",
      revisionDifference: "content",
    })
  })

  it("calls it installed on a client that mirrors a host, which cannot compare it", async () => {
    const plan = await planCogpackImport(
      await cogpackBytes(),
      localCopy({ installedRevision: async () => null })
    )
    expect(plan.members.find((m) => m.member.id === "older")).toMatchObject({
      status: "same",
      installByDefault: false,
    })
    expect(plan.members.find((m) => m.member.id === "older")?.revisionDifference).toBeUndefined()
  })

  it("keeps the installed copy and writes its secrets unless the user picks the pinned one", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), localCopy())
    const a = applyDeps()
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(),
        secrets: { older: { token: "s3cret" } },
        trustSigner: false,
        mode: "new",
        useNext: new Set(),
      },
      { deps: a.deps }
    )
    expect(installers.older).not.toHaveBeenCalled()
    expect(a.deps.applyConfig).toHaveBeenCalledWith("older", { mode: "slow", token: "s3cret" })
    expect(result.missing.map((m) => m.pluginId)).not.toContain("older")
    expect(a.created[0].members.find((m) => m.pluginId === "older")?.expectedVersion).toBe("2.0.0")
  })

  it("installs the pinned revision over it when chosen", async () => {
    const plan = await planCogpackImport(await cogpackBytes(), localCopy())
    const a = applyDeps()
    const result = await applyCogpackImport(
      plan,
      {
        install: new Set(["older"]),
        secrets: {},
        trustSigner: false,
        mode: "new",
        useNext: new Set(),
      },
      { deps: a.deps }
    )
    expect(installers.older).toHaveBeenCalledTimes(1)
    expect(result.installed).toEqual(["older"])
  })
})

describe("members that depend on each other (I04)", () => {
  // `app` needs `lib` ^2; the cogpack carries `lib` 1.0.0.
  async function pack() {
    return (
      await exportCogpack({
        id: "pair",
        version: "1.0.0",
        name: "Pair",
        minHostVersion: "0.1.0",
        members: [
          {
            id: "app",
            name: "App",
            version: "1.0.0",
            optional: false,
            source: { kind: "builtin" },
          },
          {
            id: "lib",
            name: "Lib",
            version: "1.0.0",
            optional: false,
            source: { kind: "builtin" },
          },
        ],
        embedded: new Map(),
      })
    ).bytes
  }
  const deps = (installedLib?: PluginRow) =>
    planDeps({
      resolveMember: async (member) => ({
        manifest: {
          id: member.id,
          ...(member.id === "app" ? { dependencies: { lib: "^2.0.0" } } : {}),
        } as unknown as PluginManifest,
        install: jest.fn(async () => undefined),
      }),
      listInstalled: async () => (installedLib ? [installedLib] : []),
    })

  it("reports the member the cogpack installs at a version that does not satisfy another", async () => {
    const plan = await planCogpackImport(await pack(), deps())
    expect(plan.missingDependencies).toEqual([
      { pluginId: "app", dependencyId: "lib", constraint: "^2.0.0", pinnedVersion: "1.0.0" },
    ])
  })

  it("hands the review what it needs to recompute for the user's choices", async () => {
    const plan = await planCogpackImport(
      await pack(),
      deps(row("lib", "2.1.0", { manifest: { id: "lib", dependencies: { core: "^1.0.0" } } }))
    )
    expect(plan.installedPlugins).toEqual({
      lib: { version: "2.1.0", dependencies: { core: "^1.0.0" } },
    })
  })
})

describe("previewing members (P02)", () => {
  it("previews a few members at once and keeps the cogpack's order", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `m${i}`)
    const bytes = (
      await exportCogpack({
        id: "many",
        version: "1.0.0",
        name: "Many",
        minHostVersion: "0.1.0",
        members: ids.map((id) => ({
          id,
          name: id,
          version: "1.0.0",
          optional: false,
          source: { kind: "builtin" as const },
        })),
        embedded: new Map(),
      })
    ).bytes
    let inFlight = 0
    let peak = 0
    const plan = await planCogpackImport(
      bytes,
      planDeps({
        listInstalled: async () => [],
        resolveMember: async (member) => {
          inFlight += 1
          peak = Math.max(peak, inFlight)
          // Later members answer first, so order cannot come from completion.
          await new Promise((resolve) => setTimeout(resolve, 20 - Number(member.id.slice(1))))
          inFlight -= 1
          return {
            manifest: { id: member.id } as PluginManifest,
            install: jest.fn(async () => undefined),
          }
        },
      })
    )
    expect(peak).toBe(4)
    expect(plan.members.map((m) => m.member.id)).toEqual(ids)
    expect(plan.members.every((m) => m.status === "new" && m.installByDefault)).toBe(true)
  })
})
