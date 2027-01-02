import type { PluginIntentChange } from "@/lib/plugin/core/plugin-intent-events"
import type { CogsetRow, CogsetStateRow } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import { isUnrecordedConfigWrite, writeConfigUnrecorded } from "./config-writes"
import { startCogsetWriteThrough, type CogsetWriteThroughDeps } from "./write-through"

function setup(options: {
  state?: Partial<CogsetStateRow>
  members?: CogsetRow["members"]
  /** Cogsets besides the applied one. */
  others?: CogsetRow[]
  /** Where a change made now belongs, when an activation is under way. */
  switchingTo?: (pluginId: string, change: "toggle" | "config") => string | null
  configure?: (deps: CogsetWriteThroughDeps) => void
}) {
  let intentListener: ((change: PluginIntentChange) => void) | undefined
  let configListener: ((pluginId: string, config: Record<string, unknown>) => void) | undefined
  let state: CogsetStateRow = {
    id: "host",
    alwaysOn: [],
    appliedCogsetId: "active",
    updatedAt: 0,
    ...options.state,
  }
  let cogset: CogsetRow = {
    id: "active",
    name: "Active",
    members: options.members ?? [],
    source: { kind: "manual" },
    createdAt: 0,
    updatedAt: 0,
  }
  const others = new Map((options.others ?? []).map((row) => [row.id, row]))
  const deps: CogsetWriteThroughDeps = {
    subscribeIntent: (listener) => {
      intentListener = listener
      return () => (intentListener = undefined)
    },
    subscribeConfig: (listener) => {
      configListener = listener
      return () => (configListener = undefined)
    },
    getState: async () => state,
    updateState: async (patch) => {
      state = { ...state, ...patch }
    },
    getCogset: async (id) => (id === cogset.id ? cogset : others.get(id)),
    updateCogset: async (id, patch) => {
      if (id === cogset.id) cogset = { ...cogset, ...patch }
      else others.set(id, { ...others.get(id)!, ...patch })
    },
    getPluginManifest: async () => ({
      configSchema: { properties: { token: { type: "string", secret: true } } },
    }),
    cogsetDuringSwitch: options.switchingTo ?? (() => null),
    isUnrecordedConfigWrite,
    transaction: (work) => work(),
  }
  options.configure?.(deps)
  const handle = startCogsetWriteThrough(deps)
  return {
    handle,
    intent: (change: PluginIntentChange) => intentListener?.(change),
    config: (pluginId: string, config: Record<string, unknown>) =>
      configListener?.(pluginId, config),
    cogset: () => cogset,
    other: (id: string) => others.get(id),
    state: () => state,
    listening: () => !!intentListener && !!configListener,
  }
}

describe("cogset write-through", () => {
  it("adds a manually enabled plugin and removes a manually disabled member", async () => {
    const t = setup({ members: [{ pluginId: "old" }] })
    t.intent({ pluginId: "new", intent: "enabled", reason: "manual" })
    t.intent({ pluginId: "old", intent: "disabled", reason: "batch" })
    await t.handle.settled()
    expect(t.cogset().members).toEqual([{ pluginId: "new" }])
  })

  it("ignores its own toggles, auto intent and always-on plugins being enabled", async () => {
    const t = setup({ state: { alwaysOn: ["core"] } })
    t.intent({ pluginId: "x", intent: "enabled", reason: "cogset" })
    t.intent({ pluginId: "y", intent: "auto", reason: "manual" })
    t.intent({ pluginId: "core", intent: "enabled", reason: "manual" })
    await t.handle.settled()
    expect(t.cogset().members).toEqual([])
  })

  it("takes a manually disabled always-on plugin out of the always-on set", async () => {
    const t = setup({ state: { alwaysOn: ["core", "other"] } })
    t.intent({ pluginId: "core", intent: "disabled", reason: "manual" })
    await t.handle.settled()
    expect(t.state().alwaysOn).toEqual(["other"])
  })

  it("stores a member's edited settings without its secrets", async () => {
    const t = setup({ members: [{ pluginId: "gh", config: { org: "old" } }, { pluginId: "pdf" }] })
    t.config("gh", { org: "acme", token: "secret" })
    t.config("not-a-member", { a: 1 })
    await t.handle.settled()
    expect(t.cogset().members).toEqual([
      { pluginId: "gh", config: { org: "acme" } },
      { pluginId: "pdf" },
    ])
  })

  it("drops a member's config when only secrets are left", async () => {
    const t = setup({ members: [{ pluginId: "gh", config: { org: "old" } }] })
    t.config("gh", { token: "secret" })
    await t.handle.settled()
    expect(t.cogset().members).toEqual([{ pluginId: "gh" }])
  })

  it("ignores config an activation writes, and nothing else at that time (C08)", async () => {
    const t = setup({ members: [{ pluginId: "gh" }, { pluginId: "pdf" }] })
    const manifest = { configSchema: { properties: { token: { type: "string", secret: true } } } }
    await writeConfigUnrecorded(
      "gh",
      { org: "from-activation", token: "x" },
      manifest,
      async () => {
        // The store hands back the secret as a keychain reference.
        t.config("gh", { token: "$KEYCHAIN", org: "from-activation" })
        t.config("pdf", { dpi: 300 })
      }
    )
    await t.handle.settled()
    expect(t.cogset().members).toEqual([
      { pluginId: "gh" },
      { pluginId: "pdf", config: { dpi: 300 } },
    ])

    // The same plugin, edited while the activation writes it.
    await writeConfigUnrecorded("gh", { org: "from-activation" }, manifest, async () => {
      t.config("gh", { org: "mine" })
    })
    await t.handle.settled()
    expect(t.cogset().members[0]).toEqual({ pluginId: "gh", config: { org: "mine" } })
  })

  it("records a change made during a switch on the cogset it belongs to (C08)", async () => {
    const next: CogsetRow = {
      id: "next",
      name: "Next",
      members: [{ pluginId: "both" }],
      source: { kind: "manual" },
      createdAt: 0,
      updatedAt: 0,
    }
    const t = setup({
      members: [{ pluginId: "both" }, { pluginId: "leaving" }, { pluginId: "held" }],
      others: [{ ...next, members: [{ pluginId: "both" }, { pluginId: "held" }] }],
      // `held` still has the outgoing cogset's config.
      switchingTo: (id, change) => (change === "config" && id === "held" ? null : "next"),
    })
    t.config("both", { a: 1 })
    t.config("leaving", { b: 2 })
    t.config("held", { c: 3 })
    t.intent({ pluginId: "new", intent: "enabled", reason: "manual" })
    await t.handle.settled()
    expect(t.cogset().members).toEqual([
      { pluginId: "both" },
      { pluginId: "leaving", config: { b: 2 } },
      { pluginId: "held", config: { c: 3 } },
    ])
    expect(t.other("next")!.members).toEqual([
      { pluginId: "both", config: { a: 1 } },
      { pluginId: "held" },
      { pluginId: "new" },
    ])
  })

  it("drains writes already observed before releasing the database", async () => {
    const gate = Promise.withResolvers<void>()
    let database = "original"
    const owners: string[] = []
    const t = setup({
      configure: (deps) => {
        const write = deps.updateCogset
        deps.updateCogset = async (id, patch) => {
          await gate.promise
          owners.push(database)
          return write(id, patch)
        }
      },
    })
    t.intent({ pluginId: "one", intent: "enabled", reason: "manual" })
    t.intent({ pluginId: "two", intent: "enabled", reason: "manual" })
    const released = Promise.resolve(t.handle.stop()).then(() => {
      database = "replacement"
    })
    expect(t.listening()).toBe(false)
    t.intent({ pluginId: "late", intent: "enabled", reason: "manual" })
    await Promise.resolve()
    gate.resolve()
    await released
    await t.handle.settled()
    expect(owners).toEqual(["original", "original"])
    expect(t.cogset().members).toEqual([{ pluginId: "one" }, { pluginId: "two" }])
  })

  it("removes the intent listener if the config listener cannot be installed", () => {
    const off = jest.fn()
    expect(() =>
      setup({
        configure: (deps) => {
          deps.subscribeIntent = () => off
          deps.subscribeConfig = () => {
            throw new Error("config unavailable")
          }
        },
      })
    ).toThrow("config unavailable")
    expect(off).toHaveBeenCalledTimes(1)
  })

  it("does nothing without an applied cogset, and stops listening", async () => {
    const t = setup({ state: { appliedCogsetId: undefined } })
    t.intent({ pluginId: "x", intent: "enabled", reason: "manual" })
    await t.handle.settled()
    expect(t.cogset().members).toEqual([])
    t.handle.stop()
    expect(t.listening()).toBe(false)
  })
})
