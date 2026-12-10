/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

let searchParams = new URLSearchParams()
const replace = jest.fn()

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => searchParams,
}))
jest.mock("./tabs", () => ({
  DataOverviewTab: () => <div data-testid="data-overview-tab" />,
  BackupRestoreTab: () => <div data-testid="backup-restore-tab" />,
  DomainTransferTab: () => <div data-testid="domain-transfer-tab" />,
  MaintenanceTab: () => <div data-testid="maintenance-tab" data-setting-id="telemetry" />,
}))

import { DataSection } from "./data-section"

describe("DataSection", () => {
  beforeEach(() => {
    searchParams = new URLSearchParams()
    replace.mockClear()
  })

  it("defaults to the overview tab when no tab or focus param is present", () => {
    render(<DataSection />)
    expect(screen.getByTestId("data-overview-tab")).toBeInTheDocument()
  })

  it("auto-selects the maintenance tab when ?focus=telemetry is requested (audit A06)", () => {
    searchParams = new URLSearchParams("section=data&focus=telemetry")
    const { container } = render(<DataSection />)
    expect(screen.getByTestId("maintenance-tab")).toBeInTheDocument()
    expect(container.querySelector('[data-setting-id="telemetry"]')).toBeInTheDocument()
  })
})
