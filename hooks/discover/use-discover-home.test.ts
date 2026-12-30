/**
 * @jest-environment jsdom
 */

import { renderHook } from "@testing-library/react"

import type { DiscoverCategoryRead, DiscoverItem } from "@/hooks/discover/use-discover-query"
import type { HeldPluginCatalog, HeldPluginCatalogs } from "./use-held-plugin-catalogs"
import { DISCOVER_CATEGORIES } from "@/lib/discover/categories"

// Mock the per-category read and the held catalogs so the home hook can be
// tested in isolation. Results are stable per category, as the real hook's are.
const queryData: Record<string, DiscoverCategoryRead> = {}
const EMPTY_READ: DiscoverCategoryRead = { items: [], loading: false, error: null }
const readViews: string[] = []
jest.mock("@/hooks/discover/use-discover-query", () => ({
  useDiscoverCategoryRead: (category: string) => {
    readViews.push(category)
    return queryData[category] ?? EMPTY_READ
  },
}))
const noCatalogs: HeldPluginCatalogs = {
  catalogs: [],
  loading: false,
  error: null,
  readMissing: jest.fn(async () => {}),
}
let held = noCatalogs
const heldActive: boolean[] = []
jest.mock("./use-held-plugin-catalogs", () => ({
  useHeldPluginCatalogs: (active: boolean) => {
    heldActive.push(active)
    return active ? held : noCatalogs
  },
}))

import { useDiscoverHome } from "./use-discover-home"

const character = (id: string, builtIn = false, updatedAt = 0): DiscoverItem => ({
  kind: "character",
  id,
  data: { id, name: id, isBuiltIn: builtIn, updatedAt } as never,
})
const workflowTemplate = (id: string): DiscoverItem => ({
  kind: "workflowTemplate",
  id,
  data: { id, label: { en: id, "zh-CN": id }, description: { en: "", "zh-CN": "" } } as never,
})
const items = (...list: DiscoverItem[]): DiscoverCategoryRead => ({ ...EMPTY_READ, items: list })

const plugin = (name: string, description = "") => ({
  id: `acme.${name.toLowerCase()}`,
  name,
  version: "1.0.0",
  description,
  type: "plugin",
  github: { owner: "acme", repo: "hub" },
})
const source = (id: string, over: Partial<HeldPluginCatalog> = {}): HeldPluginCatalog => ({
  id,
  repoRef: id,
  name: id,
  reading: false,
  ...over,
})

beforeEach(() => {
  for (const k of Object.keys(queryData)) delete queryData[k]
  held = noCatalogs
  readViews.length = 0
  heldActive.length = 0
})

describe("useDiscoverHome without a query", () => {
  it("leaves categories and source catalogs idle while another tab owns search", () => {
    const { result } = renderHook(() => useDiscoverHome("reader", false))
    expect(new Set(readViews)).toEqual(new Set(["foryou"]))
    expect(heldActive).not.toContain(true)
    expect(result.current.search).toBeNull()
    expect(result.current.items).toEqual([])
  })

  it("builds non-empty sections with group + total", () => {
    queryData.characters = items(character("c1"), character("c2"))
    queryData.workflowTemplates = items(workflowTemplate("w1"))
    const { result } = renderHook(() => useDiscoverHome(""))
    const sections = result.current.sections
    const charSection = sections.find((s) => s.category === "characters")
    expect(charSection).toBeDefined()
    expect(charSection?.group).toBe("agents")
    expect(charSection?.total).toBe(2)
    // Empty categories produce no section.
    expect(sections.find((s) => s.category === "plugins")).toBeUndefined()
  })

  it("truncates a section row to the section limit but keeps the true total", () => {
    queryData.characters = items(...Array.from({ length: 20 }, (_, i) => character(`c${i}`)))
    const { result } = renderHook(() => useDiscoverHome(""))
    const section = result.current.sections.find((s) => s.category === "characters")
    expect(section?.total).toBe(20)
    expect(section?.items.length).toBeLessThanOrEqual(8)
  })

  it("features built-in items and workflow templates", () => {
    queryData.characters = items(character("c1", true), character("c2", false))
    queryData.workflowTemplates = items(workflowTemplate("w1"))
    const { result } = renderHook(() => useDiscoverHome(""))
    const featuredIds = result.current.featured.map((i) => i.id)
    expect(featuredIds).toContain("c1")
    expect(featuredIds).toContain("w1")
    expect(featuredIds).not.toContain("c2")
  })

  it("sorts recent by timestamp descending and drops timestamp-less items", () => {
    queryData.characters = items(
      character("old", false, 10),
      character("new", false, 99),
      character("none", false, 0)
    )
    const { result } = renderHook(() => useDiscoverHome(""))
    expect(result.current.recent.map((i) => i.id)).toEqual(["new", "old"])
  })

  it("dedupes the flat items list across categories", () => {
    // The same plugin can appear in its own category and (later) favorites; the
    // flat list must not double-count a kind:id.
    queryData.characters = items(character("c1"), character("c1"))
    const { result } = renderHook(() => useDiscoverHome(""))
    expect(result.current.items.filter((i) => i.id === "c1")).toHaveLength(1)
  })

  it("reports loading when a listed category is still loading", () => {
    queryData.characters = { ...EMPTY_READ, loading: true }
    const { result } = renderHook(() => useDiscoverHome(""))
    expect(result.current.loading).toBe(true)
  })

  it("leaves the categories it does not feature, and the plugin sources, unread", () => {
    // Would add a section if the landing read it.
    queryData.connectors = items(character("lark"))
    const { result } = renderHook(() => useDiscoverHome("  "))
    expect(result.current.search).toBeNull()
    expect(result.current.sections).toEqual([])
    expect([...new Set(readViews)].sort()).toEqual(
      [
        "agentPresets",
        "characters",
        "foryou",
        "mcpPresets",
        "plugins",
        "skills",
        "slashCommands",
        "teamTemplates",
        "teams",
        "workflowTemplates",
      ].sort()
    )
    expect(heldActive).not.toContain(true)
  })

  it("names a category that failed", () => {
    queryData.skills = { ...EMPTY_READ, error: new Error("skills table is corrupt") }
    const { result } = renderHook(() => useDiscoverHome(""))
    expect(result.current.failures).toEqual([
      { category: "skills", reason: "skills table is corrupt" },
    ])
  })
})

describe("useDiscoverHome with a query", () => {
  it("returns matches from every category Discover has, in registry order", () => {
    for (const { id } of DISCOVER_CATEGORIES) queryData[id] = items(character(`hit-${id}`))
    const { result } = renderHook(() => useDiscoverHome("hit"))
    expect(result.current.search?.categories.map(({ category }) => category)).toEqual(
      DISCOVER_CATEGORIES.map(({ id }) => id)
    )
    expect(result.current.search?.total).toBe(DISCOVER_CATEGORIES.length)
    // The detail sheet looks the picked item up in this list.
    expect(result.current.items.map((i) => i.id)).toContain("hit-twinDrafts")
    // The landing's strips are not computed behind the results.
    expect(result.current.sections).toEqual([])
  })

  it("groups what the saved sources list under each source", () => {
    queryData.plugins = { ...EMPTY_READ, installedPluginIds: new Set(["acme.pdf"]) }
    held = {
      ...noCatalogs,
      catalogs: [
        source("acme/hub", {
          catalog: {
            entries: [plugin("PDF"), plugin("Notes", "Exports to PDF"), plugin("Clock")],
            presets: [{ id: "p", name: "Office", members: [plugin("PDF")], missingPlugins: [] }],
            cogpacks: [{ id: "c", name: "PDF starter", catalogId: "acme/hub" }],
          } as never,
        }),
        source("other/hub", { catalog: { entries: [plugin("Clock")] } as never }),
      ],
    }
    const { result } = renderHook(() => useDiscoverHome("  Pdf "))
    const search = result.current.search
    expect(search?.sources.map(({ source }) => source.id)).toEqual(["acme/hub"])
    expect(search?.sources[0].plugins.map(({ name }) => name)).toEqual(["PDF", "Notes"])
    expect(search?.sources[0].presets.map(({ name }) => name)).toEqual(["Office"])
    expect(search?.sources[0].cogpacks.map(({ name }) => name)).toEqual(["PDF starter"])
    expect(search?.total).toBe(4)
    expect(search?.installedPluginIds.has("acme.pdf")).toBe(true)
  })

  it("tells a source that failed from one nobody has read", () => {
    held = {
      ...noCatalogs,
      catalogs: [
        source("a/unread"),
        source("b/failed", { error: "offline" }),
        source("c/failed-but-held", {
          error: "offline",
          catalog: { entries: [plugin("PDF")] } as never,
        }),
        source("d/nothing-matches", { catalog: { entries: [plugin("Clock")] } as never }),
      ],
    }
    const { result } = renderHook(() => useDiscoverHome("pdf"))
    const search = result.current.search
    expect(search?.unreadSources.map(({ id }) => id)).toEqual(["a/unread"])
    expect(search?.failedSources.map(({ id }) => id)).toEqual(["b/failed", "c/failed-but-held"])
    // Its last catalog is still worth searching.
    expect(search?.sources.map(({ source }) => source.id)).toEqual(["c/failed-but-held"])
    expect(search?.pending).toBe(false)
  })

  it("is pending while a category, the saved sources or a first catalog is being read", () => {
    const pending = () => renderHook(() => useDiscoverHome("x")).result.current.search?.pending
    expect(pending()).toBe(false)

    queryData.ocrProviders = { ...EMPTY_READ, loading: true }
    expect(pending()).toBe(true)
    delete queryData.ocrProviders

    held = { ...noCatalogs, loading: true }
    expect(pending()).toBe(true)

    held = { ...noCatalogs, catalogs: [source("a/b", { reading: true })] }
    expect(pending()).toBe(true)
    // Being read already, so it is neither unread nor worth offering again.
    expect(renderHook(() => useDiscoverHome("x")).result.current.search?.unreadSources).toEqual([])
  })

  it("names every failure, the list of saved sources included", () => {
    queryData.twinIngest = { ...EMPTY_READ, error: "not an Error" }
    held = { ...noCatalogs, error: new Error("sources table is corrupt") }
    const { result } = renderHook(() => useDiscoverHome("x"))
    expect(result.current.failures).toEqual([{ category: "twinIngest", reason: "not an Error" }])
    expect(result.current.search?.sourcesFailure).toBe("sources table is corrupt")
  })
})
