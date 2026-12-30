/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

import { fireEvent, render, screen } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { usePluginsStore } from "@/stores/plugins"
import PluginsRoutePage from "./page"

let mockCompact = false
let mockQuery = "section=library"
jest.mock("@/hooks/ui/use-compact-layout", () => ({
  useCompactLayout: () => mockCompact,
}))
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  usePathname: () => "/plugins",
  useSearchParams: () => new URLSearchParams(mockQuery),
}))

// FeaturePageShell uses `useIsMobile()` which calls `matchMedia` — jsdom
// doesn't ship a `matchMedia` implementation, so stub the hook to return
// the desktop branch unconditionally for this smoke test.
jest.mock("@/hooks/ui", () => ({
  useIsMobile: () => false,
  useMediaQuery: () => false,
  useIsNarrow: () => false,
  useBreakpoint: () => "desktop",
}))

const db = createDbTestFixture()
beforeAll(db.initialize)
beforeEach(async () => {
  await db.restore()
  mockCompact = false
  mockQuery = "section=library"
  usePluginsStore.setState({ activeSection: "discover", detailPluginId: null, detailOpen: false })
})
afterAll(db.dispose)

describe("PluginsRoutePage", () => {
  it("renders the PluginPanel's 3-pane shell inside the page container", async () => {
    const { container } = render(
      <TooltipProvider>
        <PluginsRoutePage />
      </TooltipProvider>
    )
    // The 3-pane shell renders the left-nav library section button as a
    // stable affordance of the new layout.
    expect(
      await screen.findByTestId("plugin-nav-library", undefined, { timeout: 10_000 })
    ).toBeInTheDocument()
    expect(container.querySelector("[data-bg-target='chat']")).toBeInTheDocument()
  })

  const renderPage = () => (
    <TooltipProvider>
      <PluginsRoutePage />
    </TooltipProvider>
  )

  it("keeps detail open across layout changes until leaving the workspace", async () => {
    mockQuery = "plugin=cognia-browser-tools&subtab=configure"
    const { rerender, unmount } = render(renderPage())
    await screen.findByTestId("plugin-nav-library")
    const selected = { detailPluginId: "cognia-browser-tools", detailSubTab: "configure" }
    expect(usePluginsStore.getState()).toMatchObject({ ...selected, detailOpen: true })

    mockQuery = ""
    mockCompact = true
    rerender(renderPage())
    await screen.findByTestId("plugins-mobile-body")
    expect(usePluginsStore.getState()).toMatchObject({ ...selected, detailOpen: true })
    expect(await screen.findByRole("dialog")).toBeVisible()

    mockCompact = false
    rerender(renderPage())
    await screen.findByTestId("plugin-nav-library")
    expect(usePluginsStore.getState()).toMatchObject({ ...selected, detailOpen: true })
    unmount()
    expect(usePluginsStore.getState()).toMatchObject({ ...selected, detailOpen: false })
  })

  it("keeps the selected section when the layout changes under the same link", async () => {
    const { rerender } = render(renderPage())
    const governance = await screen.findByRole("button", { name: "Governance" })
    fireEvent.click(governance)
    expect(await screen.findByTestId("plugin-governance-pane")).toBeInTheDocument()

    mockCompact = true
    rerender(renderPage())
    expect(await screen.findByRole("radio", { name: "Governance" })).toBeChecked()
    expect(screen.getByTestId("plugin-governance-pane")).toBeInTheDocument()

    mockCompact = false
    rerender(renderPage())
    expect(await screen.findByRole("button", { name: "Governance" })).toHaveAttribute(
      "aria-current",
      "page"
    )
    expect(usePluginsStore.getState().activeSection).toBe("governance")
  })
})
