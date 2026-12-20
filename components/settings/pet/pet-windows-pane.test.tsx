import { render, screen } from "@testing-library/react"

let mockProfile = "desktop"
jest.mock("@/components/platform/capability-gate", () => ({
  CapabilityGate: ({
    profiles,
    fallback,
    children,
  }: {
    profiles: string[]
    fallback: React.ReactNode
    children: React.ReactNode
  }) => <>{profiles.includes(mockProfile) ? children : fallback}</>,
}))
const controls = jest.fn()
jest.mock("@/components/pet/settings/pet-desktop-controls", () => ({
  PetDesktopControls: (props: { pet: unknown }) => {
    controls(props)
    return <div data-testid="stub-desktop-controls" />
  },
}))
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (s: unknown) => unknown) =>
    select({ petSettings: { enabled: true, motion: "full" } }),
}))
jest.mock("@/lib/pet/settings-sync", () => ({ updatePetSettings: jest.fn() }))

import { PetWindowsPane } from "./pet-windows-pane"

beforeEach(() => {
  mockProfile = "desktop"
  controls.mockClear()
})

describe("PetWindowsPane", () => {
  it("offers the figure's window controls on the desktop, with the stored settings", () => {
    render(<PetWindowsPane />)
    expect(screen.getByTestId("stub-desktop-controls")).toBeInTheDocument()
    expect(controls).toHaveBeenLastCalledWith(
      expect.objectContaining({ pet: { enabled: true, motion: "full" } })
    )
  })

  it("says where the figure lives on any other profile", () => {
    mockProfile = "web"
    render(<PetWindowsPane />)
    expect(screen.queryByTestId("stub-desktop-controls")).toBeNull()
    expect(screen.getByText("The pet figure lives in the desktop app.")).toBeInTheDocument()
  })
})
