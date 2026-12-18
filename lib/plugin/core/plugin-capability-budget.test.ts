const rows = new Map<string, { manifest?: unknown; userOverrides?: unknown }>()
const storePlugins: Record<string, { manifest: unknown; status: string; tools?: unknown[] }> = {}
let mirrored = false

jest.mock("@/lib/db/plugins", () => ({
  getPlugin: async (id: string) => rows.get(id),
  updatePluginUserOverrides: async (id: string, change: (current: unknown) => unknown) => {
    const row = rows.get(id)
    if (!row) return null
    row.userOverrides = change(row.userOverrides)
    return row.userOverrides
  },
}))
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: { getState: () => ({ plugins: storePlugins }) },
}))
jest.mock("./mirrored-client", () => ({ isMirroredPluginClient: () => mirrored }))

import { estimateFallbackTokens } from "@/lib/ai/tokens/fallback-estimator"

import {
  estimatePluginToolTokens,
  getPluginCapabilityBudget,
  setPluginToolEnabled,
} from "./plugin-capability-budget"
import { isPluginSettingsError } from "./plugin-settings-error"
import { __resetPluginUserOverridesForTesting, isPluginToolDisabled } from "./plugin-user-overrides"

const searchSchema = { type: "object", properties: { q: { type: "string" } } }
const manifest = {
  id: "p",
  tools: [
    { name: "search", description: "Search the web", parametersSchema: searchSchema },
    { name: "later", description: "Registered on demand", parametersSchema: { type: "object" } },
  ],
  cliTools: [{ name: "lint", description: "Run the linter", parameters: { type: "object" } }],
}

function registered(name: string, description: string, parametersSchema: unknown) {
  return { name, pluginId: "p", definition: { name, description, parametersSchema } }
}

beforeEach(() => {
  rows.clear()
  for (const id of Object.keys(storePlugins)) delete storePlugins[id]
  mirrored = false
  __resetPluginUserOverridesForTesting()
})

describe("estimatePluginToolTokens", () => {
  it("estimates the name, description and JSON schema together", () => {
    const tool = { name: "search", description: "Search the web", inputSchema: searchSchema }
    expect(estimatePluginToolTokens(tool)).toBe(
      estimateFallbackTokens(`search\nSearch the web\n${JSON.stringify(searchSchema)}`)
    )
    expect(estimatePluginToolTokens(tool)).toBeGreaterThan(0)
  })
})

describe("getPluginCapabilityBudget", () => {
  it("refuses an unknown plugin", async () => {
    const error = await getPluginCapabilityBudget("missing").catch((caught: unknown) => caught)
    expect(isPluginSettingsError(error, "not-installed")).toBe(true)
  })

  it("lists the running plugin's tools, then the declared ones it has not registered", async () => {
    rows.set("p", { manifest, userOverrides: { disabledTools: ["later"] } })
    storePlugins.p = {
      manifest,
      status: "enabled",
      tools: [registered("search", "Live description", searchSchema)],
    }
    const budget = await getPluginCapabilityBudget("p")
    expect(
      budget.tools.map(({ name, enabled, registered: live }) => [name, enabled, live])
    ).toEqual([
      ["search", true, true],
      ["later", false, false],
      ["p:lint", true, false],
    ])
    expect(budget.tools[0].description).toBe("Live description")
    expect(budget.tools[0].inputSchema).toEqual(searchSchema)
    const [search, later, lint] = budget.tools
    expect(budget.totalTokens).toBe(
      search.estimatedTokens + later.estimatedTokens + lint.estimatedTokens
    )
    expect(budget.enabledTokens).toBe(search.estimatedTokens + lint.estimatedTokens)
  })

  it("reads the manifest from the row when the plugin is not running", async () => {
    rows.set("p", { manifest })
    const budget = await getPluginCapabilityBudget("p")
    expect(budget.tools.every((tool) => !tool.registered)).toBe(true)
    expect(budget.tools).toHaveLength(3)
  })

  it("ignores the tools of a plugin that is not enabled and defaults a missing schema", async () => {
    storePlugins.p = {
      manifest: { id: "p", tools: [{ name: "bare", description: "" }] },
      status: "disabled",
      tools: [registered("stale", "x", {})],
    }
    rows.set("p", {})
    const budget = await getPluginCapabilityBudget("p")
    expect(budget.tools).toEqual([
      expect.objectContaining({ name: "bare", inputSchema: {}, registered: false }),
    ])
  })
})

describe("setPluginToolEnabled", () => {
  it("switches a tool off and on again, live", async () => {
    rows.set("p", { manifest })
    storePlugins.p = { manifest, status: "enabled", tools: [] }
    let budget = await setPluginToolEnabled("p", "search", false)
    expect(budget.tools.find((tool) => tool.name === "search")?.enabled).toBe(false)
    expect(isPluginToolDisabled("p", "search")).toBe(true)
    expect(rows.get("p")?.userOverrides).toMatchObject({ disabledTools: ["search"] })

    budget = await setPluginToolEnabled("p", "search", true)
    expect(budget.tools.every((tool) => tool.enabled)).toBe(true)
    expect(isPluginToolDisabled("p", "search")).toBe(false)
  })

  it("refuses to switch off an unknown tool but clears a stale entry", async () => {
    rows.set("p", { manifest, userOverrides: { disabledTools: ["gone"] } })
    const error = await setPluginToolEnabled("p", "nope", false).catch((caught: unknown) => caught)
    expect(isPluginSettingsError(error, "unknown-tool")).toBe(true)
    await setPluginToolEnabled("p", "gone", true)
    expect(rows.get("p")?.userOverrides).toBeUndefined()
  })

  it("is host-only", async () => {
    mirrored = true
    rows.set("p", { manifest })
    const error = await setPluginToolEnabled("p", "search", false).catch(
      (caught: unknown) => caught
    )
    expect(isPluginSettingsError(error, "mirrored-client")).toBe(true)
  })
})
