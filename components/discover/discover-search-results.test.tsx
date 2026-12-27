/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import type { DiscoverSearch, DiscoverSourceResults } from "@/hooks/discover/use-discover-home"
import type { DiscoverItem } from "@/hooks/discover/use-discover-query"
import type { HeldPluginCatalog } from "@/hooks/discover/use-held-plugin-catalogs"
import type { GithubMarketplaceEntry } from "@/lib/plugin/package/github-marketplace"
import { usePluginsStore } from "@/stores/plugins"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
jest.mock("@/hooks/discover/use-discover-favorites", () => ({
  useDiscoverFavorites: () => ({ isFavorite: () => false, toggleFavorite: jest.fn() }),
}))
// Each has its own suite; here they only have to receive the right plugin.
jest.mock("@/components/plugins/marketplace/plugin-marketplace-detail", () => ({
  PluginMarketplaceDetail: ({
    open,
    entry,
    onInstall,
  }: {
    open: boolean
    entry: { id: string }
    onInstall: (id: string) => void
  }) =>
    open ? (
      <button data-testid="stub-detail" onClick={() => onInstall(entry.id)}>
        {entry.id}
      </button>
    ) : null,
}))
jest.mock("@/components/plugins/dialogs/plugin-install-from-github-dialog", () => ({
  PluginInstallFromGithubDialog: ({
    initialRef,
    onOpenChange,
  }: {
    initialRef: string
    onOpenChange: (open: boolean) => void
  }) => (
    <button data-testid="stub-install" onClick={() => onOpenChange(false)}>
      {initialRef}
    </button>
  ),
}))

import { DiscoverSearchResults, type DiscoverSearchResultsProps } from "./discover-search-results"

const skill = (id: string): DiscoverItem => ({
  kind: "skill",
  id,
  data: { id, name: `Skill ${id}`, content: "" } as never,
})
const installedPlugin = (id: string, source: string): DiscoverItem => ({
  kind: "plugin",
  id,
  data: { id, name: id, version: "1.0.0", source, enabled: true } as never,
})
const entry = (id: string, over: Partial<GithubMarketplaceEntry> = {}): GithubMarketplaceEntry => ({
  id,
  name: `Plugin ${id}`,
  version: "1.2.0",
  description: `What ${id} does`,
  type: "plugin",
  github: { owner: "acme", repo: "hub", ref: "main", subdir: `plugins/${id}` },
  ...over,
})
const source = (id: string, over: Partial<HeldPluginCatalog> = {}): HeldPluginCatalog => ({
  id,
  repoRef: id,
  name: `${id} name`,
  reading: false,
  ...over,
})
const fromSource = (over: Partial<DiscoverSourceResults> = {}): DiscoverSourceResults => ({
  source: source("acme/hub"),
  plugins: [],
  presets: [],
  cogpacks: [],
  ...over,
})
const search = (over: Partial<DiscoverSearch> = {}): DiscoverSearch => ({
  categories: [],
  sources: [],
  total: 0,
  pending: false,
  failedSources: [],
  unreadSources: [],
  sourcesFailure: null,
  installedPluginIds: new Set(),
  readSources: jest.fn(async () => {}),
  ...over,
})

function renderResults(over: Partial<DiscoverSearchResultsProps> = {}) {
  const props: DiscoverSearchResultsProps = {
    search: search(),
    failures: [],
    query: "pdf",
    isSelected: () => false,
    onSelectItem: jest.fn(),
    ...over,
  }
  return { ...render(<DiscoverSearchResults {...props} />), props }
}

beforeEach(() => {
  push.mockClear()
  usePluginsStore.setState(usePluginsStore.getInitialState(), true)
})

describe("<DiscoverSearchResults />", () => {
  it("groups the results by category and by source, each with its count", () => {
    renderResults({
      search: search({
        categories: [{ category: "skills", items: [skill("a"), skill("b")] }],
        sources: [fromSource({ plugins: [entry("reader")] })],
        total: 3,
      }),
    })
    expect(screen.getByRole("status")).toHaveTextContent("3 results")
    const skills = screen.getByRole("region", { name: "Skills" })
    expect(within(skills).getAllByRole("listitem")).toHaveLength(2)
    const hub = screen.getByRole("region", { name: "acme/hub name" })
    // The repository says where it comes from; the catalog chose its own name.
    expect(hub).toHaveTextContent("acme/hub")
    expect(within(hub).getAllByRole("listitem")).toHaveLength(1)
    expect(screen.queryByTestId("discover-search-empty")).not.toBeInTheDocument()
  })

  it("selects an item with its kind", () => {
    const { props } = renderResults({
      search: search({ categories: [{ category: "skills", items: [skill("a")] }], total: 1 }),
    })
    fireEvent.click(screen.getByTestId("discover-item-skill-a"))
    expect(props.onSelectItem).toHaveBeenCalledWith("a", "skill")
  })

  it("shows the first cards of a long group, all of them on request, and starts over per query", () => {
    const categories = [
      { category: "skills" as const, items: Array.from({ length: 9 }, (_, i) => skill(`s${i}`)) },
    ]
    const { rerender, props } = renderResults({ search: search({ categories, total: 9 }) })
    expect(screen.getAllByRole("listitem")).toHaveLength(6)
    fireEvent.click(screen.getByRole("button", { name: "Show all (9)" }))
    expect(screen.getAllByRole("listitem")).toHaveLength(9)
    expect(screen.queryByTestId("discover-search-showall-skills")).not.toBeInTheDocument()

    rerender(<DiscoverSearchResults {...props} query="pdfs" />)
    expect(screen.getAllByRole("listitem")).toHaveLength(6)
  })

  it("marks what is installed, in the library and in a source", () => {
    renderResults({
      search: search({
        categories: [
          {
            category: "plugins",
            items: [installedPlugin("mine", "git"), installedPlugin("shipped", "builtin")],
          },
        ],
        sources: [fromSource({ plugins: [entry("mine"), entry("other")] })],
        total: 4,
        installedPluginIds: new Set(["mine"]),
      }),
    })
    const marked = (testId: string) =>
      within(screen.getByTestId(testId)).queryByTestId("installed-marker") !== null
    expect(marked("discover-item-plugin-mine")).toBe(true)
    // Built-in says so already; nobody installed it.
    expect(marked("discover-item-plugin-shipped")).toBe(false)
    expect(marked("discover-catalog-plugin-mine")).toBe(true)
    expect(marked("discover-catalog-plugin-other")).toBe(false)
  })

  it("opens a source's plugin in the marketplace detail and installs it from GitHub", async () => {
    renderResults({
      search: search({ sources: [fromSource({ plugins: [entry("reader")] })], total: 1 }),
    })
    fireEvent.click(screen.getByTestId("discover-catalog-plugin-reader"))
    fireEvent.click(await screen.findByTestId("stub-detail"))
    expect(await screen.findByTestId("stub-install")).toHaveTextContent(
      "acme/hub/tree/main/plugins/reader"
    )
    expect(screen.queryByTestId("stub-detail")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("stub-install"))
    await waitFor(() => expect(screen.queryByTestId("stub-install")).not.toBeInTheDocument())
    expect(push).not.toHaveBeenCalled()
  })

  it("opens an installed plugin on its own page", () => {
    renderResults({
      search: search({
        sources: [fromSource({ plugins: [entry("reader")] })],
        total: 1,
        installedPluginIds: new Set(["reader"]),
      }),
    })
    fireEvent.click(screen.getByTestId("discover-catalog-plugin-reader"))
    expect(push).toHaveBeenCalledWith("/plugins?plugin=reader")
  })

  it("opens a bundle or a Cogpack on the Plugins page, searched for by name", () => {
    renderResults({
      search: search({
        sources: [
          fromSource({
            presets: [{ id: "p1", name: "Office", members: [], missingPlugins: [] }],
            cogpacks: [{ id: "c1", name: "Starter" } as never],
          }),
        ],
        total: 2,
      }),
    })
    fireEvent.click(screen.getByTestId("discover-catalog-preset-p1"))
    expect(push).toHaveBeenLastCalledWith("/plugins?section=discover")
    expect(usePluginsStore.getState().filters.query).toBe("Office")
    expect(usePluginsStore.getState().discoverOrigin).toBe("workspace")
    fireEvent.click(screen.getByTestId("discover-catalog-cogpack-c1"))
    expect(usePluginsStore.getState().filters.query).toBe("Starter")
  })

  it("says nothing matched only when everything was searched", () => {
    const { rerender, props } = renderResults()
    const empty = () => screen.getByTestId("discover-search-empty").textContent
    expect(empty()).toContain('No matches for "pdf".')

    for (const incomplete of [
      { search: search({ failedSources: [source("a/b", { error: "offline" })] }) },
      { search: search({ unreadSources: [source("a/b")] }) },
      { search: search({ sourcesFailure: "corrupt" }) },
      { failures: [{ category: "mcpTools" as const, reason: "corrupt" }] },
    ]) {
      rerender(<DiscoverSearchResults {...props} {...incomplete} />)
      expect(empty()).toContain("in the parts that could be searched")
    }
  })

  it("keeps searching visible instead of claiming there is nothing yet", () => {
    renderResults({ search: search({ pending: true }) })
    expect(screen.getByRole("status")).toHaveTextContent("Still searching…")
    expect(screen.getByTestId("discover-search-loading")).toBeInTheDocument()
    expect(screen.queryByTestId("discover-search-empty")).not.toBeInTheDocument()
  })

  it("names unread and failed sources and reads them only when asked", () => {
    const readSources = jest.fn(async () => {})
    renderResults({
      search: search({
        unreadSources: [source("a/one"), source("b/two")],
        failedSources: [source("c/three", { error: "GitHub API 500" })],
        readSources,
      }),
    })
    expect(screen.getByTestId("discover-unread-sources")).toHaveTextContent("a/one, b/two")
    expect(screen.getByTestId("discover-read-failures")).toHaveTextContent(
      "c/three: GitHub API 500"
    )
    expect(readSources).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("discover-read-sources"))
    fireEvent.click(screen.getByTestId("discover-retry-sources"))
    expect(readSources).toHaveBeenCalledTimes(2)
  })
})
