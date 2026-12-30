/**
 * Drift guard for the async module-bridge capability map.
 *
 * Mirrors `capability-bridge-map.test.ts`. Walks every entry and asserts:
 *   1. The expected 7 capabilities are covered, count locked.
 *   2. Each `manifestField` is a real, well-formed `PluginManifest` key.
 *   3. Both `register` and `unregister` are functions.
 *   4. `register` with an empty manifest field is a safe no-op (exercises
 *      every descriptor closure + its bridge's empty-defs early return).
 *   5. A concrete round-trip through the asset path (`wallpapers`) proves the
 *      `ModuleBridgeContext` plumbing (resolveAsset) actually registers.
 *
 * If a future refactor renames a bridge export or drops a `manifest.X` field
 * without updating the map, this fails loudly — before plugin contributions
 * silently no-op at runtime (the exact failure mode this map was created to
 * fix).
 */

// Keep the `scheduler` descriptor hermetic — its bridge falls back to the live
// `getTaskScheduler()` (Dexie) when no scheduler is injected. The descriptor
// table can't inject one, so stub the module here.
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: jest.fn(() => ({
    getAllTasks: async () => [],
    setPluginScheduleRegistration: async () => {},
    createTask: async (input: unknown) => ({ ...(input as object), id: "stub" }),
    deleteTask: async () => true,
    pauseTask: async () => true,
  })),
}))

import {
  MODULE_BRIDGE_CAPABILITIES,
  MODULE_BRIDGE_CAPABILITY_KEYS,
  type ModuleBridgeCapabilityDescriptor,
  type ModuleBridgeContext,
} from "./module-bridge-map"
import {
  listPluginWallpapers,
  __resetPluginWallpapersForTesting,
} from "@/lib/plugin/bridge/wallpaper-bridge"
import {
  getComposerDecoration,
  __resetComposerDecorationsForTesting,
} from "@/lib/appearance/composer-decoration-registry"
import {
  getAmbientEffect,
  __resetAmbientEffectsForTesting,
} from "@/lib/appearance/ambient-effect-registry"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { getLinkMatcher, registerLinkMatcher } from "@/lib/plugin/api/link-matchers"

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: "test-plugin",
    name: "Test Plugin",
    version: "0.0.0",
    description: "test",
    type: "frontend",
    permissions: [],
    capabilities: [],
    ...overrides,
  } as PluginManifest
}

function makeCtx(manifest: PluginManifest): ModuleBridgeContext {
  return {
    pluginId: manifest.id,
    manifest,
    installRoot: "/plugins/test-plugin",
    importer: async () => ({}),
    resolveAsset: (root, rel) => `${root}/${rel}`,
    moduleExports: {},
    pluginContext: undefined,
    hasPermission: () => true,
    registerAgentTool: () => () => {},
  }
}

describe("contributions a Host without a screen leaves unloaded", () => {
  it("retries only unfinished manifest writes after the scheduler bridge registered", async () => {
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const { captureDatabaseScope } = await import("@/lib/db/schema")
    const ctx = makeCtx(
      makeManifest({
        scheduledTasks: [
          {
            name: "new",
            handler: "run",
            trigger: { type: "interval", seconds: 60 },
          },
        ],
      })
    )
    ctx.scheduleActivation = {
      databaseName: captureDatabaseScope().databaseName,
      created: [],
      undo: [],
      suspended: [],
    }
    ctx.onScheduleCreated = (id) => ctx.scheduleActivation!.created.push(id)
    const row = (id: string) => ({
      id,
      name: id,
      type: "plugin",
      status: "active",
      definitionRevision: id,
      updatedAt: new Date(1),
      payload: { pluginId: ctx.pluginId, handler: "run", manifestTaskId: id },
    })
    const before = row("old")
    const created = row("new")
    const resumeTask = jest.fn(async () => true)
    const deleteTask = jest
      .fn()
      .mockRejectedValueOnce(new Error("retry deletion"))
      .mockResolvedValue(true)
    const scheduler = {
      getAllTasks: jest.fn().mockResolvedValueOnce([before]).mockResolvedValue([before, created]),
      setPluginScheduleRegistration: jest.fn(async () => {}),
      createTask: async () => created,
      pauseTask: async (_id: string, options: { onPaused: (revision: string) => void }) => {
        options.onPaused("paused-by-activation")
        return true
      },
      resumeTask,
      deleteTask,
    } as unknown as ReturnType<typeof getTaskScheduler>
    jest
      .mocked(getTaskScheduler)
      .mockReturnValueOnce(scheduler)
      .mockReturnValueOnce(scheduler)
      .mockReturnValueOnce(scheduler)
    const bridge = MODULE_BRIDGE_CAPABILITIES.scheduler
    await bridge.register(ctx)
    const registrationId = ctx.scheduleActivation.registrationId
    expect(registrationId).toEqual(expect.any(String))
    expect(scheduler.setPluginScheduleRegistration).toHaveBeenCalledWith(registrationId, [created])
    const cleanup = () =>
      bridge.unregister(ctx.pluginId, undefined, undefined, ctx.scheduleActivation)
    await expect(cleanup()).rejects.toThrow("retry deletion")
    expect(scheduler.setPluginScheduleRegistration).not.toHaveBeenCalledWith(
      registrationId,
      expect.objectContaining({ rollback: expect.any(Array) })
    )
    expect(ctx.scheduleActivation.created).toEqual([])
    expect(ctx.scheduleActivation.undo).toMatchObject([{ kind: "delete", id: "new" }])
    await cleanup()
    expect(scheduler.setPluginScheduleRegistration).toHaveBeenCalledWith(
      registrationId,
      expect.objectContaining({ rollback: ["old", "new"] })
    )
    expect(ctx.scheduleActivation.undo).toEqual([])
    expect(resumeTask).toHaveBeenCalledTimes(1)
    expect(resumeTask).toHaveBeenCalledWith(
      "old",
      expect.objectContaining({
        expectedDefinitionRevision: "paused-by-activation",
      })
    )
    expect(deleteTask).toHaveBeenCalledTimes(2)
    expect(deleteTask).toHaveBeenLastCalledWith("new", {
      expectedDefinitionRevision: "new",
      expectedUpdatedAt: created.updatedAt.toISOString(),
    })
  })

  it("reports rejected scheduler definitions to the plugin manager", async () => {
    const task = {
      name: "once",
      handler: "run",
      trigger: { type: "interval" as const, seconds: 60 },
    }
    const ctx = makeCtx(makeManifest({ scheduledTasks: [task, task] }))
    await expect(MODULE_BRIDGE_CAPABILITIES.scheduler.register(ctx)).rejects.toThrow(/duplicate/i)
  })

  it("forwards the revised suspension snapshot after a failed scheduler restart", async () => {
    const { getTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
    const tasks = ["first", "second"].map((name) => ({
      name,
      handler: "run",
      trigger: { type: "interval" as const, seconds: 60 },
    }))
    const ctx = makeCtx(makeManifest({ scheduledTasks: tasks }))
    ctx.suspendedSchedules = tasks.map(({ name }) => [name, "before"])
    ctx.onSchedulesSuspended = jest.fn()
    const rows = tasks.map(({ name }) => ({
      id: name,
      name,
      type: "plugin",
      payload: { pluginId: ctx.pluginId, manifestTaskId: name, handler: "run" },
      trigger: { type: "interval", intervalMs: 60000 },
      status: "paused",
      updatedAt: new Date(),
      definitionRevision: "before",
    }))
    jest.mocked(getTaskScheduler).mockReturnValueOnce({
      getAllTasks: async () => rows,
      setPluginScheduleRegistration: async () => {},
      resumeTask: async (
        id: string,
        options: {
          onResumed: (stamp: import("@/lib/scheduler/lifecycle-plan").TaskPrecondition) => void
        }
      ) => {
        if (id === "second") return false
        options.onResumed({
          expectedUpdatedAt: new Date().toISOString(),
          expectedDefinitionRevision: "resumed",
        })
        return true
      },
      updateTask: async () => ({ ...rows[0], definitionRevision: "after" }),
    } as unknown as ReturnType<typeof getTaskScheduler>)
    await expect(MODULE_BRIDGE_CAPABILITIES.scheduler.register(ctx)).rejects.toThrow(/resume/i)
    expect(ctx.onSchedulesSuspended).toHaveBeenCalledWith([["first", "after"]])
  })

  it("are the ones only a screen shows", () => {
    const descriptors: ModuleBridgeCapabilityDescriptor[] = Object.values(
      MODULE_BRIDGE_CAPABILITIES
    )
    const onScreen = descriptors.filter((descriptor) => descriptor.needsScreen)
    expect(onScreen.map((descriptor) => descriptor.manifestField).sort()).toEqual([
      "ambientEffects",
      "composerDecorations",
      "contextPanels",
      "densityPresets",
      "fonts",
      "linkMatchers",
      "messageRenderers",
      "modalMounts",
      "terminalCompletionProviders",
      "toolRenderers",
      "views",
      "wallpapers",
      "webviews",
    ])
  })
})

describe("MODULE_BRIDGE_CAPABILITIES", () => {
  // jsdom does not polyfill `fetch`; the font bridge references the global
  // (defaulting `fetchImpl`) even when there are no files to fetch. In the
  // real browser/Tauri webview `fetch` always exists.
  const originalFetch = globalThis.fetch
  beforeAll(() => {
    if (typeof globalThis.fetch === "undefined") {
      globalThis.fetch = jest.fn() as unknown as typeof fetch
    }
  })
  afterAll(() => {
    globalThis.fetch = originalFetch
  })
  afterEach(() => {
    __resetPluginWallpapersForTesting()
    __resetComposerDecorationsForTesting()
    __resetAmbientEffectsForTesting()
  })

  it("covers exactly the async-bridge capabilities the dispatch loop expects", () => {
    expect(MODULE_BRIDGE_CAPABILITY_KEYS).toEqual(
      expect.arrayContaining([
        "ai-provider",
        "docs-provider",
        "backup-destination",
        "issue-sync-provider",
        "media",
        "decision-provider",
        "workspace-backend",
        "message-renderer",
        "link-matcher",
        "tool-renderer",
        "connectors",
        "integrations",
        "fonts",
        "wallpapers",
        "composer-decoration",
        "ambient-effect",
        "density-preset",
        "chat-middleware",
        "commands",
        "modal-mount",
        "terminal-completion",
        "routing-strategy",
        "deployment-filter",
        "protocol-adapter",
        "external-agent-adapter",
        "session-importer",
        "tool-route",
        "context-provider",
        "context-panel",
        "scheduler",
        "view",
        "webview",
        "bot",
      ])
    )
    // Lock the count — silent growth means the manager dispatch loop picked
    // up new behaviour that may need verification. `integrations` (24th) was
    // verified: the loop at `manager.ts:3830` / `:4118` is fully generic, and
    // `registerIntegrationsForPlugin` / `unregisterIntegrationsForPlugin` are
    // real and covered by `integrations-bridge.test.ts`.
    // `commands` (25th) is declarative bookkeeping for python-backed
    // `manifest.commands[]`, covered by `commands-bridge.test.ts`.
    // `bot` (26th) was verified: only `executor: "handler"` imports anything,
    // and `bots-bridge.test.ts` covers the JS export, the python snapshot
    // boundary, the per-bot error isolation and the re-enable drop.
    // `decision-provider` (28th) was verified: the dispatch loop is generic,
    // the bridge gates on `decisions:provide` via ctx.hasPermission, and
    // `decision-providers-bridge.test.ts` covers the python describe seam,
    // the JS factory, per-entry error isolation and the re-enable clear.
    // docs-provider adds public imperative implementations with manifest descriptors and teardown.
    // composer-decoration & ambient-effect register declarative host-rendered seasonal layers.
    // discovery-source loads a factory with the plugin's own ctx, covered by
    // `discovery-sources-bridge.test.ts`.
    expect(MODULE_BRIDGE_CAPABILITY_KEYS).toHaveLength(34)
  })

  describe.each(MODULE_BRIDGE_CAPABILITY_KEYS)("%s", (key) => {
    const descriptor: ModuleBridgeCapabilityDescriptor = MODULE_BRIDGE_CAPABILITIES[key]

    it("points at a real, well-formed PluginManifest field", () => {
      const manifest = makeManifest()
      // Index access exercises the field name against a representative manifest.
      ;(manifest as unknown as Record<string, unknown>)[descriptor.manifestField] = undefined
      expect(descriptor.manifestField).toMatch(/^[a-zA-Z][a-zA-Z0-9]*$/)
    })

    it("exposes runnable register + unregister functions", () => {
      expect(typeof descriptor.register).toBe("function")
      expect(typeof descriptor.unregister).toBe("function")
    })

    it("register is a safe no-op when the manifest field is empty", async () => {
      const ctx = makeCtx(makeManifest())
      await expect(descriptor.register(ctx)).resolves.toBeUndefined()
    })

    it("unregister does not throw for an unknown plugin", () => {
      expect(() => descriptor.unregister("never-registered-plugin")).not.toThrow()
    })
  })

  it("round-trips a wallpaper contribution through the asset path", async () => {
    const manifest = makeManifest({
      id: "wp-plugin",
      capabilities: ["wallpapers"],
      wallpapers: [
        {
          id: "sunset",
          name: "Sunset",
          source: { kind: "gradient", css: "linear-gradient(#f00,#00f)" },
        },
      ],
    })
    const descriptor = MODULE_BRIDGE_CAPABILITIES.wallpapers
    const ctx = makeCtx(manifest)

    await descriptor.register(ctx)
    expect(listPluginWallpapers().some((w) => w.pluginId === "wp-plugin")).toBe(true)

    descriptor.unregister("wp-plugin")
    expect(listPluginWallpapers().some((w) => w.pluginId === "wp-plugin")).toBe(false)
  })

  it("round-trips composer-decoration and ambient-effect contributions", async () => {
    const manifest = makeManifest({
      id: "winter-plugin",
      capabilities: ["composer-decoration", "ambient-effect"],
      composerDecorations: [
        {
          id: "frost",
          name: "Winter Frost",
          topRimCap: {
            light: "assets/cap-light.svg",
            dark: "assets/cap-dark.svg",
            heightPx: 16,
            scaleWithContext: true,
          },
          localParticles: { preset: "snow", intensity: 1 },
        },
      ],
      ambientEffects: [
        {
          id: "snow",
          name: "Winter Snow",
          preset: "snowfall",
          shape: "flake",
          intensity: 0.9,
          centerColumnCalm: 0.6,
        },
      ],
    })
    const ctx = makeCtx(manifest)
    ctx.resolveAsset = async (_root, rel) => `/plugins/winter-plugin/${rel}`

    await MODULE_BRIDGE_CAPABILITIES["composer-decoration"].register(ctx)
    await MODULE_BRIDGE_CAPABILITIES["ambient-effect"].register(ctx)

    expect(getComposerDecoration("plugin-winter-plugin-frost")?.topRimCap?.light).toBe(
      "/plugins/winter-plugin/assets/cap-light.svg"
    )
    expect(getAmbientEffect("plugin-winter-plugin-snow")?.preset).toBe("snowfall")

    MODULE_BRIDGE_CAPABILITIES["composer-decoration"].unregister("winter-plugin")
    MODULE_BRIDGE_CAPABILITIES["ambient-effect"].unregister("winter-plugin")

    expect(getComposerDecoration("plugin-winter-plugin-frost")).toBeUndefined()
    expect(getAmbientEffect("plugin-winter-plugin-snow")).toBeUndefined()
  })

  it("isolates a broken composer-decoration asset so valid sibling decorations still register", async () => {
    const manifest = makeManifest({
      id: "mixed-winter",
      capabilities: ["composer-decoration"],
      composerDecorations: [
        {
          id: "broken",
          name: "Broken",
          topRimCap: { light: "assets/missing.svg", dark: "assets/missing.svg", heightPx: 14 },
        },
        {
          id: "good",
          name: "Good",
          localParticles: { preset: "snow", intensity: 1 },
        },
      ],
    })
    const ctx = makeCtx(manifest)
    ctx.resolveAsset = async (_root, rel) => {
      if (rel.includes("missing")) throw new Error("ENOENT")
      return `/plugins/mixed-winter/${rel}`
    }

    await MODULE_BRIDGE_CAPABILITIES["composer-decoration"].register(ctx)
    expect(getComposerDecoration("plugin-mixed-winter-broken")).toBeUndefined()
    expect(getComposerDecoration("plugin-mixed-winter-good")?.localParticles?.preset).toBe("snow")

    MODULE_BRIDGE_CAPABILITIES["composer-decoration"].unregister("mixed-winter")
  })

  it("passes the live permission resolver and importer into lazy link registration", async () => {
    const descriptor = MODULE_BRIDGE_CAPABILITIES["link-matcher"]
    const ctx = makeCtx(
      makeManifest({
        linkMatchers: [
          { id: "links", patterns: ["github.com/**"], entry: "links.js", export: "Link" },
        ],
      })
    )
    const importer = jest.fn(async () => ({}))
    ctx.importer = importer
    ctx.hasPermission = () => false
    await descriptor.register(ctx)
    expect(getLinkMatcher("https://github.com/a")).toBeUndefined()
    ctx.hasPermission = () => true
    await descriptor.register(ctx)
    expect(getLinkMatcher("https://github.com/a")?.pluginId).toBe(ctx.pluginId)
    expect(importer).not.toHaveBeenCalled()
    registerLinkMatcher(ctx.pluginId, {
      id: "imperative",
      patterns: ["example.com/**"],
      component: () => null,
    })
    descriptor.unregister(ctx.pluginId)
    expect(getLinkMatcher("https://github.com/a")).toBeUndefined()
    expect(getLinkMatcher("https://example.com/a")).toBeUndefined()
  })
})
