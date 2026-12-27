import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"
import {
  cogpackFields,
  githubEntrySource,
  matchesQuery,
  pluginEntryFields,
  pluginEntryKey,
  pluginEntrySource,
  presetFields,
} from "./entry-identity"

const entry = (over: Record<string, unknown> = {}) =>
  ({
    id: "pdf",
    name: "PDF",
    version: "1.0.0",
    type: "plugin",
    ...over,
  }) as unknown as PluginMarketplaceEntry

describe("pluginEntrySource", () => {
  it("names the source of each kind of entry", () => {
    expect(pluginEntrySource(entry())).toBe("registry")
    expect(pluginEntrySource(entry({ source: "marketplace" }))).toBe("registry")
    expect(pluginEntrySource(entry({ source: "builtin" }))).toBe("builtin")
    expect(pluginEntrySource(entry({ type: "vscode-extension", source: "marketplace" }))).toBe(
      "openvsx"
    )
    expect(
      pluginEntrySource(entry({ source: "git", github: { owner: "acme", repo: "store" } }))
    ).toBe("github:acme/store")
  })

  it("keeps one id apart per source, catalog and ref", () => {
    const keys = [
      entry(),
      entry({ source: "builtin" }),
      entry({ type: "vscode-extension" }),
      entry({ github: { owner: "acme", repo: "store" } }),
      entry({ github: { owner: "acme", repo: "store", ref: "beta" } }),
      entry({ github: { owner: "other", repo: "store" } }),
    ].map(pluginEntryKey)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it("ignores the case of a GitHub owner and repository, not of a ref", () => {
    expect(githubEntrySource({ owner: "Acme", repo: "Store", ref: "V1" })).toBe(
      "github:acme/store@V1"
    )
  })
})

it("matchesQuery takes any field, and everything for an empty query", () => {
  expect(matchesQuery("", [undefined])).toBe(true)
  expect(matchesQuery("pdf", [undefined, "A PDF reader"])).toBe(true)
  expect(matchesQuery("pdf", [undefined, "Notes"])).toBe(false)
})

it("searches a catalog's plugins, bundles and Cogpacks by what each of them shows", () => {
  const finds = (query: string, fields: Array<string | undefined>) => matchesQuery(query, fields)
  const pdf = pluginEntryFields(entry({ description: "Reads files", author: "Acme" }))
  expect(["pdf", "reads", "acme"].every((query) => finds(query, pdf))).toBe(true)

  const bundle = presetFields({
    name: "Office",
    description: "Everyday work",
    members: [entry({ name: "Sheets" }) as never],
  })
  expect(["office", "everyday", "sheets"].every((query) => finds(query, bundle))).toBe(true)

  const pack = cogpackFields({ name: "Starter", description: "First steps", catalogId: "acme/hub" })
  expect(["starter", "steps", "acme/hub"].every((query) => finds(query, pack))).toBe(true)
})
