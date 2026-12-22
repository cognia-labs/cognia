const invoke = jest.fn()
const getSecret = jest.fn()
const setSecret = jest.fn()
const clearSecret = jest.fn()
const isTauri = jest.fn(() => true)
const isCliHost = jest.fn(() => false)
const getCachedPluginUserOverrides = jest.fn((_id: string): Record<string, unknown> => ({}))
const warn = jest.fn()

jest.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }))
jest.mock("@/lib/keyring", () => ({
  getSecret: (...args: unknown[]) => getSecret(...args),
  setSecret: (...args: unknown[]) => setSecret(...args),
  clearSecret: (...args: unknown[]) => clearSecret(...args),
}))
jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => isTauri(),
  isCliHost: () => isCliHost(),
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "acct" }))
jest.mock("./plugin-user-overrides", () => ({
  getCachedPluginUserOverrides: (id: string) => getCachedPluginUserOverrides(id),
}))
jest.mock("./logger", () => ({ loggers: { manager: { warn: (...a: unknown[]) => warn(...a) } } }))

import {
  __resetPluginConfigReferencesForTesting,
  __setPluginConfigReferenceBackendsForTesting,
  canResolvePluginConfigEnvironment,
  clearPluginConfigSecrets,
  collectPluginConfigEnvReferences,
  describeConfigValue,
  externalizePluginConfigSecrets,
  getManifestConfigDefaultAt,
  getPluginConfigReferencesVersion,
  getPluginConfigValueAt,
  getPluginSecretStorage,
  isPluginConfigEnvReferenceApproved,
  migratePluginConfigSecrets,
  PLUGIN_CONFIG_ENV_COMMAND,
  PLUGIN_CONFIG_KEYCHAIN_NAMESPACE,
  primePluginConfigReferences,
  readPluginConfigSecret,
  refreshPluginConfigEnvironment,
  resolvePluginRuntimeConfig,
  setPluginConfigValueAt,
  stagePluginConfigSecrets,
  subscribePluginConfigReferences,
  toPluginConfigPath,
  type PluginConfigEnvReader,
  type PluginConfigSecretBackend,
} from "./config-references"
import { isPluginSettingsError } from "./plugin-settings-error"

const manifest = {
  id: "p",
  defaultConfig: { mode: "fast" },
  configSchema: {
    type: "object",
    properties: {
      apiKey: { type: "string", secret: true },
      token: { type: "string", secret: true },
      mode: { type: "string", default: "slow" },
      proxy: { type: "string", default: "$ENV:HTTPS_PROXY" },
      server: {
        type: "object",
        properties: { url: { type: "string", default: "https://d" } },
      },
    },
  },
}

function memoryKeychain(): PluginConfigSecretBackend & {
  entries: Map<string, string>
  read: jest.Mock
  write: jest.Mock
  remove: jest.Mock
} {
  const entries = new Map<string, string>()
  const key = (ref: { pluginId: string; field: string }) => `${ref.pluginId}/${ref.field}`
  return {
    entries,
    read: jest.fn(async (ref) => entries.get(key(ref)) ?? null),
    write: jest.fn(async (ref, value: string) => void entries.set(key(ref), value)),
    remove: jest.fn(async (ref) => void entries.delete(key(ref))),
  }
}

function memoryEnvironment(values: Record<string, string>): PluginConfigEnvReader & {
  read: jest.Mock
} {
  return {
    supported: () => true,
    read: jest.fn(async (names: readonly string[]) =>
      Object.fromEntries(names.map((name) => [name, values[name] ?? null]))
    ),
  }
}

function approve(...references: Array<{ path: string[]; name: string }>) {
  getCachedPluginUserOverrides.mockReturnValue({ envReferences: references })
}

beforeEach(() => {
  jest.clearAllMocks()
  __resetPluginConfigReferencesForTesting()
  isTauri.mockReturnValue(true)
  isCliHost.mockReturnValue(false)
  getCachedPluginUserOverrides.mockReturnValue({})
})

describe("paths", () => {
  it("normalizes a path argument", () => {
    expect(toPluginConfigPath("server.url")).toEqual(["server.url"])
    expect(toPluginConfigPath(["server", "url"])).toEqual(["server", "url"])
    expect(toPluginConfigPath([])).toBeNull()
    expect(toPluginConfigPath(["server", ""])).toBeNull()
  })

  it("reads and writes nested values without mutating", () => {
    const config = { server: { url: "u", port: 1 }, list: [1] }
    expect(getPluginConfigValueAt(config, ["server", "url"])).toBe("u")
    expect(getPluginConfigValueAt(config, ["list", "0"])).toBeUndefined()
    expect(getPluginConfigValueAt(undefined, ["x"])).toBeUndefined()

    const set = setPluginConfigValueAt(config, ["server", "url"], "v")
    expect(set).toEqual({ server: { url: "v", port: 1 }, list: [1] })
    expect(config.server.url).toBe("u")
    expect(setPluginConfigValueAt({}, ["a", "b"], 1)).toEqual({ a: { b: 1 } })
    expect(setPluginConfigValueAt(config, ["server", "url"], undefined)).toEqual({
      server: { port: 1 },
      list: [1],
    })
    expect(setPluginConfigValueAt({ a: 1 }, ["a", "b"], undefined)).toEqual({ a: 1 })
    expect(setPluginConfigValueAt({ a: 1 }, ["a"], undefined)).toEqual({})
  })

  it("finds the manifest default the way enable-time seeding does", () => {
    expect(getManifestConfigDefaultAt(manifest, ["mode"])).toEqual({ found: true, value: "fast" })
    expect(getManifestConfigDefaultAt(manifest, ["server", "url"])).toEqual({
      found: true,
      value: "https://d",
    })
    expect(getManifestConfigDefaultAt(manifest, ["apiKey"])).toEqual({ found: false })
    expect(getManifestConfigDefaultAt(null, ["x"])).toEqual({ found: false })
  })
})

describe("collectPluginConfigEnvReferences", () => {
  it("collects references at object paths, skipping arrays and the manifest default", () => {
    expect(
      collectPluginConfigEnvReferences(
        {
          mode: "$ENV:MODE",
          proxy: "$ENV:HTTPS_PROXY",
          server: { url: "$ENV:URL" },
          list: ["$ENV:IN_ARRAY"],
          literal: "$ENV:not valid",
        },
        manifest
      )
    ).toEqual([
      { path: ["mode"], name: "MODE" },
      { path: ["server", "url"], name: "URL" },
    ])
    expect(collectPluginConfigEnvReferences(undefined, manifest)).toEqual([])
  })

  it("matches approvals by path and name", () => {
    approve({ path: ["server", "url"], name: "A" }, { path: ["server", "url"], name: "B" })
    expect(isPluginConfigEnvReferenceApproved("p", ["server", "url"], "B")).toBe(true)
    expect(isPluginConfigEnvReferenceApproved("p", ["server", "url"], "C")).toBe(false)
    expect(isPluginConfigEnvReferenceApproved("p", ["server"], "A")).toBe(false)
  })
})

describe("where secrets live", () => {
  it("is the keychain on the desktop and the config elsewhere", () => {
    expect(getPluginSecretStorage()).toBe("keychain")
    isTauri.mockReturnValue(false)
    expect(getPluginSecretStorage()).toBe("config")
  })

  it("resolves environment references on the desktop and in the CLI only", () => {
    expect(canResolvePluginConfigEnvironment()).toBe(true)
    isTauri.mockReturnValue(false)
    expect(canResolvePluginConfigEnvironment()).toBe(false)
    isCliHost.mockReturnValue(true)
    expect(canResolvePluginConfigEnvironment()).toBe(true)
  })
})

describe("refreshPluginConfigEnvironment", () => {
  it("reads through the desktop command", async () => {
    invoke.mockResolvedValue({ A: "1", B: null, C: 3 })
    await refreshPluginConfigEnvironment(["A", "B", "C", "A"])
    expect(invoke).toHaveBeenCalledWith(PLUGIN_CONFIG_ENV_COMMAND, { names: ["A", "B", "C"] })
    approve({ path: ["a"], name: "A" }, { path: ["b"], name: "B" }, { path: ["c"], name: "C" })
    expect(describeConfigValue("$ENV:A", { pluginId: "p", path: "a" }).resolved).toBe(true)
    expect(describeConfigValue("$ENV:B", { pluginId: "p", path: "b" }).reason).toBe("unset")
    expect(describeConfigValue("$ENV:C", { pluginId: "p", path: "c" }).reason).toBe("unset")
  })

  it("reads the process environment in the CLI", async () => {
    isTauri.mockReturnValue(false)
    isCliHost.mockReturnValue(true)
    process.env.COGNIA_TEST_ENV_REF = "cli-value"
    try {
      await refreshPluginConfigEnvironment(["COGNIA_TEST_ENV_REF"])
      approve({ path: ["x"], name: "COGNIA_TEST_ENV_REF" })
      expect(resolvePluginRuntimeConfig("p", manifest, { x: "$ENV:COGNIA_TEST_ENV_REF" })).toEqual({
        x: "cli-value",
      })
      expect(invoke).not.toHaveBeenCalled()
    } finally {
      delete process.env.COGNIA_TEST_ENV_REF
    }
  })

  it("does nothing where the environment cannot be read", async () => {
    isTauri.mockReturnValue(false)
    await refreshPluginConfigEnvironment(["A"])
    expect(invoke).not.toHaveBeenCalled()
    approve({ path: ["a"], name: "A" })
    expect(describeConfigValue("$ENV:A", { pluginId: "p", path: "a" })).toEqual({
      kind: "env",
      envName: "A",
      resolved: false,
      reason: "unsupported",
    })
  })

  it("treats an empty variable as unset, and a failed read as unavailable", async () => {
    const env = memoryEnvironment({ EMPTY: "" })
    __setPluginConfigReferenceBackendsForTesting({ env })
    approve({ path: ["e"], name: "EMPTY" }, { path: ["f"], name: "FAIL" })
    await refreshPluginConfigEnvironment(["EMPTY"])
    expect(describeConfigValue("$ENV:EMPTY", { pluginId: "p", path: "e" }).reason).toBe("unset")

    env.read.mockRejectedValueOnce(new Error("ipc down"))
    await refreshPluginConfigEnvironment(["FAIL"])
    expect(describeConfigValue("$ENV:FAIL", { pluginId: "p", path: "f" }).reason).toBe(
      "unavailable"
    )
    expect(warn).toHaveBeenCalled()
  })

  it("skips names already read unless forced", async () => {
    const env = memoryEnvironment({ A: "1" })
    __setPluginConfigReferenceBackendsForTesting({ env })
    await refreshPluginConfigEnvironment(["A"])
    await refreshPluginConfigEnvironment(["A"])
    expect(env.read).toHaveBeenCalledTimes(1)
    await refreshPluginConfigEnvironment(["A"], { force: true })
    expect(env.read).toHaveBeenCalledTimes(2)
  })
})

describe("the keyring backend", () => {
  it("keys each secret by account, plugin and field, reading strictly", async () => {
    getSecret.mockResolvedValue("stored")
    await expect(readPluginConfigSecret("p", "apiKey")).resolves.toBe("stored")
    expect(getSecret).toHaveBeenCalledWith(
      { namespace: PLUGIN_CONFIG_KEYCHAIN_NAMESPACE, key: "acct:p:apiKey" },
      { strict: true }
    )
    await externalizePluginConfigSecrets("p", manifest, { apiKey: "new" })
    expect(setSecret).toHaveBeenCalledWith(
      { namespace: PLUGIN_CONFIG_KEYCHAIN_NAMESPACE, key: "acct:p:apiKey" },
      "new"
    )
    expect(clearSecret).toHaveBeenCalledWith(
      { namespace: PLUGIN_CONFIG_KEYCHAIN_NAMESPACE, key: "acct:p:token" },
      { strict: true }
    )
  })
})

describe("externalizePluginConfigSecrets", () => {
  it("returns the config itself where secrets stay in it, or without secret fields", async () => {
    const config = { apiKey: "x" }
    isTauri.mockReturnValue(false)
    await expect(externalizePluginConfigSecrets("p", manifest, config)).resolves.toBe(config)
    isTauri.mockReturnValue(true)
    await expect(externalizePluginConfigSecrets("p", { id: "p" }, config)).resolves.toBe(config)
  })

  it("moves values into the keychain and handles every other shape", async () => {
    const keychain = memoryKeychain()
    keychain.entries.set("p/token", "old")
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    const listener = jest.fn()
    subscribePluginConfigReferences(listener)

    const saved = await externalizePluginConfigSecrets("p", manifest, {
      apiKey: "sk",
      token: "$ENV:TOKEN",
      mode: "m",
    })
    expect(saved).toEqual({ apiKey: "$KEYCHAIN", token: "$ENV:TOKEN", mode: "m" })
    expect(keychain.entries.get("p/apiKey")).toBe("sk")
    expect(keychain.entries.has("p/token")).toBe(false)
    expect(listener).toHaveBeenCalled()

    // `$KEYCHAIN` keeps what is stored; an empty string clears and drops it.
    keychain.remove.mockClear()
    await expect(
      externalizePluginConfigSecrets("p", manifest, { apiKey: "$KEYCHAIN", token: "" })
    ).resolves.toEqual({ apiKey: "$KEYCHAIN" })
    expect(keychain.entries.get("p/apiKey")).toBe("sk")
    // The token is already known to be missing: no second remove.
    expect(keychain.remove).not.toHaveBeenCalled()

    // Absent clears; a non-string value is left alone.
    await expect(externalizePluginConfigSecrets("p", manifest, { token: 42 })).resolves.toEqual({
      token: 42,
    })
    expect(keychain.entries.has("p/apiKey")).toBe(false)
  })

  it("refuses before saving anything when the keychain refuses", async () => {
    const keychain = memoryKeychain()
    keychain.write.mockRejectedValueOnce(new Error("locked"))
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    const error = await externalizePluginConfigSecrets("p", manifest, { apiKey: "sk" }).catch(
      (caught: unknown) => caught
    )
    expect(isPluginSettingsError(error, "secret-store-unavailable")).toBe(true)

    keychain.remove.mockRejectedValueOnce(new Error("locked"))
    const removal = await externalizePluginConfigSecrets("p", manifest, {}).catch(
      (caught: unknown) => caught
    )
    expect(isPluginSettingsError(removal, "secret-store-unavailable")).toBe(true)
  })
})

describe("stagePluginConfigSecrets", () => {
  it("restores every secret already changed when a later one is refused", async () => {
    const keychain = memoryKeychain()
    keychain.entries.set("p/apiKey", "old-a")
    keychain.entries.set("p/token", "old-t")
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    // The refusal arrives after the value landed: the entry still goes back.
    keychain.write.mockImplementation(async (ref: { field: string }, value: string) => {
      keychain.entries.set(`p/${ref.field}`, value)
      if (value === "new-t") throw new Error("locked")
    })
    await expect(
      stagePluginConfigSecrets("p", manifest, { apiKey: "new-a", token: "new-t" })
    ).rejects.toMatchObject({ code: "secret-store-unavailable" })
    expect([...keychain.entries]).toEqual([
      ["p/apiKey", "old-a"],
      ["p/token", "old-t"],
    ])
  })

  it("lets the plugin read the new secret only once the save committed", async () => {
    const keychain = memoryKeychain()
    keychain.entries.set("p/apiKey", "old")
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    const stored = { apiKey: "$KEYCHAIN" }
    await primePluginConfigReferences("p", manifest, stored)
    const read = () => resolvePluginRuntimeConfig("p", manifest, stored).apiKey

    const failed = await stagePluginConfigSecrets("p", manifest, { apiKey: "new" })
    expect(read()).toBe("old")
    await failed.rollback()
    expect(read()).toBe("old")
    expect(keychain.entries.get("p/apiKey")).toBe("old")

    const saved = await stagePluginConfigSecrets("p", manifest, { apiKey: "new" })
    saved.commit()
    expect(read()).toBe("new")
  })
})

describe("migratePluginConfigSecrets", () => {
  it("moves plaintext secrets into the keychain", async () => {
    const keychain = memoryKeychain()
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    await expect(
      migratePluginConfigSecrets("p", manifest, {
        apiKey: "sk",
        token: "$ENV:T",
        mode: "m",
      })
    ).resolves.toEqual({
      config: { apiKey: "$KEYCHAIN", token: "$ENV:T", mode: "m" },
      changed: true,
    })
    expect(keychain.entries.get("p/apiKey")).toBe("sk")
    await expect(
      migratePluginConfigSecrets("p", manifest, { apiKey: "$KEYCHAIN" })
    ).resolves.toEqual({ config: { apiKey: "$KEYCHAIN" }, changed: false })
  })

  it("leaves a field whose keychain write failed for the next attempt", async () => {
    const keychain = memoryKeychain()
    keychain.write.mockRejectedValueOnce(new Error("locked"))
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    await expect(migratePluginConfigSecrets("p", manifest, { apiKey: "sk" })).resolves.toEqual({
      config: { apiKey: "sk" },
      changed: false,
    })
    expect(warn).toHaveBeenCalled()
  })

  it("brings back the value of a field that is no longer secret", async () => {
    const keychain = memoryKeychain()
    keychain.entries.set("p/mode", "was-secret")
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    await expect(
      migratePluginConfigSecrets("p", manifest, { mode: "$KEYCHAIN", other: "$KEYCHAIN" })
    ).resolves.toEqual({ config: { mode: "was-secret", other: "$KEYCHAIN" }, changed: true })
    expect(keychain.entries.has("p/mode")).toBe(false)
  })

  it("keeps the stand-in when the keychain cleanup fails", async () => {
    const keychain = memoryKeychain()
    keychain.entries.set("p/mode", "was-secret")
    keychain.remove.mockRejectedValueOnce(new Error("locked"))
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    await expect(migratePluginConfigSecrets("p", manifest, { mode: "$KEYCHAIN" })).resolves.toEqual(
      { config: { mode: "$KEYCHAIN" }, changed: false }
    )
  })

  it("does nothing where secrets stay in the config", async () => {
    isTauri.mockReturnValue(false)
    await expect(migratePluginConfigSecrets("p", manifest, undefined)).resolves.toEqual({
      config: {},
      changed: false,
    })
  })
})

describe("prime, read, clear", () => {
  it("primes keychain values and approved variables, then resolves synchronously", async () => {
    const keychain = memoryKeychain()
    keychain.entries.set("p/apiKey", "sk")
    const env = memoryEnvironment({ URL: "https://env" })
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain, env })
    approve({ path: ["server", "url"], name: "URL" })
    const stored = { apiKey: "$KEYCHAIN", server: { url: "$ENV:URL" }, mode: "m" }
    expect(resolvePluginRuntimeConfig("p", manifest, stored)).toEqual({ server: {}, mode: "m" })
    expect(describeConfigValue("$KEYCHAIN", { pluginId: "p", path: "apiKey" }).reason).toBe(
      "pending"
    )
    await primePluginConfigReferences("p", manifest, stored)
    expect(resolvePluginRuntimeConfig("p", manifest, stored)).toEqual({
      apiKey: "sk",
      server: { url: "https://env" },
      mode: "m",
    })
    expect(env.read).toHaveBeenCalledWith(["URL"])
  })

  it("reads a secret from the cache, then the keychain, else null", async () => {
    const keychain = memoryKeychain()
    keychain.entries.set("p/apiKey", "sk")
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    await expect(readPluginConfigSecret("p", "apiKey")).resolves.toBe("sk")
    await expect(readPluginConfigSecret("p", "apiKey")).resolves.toBe("sk")
    expect(keychain.read).toHaveBeenCalledTimes(1)
    await expect(readPluginConfigSecret("p", "token")).resolves.toBeNull()
    keychain.read.mockRejectedValueOnce(new Error("locked"))
    await expect(readPluginConfigSecret("p", "other")).resolves.toBeNull()
    expect(describeConfigValue("$KEYCHAIN", { pluginId: "p", path: "other" }).reason).toBe(
      "unavailable"
    )
  })

  it("clears every keychain entry the plugin owns, reporting failures", async () => {
    const keychain = memoryKeychain()
    __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
    await externalizePluginConfigSecrets("p", { id: "p" }, {})
    keychain.entries.set("p/apiKey", "a")
    keychain.entries.set("p/token", "t")
    keychain.entries.set("p/legacy", "l")
    await readPluginConfigSecret("p", "legacy")
    keychain.remove.mockImplementation(async (ref: { pluginId: string; field: string }) => {
      if (ref.field === "token") throw new Error("locked")
      keychain.entries.delete(`${ref.pluginId}/${ref.field}`)
    })
    await clearPluginConfigSecrets("p", manifest)
    expect([...keychain.entries.keys()]).toEqual(["p/token"])
    expect(warn).toHaveBeenCalled()
  })
})

describe("resolvePluginRuntimeConfig", () => {
  it("returns the stored object when nothing needs resolving, and {} for none", () => {
    const stored = { mode: "m", nested: { a: 1 } }
    expect(resolvePluginRuntimeConfig("p", manifest, stored)).toBe(stored)
    expect(resolvePluginRuntimeConfig("p", manifest, undefined)).toEqual({})
  })

  it("leaves unapproved references literal and omits unresolvable ones", async () => {
    __setPluginConfigReferenceBackendsForTesting({ env: memoryEnvironment({}) })
    approve({ path: ["unset"], name: "UNSET" })
    await refreshPluginConfigEnvironment(["UNSET"])
    expect(
      resolvePluginRuntimeConfig("p", manifest, {
        plugin: "$ENV:PICKED_BY_PLUGIN",
        unset: "$ENV:UNSET",
        notSecret: "$KEYCHAIN",
      })
    ).toEqual({ plugin: "$ENV:PICKED_BY_PLUGIN", notSecret: "$KEYCHAIN" })
  })

  it("omits a keychain stand-in where there is no keychain", () => {
    isTauri.mockReturnValue(false)
    expect(resolvePluginRuntimeConfig("p", manifest, { apiKey: "$KEYCHAIN" })).toEqual({})
  })
})

describe("describeConfigValue", () => {
  it("describes literals, keychain stand-ins and references", async () => {
    const keychain = memoryKeychain()
    keychain.entries.set("p/apiKey", "sk")
    __setPluginConfigReferenceBackendsForTesting({
      secrets: keychain,
      env: memoryEnvironment({ SET: "v" }),
    })
    expect(describeConfigValue("plain", { pluginId: "p", path: "mode" })).toEqual({
      kind: "literal",
      resolved: true,
    })
    expect(describeConfigValue(3, { pluginId: "p", path: ["mode"] })).toEqual({
      kind: "literal",
      resolved: true,
    })
    await readPluginConfigSecret("p", "apiKey")
    await readPluginConfigSecret("p", "token")
    expect(describeConfigValue("$KEYCHAIN", { pluginId: "p", path: "apiKey" })).toEqual({
      kind: "keychain",
      resolved: true,
    })
    expect(describeConfigValue("$KEYCHAIN", { pluginId: "p", path: "token" })).toEqual({
      kind: "keychain",
      resolved: false,
      reason: "missing",
    })
    expect(describeConfigValue("$ENV:SET", { pluginId: "p", path: "x" })).toEqual({
      kind: "env",
      envName: "SET",
      resolved: false,
      reason: "not-approved",
    })
    approve({ path: ["x"], name: "SET" })
    expect(describeConfigValue("$ENV:SET", { pluginId: "p", path: "x" }).reason).toBe("pending")
    await refreshPluginConfigEnvironment(["SET"])
    expect(describeConfigValue("$ENV:SET", { pluginId: "p", path: "x" })).toEqual({
      kind: "env",
      envName: "SET",
      resolved: true,
    })
    isTauri.mockReturnValue(false)
    expect(describeConfigValue("$KEYCHAIN", { pluginId: "p", path: "apiKey" })).toEqual({
      kind: "keychain",
      resolved: false,
      reason: "unavailable",
    })
  })
})

describe("change notification", () => {
  it("counts changes and lets listeners unsubscribe", async () => {
    const listener = jest.fn()
    const unsubscribe = subscribePluginConfigReferences(listener)
    const before = getPluginConfigReferencesVersion()
    __setPluginConfigReferenceBackendsForTesting({ env: memoryEnvironment({ A: "1" }) })
    await refreshPluginConfigEnvironment(["A"])
    expect(getPluginConfigReferencesVersion()).toBe(before + 1)
    expect(listener).toHaveBeenCalledTimes(1)
    unsubscribe()
    await refreshPluginConfigEnvironment(["A"], { force: true })
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("keeps notifying when a listener throws", async () => {
    const consoleWarn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const after = jest.fn()
    subscribePluginConfigReferences(() => {
      throw new Error("boom")
    })
    subscribePluginConfigReferences(after)
    __setPluginConfigReferenceBackendsForTesting({ env: memoryEnvironment({}) })
    await refreshPluginConfigEnvironment(["A"])
    expect(after).toHaveBeenCalled()
    consoleWarn.mockRestore()
  })
})
