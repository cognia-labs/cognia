import type {
  CogpackManifest,
  CogpackMember,
  CogsetMember,
  CogsetRow,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import { planCogsetActivation, type InstalledPluginView } from "@/lib/plugin/cogset/plan"
import { PluginServiceRegistry } from "@/lib/plugin/core/service-registry"

import {
  importedCogsetMembers,
  leftOutCogpackMembers,
  previewImportedCogset,
  selectedCogpackInstalls,
} from "./effective-plan"
import type { CogpackImportMemberPlan, CogpackImportPlan } from "./import"
import { diffCogpackUpdate } from "./update-diff"

const member = (id: string, version: string, config?: Record<string, unknown>): CogpackMember => ({
  id,
  name: id,
  version,
  optional: false,
  source: { kind: "github", owner: "a", repo: id, commit: "0".repeat(40) },
  ...(config ? { config } : {}),
})

const plugin = (
  id: string,
  version: string,
  dependencies: Record<string, string> = {},
  enabled = true
): InstalledPluginView => ({ id, version, enabled, manifest: { id, dependencies } })

/** A 2.0.0 cogpack over what is installed, updating `cogset` when there is one. */
function plan(input: {
  members: Array<{ member: CogpackMember; dependencies?: Record<string, string> }>
  installed: InstalledPluginView[]
  previous?: CogpackMember[]
  cogset?: CogsetMember[]
  alwaysOn?: string[]
}) {
  const installed = new Map(input.installed.map((view) => [view.id, view]))
  const members = input.members.map(({ member: item, dependencies }) => {
    const now = installed.get(item.id)
    const status = !now ? "new" : now.version === item.version ? "same" : "different-version"
    return {
      member: item,
      status,
      ...(now ? { installedVersion: now.version } : {}),
      manifest: { id: item.id, dependencies: dependencies ?? {} },
      installByDefault: status !== "same",
      install: async () => undefined,
    } as unknown as CogpackImportMemberPlan
  })
  const manifest = { members: input.members.map((entry) => entry.member) } as CogpackManifest
  const result = {
    inspected: { manifest },
    members,
    activation: {
      installed: input.installed,
      alwaysOn: input.alwaysOn ?? [],
      isBlocked: () => false,
      services: new PluginServiceRegistry(),
    },
    ...(input.previous
      ? {
          update: {
            entries: diffCogpackUpdate({ members: input.previous } as CogpackManifest, manifest, {
              members: input.cogset ?? [],
            } as unknown as CogsetRow),
          },
        }
      : {}),
  }
  return result as unknown as CogpackImportPlan
}

const review = (mode: "new" | "update", ...useNext: string[]) => ({
  mode,
  useNext: new Set(useNext),
})
const none = new Map<string, boolean>()

describe("one version for the install, the config and the pin (I03)", () => {
  const edited = () =>
    plan({
      members: [{ member: member("item", "2.0.0", { x: 1 }) }],
      installed: [plugin("item", "1.0.0")],
      previous: [member("item", "1.0.0", { x: 1 })],
      cogset: [{ pluginId: "item", expectedVersion: "1.0.0", config: { x: 5 } }],
    })
  const outcome = (
    p: CogpackImportPlan,
    r: ReturnType<typeof review>,
    picked: ReadonlyMap<string, boolean> = none
  ) => {
    const install = selectedCogpackInstalls(p, r, picked)
    return { install: [...install], members: importedCogsetMembers(p, { ...r, install }) }
  }

  it("keeps a locally edited member at its version, its config and its pin", () => {
    expect(outcome(edited(), review("update"))).toEqual({
      install: [],
      members: [{ pluginId: "item", expectedVersion: "1.0.0", config: { x: 5 } }],
    })
  })

  it("takes all three from the new version when the user asks for it", () => {
    expect(outcome(edited(), review("update", "item"))).toEqual({
      install: ["item"],
      members: [{ pluginId: "item", expectedVersion: "2.0.0", config: { x: 1 } }],
    })
  })

  it("installs the new version under the local config when only the install is ticked", () => {
    expect(outcome(edited(), review("update"), new Map([["item", true]]))).toEqual({
      install: ["item"],
      members: [{ pluginId: "item", expectedVersion: "2.0.0", config: { x: 5 } }],
    })
  })

  it("pins the installed version when the new config is taken without the install", () => {
    expect(outcome(edited(), review("update", "item"), new Map([["item", false]]))).toEqual({
      install: [],
      members: [{ pluginId: "item", expectedVersion: "1.0.0", config: { x: 1 } }],
    })
  })

  it("ignores the earlier import for a new cogset", () => {
    expect(outcome(edited(), review("new"))).toEqual({
      install: ["item"],
      members: [{ pluginId: "item", expectedVersion: "2.0.0", config: { x: 1 } }],
    })
  })

  it("leaves out a member the user removed, until it is asked back", () => {
    const removed = plan({
      members: [{ member: member("gone", "2.0.0") }, { member: member("kept", "2.0.0") }],
      installed: [plugin("gone", "1.0.0"), plugin("kept", "1.0.0")],
      previous: [member("gone", "1.0.0"), member("kept", "1.0.0")],
      cogset: [{ pluginId: "kept", expectedVersion: "1.0.0" }],
    })
    expect(leftOutCogpackMembers(removed, review("update"))).toEqual(new Set(["gone"]))
    // An install tick alone does not bring it back.
    expect(outcome(removed, review("update"), new Map([["gone", true]]))).toEqual({
      install: ["kept"],
      members: [{ pluginId: "kept", expectedVersion: "2.0.0" }],
    })
    expect(outcome(removed, review("update", "gone"))).toEqual({
      install: ["gone", "kept"],
      members: [
        { pluginId: "gone", expectedVersion: "2.0.0" },
        { pluginId: "kept", expectedVersion: "2.0.0" },
      ],
    })
    expect(leftOutCogpackMembers(removed, review("new")).size).toBe(0)
  })

  it("installs an edited member that is not installed: there is no version to keep", () => {
    const p = plan({
      members: [{ member: member("item", "2.0.0") }],
      installed: [],
      previous: [member("item", "1.0.0")],
      cogset: [{ pluginId: "item", expectedVersion: "1.0.0", config: { x: 5 } }],
    })
    expect(outcome(p, review("update"))).toEqual({
      install: ["item"],
      members: [{ pluginId: "item", expectedVersion: "2.0.0", config: { x: 5 } }],
    })
  })

  it("pins what is there: the version another update installed, and none for an unpinned member", () => {
    const p = plan({
      members: [{ member: member("moved", "2.0.0") }, { member: member("free", "2.0.0") }],
      installed: [plugin("moved", "2.0.0"), plugin("free", "1.0.0")],
      previous: [member("moved", "1.0.0")],
      cogset: [
        { pluginId: "moved", expectedVersion: "1.0.0", config: { x: 5 } },
        { pluginId: "free" },
      ],
    })
    expect(outcome(p, review("update")).members).toEqual([
      { pluginId: "free" },
      { pluginId: "moved", expectedVersion: "2.0.0", config: { x: 5 } },
    ])
  })

  it("keeps the pin of a member whose install failed", () => {
    const p = edited()
    const install = new Set(["item"])
    const pin = (r: ReturnType<typeof review>) =>
      importedCogsetMembers(p, { ...r, install }, new Set())[0].expectedVersion
    // The old version is still installed; the cogset the user edited names it.
    expect(pin(review("update"))).toBe("1.0.0")
    // The cogpack's member keeps asking for the version it could not get.
    expect(pin(review("update", "item"))).toBe("2.0.0")
  })
})

describe("what switching to the import turns off (I04)", () => {
  /** The disable list of the real activation, once the ticked packages are installed. */
  function afterInstall(
    p: CogpackImportPlan,
    installed: InstalledPluginView[],
    selection: ReturnType<typeof review> & { install: Set<string> }
  ) {
    const landed = new Map(installed.map((view) => [view.id, view]))
    for (const item of p.members)
      if (selection.install.has(item.member.id))
        landed.set(item.member.id, {
          id: item.member.id,
          version: item.member.version,
          enabled: landed.get(item.member.id)?.enabled ?? false,
          manifest: item.manifest as unknown as Record<string, unknown>,
        })
    return planCogsetActivation({
      members: importedCogsetMembers(p, selection),
      alwaysOn: [],
      installed: [...landed.values()],
      isBlocked: () => false,
      services: new PluginServiceRegistry(),
    }).disable
  }

  it.each([
    ["adds a dependency", {}, { base: "^1.0.0" }, [], ["base"]],
    ["drops a dependency", { base: "^1.0.0" }, {}, ["base"], []],
    // The member itself cannot run then, so it is what goes off.
    ["asks for a version that is not here", {}, { base: "^9.0.0" }, ["item"], ["base"]],
  ])("follows the ticks when the new version %s", (_name, before, after, ticked, unticked) => {
    const installed = [plugin("item", "1.0.0", before), plugin("base", "1.0.0")]
    const p = plan({
      members: [{ member: member("item", "2.0.0"), dependencies: after }],
      installed,
    })
    const on = { ...review("new"), install: new Set(["item"]) }
    const off = { ...review("new"), install: new Set<string>() }
    expect(previewImportedCogset(p, on).turnsOff).toEqual(afterInstall(p, installed, on))
    expect(previewImportedCogset(p, off).turnsOff).toEqual(afterInstall(p, installed, off))
    expect(previewImportedCogset(p, on).turnsOff).toEqual(ticked)
    expect(previewImportedCogset(p, off).turnsOff).toEqual(unticked)
  })

  it("plans the updated cogset, its own additions and removals included", () => {
    const p = plan({
      members: [{ member: member("gone", "2.0.0") }, { member: member("kept", "2.0.0") }],
      installed: [plugin("gone", "1.0.0"), plugin("kept", "1.0.0"), plugin("mine", "1.0.0")],
      previous: [member("gone", "1.0.0"), member("kept", "1.0.0")],
      cogset: [{ pluginId: "kept", expectedVersion: "1.0.0" }, { pluginId: "mine" }],
    })
    const install = new Set(["kept"])
    expect(previewImportedCogset(p, { ...review("update"), install }).turnsOff).toEqual(["gone"])
    expect(previewImportedCogset(p, { ...review("new"), install }).turnsOff).toEqual(["mine"])
  })

  it("keeps the only provider of a service a member needs, and names a missing one (C01)", () => {
    const meetings = { ...member("meetings", "1.0.0") }
    const withServices = (provider?: InstalledPluginView) => {
      const p = plan({
        members: [{ member: meetings }],
        installed: provider ? [provider] : [],
      })
      p.members[0].manifest = {
        id: "meetings",
        requiresServices: { "auth.feishu": "^1.0.0" },
      } as never
      return previewImportedCogset(p, { ...review("new"), install: new Set(["meetings"]) })
    }
    const auth = (version: string): InstalledPluginView => ({
      ...plugin("feishu-auth", "1.0.0"),
      manifest: { id: "feishu-auth", providesServices: { "auth.feishu": version } },
    })
    expect(withServices(auth("1.0.0"))).toEqual({ turnsOff: [], waiting: [] })
    expect(withServices(auth("2.0.0"))).toMatchObject({
      turnsOff: ["feishu-auth"],
      waiting: [{ pluginId: "meetings", serviceId: "auth.feishu", dependencyFound: "2.0.0" }],
    })
    expect(withServices().waiting).toEqual([
      {
        pluginId: "meetings",
        action: "enable",
        ok: false,
        reason: "waiting-for-service",
        serviceId: "auth.feishu",
        dependencyConstraint: "^1.0.0",
        optional: false,
      },
    ])
  })

  it("turns nothing off for a cogpack that creates no cogset", () => {
    const p = { ...plan({ members: [], installed: [plugin("a", "1.0.0")] }) }
    delete p.activation
    expect(previewImportedCogset(p, { ...review("new"), install: new Set() }).turnsOff).toEqual([])
  })
})
