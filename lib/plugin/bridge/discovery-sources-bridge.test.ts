import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import { getDiscoverySource } from "@/lib/plugin/discovery/registry"

import {
  registerDiscoverySourcesForPlugin,
  unregisterDiscoverySourcesForPlugin,
} from "./discovery-sources-bridge"

const source = (id: string, change = {}) => ({
  id,
  label: id,
  endpoint: "tool",
  reads: [{ id: "all", label: "All", records: ["host"] }],
  entry: "dist/sources.js",
  export: "createSource",
  ...change,
})
const manifestOf = (...discoverySources: object[]) =>
  ({ id: "demo", type: "frontend", discoverySources }) as unknown as PluginManifest

const context = { endpoints: {} } as never
const adapter = { read: async () => ({ records: [], complete: true }) }

beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}))
afterEach(() => {
  unregisterDiscoverySourcesForPlugin("demo")
  jest.restoreAllMocks()
})

it("hands the plugin's own context to each factory", async () => {
  const createSource = jest.fn(async () => adapter)
  const importer = jest.fn(async () => ({ createSource }))
  await expect(
    registerDiscoverySourcesForPlugin(manifestOf(source("one")), "/plugins/demo", {
      importer,
      context,
    })
  ).resolves.toEqual({ registered: 1, errors: [] })
  expect(importer).toHaveBeenCalledWith("/plugins/demo/dist/sources.js")
  expect(createSource).toHaveBeenCalledWith(context)
  expect(getDiscoverySource("demo", "one")?.adapter).toBe(adapter)

  unregisterDiscoverySourcesForPlugin("demo")
  expect(getDiscoverySource("demo", "one")).toBeUndefined()
})

it("loads the others when one entry cannot be loaded", async () => {
  const importer = async () => ({
    createSource: () => adapter,
    broken: () => {
      throw new Error("boom")
    },
    empty: () => ({}),
  })
  const { registered, errors } = await registerDiscoverySourcesForPlugin(
    manifestOf(
      source("throws", { export: "broken" }),
      source("no-read", { export: "empty" }),
      source("absent", { export: "nothing" }),
      source("no-entry", { entry: undefined }),
      source("good")
    ),
    "/plugins/demo",
    { importer, context }
  )
  expect(registered).toBe(1)
  expect(errors.map(({ sourceId }) => sourceId)).toEqual([
    "throws",
    "no-read",
    "absent",
    "no-entry",
  ])
  expect(getDiscoverySource("demo", "good")).toBeDefined()
})
