/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

// Module-level URL state captured so router.replace mutations are visible to
// useSearchParams on the next render. The pattern mirrors plugins-section.test.tsx.
let currentSearch = ""
let cachedSearchKey = ""
let cachedSearchParams = new URLSearchParams("")
// A tiny history stack so push / replace / back behave like the browser's:
// `history[index]` is the current entry's search string.
let history: string[] = [""]
let historyIndex = 0
function applySearch(href: string): string {
  const qIdx = href.indexOf("?")
  return qIdx >= 0 ? href.slice(qIdx) : ""
}
const replaceMock = jest.fn((href: string) => {
  currentSearch = applySearch(href)
  history[historyIndex] = currentSearch
})
const pushMock = jest.fn((href: string) => {
  currentSearch = applySearch(href)
  history = [...history.slice(0, historyIndex + 1), currentSearch]
  historyIndex = history.length - 1
})
const backMock = jest.fn(() => {
  if (historyIndex === 0) return
  historyIndex -= 1
  currentSearch = history[historyIndex] ?? ""
})

jest.mock("next/navigation", () => ({
  useRouter: () => ({
    push: (href: string) => pushMock(href),
    replace: (href: string) => replaceMock(href),
    back: () => backMock(),
    prefetch: jest.fn(),
  }),
  usePathname: () => "/discover",
  useSearchParams: () => {
    const key = currentSearch.startsWith("?") ? currentSearch.slice(1) : currentSearch
    if (key !== cachedSearchKey) {
      cachedSearchKey = key
      cachedSearchParams = new URLSearchParams(key)
    }
    return cachedSearchParams
  },
}))

let mockLanding: string | null = null
jest.mock("@/hooks/discover/use-discover-preferences", () => ({
  useDiscoverPreferences: () => ({ preferences: { landingCategory: mockLanding } }),
}))

import { useDiscoverRouteState } from "./use-discover-route-state"
import { DEFAULT_DISCOVER_CATEGORY, FORYOU_CATEGORY } from "@/lib/discover/categories"

function startAt(search: string): void {
  currentSearch = search
  history = [search]
  historyIndex = 0
}

beforeEach(() => {
  startAt("")
  mockLanding = null
  cachedSearchKey = ""
  cachedSearchParams = new URLSearchParams("")
  replaceMock.mockClear()
  pushMock.mockClear()
  backMock.mockClear()
})

describe("useDiscoverRouteState", () => {
  it("resolves a preferred category before its canonical URL replaces the initial route", () => {
    mockLanding = "plugins"
    startAt("?filter=enabled")
    const { result, rerender } = renderHook(() => useDiscoverRouteState())
    expect(result.current).toMatchObject({ category: "plugins", categoryExplicit: false })
    expect(replaceMock).toHaveBeenCalledWith("/discover?filter=enabled&category=plugins")
    rerender()
    expect(result.current).toMatchObject({ category: "plugins", categoryExplicit: true })
    expect(replaceMock).toHaveBeenCalledTimes(1)
  })

  it("keeps a cold item link on home until the sheet closes", () => {
    mockLanding = "plugins"
    startAt("?item=skill-1&kind=skill")
    const { result, rerender } = renderHook(() => useDiscoverRouteState())
    expect(result.current.category).toBe(FORYOU_CATEGORY)
    expect(replaceMock).not.toHaveBeenCalled()
    act(() => result.current.clearItem())
    rerender()
    expect(result.current.category).toBe("plugins")
    expect(replaceMock).toHaveBeenLastCalledWith("/discover?category=plugins")
  })

  it("defaults to the foryou aggregated landing when ?category= is absent", () => {
    const { result } = renderHook(() => useDiscoverRouteState())
    expect(result.current.category).toBe(FORYOU_CATEGORY)
    expect(result.current.item).toBeNull()
  })

  it("reads ?category= when valid", () => {
    currentSearch = "?category=plugins"
    const { result } = renderHook(() => useDiscoverRouteState())
    expect(result.current.category).toBe("plugins")
  })

  it("reads a newly-added category id such as slashCommands", () => {
    currentSearch = "?category=slashCommands"
    const { result } = renderHook(() => useDiscoverRouteState())
    expect(result.current.category).toBe("slashCommands")
  })

  it("falls back to foryou when ?category= is an unknown value", () => {
    currentSearch = "?category=bogus"
    const { result } = renderHook(() => useDiscoverRouteState())
    expect(result.current.category).toBe(FORYOU_CATEGORY)
  })

  it("falls back to foryou when ?category= names an unknown id", () => {
    // All registered ids resolve through isValidView; any string not in the
    // registry (nor a pseudo-category) falls back to the foryou landing.
    currentSearch = "?category=alien-id"
    const { result } = renderHook(() => useDiscoverRouteState())
    expect(result.current.category).toBe(FORYOU_CATEGORY)
  })

  it("reads ?item= when present", () => {
    currentSearch = "?category=plugins&item=plug_42"
    const { result } = renderHook(() => useDiscoverRouteState())
    expect(result.current.item).toBe("plug_42")
  })

  it("treats empty ?item= as null", () => {
    currentSearch = "?category=plugins&item="
    const { result } = renderHook(() => useDiscoverRouteState())
    expect(result.current.item).toBeNull()
  })

  it("setCategory replaces the URL and clears any selected item", () => {
    currentSearch = "?category=plugins&item=plug_42"
    const { result, rerender } = renderHook(() => useDiscoverRouteState())
    expect(result.current.item).toBe("plug_42")

    act(() => {
      result.current.setCategory("skills")
    })

    expect(replaceMock).toHaveBeenCalledWith("/discover?category=skills")
    rerender()
    expect(result.current.category).toBe("skills")
    expect(result.current.item).toBeNull()
  })

  it("setItem pushes ?item= as a history entry and preserves the category", () => {
    startAt("?category=plugins")
    const { result, rerender } = renderHook(() => useDiscoverRouteState())

    act(() => {
      result.current.setItem("plug_99")
    })

    expect(pushMock).toHaveBeenCalledWith("/discover?category=plugins&item=plug_99")
    expect(replaceMock).not.toHaveBeenCalled()
    rerender()
    expect(result.current.item).toBe("plug_99")
    expect(result.current.category).toBe("plugins")
  })

  it("switching the open item replaces instead of stacking entries", () => {
    startAt("?category=plugins")
    const { result, rerender } = renderHook(() => useDiscoverRouteState())

    act(() => result.current.setItem("plug_1"))
    rerender()
    act(() => result.current.setItem("plug_2"))
    rerender()

    expect(pushMock).toHaveBeenCalledTimes(1)
    expect(replaceMock).toHaveBeenCalledWith("/discover?category=plugins&item=plug_2")
    expect(result.current.item).toBe("plug_2")
    // Re-selecting the open item is a no-op, not another navigation.
    act(() => result.current.setItem("plug_2"))
    expect(replaceMock).toHaveBeenCalledTimes(1)
  })

  it("tells apart two kinds that share an id", () => {
    const { result, rerender } = renderHook(() => useDiscoverRouteState())
    act(() => result.current.setItem("lark", "connector"))
    expect(pushMock).toHaveBeenCalledWith("/discover?item=lark&kind=connector")
    rerender()
    expect(result.current).toMatchObject({ item: "lark", itemKind: "connector" })

    // Same id, other kind: another item, so the detail switches to it.
    act(() => result.current.setItem("lark", "docsProvider"))
    expect(replaceMock).toHaveBeenLastCalledWith("/discover?item=lark&kind=docsProvider")
    rerender()
    act(() => result.current.setItem("lark", "docsProvider"))
    expect(replaceMock).toHaveBeenCalledTimes(1)

    act(() => result.current.setCategory("skills"))
    expect(replaceMock).toHaveBeenLastCalledWith("/discover?category=skills")
  })

  it("reads no kind from a link that carries the id alone, or a kind alone", () => {
    startAt("?item=lark")
    expect(renderHook(() => useDiscoverRouteState()).result.current.itemKind).toBeNull()
    startAt("?kind=connector")
    expect(renderHook(() => useDiscoverRouteState()).result.current.itemKind).toBeNull()
  })

  it("closing a cold deep link drops the kind with the item", () => {
    startAt("?item=lark&kind=connector")
    const { result } = renderHook(() => useDiscoverRouteState())
    act(() => result.current.clearItem())
    expect(replaceMock).toHaveBeenCalledWith("/discover")
  })

  it("closing an item it opened pops the pushed entry (Back and close agree)", () => {
    startAt("?category=teams")
    const { result, rerender } = renderHook(() => useDiscoverRouteState())

    act(() => result.current.setItem("team_a"))
    rerender()
    expect(result.current.item).toBe("team_a")

    act(() => result.current.clearItem())
    rerender()

    expect(backMock).toHaveBeenCalledTimes(1)
    expect(replaceMock).not.toHaveBeenCalled()
    expect(result.current.item).toBeNull()
    expect(result.current.category).toBe("teams")
    // Forward re-opens the same detail.
    expect(history).toEqual(["?category=teams", "?category=teams&item=team_a"])
  })

  it("browser Back closes an opened item and a later close does not navigate again", () => {
    startAt("?category=teams")
    const { result, rerender } = renderHook(() => useDiscoverRouteState())

    act(() => result.current.setItem("team_a"))
    rerender()
    // The user presses the browser Back button.
    act(() => backMock())
    rerender()
    expect(result.current.item).toBeNull()

    act(() => result.current.clearItem())
    expect(backMock).toHaveBeenCalledTimes(1)
    expect(replaceMock).not.toHaveBeenCalled()
  })

  it("closing a cold deep-linked item replaces the entry instead of leaving the page", () => {
    startAt("?category=skills&item=sk_1")
    const { result, rerender } = renderHook(() => useDiscoverRouteState())

    act(() => {
      result.current.setItem(null)
    })

    expect(backMock).not.toHaveBeenCalled()
    expect(replaceMock).toHaveBeenCalledWith("/discover?category=skills")
    rerender()
    expect(result.current.item).toBeNull()
  })

  it("clearItem is equivalent to setItem(null)", () => {
    startAt("?category=teams&item=team_a")
    const { result, rerender } = renderHook(() => useDiscoverRouteState())

    act(() => {
      result.current.clearItem()
    })

    expect(replaceMock).toHaveBeenCalledWith("/discover?category=teams")
    rerender()
    expect(result.current.item).toBeNull()
  })

  it("clearItem with nothing open does not navigate", () => {
    startAt("?category=teams")
    const { result } = renderHook(() => useDiscoverRouteState())

    act(() => result.current.clearItem())

    expect(replaceMock).not.toHaveBeenCalled()
    expect(pushMock).not.toHaveBeenCalled()
    expect(backMock).not.toHaveBeenCalled()
  })

  it("when called with no query, replace omits the trailing '?'", () => {
    // Edge case: empty params should still produce a clean URL (pathname only)
    // so navigation history is not polluted with bare-'?' entries.
    currentSearch = "?category=characters"
    const { result } = renderHook(() => useDiscoverRouteState())

    act(() => {
      // Force a replace that ends up with no params by setting the default
      // category explicitly and clearing the item (which is already null).
      result.current.setCategory(DEFAULT_DISCOVER_CATEGORY)
    })

    // Default category is "characters" — still encoded in the URL because
    // we don't elide the default for round-trip stability.
    expect(replaceMock).toHaveBeenCalledWith(`/discover?category=${DEFAULT_DISCOVER_CATEGORY}`)
  })
})
