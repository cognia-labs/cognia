/**
 * @jest-environment jsdom
 */

import { render, renderHook, screen, fireEvent } from "@testing-library/react"

// The namespace is part of the rendered key so the tests can tell WHICH
// vocabulary localized a value (status pill vs source badge vs sort labels).
jest.mock("next-intl", () => ({
  useTranslations: (ns?: string) => {
    const prefix = ns && ns !== "plugins.activeFilters" ? `${ns}.` : ""
    return (key: string, vars?: Record<string, unknown>) =>
      vars ? `${prefix}${key}:${JSON.stringify(vars)}` : `${prefix}${key}`
  },
}))

import {
  PluginActiveFilters,
  segmentOwnedDimensions,
  useHasActivePluginFilters,
} from "./plugin-active-filters"
import { usePluginsStore, DEFAULT_PLUGIN_FILTERS } from "@/stores/plugins"

beforeEach(() => {
  usePluginsStore.setState({
    filters: { ...DEFAULT_PLUGIN_FILTERS },
    librarySubFilter: "all",
  })
})

describe("PluginActiveFilters", () => {
  it("renders nothing when filters are at defaults", () => {
    const { container } = render(<PluginActiveFilters />)
    expect(container.firstChild).toBeNull()
  })

  it("renders a query chip when search is active and dismisses it on click", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, query: "hello" },
    })
    render(<PluginActiveFilters />)
    const chip = screen.getByTestId("plugin-active-filter-query")
    expect(chip.textContent).toContain("chip.query")
    expect(chip.textContent).toContain("hello")
    fireEvent.click(chip.querySelector("button")!)
    expect(usePluginsStore.getState().filters.query).toBe("")
  })

  it("names a curated capability the way the category rail does", () => {
    usePluginsStore.setState({ filters: { ...DEFAULT_PLUGIN_FILTERS, capabilities: ["commands"] } })
    render(<PluginActiveFilters />)
    expect(screen.getByTestId("plugin-active-filter-capabilities:commands").textContent).toContain(
      'chip.capability:{"value":"plugins.categorySidebar.capability.commands"}'
    )
  })

  it("keeps an uncurated capability id as is", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, capabilities: ["made-up-capability"] },
    })
    render(<PluginActiveFilters />)
    expect(
      screen.getByTestId("plugin-active-filter-capabilities:made-up-capability").textContent
    ).toContain('chip.capability:{"value":"made-up-capability"}')
  })

  it("renders capability, permission, source chips when set", () => {
    usePluginsStore.setState({
      filters: {
        ...DEFAULT_PLUGIN_FILTERS,
        capabilities: ["tools"],
        permission: "clipboard:read",
        sources: ["marketplace"],
      },
    })
    render(<PluginActiveFilters />)
    expect(screen.getByTestId("plugin-active-filter-capabilities:tools")).toBeInTheDocument()
    expect(screen.getByTestId("plugin-active-filter-permission")).toBeInTheDocument()
    expect(screen.getByTestId("plugin-active-filter-sources:marketplace")).toBeInTheDocument()
  })

  // Suppression follows the segment the toolbar LIGHTS (derived from
  // `filters`), never the stored `librarySubFilter`.
  it("hides only the dimension the lit segment shows", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, statuses: ["enabled"] },
      librarySubFilter: "enabled",
    })
    render(<PluginActiveFilters />)
    expect(screen.queryByTestId("plugin-active-filter-statuses:enabled")).not.toBeInTheDocument()
  })

  it("shows the status chip when another dimension lights the segment", () => {
    // configurable + status: the "Configurable" segment is lit, which says
    // nothing about status — so status must be a chip.
    usePluginsStore.setState({
      filters: {
        ...DEFAULT_PLUGIN_FILTERS,
        statuses: ["enabled"],
        hasUpdate: true,
        configurable: true,
      },
      librarySubFilter: "enabled",
    })
    render(<PluginActiveFilters />)
    expect(screen.getByTestId("plugin-active-filter-statuses:enabled")).toBeInTheDocument()
    expect(screen.getByTestId("plugin-active-filter-hasUpdate")).toBeInTheDocument()
    expect(screen.queryByTestId("plugin-active-filter-configurable")).not.toBeInTheDocument()
  })

  it("shows a sheet-set status with no segment of its own, whatever librarySubFilter says", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, statuses: ["disabled"] },
      // Stale stored sub-filter: it used to hide this chip although no
      // segment was lit.
      librarySubFilter: "updates",
    })
    render(<PluginActiveFilters />)
    expect(screen.getByTestId("plugin-active-filter-statuses:disabled").textContent).toContain(
      'chip.status:{"value":"plugins.card.status.disabled"}'
    )
  })

  it("localizes source, status and sort values, and describes the permission", () => {
    usePluginsStore.setState({
      filters: {
        ...DEFAULT_PLUGIN_FILTERS,
        sources: ["builtin"],
        statuses: ["error"],
        hasUpdate: true,
        sort: "updated",
        permission: "clipboard:read",
      },
    })
    render(<PluginActiveFilters />)
    expect(screen.getByTestId("plugin-active-filter-sources:builtin").textContent).toContain(
      "plugins.source.builtin"
    )
    expect(screen.getByTestId("plugin-active-filter-statuses:error").textContent).toContain(
      "plugins.card.status.error"
    )
    expect(screen.getByTestId("plugin-active-filter-sort").textContent).toContain(
      "plugins.filterSheet.sortMode.updated"
    )
    // The mock translator has no `has()`, so the description falls back to
    // the guard's English sentence — anything but the raw id.
    expect(screen.getByTestId("plugin-active-filter-permission").textContent).not.toContain(
      '"value":"clipboard:read"'
    )
  })

  it("keeps an unknown source or status as written", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, sources: ["weird"], statuses: ["installed"] },
    })
    render(<PluginActiveFilters />)
    expect(screen.getByTestId("plugin-active-filter-sources:weird").textContent).toContain(
      'chip.source:{"value":"weird"}'
    )
    expect(screen.getByTestId("plugin-active-filter-statuses:installed").textContent).toContain(
      'chip.status:{"value":"installed"}'
    )
  })

  it("renders a removable tag chip", () => {
    usePluginsStore.setState({ filters: { ...DEFAULT_PLUGIN_FILTERS, tag: "productivity" } })
    render(<PluginActiveFilters />)
    const chip = screen.getByTestId("plugin-active-filter-tag")
    expect(chip.textContent).toContain('chip.tag:{"value":"productivity"}')
    fireEvent.click(chip.querySelector("button")!)
    expect(usePluginsStore.getState().filters.tag).toBeNull()
  })

  it("removes a verified signature chip", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, signatures: ["verified"] },
    })
    render(<PluginActiveFilters />)
    const chip = screen.getByTestId("plugin-active-filter-signatures:verified")
    fireEvent.click(chip.querySelector("button")!)
    expect(usePluginsStore.getState().filters.signatures).toEqual([])
  })

  it("removes just the selected value from a multi-select dimension", () => {
    usePluginsStore.setState({
      filters: {
        ...DEFAULT_PLUGIN_FILTERS,
        statuses: ["disabled", "error"],
        capabilities: ["tools"],
      },
    })
    render(<PluginActiveFilters />)
    fireEvent.click(screen.getByRole("button", { name: /status.disabled/ }))
    expect(usePluginsStore.getState().filters).toMatchObject({
      statuses: ["error"],
      capabilities: ["tools"],
    })
    expect(screen.queryByTestId("plugin-active-filter-statuses:disabled")).not.toBeInTheDocument()
  })

  it("shows a sort chip only when sort is not the default", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, sort: "updated" },
    })
    render(<PluginActiveFilters />)
    expect(screen.getByTestId("plugin-active-filter-sort")).toBeInTheDocument()
  })

  it("does not show a sort chip for the default 'name' sort", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, sort: "name", capabilities: ["tools"] },
    })
    render(<PluginActiveFilters />)
    expect(screen.queryByTestId("plugin-active-filter-sort")).not.toBeInTheDocument()
  })

  it("Clear all resets every filter back to defaults", () => {
    usePluginsStore.setState({
      filters: {
        ...DEFAULT_PLUGIN_FILTERS,
        query: "x",
        capabilities: ["tools"],
        signatures: ["verified"],
      },
    })
    render(<PluginActiveFilters />)
    fireEvent.click(screen.getByText("clearAll"))
    const next = usePluginsStore.getState().filters
    expect(next.query).toBe("")
    expect(next.capabilities).toEqual([])
    expect(next.signatures).toEqual([])
  })

  // `w-max` keeps the chip row one line inside the status bar's horizontal
  // scroller — wrapping would grow the band's height and push the rows it
  // describes, the very shift it exists to prevent.
  it("keeps the chip row on a single line for the parent's scroller", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, capabilities: ["tools"] },
    })
    render(<PluginActiveFilters />)
    const group = screen.getByTestId("plugin-active-filters")
    expect(group.className).toContain("w-max")
    expect(group.className).not.toContain("flex-wrap")
  })
})

// `PluginLibraryStatusBar` mounts or skips its whole band on this answer,
// so it has to mirror exactly what the strip would render — including the
// sub-filter suppression rule.
describe("useHasActivePluginFilters", () => {
  it("is false at default filters", () => {
    const { result } = renderHook(() => useHasActivePluginFilters())
    expect(result.current).toBe(false)
  })

  it("is true once a filter leaves its default", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, capabilities: ["tools"] },
    })
    const { result } = renderHook(() => useHasActivePluginFilters())
    expect(result.current).toBe(true)
  })

  it("is true for a tag alone", () => {
    usePluginsStore.setState({ filters: { ...DEFAULT_PLUGIN_FILTERS, tag: "x" } })
    const { result } = renderHook(() => useHasActivePluginFilters())
    expect(result.current).toBe(true)
  })

  it("is false when the only non-default filters are sub-filter-owned and suppressed", () => {
    usePluginsStore.setState({
      filters: { ...DEFAULT_PLUGIN_FILTERS, statuses: ["enabled"] },
      librarySubFilter: "enabled",
    })
    const { result } = renderHook(() => useHasActivePluginFilters())
    expect(result.current).toBe(false)
  })
})

describe("segmentOwnedDimensions", () => {
  it("maps each lit segment to the one dimension it shows", () => {
    expect(segmentOwnedDimensions({ ...DEFAULT_PLUGIN_FILTERS, statuses: ["error"] })).toEqual({
      status: true,
      hasUpdate: false,
      configurable: false,
    })
    expect(
      segmentOwnedDimensions({ ...DEFAULT_PLUGIN_FILTERS, statuses: ["error"], hasUpdate: true })
    ).toEqual({ status: false, hasUpdate: true, configurable: false })
    expect(segmentOwnedDimensions({ ...DEFAULT_PLUGIN_FILTERS, statuses: ["disabled"] })).toEqual({
      status: false,
      hasUpdate: false,
      configurable: false,
    })
  })
})
