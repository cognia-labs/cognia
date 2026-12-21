import { fireEvent, render, screen } from "@testing-library/react"
import { SandboxToggleCard } from "./sandbox-toggle-card"

const mockSaveSettings = jest.fn()
jest.mock("@/lib/db/settings", () => ({
  saveSettings: (...args: unknown[]) => mockSaveSettings(...args),
}))

let mockSettings: Record<string, boolean | undefined> = {}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: { settings: typeof mockSettings }) => unknown) =>
    selector({ settings: mockSettings }),
}))

describe("SandboxToggleCard", () => {
  beforeEach(() => {
    mockSaveSettings.mockClear()
    mockSettings = {}
  })

  it("uses defaultEnabled when setting is unset and persists toggles", () => {
    render(
      <SandboxToggleCard
        settingKey="workspaceConfinementEnabled"
        defaultEnabled={true}
        title="Title"
        description="Desc"
        label="Label"
        note="Note"
        switchTestId="sandbox-test-switch"
      />
    )
    const sw = screen.getByTestId("sandbox-test-switch")
    expect(sw).toHaveAttribute("aria-checked", "true")
    fireEvent.click(sw)
    expect(mockSaveSettings).toHaveBeenCalledWith({ workspaceConfinementEnabled: false })
  })

  it("reflects explicit setting values from the store", () => {
    mockSettings = { sandboxDefaultEnabled: true }
    render(
      <SandboxToggleCard
        settingKey="sandboxDefaultEnabled"
        defaultEnabled={false}
        title="Title"
        description="Desc"
        label="Label"
        note="Note"
        switchTestId="sandbox-test-switch"
      />
    )
    expect(screen.getByTestId("sandbox-test-switch")).toHaveAttribute("aria-checked", "true")
  })
})
