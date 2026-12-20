import { render, screen, within } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}))
jest.mock("./radar-panel", () => ({ RadarPanel: () => <div data-testid="radar-panel" /> }))
jest.mock("@/components/capture/capture-settings-panel", () => ({
  CaptureSettingsPanel: () => <div data-testid="capture-settings-panel" />,
}))

import RadarSettingsSection from "./radar-settings-section"

describe("RadarSettingsSection", () => {
  it("shows the radar panel", () => {
    render(<RadarSettingsSection />)
    expect(
      within(screen.getByTestId("radar-settings-section")).getByTestId("radar-panel")
    ).toBeInTheDocument()
  })

  it("holds the capture sources the report reads, under their own heading", () => {
    // The capture settings lived in the pet console's Insights tab until
    // ADR-0273 deleted it; this section is now their only home.
    render(<RadarSettingsSection />)
    const sources = screen.getByRole("region", { name: "radar.captureSources.title" })
    expect(sources).toHaveAttribute("data-testid", "radar-capture-sources")
    expect(within(sources).getByText("radar.captureSources.description")).toBeInTheDocument()
    expect(within(sources).getByTestId("capture-settings-panel")).toBeInTheDocument()
  })
})
