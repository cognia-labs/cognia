/** @jest-environment jsdom */
/**
 * Does every built-in that a Host without a screen may run also start there?
 *
 * The manifest decides whether it may; the plugin then starts against an API
 * that has no screen parts. `cognia-ocr`, `cognia-screenshot` and
 * `cognia-prompt-templates` were let through by the first and stopped by the
 * second, because they register a card or a panel next to their tools.
 *
 * Boots the real manager against the shipped chunks, as
 * `sre-agent-browser-activation.test.ts` does. jsdom stands in for the window
 * shim that the headless brain installs.
 */

import "fake-indexeddb/auto"

import { contextPanelRegistry } from "@/lib/context-workbench/panel-registry"
import { getMessagePartRenderer } from "@/lib/plugin/api/message-part-renderers"
import type { Plugin, PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { getBrowserBuiltinRegistry } from "./browser-builtin-registry"
import { stagedBuiltinFetch } from "./builtin-artifact-fixture"
import { PluginManager } from "./manager"
import { collectPluginRuntimeProfileDiagnostics } from "./runtime-compatibility"

jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn(async () => undefined) }))
jest.mock("@/stores/plugin-runtime", () => {
  const usePluginStore = {
    getState: jest.fn(),
    setState: jest.fn((update: unknown) => {
      const state = usePluginStore.getState()
      Object.assign(state, typeof update === "function" ? update(state) : update)
    }),
  }
  return { usePluginStore }
})
jest.mock("@/lib/plugin/security/signature", () => ({
  getPluginSignatureVerifier: () => ({
    verify: async () => ({ verified: true }),
    getConfig: () => ({ requireSignatures: false, allowUntrusted: true }),
  }),
}))
jest.mock("@/lib/plugin/security/permission-decisions", () => ({
  loadPermissionDecisions: jest.fn(async () => ({ revoked: new Set(), tiers: new Map() })),
  snapshotPermissionDecisions: jest.fn(async () => []),
  restorePermissionDecisions: jest.fn(async () => undefined),
  forgetPermissionDecisions: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/dexie/migration-runner", () => ({
  ...jest.requireActual("@/lib/plugin/dexie/migration-runner"),
  runPluginMigrations: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/dexie/bridge", () => ({
  applyPluginTables: jest.fn(async () => undefined),
  removePluginTables: jest.fn(async () => undefined),
  settlePluginTables: jest.fn(async () => undefined),
}))

import { usePluginStore } from "@/stores/plugin-runtime"

function makeStore() {
  // `setState` replaces `plugins`, so every write goes through the store.
  const patch = (id: string, change: Partial<Plugin>) => {
    store.plugins[id] = { ...store.plugins[id], ...change } as Plugin
  }
  const store = {
    plugins: {} as Record<string, Plugin>,
    rememberedPermissions: {},
    discoverPlugin: (
      manifest: PluginManifest,
      source: Plugin["source"],
      path: string,
      options?: { descriptor?: Plugin["descriptor"] }
    ) =>
      patch(manifest.id, {
        manifest,
        status: store.plugins[manifest.id]?.status ?? "discovered",
        source,
        path,
        descriptor: options?.descriptor,
        config: {},
      }),
    installPlugin: async (id: string) => patch(id, { status: "installed" }),
    loadPlugin: async (id: string) => patch(id, { status: "loaded" }),
    enablePlugin: async (id: string) => patch(id, { status: "enabled" }),
    registerPluginHooks: jest.fn(),
    registerPluginTool: jest.fn(),
    registerPluginCommand: jest.fn(),
    registerPluginMode: jest.fn(),
    setPluginError: jest.fn(),
    setPluginVerificationSnapshot: jest.fn(),
    emitEvent: jest.fn(),
  }
  return store
}

const runtime = globalThis as Record<string, unknown>
const allowed = getBrowserBuiltinRegistry()
  .map((entry) => entry.manifest)
  .filter(
    (manifest) =>
      !collectPluginRuntimeProfileDiagnostics(manifest, "headless").some(
        (diagnostic) => diagnostic.severity === "error"
      )
  )

describe("built-ins on a Host without a screen", () => {
  let manager: PluginManager
  let store: ReturnType<typeof makeStore>

  beforeAll(async () => {
    // Every plugin reports its start, and the absent desktop shell is a warning.
    for (const level of ["debug", "info", "warn"] as const)
      jest.spyOn(console, level).mockImplementation(() => {})
    runtime.__COGNIA_HEADLESS__ = true
    store = makeStore()
    jest.mocked(usePluginStore.getState).mockReturnValue(store as never)
    manager = new PluginManager({
      pluginDirectory: "",
      runtimeProfile: "headless",
      builtinAssetFetcher: stagedBuiltinFetch(),
    })
    await manager.scanPlugins()
  })
  afterAll(() => {
    jest.restoreAllMocks()
    delete runtime.__COGNIA_HEADLESS__
  })

  it("covers the plugins that never thought of such a Host", () => {
    const undeclared = allowed.filter((manifest) => !manifest.runtimeCompatibility?.headless)
    expect(undeclared.map((manifest) => manifest.id)).toEqual(
      expect.arrayContaining(["cognia-ocr", "cognia-prompt-templates", "cognia-screenshot"])
    )
  })

  it.each(allowed.map((manifest) => [manifest.id]))("starts %s", async (id) => {
    await manager.enablePlugin(id)
    expect(store.plugins[id].status).toBe("enabled")
  })

  it("put nothing on a screen", () => {
    expect(contextPanelRegistry.listActivities()).toEqual([])
    expect(getMessagePartRenderer("ocr-result")).toBeUndefined()
  })
})
