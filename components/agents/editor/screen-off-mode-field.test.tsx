/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import characters from "@/i18n/messages/en/settings/characters.json"

import { ScreenOffModeField } from "./screen-off-mode-field"

let mockDesktop = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockDesktop }))

const mockHealth = { available: false, backend: "unknown", lastError: "" }
let mockError: string | null = null
const mockUseHealth = jest.fn((_options: { paused?: boolean }) => ({
  health: mockHealth,
  error: mockError,
}))
jest.mock("@/hooks/automation/use-virtual-display-health", () => ({
  useVirtualDisplayHealth: (options: { paused?: boolean }) => mockUseHealth(options),
}))

function renderField(checked = true) {
  const onChange = jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={{ settings: { characters } }}>
      <ScreenOffModeField checked={checked} onChange={onChange} />
    </NextIntlClientProvider>
  )
  return onChange
}

const problem = () => screen.queryByTestId("screen-off-problem")?.textContent ?? null

beforeEach(() => {
  mockDesktop = true
  mockError = null
  Object.assign(mockHealth, { available: false, backend: "unknown", lastError: "" })
  mockUseHealth.mockClear()
})

describe("ScreenOffModeField", () => {
  it("switches", () => {
    const onChange = renderField(false)
    fireEvent.click(screen.getByRole("switch", { name: "Screen-off mode" }))
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it("asks this computer only while the mode is on, and never a phone", () => {
    renderField(false)
    expect(mockUseHealth).toHaveBeenLastCalledWith({ paused: true })
    mockDesktop = false
    renderField(true)
    expect(mockUseHealth).toHaveBeenLastCalledWith({ paused: true })
    expect(problem()).toBeNull()
  })

  it.each([
    [{ backend: "unsupported" }, null, "has no virtual display"],
    [{ backend: "windows-parsec-vdd" }, null, "Set it up"],
    [{ backend: "macos-cgvirtualdisplay", lastError: "lid closed" }, null, "lid closed"],
    [{}, "not connected", "not connected"],
  ])("says why the display cannot be used: %j %s", (health, error, text) => {
    Object.assign(mockHealth, health)
    mockError = error
    renderField()
    expect(problem()).toContain(text)
  })

  it("says nothing when the display is ready or not asked yet", () => {
    renderField()
    expect(problem()).toBeNull()
    Object.assign(mockHealth, { available: true, backend: "windows-parsec-vdd" })
    renderField()
    expect(problem()).toBeNull()
  })
})
