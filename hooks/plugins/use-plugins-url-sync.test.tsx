/**
 * @jest-environment jsdom
 */

import { renderHook } from "@testing-library/react"

let search = new URLSearchParams()
const replace = jest.fn()
const push = jest.fn()
const router = { replace, push }
jest.mock("next/navigation", () => ({
  useSearchParams: () => search,
  useRouter: () => router,
  usePathname: () => "/plugins",
}))
jest.mock("@/lib/plugin/devtools/developer-mode", () => ({
  useDeveloperMode: jest.fn(() => false),
}))
jest.mock("sonner", () => ({ toast: { message: jest.fn() } }))

import { toast } from "sonner"
import { useDeveloperMode } from "@/lib/plugin/devtools/developer-mode"
import { usePluginsStore } from "@/stores/plugins"

import { usePluginsUrlSync } from "./use-plugins-url-sync"

beforeEach(() => {
  jest.clearAllMocks()
  ;(useDeveloperMode as jest.Mock).mockReturnValue(false)
  usePluginsStore.setState({
    activeSection: "discover",
    librarySubFilter: "all",
    governanceView: "permissions",
    devtoolsView: "session",
    detailSubTab: "configure",
    detailPluginId: null,
    detailOpen: false,
  })
})

function sync(query: string, options?: Parameters<typeof usePluginsUrlSync>[0]) {
  search = new URLSearchParams(query)
  return renderHook(() => usePluginsUrlSync(options))
}

describe("usePluginsUrlSync", () => {
  it("keeps a user selection across message reloads and resyncs on a new link", () => {
    const { rerender } = sync("section=library&sub=enabled")
    const state = usePluginsStore.getState()
    expect(state.activeSection).toBe("library")
    state.setActiveSection("governance")
    state.setLibrarySubFilter("updates")
    rerender()
    expect(usePluginsStore.getState()).toMatchObject({
      activeSection: "governance",
      librarySubFilter: "updates",
    })

    search = new URLSearchParams(search)
    rerender()
    expect(usePluginsStore.getState().activeSection).toBe("governance")
    search.set("section", "discover")
    rerender()
    expect(usePluginsStore.getState().activeSection).toBe("discover")
  })

  it("does not reopen a dismissed detail while URL cleanup is pending", () => {
    const { rerender } = sync("plugin=web-tools&subtab=data")
    usePluginsStore.getState().closeDetail()
    search = new URLSearchParams(search)
    rerender()
    expect(usePluginsStore.getState().detailPluginId).toBeNull()
    expect(replace).toHaveBeenCalledTimes(1)
  })

  it("does not replay a consumed link when the router commits its cleanup", () => {
    const { rerender } = sync("section=library&sub=enabled&plugin=web-tools")
    const panel = usePluginsStore.getState()
    panel.closeDetail()
    panel.setActiveSection("governance")
    panel.setLibrarySubFilter("updates")
    const cleaned = new URL(replace.mock.calls[0][0], "https://example.org").searchParams
    search = cleaned
    rerender()
    expect(usePluginsStore.getState()).toMatchObject({
      activeSection: "governance",
      librarySubFilter: "updates",
      detailPluginId: null,
    })

    search = new URLSearchParams("section=discover")
    rerender()
    search = cleaned
    rerender()
    expect(usePluginsStore.getState()).toMatchObject({
      activeSection: "library",
      librarySubFilter: "enabled",
    })
  })

  it("keeps the latest detail through URL cleanup and dismisses it on Back to Discover", () => {
    const { rerender } = sync("section=discover")
    search = new URLSearchParams("plugin=web-tools&subtab=configure")
    rerender()
    expect(usePluginsStore.getState()).toMatchObject({
      detailPluginId: "web-tools",
      detailSubTab: "configure",
      detailOpen: true,
    })
    search = new URLSearchParams("section=library&plugin=wiki&subtab=data")
    rerender()
    search = new URL(replace.mock.calls[1][0], "https://example.org").searchParams
    rerender()
    const selected = { detailPluginId: "wiki", detailSubTab: "data" }
    expect(usePluginsStore.getState()).toMatchObject({
      activeSection: "library",
      ...selected,
      detailOpen: true,
    })
    search = new URLSearchParams("section=discover")
    rerender()
    expect(usePluginsStore.getState()).toMatchObject({
      activeSection: "discover",
      ...selected,
      detailOpen: false,
    })
  })

  it("keeps the plugin in the Library after cleaning up a conflicting section", () => {
    const { rerender } = sync("section=governance&plugin=web-tools&subtab=data&source=search")
    expect(replace).toHaveBeenCalledWith("/plugins?section=library&source=search", {
      scroll: false,
    })
    search = new URL(replace.mock.calls[0][0], "https://example.org").searchParams
    rerender()
    expect(usePluginsStore.getState()).toMatchObject({
      activeSection: "library",
      detailPluginId: "web-tools",
      detailSubTab: "data",
    })
  })

  it("normalizes the legacy tab before consuming a plugin link", () => {
    const { rerender } = sync("tab=configure&plugin=web-tools")
    expect(replace).toHaveBeenCalledTimes(1)
    expect(usePluginsStore.getState()).toMatchObject({
      detailPluginId: "web-tools",
      detailSubTab: "configure",
      librarySubFilter: "configurable",
    })
    search = new URL(replace.mock.calls[0][0], "https://example.org").searchParams
    rerender()
    expect(usePluginsStore.getState()).toMatchObject({
      detailPluginId: "web-tools",
      detailSubTab: "configure",
      librarySubFilter: "configurable",
    })
    expect(replace).toHaveBeenCalledTimes(1)
    expect(replace).toHaveBeenLastCalledWith("/plugins?section=library&sub=configurable", {
      scroll: false,
    })
  })

  it("opens the named plugin on the Library and strips the one-shot param", () => {
    sync("plugin=web-tools&sub=enabled")
    const state = usePluginsStore.getState()
    expect(state.activeSection).toBe("library")
    expect(state.detailPluginId).toBe("web-tools")
    // A bare plugin link opens on the overview, not the last section.
    expect(state.detailSubTab).toBe("overview")
    expect(state.librarySubFilter).toBe("enabled")
    expect(replace).toHaveBeenCalledWith("/plugins?sub=enabled", { scroll: false })
  })

  it("expands the requested detail section for a plugin link", () => {
    sync("plugin=web-tools&subtab=capabilities")
    expect(usePluginsStore.getState().detailSubTab).toBe("capabilities")
    expect(replace).toHaveBeenCalledWith("/plugins", { scroll: false })
  })

  it("applies section / gov / subtab params", () => {
    sync("section=governance&gov=audit&subtab=data")
    const state = usePluginsStore.getState()
    expect(state.activeSection).toBe("governance")
    expect(state.governanceView).toBe("audit")
    expect(state.detailSubTab).toBe("data")
    expect(replace).not.toHaveBeenCalled()
  })

  it("ignores invalid values", () => {
    sync("section=nope&gov=nope&dev=nope&sub=nope&subtab=nope")
    const state = usePluginsStore.getState()
    expect(state.activeSection).toBe("discover")
    expect(state.governanceView).toBe("permissions")
    expect(state.devtoolsView).toBe("session")
  })

  it("does not select a section the shell disallows", () => {
    sync("section=agent-packages", { isSectionAllowed: (s) => s !== "agent-packages" })
    expect(usePluginsStore.getState().activeSection).toBe("discover")
  })

  it("translates a legacy ?tab= link", () => {
    sync("tab=configure")
    expect(replace).toHaveBeenCalledWith(
      "/plugins?section=library&sub=configurable&subtab=configure",
      { scroll: false }
    )
  })

  it("opens the requested plugin once when the developer view is unavailable", () => {
    const { rerender } = sync("section=devtools&dev=diagnostics&plugin=web-tools&sub=enabled")
    expect(toast.message).toHaveBeenCalledTimes(1)
    const panel = usePluginsStore.getState()
    expect(panel).toMatchObject({
      activeSection: "library",
      devtoolsView: "session",
      detailPluginId: "web-tools",
      librarySubFilter: "enabled",
    })
    panel.closeDetail()
    panel.setActiveSection("governance")
    search = new URL(replace.mock.calls[0][0], "https://example.org").searchParams
    rerender()
    expect(usePluginsStore.getState()).toMatchObject({
      activeSection: "governance",
      devtoolsView: "session",
      detailPluginId: null,
    })
    expect(replace).toHaveBeenCalledTimes(1)
    expect(toast.message).toHaveBeenCalledTimes(1)
  })

  it("redirects devtools to the Library when Developer Mode is off", () => {
    sync("section=devtools")
    expect(usePluginsStore.getState().activeSection).toBe("library")
    expect(replace).toHaveBeenCalledWith("/plugins?section=library", { scroll: false })
    expect(toast.message).toHaveBeenCalled()
  })

  it("honours devtools when Developer Mode is on", () => {
    ;(useDeveloperMode as jest.Mock).mockReturnValue(true)
    sync("section=devtools")
    expect(usePluginsStore.getState().activeSection).toBe("devtools")
  })

  it("opens the devtools view a link names", () => {
    ;(useDeveloperMode as jest.Mock).mockReturnValue(true)
    sync("section=devtools&dev=managed-ide")
    const state = usePluginsStore.getState()
    expect(state.activeSection).toBe("devtools")
    expect(state.devtoolsView).toBe("managed-ide")
    expect(replace).not.toHaveBeenCalled()
  })

  it.each([
    "dev=diagnostics",
    "tab=installed&dev=diagnostics",
    "section=library&dev=diagnostics",
    "section=devtools&plugin=web-tools&dev=diagnostics",
  ])("ignores the hidden developer view in %s", (query) => {
    ;(useDeveloperMode as jest.Mock).mockReturnValue(true)
    sync(query)
    expect(usePluginsStore.getState().devtoolsView).toBe("session")
  })

  it("drops hidden dev params from a legacy link when Developer Mode is off", () => {
    sync("tab=installed&dev=diagnostics")
    expect(usePluginsStore.getState().devtoolsView).toBe("session")
    expect(replace).toHaveBeenCalledWith("/plugins?section=library", { scroll: false })
  })

  it("does not switch the devtools view when Developer Mode turns the link away", () => {
    const { rerender } = sync("section=devtools&dev=diagnostics")
    expect(usePluginsStore.getState().devtoolsView).toBe("session")
    usePluginsStore.getState().setActiveSection("governance")
    search = new URL(replace.mock.calls[0][0], "https://example.org").searchParams
    rerender()
    expect(usePluginsStore.getState().devtoolsView).toBe("session")
    expect(usePluginsStore.getState().activeSection).toBe("governance")
    expect(search.has("dev")).toBe(false)
    expect(toast.message).toHaveBeenCalledTimes(1)
  })
})
