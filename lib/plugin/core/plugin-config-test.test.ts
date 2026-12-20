const getPlugin = jest.fn(async (_id: string): Promise<unknown> => undefined)
const storePlugins: Record<
  string,
  { manifest: unknown; config?: Record<string, unknown>; status?: string }
> = {}

jest.mock("@/lib/db/plugins", () => ({
  getPlugin: (id: string) => getPlugin(id),
}))
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: { getState: () => ({ plugins: storePlugins }) },
}))
jest.mock("./plugin-user-overrides", () => ({
  loadPluginUserOverrides: jest.fn(async () => ({})),
  getCachedPluginUserOverrides: jest.fn(() => ({})),
}))
jest.mock("@/lib/platform/detect", () => ({
  isTauri: jest.fn(() => true),
  isCliHost: jest.fn(() => false),
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "acct" }))

import type { PluginCommandResult } from "@cognia/plugin-contract/types/plugin/index"

import {
  __resetPluginConfigReferencesForTesting,
  __setPluginConfigReferenceBackendsForTesting,
  type PluginConfigSecretBackend,
} from "./config-references"
import {
  __setPluginConfigTestRuntimeForTesting,
  testPluginConfig,
  type PluginConfigTestRuntime,
} from "./plugin-config-test"
import { isPluginSettingsError } from "./plugin-settings-error"
import { getCachedPluginUserOverrides, loadPluginUserOverrides } from "./plugin-user-overrides"

const manifest = {
  id: "p",
  commands: [{ id: "check", name: "Check" }],
  configTest: { command: "check", timeoutMs: 1000 },
  configSchema: {
    type: "object",
    properties: {
      apiKey: { type: "string", secret: true },
      endpoint: { type: "string" },
      retries: { type: "number", minimum: 0 },
    },
  },
}

function memoryKeychain(seed: Record<string, string> = {}): PluginConfigSecretBackend {
  const entries = new Map(Object.entries(seed))
  return {
    read: jest.fn(async (ref) => entries.get(`${ref.pluginId}/${ref.field}`) ?? null),
    write: jest.fn(async (ref, value) => void entries.set(`${ref.pluginId}/${ref.field}`, value)),
    remove: jest.fn(async (ref) => void entries.delete(`${ref.pluginId}/${ref.field}`)),
  }
}

function runtimeReturning(
  result: PluginCommandResult | null | (() => Promise<PluginCommandResult | null>)
): PluginConfigTestRuntime & { invoke: jest.Mock; activate: jest.Mock } {
  return {
    activate: jest.fn(async () => undefined),
    invoke: jest.fn(async () => (typeof result === "function" ? result() : result)),
  }
}

describe("testPluginConfig", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    __resetPluginConfigReferencesForTesting()
    __setPluginConfigTestRuntimeForTesting(null)
    for (const id of Object.keys(storePlugins)) delete storePlugins[id]
    storePlugins.p = { manifest, config: {}, status: "enabled" }
    __setPluginConfigReferenceBackendsForTesting({ secrets: memoryKeychain() })
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it("refuses an unknown plugin and a plugin without configTest", async () => {
    const missing = await testPluginConfig("missing", {}).catch((error: unknown) => error)
    expect(isPluginSettingsError(missing, "not-installed")).toBe(true)
    storePlugins.p = { manifest: { ...manifest, configTest: undefined }, status: "enabled" }
    const undeclared = await testPluginConfig("p", {}).catch((error: unknown) => error)
    expect(isPluginSettingsError(undeclared, "no-config-test")).toBe(true)
  })

  it("falls back to the stored row manifest when the plugin is not in the store", async () => {
    delete storePlugins.p
    getPlugin.mockResolvedValueOnce({ id: "p", manifest, config: {} })
    const runtime = runtimeReturning({ handled: true, payload: { ok: true } })
    __setPluginConfigTestRuntimeForTesting(runtime)
    const result = await testPluginConfig("p", { endpoint: "https://x" })
    // Not running: the plugin is woken for its command first.
    expect(runtime.activate).toHaveBeenCalledWith("p", "p.check")
    expect(result.ok).toBe(true)
  })

  it("passes the plugin's verdict and message through", async () => {
    const runtime = runtimeReturning({
      handled: true,
      message: "401 from the API",
      payload: { ok: false },
    })
    __setPluginConfigTestRuntimeForTesting(runtime)
    const result = await testPluginConfig("p", { endpoint: "https://x", apiKey: "typed" })
    expect(result).toEqual({
      ok: false,
      message: "401 from the API",
      checkedAt: expect.any(Number),
    })
    expect(runtime.activate).not.toHaveBeenCalled()
    expect(runtime.invoke).toHaveBeenCalledWith("p", "check", {
      signal: expect.any(AbortSignal),
      configCandidate: { endpoint: "https://x", apiKey: "typed" },
    })
  })

  it("treats a handled result without a boolean ok as passed", async () => {
    __setPluginConfigTestRuntimeForTesting(
      runtimeReturning({ handled: true, message: "Connected" })
    )
    await expect(testPluginConfig("p", {})).resolves.toMatchObject({
      ok: true,
      message: "Connected",
    })
  })

  it("reports schema failures without running the plugin", async () => {
    const runtime = runtimeReturning({ handled: true })
    __setPluginConfigTestRuntimeForTesting(runtime)
    const result = await testPluginConfig("p", { retries: -1 })
    expect(result).toMatchObject({ ok: false, code: "invalid-config", invalidFields: ["retries"] })
    expect(runtime.invoke).not.toHaveBeenCalled()
  })

  it("hands the plugin the keychain value behind an untouched secret field", async () => {
    __setPluginConfigReferenceBackendsForTesting({
      secrets: memoryKeychain({ "p/apiKey": "stored-secret" }),
    })
    storePlugins.p = { manifest, config: { apiKey: "$KEYCHAIN" }, status: "enabled" }
    const runtime = runtimeReturning({ handled: true, payload: { ok: true } })
    __setPluginConfigTestRuntimeForTesting(runtime)
    const result = await testPluginConfig("p", { apiKey: "$KEYCHAIN", endpoint: "e" })
    expect(runtime.invoke.mock.calls[0][2].configCandidate).toEqual({
      apiKey: "stored-secret",
      endpoint: "e",
    })
    expect(result.unresolvedFields).toBeUndefined()
  })

  it("lists a referenced secret with nothing stored as unresolved", async () => {
    const runtime = runtimeReturning({ handled: true, payload: { ok: false } })
    __setPluginConfigTestRuntimeForTesting(runtime)
    const result = await testPluginConfig("p", { apiKey: "$KEYCHAIN" })
    expect(runtime.invoke.mock.calls[0][2].configCandidate).toEqual({})
    expect(result.unresolvedFields).toEqual([["apiKey"]])
  })

  it("resolves a newly typed $ENV reference and leaves an unapproved saved one literal", async () => {
    const read = jest.fn(async (names: readonly string[]) =>
      Object.fromEntries(names.map((name) => [name, name === "API_HOST" ? "h.example" : null]))
    )
    __setPluginConfigReferenceBackendsForTesting({ env: { supported: () => true, read } })
    const runtime = runtimeReturning({ handled: true, payload: { ok: true } })
    __setPluginConfigTestRuntimeForTesting(runtime)

    await testPluginConfig("p", { endpoint: "$ENV:API_HOST" })
    expect(runtime.invoke.mock.calls[0][2].configCandidate).toEqual({ endpoint: "h.example" })

    // The same reference already saved but never approved by the person (an
    // import, say) is not read: the plugin sees the text as written, exactly
    // as it does at runtime.
    storePlugins.p = { manifest, config: { endpoint: "$ENV:API_HOST" }, status: "enabled" }
    read.mockClear()
    const second = await testPluginConfig("p", { endpoint: "$ENV:API_HOST" })
    expect(runtime.invoke.mock.calls[1][2].configCandidate).toEqual({ endpoint: "$ENV:API_HOST" })
    expect(second.unresolvedFields).toBeUndefined()
    expect(read).not.toHaveBeenCalled()

    // Once approved it resolves again.
    ;(getCachedPluginUserOverrides as jest.Mock).mockReturnValue({
      envReferences: [{ path: ["endpoint"], name: "API_HOST" }],
    })
    await testPluginConfig("p", { endpoint: "$ENV:API_HOST" })
    expect(runtime.invoke.mock.calls[2][2].configCandidate).toEqual({ endpoint: "h.example" })
    expect(loadPluginUserOverrides).toHaveBeenCalledWith("p")
  })

  it("maps a thrown handler error to code error", async () => {
    __setPluginConfigTestRuntimeForTesting(
      runtimeReturning(async () => {
        throw new Error("ECONNREFUSED")
      })
    )
    await expect(testPluginConfig("p", {})).resolves.toMatchObject({
      ok: false,
      code: "error",
      message: "ECONNREFUSED",
    })
  })

  it("tells a declining running plugin apart from one that is not running", async () => {
    __setPluginConfigTestRuntimeForTesting(runtimeReturning(null))
    await expect(testPluginConfig("p", {})).resolves.toMatchObject({
      ok: false,
      code: "unhandled",
    })
    storePlugins.p = { manifest, config: {}, status: "disabled" }
    await expect(testPluginConfig("p", {})).resolves.toMatchObject({
      ok: false,
      code: "unavailable",
    })
  })

  it("times out at the declared timeout and aborts the handler", async () => {
    jest.useFakeTimers()
    let seen: AbortSignal | undefined
    __setPluginConfigTestRuntimeForTesting({
      activate: jest.fn(async () => undefined),
      invoke: jest.fn((_id, _command, context) => {
        seen = context.signal
        return new Promise<PluginCommandResult | null>(() => undefined)
      }),
    })
    const pending = testPluginConfig("p", {})
    await jest.advanceTimersByTimeAsync(999)
    expect(seen?.aborted).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({ ok: false, code: "timeout" })
    expect(seen?.aborted).toBe(true)
  })

  it("uses the default timeout when none is declared", async () => {
    jest.useFakeTimers()
    storePlugins.p = {
      manifest: { ...manifest, configTest: { command: "check" } },
      config: {},
      status: "enabled",
    }
    __setPluginConfigTestRuntimeForTesting({
      activate: jest.fn(async () => undefined),
      invoke: jest.fn(() => new Promise<PluginCommandResult | null>(() => undefined)),
    })
    let settled = false
    const pending = testPluginConfig("p", {}).then((result) => {
      settled = true
      return result
    })
    await jest.advanceTimersByTimeAsync(14_999)
    expect(settled).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    await expect(pending).resolves.toMatchObject({ code: "timeout" })
  })

  it("rethrows when the caller aborts, aborting the handler too", async () => {
    let seen: AbortSignal | undefined
    let rejectInvoke: ((error: unknown) => void) | undefined
    __setPluginConfigTestRuntimeForTesting({
      activate: jest.fn(async () => undefined),
      invoke: jest.fn((_id, _command, context) => {
        seen = context.signal
        return new Promise<PluginCommandResult | null>((_, reject) => {
          rejectInvoke = reject
        })
      }),
    })
    const controller = new AbortController()
    const pending = testPluginConfig("p", {}, { signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const reason = new Error("closed")
    controller.abort(reason)
    expect(seen?.aborted).toBe(true)
    rejectInvoke?.(seen?.reason)
    await expect(pending).rejects.toBe(reason)
  })

  it("rethrows an already aborted caller signal without running the plugin", async () => {
    const runtime = runtimeReturning({ handled: true })
    __setPluginConfigTestRuntimeForTesting(runtime)
    const controller = new AbortController()
    controller.abort(new Error("gone"))
    await expect(testPluginConfig("p", {}, { signal: controller.signal })).rejects.toThrow("gone")
    expect(runtime.invoke).not.toHaveBeenCalled()
  })

  it("uses the stored manager runtime by default", async () => {
    const invokePluginCommand = jest.fn(async () => ({ handled: true, payload: { ok: true } }))
    const handleActivationEvent = jest.fn(async () => undefined)
    jest.doMock("./manager", () => ({
      getPluginManager: () => ({
        handleActivationEvent,
        getHooksManager: () => ({ invokePluginCommand }),
      }),
    }))
    storePlugins.p = { manifest, config: {}, status: "disabled" }
    await expect(testPluginConfig("p", { endpoint: "e" })).resolves.toMatchObject({ ok: true })
    expect(handleActivationEvent).toHaveBeenCalledWith("onCommand:p.check", {
      targetPluginId: "p",
    })
    expect(invokePluginCommand).toHaveBeenCalledWith("p", "check", [], {
      signal: expect.any(AbortSignal),
      configCandidate: { endpoint: "e" },
    })
  })
})
