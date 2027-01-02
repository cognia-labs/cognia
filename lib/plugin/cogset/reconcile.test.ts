import type { CogsetRow, CogsetStateRow } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  createCogset,
  deleteCogset,
  getCogset,
  getCogsetState,
  updateCogset,
  updateCogsetState,
} from "@/lib/db/plugin-cogsets"
import { upsertPlugin } from "@/lib/db/plugins"
import { togglePluginEnabled } from "@/lib/plugin/core/toggle-plugin-enabled"
import { PluginServiceRegistry } from "@/lib/plugin/core/service-registry"
import { isUnrecordedConfigWrite } from "./config-writes"
import type { InstalledPluginView } from "./plan"
import {
  activateCogset,
  cogsetActivationTarget,
  cogsetForChangeDuringSwitch,
  CogsetDeletedError,
  type CogsetReconcileDeps,
} from "./reconcile"
import { startCogsetWriteThrough } from "./write-through"

const secretSchema = {
  configSchema: { type: "object", properties: { token: { type: "string", secret: true } } },
}

function world(options: {
  cogsets: CogsetRow[]
  installed: InstalledPluginView[]
  state?: Partial<CogsetStateRow>
  failEnable?: string[]
  failConfig?: string[]
  blocked?: Set<string>
  /** Plugins whose runtime waits once they are on, until a test wakes them. */
  waits?: string[]
}) {
  const cogsets = new Map(options.cogsets.map((row) => [row.id, structuredClone(row)]))
  const installed = new Map(options.installed.map((plugin) => [plugin.id, structuredClone(plugin)]))
  let state: CogsetStateRow = { id: "host", alwaysOn: [], updatedAt: 0, ...options.state }
  const calls: string[] = []
  const services = new PluginServiceRegistry()
  const deps: CogsetReconcileDeps = {
    services,
    transaction: (work) => work(),
    getCogset: async (id) => structuredClone(cogsets.get(id)),
    updateCogset: async (id, patch) => {
      const row = cogsets.get(id)
      if (row) cogsets.set(id, { ...row, ...patch })
    },
    getState: async () => structuredClone(state),
    updateState: async (patch) => {
      state = { ...state, ...patch }
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) delete (state as unknown as Record<string, unknown>)[key]
      }
      return state
    },
    listInstalled: async () => [...installed.values()].map((plugin) => structuredClone(plugin)),
    setEnabled: async (pluginId, next) => {
      calls.push(`${next ? "enable" : "disable"}:${pluginId}`)
      if (next && options.failEnable?.includes(pluginId)) return { ok: false, error: "boom" }
      installed.get(pluginId)!.enabled = next
      installed.get(pluginId)!.waiting = next && !!options.waits?.includes(pluginId)
      return { ok: true }
    },
    applyConfig: async (pluginId, config) => {
      calls.push(`config:${pluginId}`)
      if (options.failConfig?.includes(pluginId)) throw new Error("disk full")
      installed.get(pluginId)!.config = config
    },
    isBlocked: (plugin) => options.blocked?.has(plugin.id) ?? false,
    now: () => 100,
  }
  return { deps, cogsets, installed, calls, services, state: () => state }
}

const cogset = (id: string, members: CogsetRow["members"]): CogsetRow => ({
  id,
  name: id,
  members,
  source: { kind: "manual" },
  createdAt: 1,
  updatedAt: 1,
})

describe("activateCogset", () => {
  it("disables, applies config, then enables, and records the result", async () => {
    const w = world({
      cogsets: [cogset("writing", [{ pluginId: "pdf", config: { dpi: 300 } }])],
      installed: [
        { id: "pdf", version: "1.0.0", enabled: false, manifest: {}, config: { dpi: 72 } },
        { id: "games", version: "1.0.0", enabled: true, manifest: {} },
      ],
    })
    const progress: number[] = []
    const result = await activateCogset("writing", {
      deps: w.deps,
      onProgress: (p) => progress.push(p.done),
    })
    expect(w.calls).toEqual(["disable:games", "config:pdf", "enable:pdf"])
    expect(progress).toEqual([0, 1, 2, 3])
    expect(result.applied.status).toBe("applied")
    expect(w.cogsets.get("writing")!.lastApplied).toEqual(result.applied)
    expect(w.state()).toMatchObject({ appliedCogsetId: "writing", appliedAt: 100 })
  })

  it("saves the outgoing cogset's current config, without secrets, before switching", async () => {
    const w = world({
      cogsets: [cogset("dev", [{ pluginId: "gh" }]), cogset("writing", [{ pluginId: "pdf" }])],
      installed: [
        {
          id: "gh",
          version: "1.0.0",
          enabled: true,
          manifest: secretSchema,
          config: { org: "acme", token: "secret" },
        },
        { id: "pdf", version: "1.0.0", enabled: false, manifest: {} },
      ],
      state: { appliedCogsetId: "dev" },
    })
    await activateCogset("writing", { deps: w.deps })
    expect(w.cogsets.get("dev")!.members).toEqual([{ pluginId: "gh", config: { org: "acme" } }])
  })

  it("lets queued manual changes land before rewriting the outgoing cogset", async () => {
    const w = world({
      cogsets: [cogset("dev", [{ pluginId: "gh" }]), cogset("writing", [{ pluginId: "pdf" }])],
      installed: [
        { id: "gh", version: "1.0.0", enabled: true, manifest: {} },
        { id: "notes", version: "1.0.0", enabled: true, manifest: {} },
        { id: "pdf", version: "1.0.0", enabled: false, manifest: {} },
      ],
      state: { appliedCogsetId: "dev" },
    })
    // The write-through is still adding a manually enabled plugin to "dev".
    w.deps.settleWriteThrough = async () => {
      await w.deps.updateCogset("dev", { members: [{ pluginId: "gh" }, { pluginId: "notes" }] })
    }
    await activateCogset("writing", { deps: w.deps })
    expect(w.cogsets.get("dev")!.members).toEqual([{ pluginId: "gh" }, { pluginId: "notes" }])
  })

  it("marks the cogset partial and keeps going when one plugin fails", async () => {
    const w = world({
      cogsets: [
        cogset("s", [{ pluginId: "a" }, { pluginId: "b", config: { x: 1 } }, { pluginId: "c" }]),
      ],
      installed: [
        { id: "a", version: "1.0.0", enabled: false, manifest: {} },
        { id: "b", version: "1.0.0", enabled: false, manifest: {} },
        { id: "c", version: "1.0.0", enabled: false, manifest: {} },
      ],
      failEnable: ["a"],
      failConfig: ["b"],
    })
    const result = await activateCogset("s", { deps: w.deps })
    expect(result.applied.status).toBe("partial")
    expect(result.applied.outcomes).toEqual(
      expect.arrayContaining([
        { pluginId: "a", action: "enable", ok: false, reason: "enable-failed", message: "boom" },
        expect.objectContaining({
          pluginId: "b",
          action: "config",
          ok: false,
          reason: "config-failed",
        }),
        // b's config did not apply: it does not start on its old values.
        { pluginId: "b", action: "enable", ok: false, reason: "config-failed" },
        { pluginId: "c", action: "enable", ok: true },
      ])
    )
    expect(w.installed.get("b")!.enabled).toBe(false)
    expect(w.calls).not.toContain("enable:b")
    expect(w.installed.get("c")!.enabled).toBe(true)
  })

  it("holds back what requires a member whose config failed, and only that", async () => {
    const w = world({
      cogsets: [
        cogset("s", [
          { pluginId: "base", config: { endpoint: "NEW" } },
          { pluginId: "addon" },
          { pluginId: "solo" },
        ]),
      ],
      installed: [
        { id: "base", version: "1.0.0", enabled: false, manifest: {}, config: { endpoint: "OLD" } },
        {
          id: "addon",
          version: "1.0.0",
          enabled: false,
          manifest: { dependencies: { base: "^1.0.0" } },
        },
        { id: "solo", version: "1.0.0", enabled: false, manifest: {} },
      ],
      failConfig: ["base"],
    })
    const result = await activateCogset("s", { deps: w.deps })
    expect(result.applied.outcomes).toEqual(
      expect.arrayContaining([
        { pluginId: "base", action: "enable", ok: false, reason: "config-failed" },
        {
          pluginId: "addon",
          action: "enable",
          ok: false,
          reason: "dependency-config-failed",
          dependencyId: "base",
        },
        { pluginId: "solo", action: "enable", ok: true },
      ])
    )
    expect(w.calls.filter((call) => call.startsWith("enable:"))).toEqual(["enable:solo"])
  })

  it("keeps a member's target config after a failed switch, so the next switch tries it again", async () => {
    const w = world({
      cogsets: [
        cogset("a", [{ pluginId: "svc", config: { endpoint: "OLD" } }]),
        cogset("b", [{ pluginId: "svc", config: { endpoint: "NEW" } }]),
      ],
      installed: [
        { id: "svc", version: "1.0.0", enabled: true, manifest: {}, config: { endpoint: "OLD" } },
      ],
      state: { appliedCogsetId: "a" },
      failConfig: ["svc"],
    })
    await activateCogset("b", { deps: w.deps })
    expect(w.installed.get("svc")!.config).toEqual({ endpoint: "OLD" })

    await activateCogset("a", { deps: w.deps })
    // Switching away did not overwrite b's intent with the values it never got.
    expect(w.cogsets.get("b")!.members[0].config).toEqual({ endpoint: "NEW" })

    w.calls.length = 0
    await activateCogset("b", { deps: w.deps })
    expect(w.calls).toContain("config:svc")
  })

  describe("a running dependency whose config failed (I01)", () => {
    const needs = (...ids: string[]) => ({
      dependencies: Object.fromEntries(ids.map((id) => [id, "^1.0.0"])),
    })
    // `base` and `mid` already run; `addon` and `solo` are new in this cogset.
    const run = async (failConfig: string[]) => {
      const w = world({
        cogsets: [
          cogset("s", [
            { pluginId: "base", config: { endpoint: "NEW" } },
            { pluginId: "mid" },
            { pluginId: "addon" },
            { pluginId: "direct" },
            { pluginId: "solo" },
          ]),
        ],
        installed: [
          {
            id: "base",
            version: "1.0.0",
            enabled: true,
            manifest: {},
            config: { endpoint: "OLD" },
          },
          { id: "mid", version: "1.0.0", enabled: true, manifest: needs("base") },
          { id: "addon", version: "1.0.0", enabled: false, manifest: needs("mid") },
          { id: "direct", version: "1.0.0", enabled: false, manifest: needs("base") },
          { id: "solo", version: "1.0.0", enabled: false, manifest: {} },
        ],
        failConfig,
      })
      const progress: Array<[number, number]> = []
      const result = await activateCogset("s", {
        deps: w.deps,
        onProgress: (p) => progress.push([p.done, p.total]),
      })
      return { w, result, progress }
    }

    it("starts nothing on top of it, through a plugin that keeps running included", async () => {
      const { w, result, progress } = await run(["base"])
      expect(w.calls).toEqual(["config:base", "enable:solo"])
      const held = { action: "enable", ok: false, reason: "dependency-config-failed" }
      expect(result.applied.outcomes).toEqual(
        expect.arrayContaining([
          { pluginId: "mid", action: "keep", ok: true },
          { pluginId: "direct", ...held, dependencyId: "base" },
          // `mid` runs, but on the values `base` was not given.
          { pluginId: "addon", ...held, dependencyId: "base" },
          { pluginId: "solo", action: "enable", ok: true },
        ])
      )
      expect(w.installed.get("base")!.enabled).toBe(true)
      expect(w.installed.get("mid")!.enabled).toBe(true)
      expect(progress.at(-1)).toEqual([4, 4])
    })

    it("starts them once its config applies", async () => {
      const { w, result } = await run([])
      expect(result.applied.status).toBe("applied")
      expect(w.calls.filter((call) => call.startsWith("enable:")).sort()).toEqual([
        "enable:addon",
        "enable:direct",
        "enable:solo",
      ])
    })
  })

  describe("a member that never got the cogset's config (I02)", () => {
    const OLD = { endpoint: "OLD" }
    const NEW = { endpoint: "NEW" }
    const target = (w: ReturnType<typeof world>, id = "base") =>
      w.cogsets.get("b")!.members.find((member) => member.pluginId === id)

    it("keeps its target config through a platform block, and applies it once supported", async () => {
      const blocked = new Set(["base"])
      const w = world({
        cogsets: [
          cogset("a", [{ pluginId: "base", config: OLD }]),
          cogset("b", [{ pluginId: "base", config: NEW }]),
        ],
        installed: [{ id: "base", version: "1.0.0", enabled: false, manifest: {}, config: OLD }],
        state: { appliedCogsetId: "a" },
        blocked,
      })
      const result = await activateCogset("b", { deps: w.deps })
      expect(result.applied.configNotApplied).toEqual(["base"])
      await activateCogset("a", { deps: w.deps })
      expect(target(w)?.config).toEqual(NEW)

      blocked.clear()
      const supported = await activateCogset("b", { deps: w.deps })
      expect(w.installed.get("base")).toMatchObject({ enabled: true, config: NEW })
      expect(supported.applied).not.toHaveProperty("configNotApplied")
      // From here on it is this cogset's own config, and is captured as usual.
      w.installed.get("base")!.config = { endpoint: "EDITED" }
      await activateCogset("a", { deps: w.deps })
      expect(target(w)?.config).toEqual({ endpoint: "EDITED" })
    })

    it.each([
      ["missing", { dependencies: { gone: "^1.0.0" } }, []],
      ["at another version", { dependencies: { lib: "^2.0.0" } }, ["lib"]],
      ["part of a loop", { dependencies: { base: "^1.0.0" } }, []],
    ])("keeps its target config when its dependency is %s", async (_case, manifest, extra) => {
      const w = world({
        cogsets: [cogset("a", []), cogset("b", [{ pluginId: "base", config: NEW }])],
        installed: [
          { id: "base", version: "1.0.0", enabled: false, manifest, config: OLD },
          ...extra.map((id) => ({ id, version: "1.0.0", enabled: false, manifest: {} })),
        ],
      })
      await activateCogset("b", { deps: w.deps })
      await activateCogset("a", { deps: w.deps })
      expect(target(w)?.config).toEqual(NEW)
    })

    it("still captures members that have it: held back at enable time, or added later", async () => {
      const w = world({
        cogsets: [
          cogset("a", []),
          cogset("b", [
            { pluginId: "base", config: NEW },
            { pluginId: "addon", config: { mode: "x" } },
          ]),
        ],
        installed: [
          { id: "base", version: "1.0.0", enabled: false, manifest: {}, config: OLD },
          {
            id: "addon",
            version: "1.0.0",
            enabled: false,
            manifest: { dependencies: { base: "^1.0.0" } },
            // Already what the cogset asks for, so there was no config step.
            config: { mode: "x" },
          },
          { id: "late", version: "1.0.0", enabled: true, manifest: {}, config: { l: 1 } },
        ],
        failConfig: ["base"],
      })
      const result = await activateCogset("b", { deps: w.deps })
      expect(result.applied.configNotApplied).toEqual(["base"])
      w.installed.get("addon")!.config = { mode: "y" }
      await w.deps.updateCogset("b", {
        members: [...w.cogsets.get("b")!.members, { pluginId: "late" }],
      })
      await activateCogset("a", { deps: w.deps })
      expect(target(w)?.config).toEqual(NEW)
      expect(target(w, "addon")?.config).toEqual({ mode: "y" })
      expect(target(w, "late")?.config).toEqual({ l: 1 })
    })

    it("keeps what the user saved for it while the cogset was applied", async () => {
      const w = world({
        cogsets: [cogset("a", []), cogset("b", [{ pluginId: "base", config: NEW }])],
        installed: [{ id: "base", version: "1.0.0", enabled: true, manifest: {}, config: OLD }],
        failConfig: ["base"],
      })
      let save: (id: string, config: Record<string, unknown>) => void = () => undefined
      const writeThrough = startCogsetWriteThrough({
        ...w.deps,
        updateState: w.deps.updateState,
        subscribeIntent: () => () => undefined,
        subscribeConfig: (listener) => {
          save = listener
          return () => undefined
        },
        getPluginManifest: async (id) => w.installed.get(id)?.manifest,
        cogsetDuringSwitch: cogsetForChangeDuringSwitch,
        isUnrecordedConfigWrite,
      })
      w.deps.settleWriteThrough = writeThrough.settled
      await activateCogset("b", { deps: w.deps })
      w.installed.get("base")!.config = { endpoint: "MINE" }
      save("base", { endpoint: "MINE" })
      await activateCogset("a", { deps: w.deps })
      expect(target(w)?.config).toEqual({ endpoint: "MINE" })
      writeThrough.stop()
    })
  })

  it("stays applied when only optional members are missing", async () => {
    const w = world({
      cogsets: [cogset("s", [{ pluginId: "gone", optional: true }, { pluginId: "a" }])],
      installed: [{ id: "a", version: "1.0.0", enabled: true, manifest: {} }],
    })
    const result = await activateCogset("s", { deps: w.deps })
    expect(result.applied.status).toBe("applied")
    expect(result.applied.outcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pluginId: "gone", reason: "not-installed", optional: true }),
        { pluginId: "a", action: "keep", ok: true },
      ])
    )
  })

  it("serializes activations and reports what it is doing", async () => {
    const w = world({
      cogsets: [cogset("a", [{ pluginId: "p" }]), cogset("b", [])],
      installed: [{ id: "p", version: "1.0.0", enabled: false, manifest: {} }],
    })
    let seenDuring: { target: string | null; toggles: string | null } | undefined
    const slow = { ...w.deps }
    slow.setEnabled = async (id, next) => {
      seenDuring ??= {
        target: cogsetActivationTarget(),
        toggles: cogsetForChangeDuringSwitch("p", "toggle"),
      }
      await new Promise((resolve) => setTimeout(resolve, 5))
      return w.deps.setEnabled(id, next)
    }
    const first = activateCogset("a", { deps: slow })
    const second = activateCogset("b", { deps: slow })
    await Promise.all([first, second])
    expect(w.calls).toEqual(["enable:p", "disable:p"])
    expect(seenDuring).toEqual({ target: "a", toggles: "a" })
    expect(cogsetActivationTarget()).toBeNull()
    expect(cogsetForChangeDuringSwitch("p", "toggle")).toBeNull()
  })

  it("refuses a cogset that does not exist and keeps the queue usable", async () => {
    const w = world({ cogsets: [cogset("ok", [])], installed: [] })
    await expect(activateCogset("missing", { deps: w.deps })).rejects.toThrow(
      "Cogset missing does not exist"
    )
    await expect(activateCogset("ok", { deps: w.deps })).resolves.toMatchObject({ cogsetId: "ok" })
  })
})

describe("a plugin that is on but waits for a service (C02)", () => {
  const AUTH = "auth.feishu"
  const needsAuth = { requiresServices: { [AUTH]: "^1.0.0" } }
  const off = (id: string, manifest: Record<string, unknown> = {}): InstalledPluginView => ({
    id,
    version: "1.0.0",
    enabled: false,
    manifest,
  })

  it("is its own outcome, never applied, and carries the service it waits for", async () => {
    const w = world({
      cogsets: [
        cogset("s", [{ pluginId: "meetings" }, { pluginId: "notes" }, { pluginId: "solo" }]),
      ],
      installed: [
        off("meetings", needsAuth),
        off("notes", { dependencies: { meetings: "*" } }),
        off("solo"),
      ],
      waits: ["meetings", "notes"],
    })
    const { applied } = await activateCogset("s", { deps: w.deps })
    expect(applied.status).toBe("partial")
    const waiting = { action: "enable", ok: false, reason: "waiting-for-service", serviceId: AUTH }
    expect(applied.outcomes).toEqual([
      { pluginId: "meetings", ...waiting, dependencyConstraint: "^1.0.0", optional: false },
      { pluginId: "solo", action: "enable", ok: true },
      // It waits behind a plugin that waits, for the same service.
      {
        pluginId: "notes",
        ...waiting,
        dependencyId: "meetings",
        dependencyConstraint: "^1.0.0",
        optional: false,
      },
    ])
    expect(w.calls).toEqual(expect.arrayContaining(["enable:meetings", "enable:notes"]))
  })

  it("is reported for a plugin that was on already, and not for an optional member", async () => {
    const w = world({
      cogsets: [cogset("s", [{ pluginId: "meetings" }, { pluginId: "maybe", optional: true }])],
      installed: [
        { ...off("meetings", needsAuth), enabled: true, waiting: true },
        off("maybe", needsAuth),
      ],
      waits: ["maybe"],
    })
    const { applied } = await activateCogset("s", { deps: w.deps })
    expect(applied.outcomes).toEqual([
      expect.objectContaining({ pluginId: "meetings", action: "keep", ok: false, optional: false }),
      expect.objectContaining({ pluginId: "maybe", action: "enable", ok: false, optional: true }),
    ])
  })

  it("is not reported once the service arrived during the switch", async () => {
    const w = world({
      cogsets: [cogset("s", [{ pluginId: "meetings" }, { pluginId: "other" }])],
      installed: [off("meetings", needsAuth), off("other", { dependencies: { meetings: "*" } })],
      waits: ["meetings"],
    })
    const setEnabled = w.deps.setEnabled
    w.deps.setEnabled = async (id, next) => {
      const result = await setEnabled(id, next)
      // The manager wakes the consumer as part of starting the provider.
      if (id === "other") w.installed.get("meetings")!.waiting = false
      return result
    }
    const { plan, applied } = await activateCogset("s", { deps: w.deps })
    expect(plan.problems).toHaveLength(1)
    expect(applied.status).toBe("applied")
  })
})

describe("a required plugin that does not start (C07)", () => {
  const needs = (...ids: string[]) => ({
    dependencies: Object.fromEntries(ids.map((id) => [id, "^1.0.0"])),
  })
  const view = (id: string, manifest: Record<string, unknown> = {}, enabled = false) => ({
    id,
    version: "1.0.0",
    enabled,
    manifest,
  })

  it("holds back what requires it, names it, and lets the rest go on", async () => {
    const w = world({
      cogsets: [
        cogset(
          "s",
          ["a", "b", "mid", "top", "solo"].map((pluginId) => ({ pluginId }))
        ),
      ],
      installed: [
        view("a"),
        view("b", needs("a")),
        view("mid", needs("a"), true),
        view("top", needs("mid")),
        view("solo"),
      ],
      failEnable: ["a"],
    })
    const progress: number[] = []
    const { applied } = await activateCogset("s", {
      deps: w.deps,
      onProgress: (p) => progress.push(p.done),
    })
    expect(w.calls.sort()).toEqual(["enable:a", "enable:solo"])
    const held = { action: "enable", ok: false, reason: "dependency-failed", dependencyId: "a" }
    expect(applied.outcomes).toEqual(
      expect.arrayContaining([
        { pluginId: "a", action: "enable", ok: false, reason: "enable-failed", message: "boom" },
        { pluginId: "b", ...held },
        { pluginId: "top", ...held },
        { pluginId: "mid", action: "keep", ok: true },
        { pluginId: "solo", action: "enable", ok: true },
      ])
    )
    expect(progress.at(-1)).toBe(4)
  })

  it("counts the provider of a required service, unless another one runs", async () => {
    const run = async (hostArrives: boolean) => {
      const w = world({
        cogsets: [cogset("s", [{ pluginId: "user" }])],
        installed: [
          view("user", { requiresServices: { auth: "^1.0.0" } }),
          view("auth", { providesServices: { auth: "1.0.0" } }),
        ],
        failEnable: ["auth"],
      })
      const setEnabled = w.deps.setEnabled
      w.deps.setEnabled = async (id, next) => {
        const result = await setEnabled(id, next)
        if (id === "auth" && hostArrives) w.services.registerHostProvider("sys", { auth: "1.1.0" })
        return result
      }
      return { w, applied: (await activateCogset("s", { deps: w.deps })).applied }
    }
    const without = await run(false)
    expect(without.w.calls).toEqual(["enable:auth"])
    expect(without.applied.outcomes).toContainEqual({
      pluginId: "user",
      action: "enable",
      ok: false,
      reason: "dependency-failed",
      dependencyId: "auth",
    })
    const replaced = await run(true)
    expect(replaced.w.calls).toEqual(["enable:auth", "enable:user"])
  })
})

describe("plugins that do not rely on each other (C09)", () => {
  it("go a few at a time, each after what it requires", async () => {
    const ids = Array.from({ length: 20 }, (_, index) => `p${index}`)
    const w = world({
      cogsets: [
        cogset("s", [
          { pluginId: "base", config: { x: 1 } },
          ...ids.map((pluginId) => ({ pluginId })),
        ]),
      ],
      installed: [
        ...["base", ...ids].map((id) => ({
          id,
          version: "1.0.0",
          enabled: false,
          manifest: id === "base" ? {} : { dependencies: { base: "*" } },
        })),
        ...["app", "lib"].map((id) => ({
          id,
          version: "1.0.0",
          enabled: true,
          manifest: id === "app" ? { dependencies: { lib: "*" } } : {},
        })),
      ],
    })
    let inFlight = 0
    let peak = 0
    const spans: string[] = []
    const setEnabled = w.deps.setEnabled
    w.deps.setEnabled = async (id, next) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      spans.push(`start:${id}`)
      await new Promise((resolve) => setTimeout(resolve, 2))
      const result = await setEnabled(id, next)
      spans.push(`end:${id}`)
      inFlight -= 1
      return result
    }
    const { applied } = await activateCogset("s", { deps: w.deps })
    expect(applied.status).toBe("applied")
    expect(peak).toBe(4)
    expect(spans.slice(0, 6)).toEqual([
      "start:app",
      "end:app",
      "start:lib",
      "end:lib",
      "start:base",
      "end:base",
    ])
  })
})

describe("what the user changes while a switch runs (C08)", () => {
  function recorded(w: ReturnType<typeof world>) {
    let edit: (id: string, config: Record<string, unknown>) => void = () => undefined
    let toggle: (change: {
      pluginId: string
      intent: "enabled" | "disabled"
      reason: string
    }) => void = () => undefined
    const handle = startCogsetWriteThrough({
      ...w.deps,
      updateState: w.deps.updateState,
      subscribeIntent: (listener) => {
        toggle = listener
        return () => undefined
      },
      subscribeConfig: (listener) => {
        edit = listener
        return () => undefined
      },
      getPluginManifest: async (id) => w.installed.get(id)?.manifest,
      cogsetDuringSwitch: cogsetForChangeDuringSwitch,
      isUnrecordedConfigWrite,
    })
    w.deps.settleWriteThrough = handle.settled
    const applyConfig = w.deps.applyConfig
    w.deps.applyConfig = async (id, config) => {
      await applyConfig(id, config)
      edit(id, config)
    }
    return {
      handle,
      toggle: (pluginId: string, intent: "enabled" | "disabled") =>
        toggle({ pluginId, intent, reason: "manual" }),
      edit: (id: string, config: Record<string, unknown>) => {
        w.installed.get(id)!.config = config
        edit(id, config)
      },
    }
  }
  const members = (w: ReturnType<typeof world>, id: string) =>
    Object.fromEntries(w.cogsets.get(id)!.members.map((member) => [member.pluginId, member.config]))

  it("lands in the cogset it belongs to, and the switch's own writes in neither", async () => {
    const on = (id: string, config: Record<string, unknown>) => ({
      id,
      version: "1.0.0",
      enabled: true,
      manifest: {},
      config,
    })
    const w = world({
      cogsets: [
        cogset("a", [{ pluginId: "both" }, { pluginId: "shared" }, { pluginId: "leaving" }]),
        cogset("b", [
          { pluginId: "both", config: { v: "b" } },
          { pluginId: "shared" },
          { pluginId: "new" },
        ]),
      ],
      installed: [
        on("both", { v: "a" }),
        on("shared", { s: 1 }),
        on("leaving", { l: 1 }),
        { ...on("new", {}), enabled: false },
        on("extra", {}),
      ],
      state: { appliedCogsetId: "a" },
    })
    const user = recorded(w)
    const setEnabled = w.deps.setEnabled
    w.deps.setEnabled = async (id, next) => {
      if (id === "leaving") {
        // `both` still has a's config here; b's comes in the next step.
        user.edit("both", { v: "a", mine: 1 })
        user.edit("leaving", { l: 2 })
        user.edit("shared", { s: 2 })
      }
      if (id === "new") {
        user.edit("both", { v: "b", mine: 2 })
        user.toggle("extra", "enabled")
      }
      return setEnabled(id, next)
    }
    await activateCogset("b", { deps: w.deps })
    await user.handle.settled()
    expect(members(w, "a")).toEqual({
      both: { v: "a", mine: 1 },
      shared: { s: 1 },
      leaving: { l: 2 },
    })
    expect(members(w, "b")).toEqual({
      both: { v: "b", mine: 2 },
      shared: { s: 2 },
      new: undefined,
      extra: undefined,
    })
  })
})

jest.mock("@/lib/plugin/core/toggle-plugin-enabled", () => ({
  togglePluginEnabled: jest.fn(async () => ({ ok: true })),
}))
jest.mock("@/lib/plugin/core/apply-plugin-config", () => ({ applyPluginConfig: jest.fn() }))
jest.mock("@/lib/plugin/core/runtime-compatibility", () => ({
  collectPluginRuntimeProfileDiagnostics: () => [],
}))
jest.mock("@/lib/plugin/character-pack/platform-availability", () => ({
  currentRuntimeProfile: () => "desktop",
}))

describe("host switch projection", () => {
  const fixture = createDbTestFixture({ seeded: false })
  beforeAll(fixture.initialize)
  afterAll(fixture.dispose)
  it("turns off live automatic plugins outside the selection and keeps matching automatic ownership", async () => {
    for (const [id, intent, actual] of [
      ["inside", "auto", "active"],
      ["outside", "auto", "active"],
      ["waiting", "auto", "waiting"],
      ["disabled", "disabled", "inactive"],
      ["wake", "auto", "inactive"],
    ] as const) {
      await upsertPlugin({
        id,
        name: id,
        version: "1.0.0",
        type: "frontend",
        source: "local",
        path: "/" + id,
        manifest: { id },
        enabled: false,
        lifecycle: { intent, actual, revision: 1, updatedAt: 1 },
      })
    }
    const desired = await createCogset({
      name: "Next",
      members: [{ pluginId: "inside" }, { pluginId: "wake" }],
      source: { kind: "manual" },
    })
    const { plan } = await activateCogset(desired.id)
    expect(plan.enable).toEqual(["wake"])
    expect(plan.disable.sort()).toEqual(["outside", "waiting"])
    expect(togglePluginEnabled).toHaveBeenCalledTimes(3)
    expect(togglePluginEnabled).not.toHaveBeenCalledWith("inside", true, "cogset")
    expect(togglePluginEnabled).toHaveBeenCalledWith("waiting", false, "cogset")
  })

  const upsert = (id: string, extra: Record<string, unknown> = {}) =>
    upsertPlugin({
      id,
      name: id,
      version: "1.0.0",
      type: "frontend",
      source: "local",
      path: "/" + id,
      manifest: { id },
      enabled: false,
      ...extra,
    })

  it("leaves nothing applied when the cogset is deleted during the switch (C04)", async () => {
    await upsert("c04")
    const before = await createCogset({ name: "Before", members: [], source: { kind: "manual" } })
    const doomed = await createCogset({
      name: "Doomed",
      members: [{ pluginId: "c04" }],
      source: { kind: "manual" },
    })
    await updateCogsetState({ appliedCogsetId: before.id, appliedAt: 1 })
    jest.mocked(togglePluginEnabled).mockImplementation(async (id) => {
      if (id === "c04") await deleteCogset(doomed.id)
      return { ok: true }
    })
    const error = await activateCogset(doomed.id).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(CogsetDeletedError)
    expect((error as CogsetDeletedError).outcomes).toContainEqual({
      pluginId: "c04",
      action: "enable",
      ok: true,
    })
    const state = await getCogsetState()
    expect(state).not.toHaveProperty("appliedCogsetId")
    expect(state).not.toHaveProperty("appliedAt")
    expect(await getCogset(doomed.id)).toBeUndefined()
    // The queue goes on, and the cogset that should run can be activated.
    await expect(activateCogset(before.id)).resolves.toMatchObject({ cogsetId: before.id })
  })

  it("does not claim config that was asked for while the switch ran (C04)", async () => {
    await upsert("edited", { config: { v: 1 } })
    const row = await createCogset({
      name: "Edited",
      members: [{ pluginId: "edited", config: { v: 1 } }],
      source: { kind: "manual" },
    })
    jest.mocked(togglePluginEnabled).mockImplementation(async (id) => {
      if (id === "edited")
        await updateCogset(row.id, { members: [{ pluginId: "edited", config: { v: 2 } }] })
      return { ok: true }
    })
    const { applied } = await activateCogset(row.id)
    expect(applied.configNotApplied).toEqual(["edited"])
    expect((await getCogset(row.id))!.lastApplied).toEqual(applied)
  })
})
