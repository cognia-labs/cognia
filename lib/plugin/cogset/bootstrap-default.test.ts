import type { CogsetRow, CogsetStateRow } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { getCogsetState, listCogsets } from "@/lib/db/plugin-cogsets"
import { upsertPlugin } from "@/lib/db/plugins"

import {
  ensureDefaultCogsetOnHost,
  DEFAULT_COGSET_NAME,
  ensureDefaultCogset,
  type BootstrapDefaultCogsetDeps,
} from "./bootstrap-default"

function deps(options: { state?: Partial<CogsetStateRow>; existing?: CogsetRow[] }) {
  let state: CogsetStateRow = { id: "host", alwaysOn: [], updatedAt: 0, ...options.state }
  const created: CogsetRow[] = []
  const d: BootstrapDefaultCogsetDeps = {
    getState: async () => state,
    updateState: async (patch) => (state = { ...state, ...patch }),
    listCogsets: async () => [...(options.existing ?? []), ...created],
    createCogset: async (draft) => {
      const row: CogsetRow = { id: "default-1", createdAt: 1, updatedAt: 1, ...draft }
      created.push(row)
      return row
    },
    listInstalled: async () => [
      {
        id: "gh",
        enabled: true,
        manifest: { configSchema: { properties: { token: { type: "string", secret: true } } } },
        config: { org: "acme", token: "t" },
      },
      { id: "pdf", enabled: true, manifest: {} },
      { id: "core", enabled: true, manifest: {} },
      { id: "idle", enabled: false, manifest: {} },
    ],
    now: () => 42,
  }
  return { d, created, state: () => state }
}

describe("ensureDefaultCogset", () => {
  it("creates Default from the enabled plugins and makes it global and applied", async () => {
    const t = deps({ state: { alwaysOn: ["core"] } })
    await expect(ensureDefaultCogset(t.d)).resolves.toBe(true)
    expect(t.created).toEqual([
      expect.objectContaining({
        name: DEFAULT_COGSET_NAME,
        source: { kind: "default" },
        members: [{ pluginId: "gh", config: { org: "acme" } }, { pluginId: "pdf" }],
      }),
    ])
    expect(t.state()).toMatchObject({
      globalCogsetId: "default-1",
      appliedCogsetId: "default-1",
      appliedAt: 42,
      defaultBootstrappedAt: 42,
    })
  })

  it("runs once", async () => {
    const t = deps({ state: { defaultBootstrappedAt: 1 } })
    await expect(ensureDefaultCogset(t.d)).resolves.toBe(false)
    expect(t.created).toEqual([])
  })

  it("only marks a host that already has cogsets as bootstrapped", async () => {
    const t = deps({
      existing: [
        {
          id: "mine",
          name: "Mine",
          members: [],
          source: { kind: "manual" },
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    await expect(ensureDefaultCogset(t.d)).resolves.toBe(false)
    expect(t.created).toEqual([])
    expect(t.state()).toMatchObject({ defaultBootstrappedAt: 42 })
    expect(t.state().globalCogsetId).toBeUndefined()
  })
})

describe("Default on the current host", () => {
  const fixture = createDbTestFixture({ seeded: false })
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it("takes one snapshot of explicit, automatic active and waiting plugins without rewriting their intent", async () => {
    for (const [id, intent, actual] of [
      ["auto-active", "auto", "active"],
      ["auto-wait", "auto", "waiting"],
      ["auto-off", "auto", "inactive"],
      ["disabled", "disabled", "inactive"],
      ["explicit", "enabled", "active"],
    ] as const) {
      await upsertPlugin({
        id,
        name: id,
        version: "1.0.0",
        type: "frontend",
        source: "local",
        path: "/" + id,
        manifest: { id },
        enabled: intent === "enabled",
        lifecycle: { intent, actual, revision: 1, updatedAt: 1 },
      })
    }
    const installed = await getDb().plugins.toArray()
    await ensureDefaultCogsetOnHost()
    const [row] = await listCogsets()
    expect(row.members).toEqual([
      { pluginId: "auto-active" },
      { pluginId: "auto-wait" },
      { pluginId: "explicit" },
    ])
    expect(await getDb().plugins.toArray()).toEqual(installed)
  })

  it("cancels both writes when ownership changes inside the bootstrap transaction", async () => {
    const table = getDb().pluginCogsets
    const owner = new AbortController()
    const cancel = () => owner.abort()
    table.hook("creating", cancel)
    try {
      await expect(
        ensureDefaultCogsetOnHost(() => owner.signal.throwIfAborted())
      ).rejects.toMatchObject({ name: "AbortError" })
      expect(await listCogsets()).toEqual([])
      expect((await getCogsetState()).defaultBootstrappedAt).toBeUndefined()
    } finally {
      table.hook("creating").unsubscribe(cancel)
    }
  })

  it("rolls back creation if setting the applied default fails", async () => {
    const fail = jest
      .spyOn(getDb().pluginCogsetState, "put")
      .mockRejectedValueOnce(new Error("state failed"))
    try {
      await expect(ensureDefaultCogsetOnHost()).rejects.toThrow("state failed")
      expect(await listCogsets()).toEqual([])
      expect((await getCogsetState()).defaultBootstrappedAt).toBeUndefined()
    } finally {
      fail.mockRestore()
    }
    await expect(ensureDefaultCogsetOnHost()).resolves.toBe(true)
    expect((await getCogsetState()).appliedCogsetId).toBe((await listCogsets())[0].id)
  })

  it("makes one default when two hosts bootstrap the same database concurrently", async () => {
    const results = await Promise.all([ensureDefaultCogsetOnHost(), ensureDefaultCogsetOnHost()])
    expect(results.filter(Boolean)).toHaveLength(1)
    const rows = await listCogsets()
    expect(rows).toHaveLength(1)
    expect(await getCogsetState()).toMatchObject({
      globalCogsetId: rows[0].id,
      appliedCogsetId: rows[0].id,
    })
  })
})
