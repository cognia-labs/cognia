/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import { TooltipProvider } from "@/components/ui/tooltip"

// The route page composes the heavy `<AppearanceSection />` via dynamic
// imports (six tabs, contrast audit, theme storage). Stub it here so the
// route's own header + suspense fallback are the unit under test.
jest.mock("@/components/settings/appearance", () => ({
  AppearanceSection: () => <div data-testid="stub-appearance-section">section</div>,
}))

import MobileAppearancePage from "./page"

describe("MobileAppearancePage", () => {
  it("renders the SubPageShell + embeds the shared section", () => {
    render(
      <TooltipProvider>
        <MobileAppearancePage />
      </TooltipProvider>
    )
    expect(screen.getByTestId("mobile-appearance-page")).toBeInTheDocument()
    expect(screen.getByTestId("mobile-sub-page-back")).toBeInTheDocument()
    expect(screen.getByTestId("stub-appearance-section")).toBeInTheDocument()
  })

  it("renders the localized section heading", () => {
    render(
      <TooltipProvider>
        <MobileAppearancePage />
      </TooltipProvider>
    )
    // next-intl is globally mocked to resolve real en.json keys, so the
    // heading reflects `mobile.me.sectionAppearance`.
    expect(screen.getByRole("heading", { level: 1, name: /appearance/i })).toBeInTheDocument()
  })

  it("mounts the section reset control in the mobile header", () => {
    render(
      <TooltipProvider>
        <MobileAppearancePage />
      </TooltipProvider>
    )
    expect(screen.getByTestId("section-reset-button")).toBeInTheDocument()
  })
})
