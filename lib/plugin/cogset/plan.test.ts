import { PluginServiceRegistry } from "@/lib/plugin/core/service-registry"

import {
  planCogsetActivation as planActivation,
  type CogsetPlanInput,
  type InstalledPluginView,
} from "./plan"

function plugin(
  id: string,
  overrides: Partial<InstalledPluginView> & { deps?: Record<string, string> } = {}
): InstalledPluginView {
  const { deps, ...rest } = overrides
  return {
    id,
    version: "1.0.0",
    enabled: false,
    manifest: { id, ...(deps ? { dependencies: deps } : {}) },
    ...rest,
  }
}

const notBlocked = () => false

const planCogsetActivation = (
  input: Omit<CogsetPlanInput, "services"> & Partial<Pick<CogsetPlanInput, "services">>
) => planActivation({ services: new PluginServiceRegistry(), ...input })

describe("planCogsetActivation", () => {
  it("enables members and always-on, disables everything else, keeps what already runs", () => {
    const plan = planCogsetActivation({
      members: [{ pluginId: "pdf" }, { pluginId: "office" }],
      alwaysOn: ["web-tools"],
      installed: [
        plugin("pdf", { enabled: true }),
        plugin("office"),
        plugin("web-tools", { enabled: true }),
        plugin("games", { enabled: true }),
        plugin("idle"),
      ],
      isBlocked: notBlocked,
    })
    expect(new Set(plan.target)).toEqual(new Set(["pdf", "office", "web-tools"]))
    expect(plan.enable).toEqual(["office"])
    expect(plan.disable).toEqual(["games"])
    expect(plan.problems).toEqual([])
  })

  it("pulls in required dependencies, enables them first and disables dependents first", () => {
    const plan = planCogsetActivation({
      members: [{ pluginId: "writer" }],
      alwaysOn: [],
      installed: [
        plugin("writer", { deps: { documents: "^1.0.0" } }),
        plugin("documents", { deps: { core: "^1.0.0" } }),
        plugin("core"),
        plugin("app", { enabled: true, deps: { lib: "^1.0.0" } }),
        plugin("lib", { enabled: true }),
      ],
      isBlocked: notBlocked,
    })
    expect(plan.enable).toEqual(["core", "documents", "writer"])
    expect(plan.addedDependencies.sort()).toEqual(["core", "documents"])
    expect(plan.disable).toEqual(["app", "lib"])
  })

  it("reports members that are not installed, respecting optional and always-on", () => {
    const plan = planCogsetActivation({
      members: [{ pluginId: "gone" }, { pluginId: "maybe", optional: true }],
      alwaysOn: ["also-gone"],
      installed: [],
      isBlocked: notBlocked,
    })
    expect(plan.problems).toEqual([
      { pluginId: "gone", action: "enable", ok: false, reason: "not-installed", optional: false },
      { pluginId: "maybe", action: "enable", ok: false, reason: "not-installed", optional: true },
      {
        pluginId: "also-gone",
        action: "enable",
        ok: false,
        reason: "not-installed",
        optional: true,
      },
    ])
  })

  it("blocks a member this host cannot run and its dependents with it", () => {
    const plan = planCogsetActivation({
      members: [{ pluginId: "desktop-only" }, { pluginId: "needs-it" }],
      alwaysOn: [],
      installed: [plugin("desktop-only"), plugin("needs-it", { deps: { "desktop-only": "*" } })],
      isBlocked: (p) => p.id === "desktop-only",
    })
    expect(plan.target).toEqual([])
    expect(plan.problems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pluginId: "desktop-only", reason: "blocked", optional: false }),
        expect.objectContaining({
          pluginId: "needs-it",
          reason: "dependency-missing",
          dependencyId: "desktop-only",
        }),
      ])
    )
  })

  it("reports a missing dependency and a version it cannot satisfy", () => {
    const plan = planCogsetActivation({
      members: [{ pluginId: "a" }, { pluginId: "b" }],
      alwaysOn: [],
      installed: [
        plugin("a", { deps: { nowhere: "^1.0.0" } }),
        plugin("b", { deps: { old: "^2.0.0" } }),
        plugin("old", { version: "1.4.0" }),
      ],
      isBlocked: notBlocked,
    })
    const byId = Object.fromEntries(plan.problems.map((p) => [p.pluginId, p]))
    expect(byId.a).toMatchObject({
      reason: "dependency-missing",
      dependencyId: "nowhere",
      dependencyConstraint: "^1.0.0",
    })
    expect(byId.b).toMatchObject({
      reason: "dependency-version",
      dependencyId: "old",
      dependencyConstraint: "^2.0.0",
      dependencyFound: "1.4.0",
    })
    // Structured fields only: the UI translates them.
    expect(plan.problems.every((problem) => problem.message === undefined)).toBe(true)
    expect(plan.target).toEqual(["old"])
  })

  it("reports a version mismatch but still runs the installed version", () => {
    const plan = planCogsetActivation({
      members: [{ pluginId: "pdf", expectedVersion: "2.0.0" }],
      alwaysOn: [],
      installed: [plugin("pdf", { version: "1.5.0" })],
      isBlocked: notBlocked,
    })
    expect(plan.enable).toEqual(["pdf"])
    expect(plan.problems).toEqual([
      {
        pluginId: "pdf",
        action: "enable",
        ok: false,
        reason: "version-mismatch",
        expectedVersion: "2.0.0",
        installedVersion: "1.5.0",
        optional: false,
      },
    ])
  })

  it("applies member config while keeping the plugin's own secrets, and skips unchanged config", () => {
    const manifest = {
      id: "gh",
      configSchema: { type: "object", properties: { token: { type: "string", secret: true } } },
    }
    const plan = planCogsetActivation({
      members: [
        { pluginId: "gh", config: { org: "acme", token: "from-cogset" } },
        { pluginId: "same", config: { a: 1 } },
      ],
      alwaysOn: [],
      installed: [
        { ...plugin("gh"), manifest, config: { org: "old", token: "mine" } },
        plugin("same", { config: { a: 1 } }),
      ],
      isBlocked: notBlocked,
    })
    expect(plan.configChanges).toEqual([{ pluginId: "gh", config: { org: "acme", token: "mine" } }])
  })

  it("reports dependency cycles", () => {
    const plan = planCogsetActivation({
      members: [{ pluginId: "x" }, { pluginId: "y" }],
      alwaysOn: [],
      installed: [plugin("x", { deps: { y: "*" } }), plugin("y", { deps: { x: "*" } })],
      isBlocked: notBlocked,
    })
    expect(plan.target).toEqual([])
    expect(plan.problems).toEqual([
      expect.objectContaining({ pluginId: "x", reason: "dependency-cycle", cycle: ["x", "y"] }),
      expect.objectContaining({ pluginId: "y", reason: "dependency-cycle", cycle: ["x", "y"] }),
    ])
    expect(plan.problems.every((problem) => problem.dependencyId === undefined)).toBe(true)
  })

  it("reports every unmet dependency of one plugin", () => {
    const plan = planCogsetActivation({
      members: [{ pluginId: "a" }],
      alwaysOn: [],
      installed: [plugin("a", { deps: { one: "^1.0.0", two: "*" } })],
      isBlocked: notBlocked,
    })
    expect(plan.problems.map((p) => [p.reason, p.dependencyId])).toEqual([
      ["dependency-missing", "one"],
      ["dependency-missing", "two"],
    ])
  })

  describe("required services (C01)", () => {
    const AUTH = "auth.feishu"
    const provider = (
      id: string,
      version = "1.0.0",
      overrides: Partial<InstalledPluginView> = {}
    ) =>
      plugin(id, {
        ...overrides,
        manifest: { id, providesServices: { [AUTH]: version }, ...overrides.manifest },
      })
    const consumer = (id: string, overrides: Partial<InstalledPluginView> = {}) =>
      plugin(id, { manifest: { id, requiresServices: { [AUTH]: "^1.0.0" } }, ...overrides })
    /** A registry in which `id` provides the service now. */
    const running = (id: string, version = "1.0.0") => {
      const services = new PluginServiceRegistry()
      services.beginProvider(id, 1, { [AUTH]: version })
      services.publishProvider(id, 1)
      return services
    }
    const select = (
      installed: InstalledPluginView[],
      services?: PluginServiceRegistry,
      extra: Partial<CogsetPlanInput> = {}
    ) =>
      planCogsetActivation({
        members: [{ pluginId: "meetings" }],
        alwaysOn: [],
        installed,
        isBlocked: notBlocked,
        ...(services ? { services } : {}),
        ...extra,
      })

    it("never turns off the only provider, and turns it on when it is off", () => {
      const on = select([consumer("meetings"), provider("feishu-auth", "1.0.0", { enabled: true })])
      expect(on).toMatchObject({ disable: [], problems: [], addedDependencies: ["feishu-auth"] })
      expect(on.enable).toEqual(["meetings"])
      expect(on.serviceProviders.get("meetings")).toEqual([
        { serviceId: AUTH, constraint: "^1.0.0", providerId: "feishu-auth" },
      ])
      const off = select([consumer("meetings"), provider("feishu-auth")])
      // The provider starts first, in a layer of its own.
      expect(off.targetLayers).toEqual([["feishu-auth"], ["meetings"]])
      expect(off.enable).toEqual(["feishu-auth", "meetings"])
    })

    it("brings in what the provider itself requires", () => {
      const plan = select([
        consumer("meetings"),
        provider("feishu-auth", "1.0.0", {
          manifest: { dependencies: { core: "^1.0.0" }, requiresServices: { clock: "*" } },
        }),
        plugin("core"),
        plugin("clock", { manifest: { id: "clock", providesServices: { clock: "2.0.0" } } }),
      ])
      expect(plan.addedDependencies).toEqual(["feishu-auth", "core", "clock"])
      expect(plan.problems).toEqual([])
    })

    it("keeps the one that runs and leaves the others alone", () => {
      const plan = select(
        [
          consumer("meetings"),
          provider("a", "1.0.0", { enabled: true }),
          provider("b", "1.1.0", { enabled: true }),
          provider("c", "1.2.0"),
        ],
        running("b", "1.1.0")
      )
      expect(plan.addedDependencies).toEqual(["b"])
      expect(plan.disable).toEqual(["a"])
      expect(plan.enable).toEqual(["meetings"])
    })

    it("uses a provider the cogset already has instead of adding one", () => {
      const plan = select(
        [consumer("meetings"), provider("mine"), provider("other", "1.0.0", { enabled: true })],
        running("other"),
        { members: [{ pluginId: "meetings" }, { pluginId: "mine" }] }
      )
      expect(plan.addedDependencies).toEqual([])
      expect(plan.disable).toEqual(["other"])
      expect(plan.serviceProviders.get("meetings")![0].providerId).toBe("mine")
    })

    it("leaves a choice between several to the user", () => {
      const plan = select([consumer("meetings"), provider("a"), provider("b")])
      expect(plan.enable).toEqual(["meetings"])
      expect(plan.problems).toEqual([
        {
          pluginId: "meetings",
          action: "enable",
          ok: false,
          reason: "waiting-for-service",
          serviceId: AUTH,
          dependencyConstraint: "^1.0.0",
          serviceProviders: ["a", "b"],
          optional: false,
        },
      ])
    })

    it("needs no plugin for a service the host provides", () => {
      const services = new PluginServiceRegistry()
      services.registerHostProvider("system", { [AUTH]: "1.3.0" })
      const plan = select(
        [consumer("meetings"), provider("a", "1.0.0", { enabled: true })],
        services
      )
      expect(plan.disable).toEqual(["a"])
      expect(plan.problems).toEqual([])
    })

    it("names a missing service and another version, and keeps the plugin on to wait", () => {
      const missing = select([consumer("meetings", { enabled: true })])
      expect(missing.target).toEqual(["meetings"])
      expect(missing.disable).toEqual([])
      expect(missing.problems[0]).toMatchObject({ reason: "waiting-for-service", serviceId: AUTH })

      const old = select([consumer("meetings"), provider("a", "2.0.0", { enabled: true })])
      expect(old.disable).toEqual(["a"])
      expect(old.problems[0]).toMatchObject({ serviceId: AUTH, dependencyFound: "2.0.0" })
    })

    it("does not count a provider this host cannot run", () => {
      const plan = select([consumer("meetings"), provider("a")], undefined, {
        isBlocked: (candidate) => candidate.id === "a",
      })
      expect(plan.target).toEqual(["meetings"])
      expect(plan.problems.map((problem) => problem.reason)).toEqual(["waiting-for-service"])
    })

    it("reports plugins that wait for each other's services", () => {
      const services = (id: string, provides: string, requires: string) =>
        plugin(id, {
          manifest: {
            id,
            providesServices: { [provides]: "1.0.0" },
            requiresServices: { [requires]: "*" },
          },
        })
      const plan = select([services("meetings", "m", "n"), services("other", "n", "m")])
      expect(plan.target).toEqual([])
      expect(plan.problems.map((problem) => problem.reason)).toEqual([
        "dependency-cycle",
        "dependency-cycle",
      ])
    })

    it("turns consumers off before their provider", () => {
      const plan = select(
        [
          plugin("meetings"),
          provider("feishu-auth", "1.0.0", { enabled: true }),
          consumer("calendar", { enabled: true }),
          plugin("solo", { enabled: true }),
          plugin("soft", {
            enabled: true,
            manifest: { id: "soft", optionalServices: { [AUTH]: "*" } },
          }),
        ],
        running("feishu-auth")
      )
      expect(plan.disableLayers.map((layer) => [...layer].sort())).toEqual([
        ["calendar", "soft"],
        ["feishu-auth", "solo"],
      ])
    })
  })

  it("groups the target so that only independent plugins share a layer (C09)", () => {
    const plan = planCogsetActivation({
      members: ["top", "left", "right", "base", "solo"].map((pluginId) => ({ pluginId })),
      alwaysOn: [],
      installed: [
        plugin("top", { deps: { left: "*", right: "*" } }),
        plugin("left", { deps: { base: "*" } }),
        plugin("right", { deps: { base: "*" } }),
        plugin("base"),
        plugin("solo"),
      ],
      isBlocked: notBlocked,
    })
    expect(plan.targetLayers.map((layer) => [...layer].sort())).toEqual([
      ["base", "solo"],
      ["left", "right"],
      ["top"],
    ])
    expect(plan.target).toEqual(plan.targetLayers.flat())
  })

  it("starts a plugin again that is on but did not start", () => {
    const plan = planCogsetActivation({
      members: [{ pluginId: "broken" }, { pluginId: "fine" }],
      alwaysOn: [],
      installed: [
        plugin("broken", { enabled: true, failed: true }),
        plugin("fine", { enabled: true }),
      ],
      isBlocked: notBlocked,
    })
    expect(plan.enable).toEqual(["broken"])
  })
})
