const notifyPluginConfigChanged = jest.fn(async (_id: string, _config: unknown) => undefined)
const storeSetPluginConfig = jest.fn()
const storePlugins: Record<string, { manifest: unknown; config?: Record<string, unknown> }> = {}
let mirrored = false
function setTauri(value: boolean) {
  ;(globalThis as { __configScopesTauri?: boolean }).__configScopesTauri = value
}
const projectState = {
  activeProjectId: null as string | null,
  projects: [] as Array<{ id: string; pluginCogsetId?: string }>,
}

jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ notifyPluginConfigChanged }),
}))
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    getState: () => ({ plugins: storePlugins, setPluginConfig: storeSetPluginConfig }),
  },
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: { getState: () => projectState },
}))
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mirrored,
}))
// Read through globalThis: modules imported by the DB fixture call isTauri
// while this file's own bindings are still uninitialized.
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: () => (globalThis as { __configScopesTauri?: boolean }).__configScopesTauri === true,
  isCliHost: () => false,
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "acct" }))

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createCogset, getCogset, updateCogsetState } from "@/lib/db/plugin-cogsets"
import { getPlugin, upsertPlugin } from "@/lib/db/plugins"
import { getDb } from "@/lib/db/schema"
import {
  __resetPluginConfigReferencesForTesting,
  __setPluginConfigReferenceBackendsForTesting,
  describeConfigValue,
  resolvePluginRuntimeConfig,
  type PluginConfigEnvReader,
  type PluginConfigSecretBackend,
} from "@/lib/plugin/core/config-references"
import { isPluginSettingsError } from "@/lib/plugin/core/plugin-settings-error"
import {
  __resetPluginUserOverridesForTesting,
  getCachedPluginUserOverrides,
} from "@/lib/plugin/core/plugin-user-overrides"

import {
  approvePluginConfigEnvReference,
  getPluginConfigScopes,
  isBoundWorkspaceScope,
  resetPluginConfigField,
  savePluginConfig,
} from "./config-scopes"

const manifest = {
  id: "p",
  name: "P",
  version: "1.0.0",
  configSchema: {
    type: "object",
    properties: {
      apiKey: { type: "string", secret: true },
      endpoint: { type: "string", default: "https://default" },
      region: { type: "string", enum: ["us", "eu"] },
      model: { type: "string" },
      proxy: { type: "string", default: "$ENV:HTTPS_PROXY" },
    },
  },
}

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(async () => {
  setTauri(false)
  await dbFixture.dispose()
})

let keychain: Map<string, string>
let environment: Record<string, string>
let envSupported: boolean
/** A secret value the keychain refuses to store. */
let refuseSecret: string | null

beforeEach(async () => {
  await dbFixture.restore()
  jest.clearAllMocks()
  mirrored = false
  setTauri(true)
  envSupported = true
  refuseSecret = null
  projectState.activeProjectId = null
  projectState.projects = []
  for (const id of Object.keys(storePlugins)) delete storePlugins[id]
  __resetPluginConfigReferencesForTesting()
  __resetPluginUserOverridesForTesting()
  keychain = new Map()
  environment = { API_HOST: "h.example", OTHER: "o.example" }
  const secrets: PluginConfigSecretBackend = {
    read: async (ref) => keychain.get(`${ref.pluginId}/${ref.field}`) ?? null,
    write: async (ref, value) => {
      if (value === refuseSecret) throw new Error("locked")
      keychain.set(`${ref.pluginId}/${ref.field}`, value)
    },
    remove: async (ref) => void keychain.delete(`${ref.pluginId}/${ref.field}`),
  }
  const env: PluginConfigEnvReader = {
    supported: () => envSupported,
    read: async (names) =>
      Object.fromEntries(names.map((name) => [name, environment[name] ?? null])),
  }
  __setPluginConfigReferenceBackendsForTesting({ secrets, env })
})

async function install(config: Record<string, unknown> = {}) {
  await upsertPlugin({
    id: "p",
    name: "P",
    version: "1.0.0",
    type: "frontend",
    source: "local",
    path: "/plugins/p",
    manifest: manifest as never,
    enabled: true,
    config,
  })
}

async function bindWorkspace(
  members: Array<{ pluginId: string; config?: Record<string, unknown> }>
) {
  const cogset = await createCogset({ name: "Work", members, source: { kind: "manual" } })
  projectState.activeProjectId = "proj"
  projectState.projects = [{ id: "proj", pluginCogsetId: cogset.id }]
  return cogset
}

async function settingsError(work: Promise<unknown>): Promise<string | undefined> {
  const error = await work.then(
    () => undefined,
    (caught: unknown) => caught
  )
  return isPluginSettingsError(error) ? error.code : `not a settings error: ${String(error)}`
}

describe("getPluginConfigScopes", () => {
  it("refuses an unknown plugin", async () => {
    expect(await settingsError(getPluginConfigScopes("missing"))).toBe("not-installed")
  })

  it("reports the global config and no workspace when none is active", async () => {
    await install({ model: "m" })
    const scopes = await getPluginConfigScopes("p")
    expect(scopes).toEqual({
      global: { config: { model: "m" }, editable: true },
      workspace: null,
      secretFields: ["apiKey"],
      secretStorage: "keychain",
      environmentReferences: true,
    })
  })

  it("moves a plaintext secret into the keychain on first read", async () => {
    await install({ apiKey: "sk-old" })
    const scopes = await getPluginConfigScopes("p")
    expect(scopes.global.config).toEqual({ apiKey: "$KEYCHAIN" })
    expect((await getPlugin("p"))?.config).toEqual({ apiKey: "$KEYCHAIN" })
    expect(keychain.get("p/apiKey")).toBe("sk-old")
  })

  it("keeps secrets in the config off the desktop", async () => {
    setTauri(false)
    await install({ apiKey: "sk" })
    const scopes = await getPluginConfigScopes("p")
    expect(scopes.secretStorage).toBe("config")
    expect(scopes.global.config).toEqual({ apiKey: "sk" })
  })

  it("reports an active workspace without a cogset as unbound", async () => {
    await install()
    projectState.activeProjectId = "proj"
    projectState.projects = [{ id: "proj" }]
    expect((await getPluginConfigScopes("p")).workspace).toEqual({
      projectId: "proj",
      unbound: true,
    })
    // A binding to a cogset that no longer exists reads the same.
    projectState.projects = [{ id: "proj", pluginCogsetId: "gone" }]
    expect((await getPluginConfigScopes("p")).workspace).toEqual({
      projectId: "proj",
      unbound: true,
    })
  })

  it("reports the bound cogset's member config, applied state and write-through", async () => {
    await install({ model: "global", apiKey: "$KEYCHAIN" })
    const cogset = await bindWorkspace([{ pluginId: "p", config: { model: "work" } }])
    let scopes = await getPluginConfigScopes("p")
    expect(scopes.workspace).toEqual({
      projectId: "proj",
      cogsetId: cogset.id,
      cogsetName: "Work",
      config: { model: "work" },
      inherited: false,
      member: true,
      applied: false,
      editable: true,
    })
    expect(scopes.global.writesThroughTo).toBeUndefined()

    await updateCogsetState({ appliedCogsetId: cogset.id })
    mirrored = true
    scopes = await getPluginConfigScopes("p")
    expect(scopes.global.writesThroughTo).toBe(cogset.id)
    expect(scopes.workspace).toMatchObject({ applied: true, editable: false })
  })

  it("shows the inherited global config for a member without its own, and flags non-members", async () => {
    await install({ model: "global", apiKey: "$KEYCHAIN" })
    await bindWorkspace([{ pluginId: "p" }])
    const scopes = await getPluginConfigScopes("p")
    expect(scopes.workspace).toMatchObject({
      config: { model: "global" },
      inherited: true,
      member: true,
    })
    expect(isBoundWorkspaceScope(scopes.workspace)).toBe(true)

    await bindWorkspace([{ pluginId: "other" }])
    expect((await getPluginConfigScopes("p")).workspace).toMatchObject({ member: false })
    expect(isBoundWorkspaceScope(null)).toBe(false)
  })
})

describe("savePluginConfig (global)", () => {
  it("saves the config with the secret in the keychain and notifies the plugin", async () => {
    await install()
    const scopes = await savePluginConfig("p", "global", { apiKey: "sk-new", model: "m" })
    expect(scopes.global.config).toEqual({ apiKey: "$KEYCHAIN", model: "m" })
    expect((await getPlugin("p"))?.config).toEqual({ apiKey: "$KEYCHAIN", model: "m" })
    expect(keychain.get("p/apiKey")).toBe("sk-new")
    expect(notifyPluginConfigChanged).toHaveBeenCalledWith("p", {
      apiKey: "$KEYCHAIN",
      model: "m",
    })
  })

  it("refuses a config that fails the schema and saves nothing", async () => {
    await install({ model: "m" })
    const error = await savePluginConfig("p", "global", { region: "mars" }).catch((e) => e)
    expect(isPluginSettingsError(error, "invalid-config")).toBe(true)
    expect(error.details.fields).toEqual(["region"])
    expect((await getPlugin("p"))?.config).toEqual({ model: "m" })
  })

  it("approves a reference the person typed and resolves it for the plugin", async () => {
    await install()
    await savePluginConfig("p", "global", { endpoint: "$ENV:API_HOST" })
    expect(getCachedPluginUserOverrides("p").envReferences).toEqual([
      { path: ["endpoint"], name: "API_HOST" },
    ])
    const saved = (await getPlugin("p"))?.config
    expect(saved).toEqual({ endpoint: "$ENV:API_HOST" })
    expect(resolvePluginRuntimeConfig("p", manifest, saved)).toEqual({ endpoint: "h.example" })
    expect(describeConfigValue("$ENV:API_HOST", { pluginId: "p", path: "endpoint" })).toEqual({
      kind: "env",
      envName: "API_HOST",
      resolved: true,
    })
  })

  it("does not approve a reference that was already saved, nor the manifest's own default", async () => {
    await install({ endpoint: "$ENV:API_HOST" })
    await savePluginConfig("p", "global", {
      endpoint: "$ENV:API_HOST",
      proxy: "$ENV:HTTPS_PROXY",
      model: "m",
    })
    expect(getCachedPluginUserOverrides("p").envReferences).toBeUndefined()
    const saved = (await getPlugin("p"))?.config
    expect(resolvePluginRuntimeConfig("p", manifest, saved)).toMatchObject({
      endpoint: "$ENV:API_HOST",
      proxy: "$ENV:HTTPS_PROXY",
    })
  })

  it("records no approval where references cannot resolve", async () => {
    envSupported = false
    await install()
    await savePluginConfig("p", "global", { endpoint: "$ENV:API_HOST" })
    expect(getCachedPluginUserOverrides("p").envReferences).toBeUndefined()
  })

  it("drops an approval once nothing references it", async () => {
    await install()
    await savePluginConfig("p", "global", { endpoint: "$ENV:API_HOST" })
    await savePluginConfig("p", "global", { endpoint: "https://literal" })
    expect(getCachedPluginUserOverrides("p").envReferences).toBeUndefined()
    expect((await getPlugin("p"))?.userOverrides).toBeUndefined()
  })

  it("keeps an approval a cogset still uses", async () => {
    await install()
    await bindWorkspace([{ pluginId: "p" }])
    await savePluginConfig("p", "workspace", { endpoint: "$ENV:API_HOST" })
    await savePluginConfig("p", "global", { endpoint: "https://literal" })
    expect(getCachedPluginUserOverrides("p").envReferences).toEqual([
      { path: ["endpoint"], name: "API_HOST" },
    ])
  })
})

describe("savePluginConfig (workspace)", () => {
  it("refuses on a mirrored client, without a workspace, unbound, or for a non-member", async () => {
    await install()
    mirrored = true
    await bindWorkspace([{ pluginId: "p" }])
    expect(await settingsError(savePluginConfig("p", "workspace", {}))).toBe("mirrored-client")
    mirrored = false

    projectState.activeProjectId = null
    expect(await settingsError(savePluginConfig("p", "workspace", {}))).toBe(
      "workspace-unavailable"
    )
    projectState.activeProjectId = "proj"
    projectState.projects = [{ id: "proj" }]
    expect(await settingsError(savePluginConfig("p", "workspace", {}))).toBe(
      "workspace-unavailable"
    )

    await bindWorkspace([{ pluginId: "other" }])
    expect(await settingsError(savePluginConfig("p", "workspace", {}))).toBe("not-a-member")
  })

  it("stores the non-secret part on the member and the secret globally", async () => {
    await install({ model: "global" })
    const cogset = await bindWorkspace([{ pluginId: "p" }])
    const scopes = await savePluginConfig("p", "workspace", { model: "work", apiKey: "sk-w" })
    expect((await getCogset(cogset.id))?.members).toEqual([
      { pluginId: "p", config: { model: "work" } },
    ])
    // Not applied: the plugin keeps its config, the secret is saved globally.
    expect((await getPlugin("p"))?.config).toEqual({ model: "global", apiKey: "$KEYCHAIN" })
    expect(keychain.get("p/apiKey")).toBe("sk-w")
    expect(scopes.workspace).toMatchObject({ config: { model: "work" }, inherited: false })
  })

  it("leaves the plugin untouched when nothing global changed", async () => {
    await install({ model: "global", apiKey: "$KEYCHAIN" })
    keychain.set("p/apiKey", "sk")
    await bindWorkspace([{ pluginId: "p" }])
    await savePluginConfig("p", "workspace", { model: "work", apiKey: "$KEYCHAIN" })
    expect(notifyPluginConfigChanged).not.toHaveBeenCalled()
    expect(keychain.get("p/apiKey")).toBe("sk")
  })

  it("applies the new config at once when the bound cogset is applied", async () => {
    await install({ model: "global", region: "us", apiKey: "$KEYCHAIN" })
    keychain.set("p/apiKey", "sk")
    const cogset = await bindWorkspace([{ pluginId: "p", config: { model: "old" } }])
    await updateCogsetState({ appliedCogsetId: cogset.id })
    await savePluginConfig("p", "workspace", { model: "work" })
    // Member config replaces the non-secret config; the secret is kept.
    expect((await getPlugin("p"))?.config).toEqual({ model: "work", apiKey: "$KEYCHAIN" })
    expect(notifyPluginConfigChanged).toHaveBeenCalled()
  })

  it("an empty workspace config makes the member inherit again", async () => {
    await install({ model: "global" })
    const cogset = await bindWorkspace([{ pluginId: "p", config: { model: "old" } }])
    const scopes = await savePluginConfig("p", "workspace", {})
    expect((await getCogset(cogset.id))?.members).toEqual([{ pluginId: "p" }])
    expect(scopes.workspace).toMatchObject({ inherited: true, config: { model: "global" } })
  })

  it("validates the workspace config together with the global secrets", async () => {
    await install()
    await bindWorkspace([{ pluginId: "p" }])
    expect(await settingsError(savePluginConfig("p", "workspace", { region: "mars" }))).toBe(
      "invalid-config"
    )
  })

  it("approves a reference new to the workspace form only", async () => {
    await install({ endpoint: "$ENV:OTHER" })
    await bindWorkspace([{ pluginId: "p" }])
    // The inherited endpoint was already shown: saving it unchanged approves nothing.
    await savePluginConfig("p", "workspace", { endpoint: "$ENV:OTHER", model: "$ENV:API_HOST" })
    expect(getCachedPluginUserOverrides("p").envReferences).toEqual([
      { path: ["model"], name: "API_HOST" },
    ])
  })
})

describe("a save that fails changes nothing", () => {
  const twoSecrets = {
    ...manifest,
    configSchema: {
      ...manifest.configSchema,
      properties: { ...manifest.configSchema.properties, token: { type: "string", secret: true } },
    },
  }

  async function appliedWorkspace() {
    await install({ model: "global", apiKey: "$KEYCHAIN", token: "$KEYCHAIN" })
    storePlugins.p = { manifest: twoSecrets }
    keychain.set("p/apiKey", "old-a")
    keychain.set("p/token", "old-t")
    const cogset = await bindWorkspace([{ pluginId: "p", config: { model: "old" } }])
    await updateCogsetState({ appliedCogsetId: cogset.id })
    return cogset
  }

  async function stored(cogsetId: string) {
    const row = await getPlugin("p")
    return {
      config: row?.config,
      approvals: row?.userOverrides?.envReferences,
      members: (await getCogset(cogsetId))?.members,
      keychain: Object.fromEntries(keychain),
    }
  }

  const edit = {
    model: "$ENV:API_HOST",
    apiKey: "new-a",
    token: "new-t",
  }

  it("when the keychain refuses the second secret", async () => {
    const cogset = await appliedWorkspace()
    const before = await stored(cogset.id)
    refuseSecret = "new-t"
    expect(await settingsError(savePluginConfig("p", "workspace", edit))).toBe(
      "secret-store-unavailable"
    )
    expect(await stored(cogset.id)).toEqual(before)
    expect(getCachedPluginUserOverrides("p").envReferences).toBeUndefined()
    expect(notifyPluginConfigChanged).not.toHaveBeenCalled()
  })

  it("when the database refuses the cogset", async () => {
    const cogset = await appliedWorkspace()
    const before = await stored(cogset.id)
    const refuse = () => {
      throw new Error("quota")
    }
    getDb().pluginCogsets.hook("updating", refuse)
    try {
      await expect(savePluginConfig("p", "workspace", edit)).rejects.toThrow()
    } finally {
      getDb().pluginCogsets.hook("updating").unsubscribe(refuse)
    }
    expect(await stored(cogset.id)).toEqual(before)
    expect(getCachedPluginUserOverrides("p").envReferences).toBeUndefined()
    expect(notifyPluginConfigChanged).not.toHaveBeenCalled()
  })
})

describe("the target of a save", () => {
  it("approves a credential reference typed in the workspace form, never one already there", async () => {
    await install({ apiKey: "$ENV:OTHER" })
    await bindWorkspace([{ pluginId: "p" }])
    await savePluginConfig("p", "workspace", { model: "work", apiKey: "$ENV:OTHER" })
    expect(getCachedPluginUserOverrides("p").envReferences).toBeUndefined()

    await savePluginConfig("p", "workspace", { model: "work", apiKey: "$ENV:API_HOST" })
    const saved = (await getPlugin("p"))?.config
    expect(resolvePluginRuntimeConfig("p", manifest, saved)).toMatchObject({ apiKey: "h.example" })
  })

  it("is the cogset the form showed, even after the workspace moved to another", async () => {
    await install()
    const a = await bindWorkspace([{ pluginId: "p", config: { model: "a" } }])
    const b = await bindWorkspace([{ pluginId: "p", config: { model: "b" } }])
    const scopes = await savePluginConfig(
      "p",
      { scope: "workspace", cogsetId: a.id },
      { model: "a2" }
    )
    expect((await getCogset(a.id))?.members[0].config).toEqual({ model: "a2" })
    expect((await getCogset(b.id))?.members[0].config).toEqual({ model: "b" })
    expect(scopes.workspace).toMatchObject({ cogsetId: b.id, config: { model: "b" } })
  })

  it("is never a mirrored client's own copy, in either scope", async () => {
    await install({ model: "host" })
    mirrored = true
    expect((await getPluginConfigScopes("p")).global.editable).toBe(false)
    expect(await settingsError(savePluginConfig("p", "global", { model: "x" }))).toBe(
      "mirrored-client"
    )
    expect(await settingsError(resetPluginConfigField("p", "global", "model"))).toBe(
      "mirrored-client"
    )
    expect(await settingsError(approvePluginConfigEnvReference("p", "global", "model"))).toBe(
      "mirrored-client"
    )
    expect((await getPlugin("p"))?.config).toEqual({ model: "host" })
  })
})

describe("resetPluginConfigField", () => {
  it("puts a global field back to the manifest default, or removes it", async () => {
    await install({ endpoint: "https://custom", model: "m" })
    let scopes = await resetPluginConfigField("p", "global", "endpoint")
    expect(scopes.global.config).toEqual({ endpoint: "https://default", model: "m" })
    scopes = await resetPluginConfigField("p", "global", ["model"])
    expect(scopes.global.config).toEqual({ endpoint: "https://default" })
  })

  it("resets a secret globally from either scope, removing the keychain entry", async () => {
    await install({ apiKey: "$KEYCHAIN", model: "m" })
    keychain.set("p/apiKey", "sk")
    await bindWorkspace([{ pluginId: "p" }])
    const scopes = await resetPluginConfigField("p", "workspace", "apiKey")
    expect(scopes.global.config).toEqual({ model: "m" })
    expect(keychain.has("p/apiKey")).toBe(false)
  })

  it("resets a workspace field on the member", async () => {
    await install({ model: "global" })
    const cogset = await bindWorkspace([
      { pluginId: "p", config: { model: "work", endpoint: "https://w" } },
    ])
    await resetPluginConfigField("p", "workspace", "endpoint")
    expect((await getCogset(cogset.id))?.members[0].config).toEqual({
      model: "work",
      endpoint: "https://default",
    })
    expect((await getPlugin("p"))?.config).toEqual({ model: "global" })
  })

  it("applies a workspace reset at once when the cogset is applied", async () => {
    await install({ model: "work" })
    const cogset = await bindWorkspace([{ pluginId: "p", config: { model: "work" } }])
    await updateCogsetState({ appliedCogsetId: cogset.id })
    await resetPluginConfigField("p", "workspace", "endpoint")
    expect((await getPlugin("p"))?.config).toEqual({
      model: "work",
      endpoint: "https://default",
    })
  })

  it("drops the approval of the reference the field held", async () => {
    await install()
    await savePluginConfig("p", "global", { model: "$ENV:API_HOST" })
    await resetPluginConfigField("p", "global", "model")
    expect(getCachedPluginUserOverrides("p").envReferences).toBeUndefined()
  })

  it("refuses a path that names no field", async () => {
    await install()
    expect(await settingsError(resetPluginConfigField("p", "global", "nope"))).toBe("invalid-path")
    expect(await settingsError(resetPluginConfigField("p", "global", []))).toBe("invalid-path")
  })
})

describe("approvePluginConfigEnvReference", () => {
  it("approves a saved reference and tells the running plugin", async () => {
    await install({ endpoint: "$ENV:API_HOST" })
    const scopes = await approvePluginConfigEnvReference("p", "global", "endpoint")
    expect(getCachedPluginUserOverrides("p").envReferences).toEqual([
      { path: ["endpoint"], name: "API_HOST" },
    ])
    expect(notifyPluginConfigChanged).toHaveBeenCalledWith("p", { endpoint: "$ENV:API_HOST" })
    expect(resolvePluginRuntimeConfig("p", manifest, scopes.global.config)).toEqual({
      endpoint: "h.example",
    })
  })

  it("approves a workspace reference without touching the plugin", async () => {
    await install({ model: "global" })
    await bindWorkspace([{ pluginId: "p", config: { model: "$ENV:OTHER" } }])
    await approvePluginConfigEnvReference("p", "workspace", "model")
    expect(getCachedPluginUserOverrides("p").envReferences).toEqual([
      { path: ["model"], name: "OTHER" },
    ])
    expect(notifyPluginConfigChanged).not.toHaveBeenCalled()
  })

  it("refuses a literal, the manifest default, and runtimes without an environment", async () => {
    await install({ model: "m", proxy: "$ENV:HTTPS_PROXY" })
    expect(await settingsError(approvePluginConfigEnvReference("p", "global", "model"))).toBe(
      "invalid-path"
    )
    expect(await settingsError(approvePluginConfigEnvReference("p", "global", "proxy"))).toBe(
      "invalid-path"
    )
    envSupported = false
    expect(await settingsError(approvePluginConfigEnvReference("p", "global", "model"))).toBe(
      "environment-unsupported"
    )
  })
})
