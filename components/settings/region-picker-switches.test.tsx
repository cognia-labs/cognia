/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))

let capabilities: unknown = null
jest.mock("@/hooks/chat/use-region-picker-capabilities", () => ({
  useRegionPickerCapabilities: () => capabilities,
}))

const setPreferencesMock = jest.fn()
jest.mock("@/lib/tauri/region-picker", () => ({
  ...jest.requireActual("@/lib/tauri/region-picker"),
  setRegionPickerPreferences: (...args: unknown[]) => setPreferencesMock(...args),
}))

import { toast } from "sonner"

import { REGION_PICKER_SETTING_ID, RegionPickerSwitches } from "./region-picker-switches"

const OFF = { enabled: false, elementSnap: false }
const ON = { enabled: true, elementSnap: true }

function caps(overrides: {
  platform?: string
  platformSupported?: boolean
  accessibility?: string
  enabled?: boolean
  elementSnap?: boolean
  defaults?: { enabled: boolean; elementSnap: boolean }
  preferences?: Record<string, boolean>
}) {
  const defaults = overrides.defaults ?? OFF
  const enabled = overrides.enabled ?? defaults.enabled
  const elementSnap = overrides.elementSnap ?? defaults.elementSnap
  const platformSupported = overrides.platformSupported ?? true
  return {
    supported: platformSupported && enabled,
    platform: overrides.platform ?? "macos",
    platformSupported,
    screenRecording: "granted",
    accessibility: overrides.accessibility ?? "granted",
    elementSnap: platformSupported && enabled && elementSnap,
    rollout: { enabled, elementSnap, defaults, preferences: overrides.preferences ?? {} },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  setPreferencesMock.mockResolvedValue(undefined)
})

it("renders nothing until the capabilities are read", () => {
  capabilities = null
  const { container } = render(<RegionPickerSwitches />)
  expect(container).toBeEmptyDOMElement()
})

it("renders nothing where the picker is unsupported (headless Linux, web, mobile)", () => {
  capabilities = caps({ platform: "linux", platformSupported: false, enabled: true })
  const { container } = render(<RegionPickerSwitches />)
  expect(container).toBeEmptyDOMElement()
})

it("shows both switches on by default without the default-off note on enabled platforms", () => {
  capabilities = caps({ platform: "macos", defaults: ON })
  render(<RegionPickerSwitches />)
  expect(screen.getByRole("switch", { name: "enabled" })).toBeChecked()
  expect(screen.getByRole("switch", { name: "elementSnap" })).toBeChecked()
  expect(screen.queryByText(/defaultOffNote/)).toBeNull()
  expect(screen.getAllByText('followsDefault:{"state":"stateOn"}')).toHaveLength(2)
})

it("shows only the master switch on Linux where control snapping is not yet enabled", async () => {
  capabilities = caps({
    platform: "linux",
    platformSupported: true,
    defaults: { enabled: true, elementSnap: false },
  })
  render(<RegionPickerSwitches />)
  expect(screen.getByRole("switch", { name: "enabled" })).toBeChecked()
  expect(screen.queryByRole("switch", { name: "elementSnap" })).toBeNull()
  expect(screen.queryByText(/defaultOffNote/)).toBeNull()
  fireEvent.click(screen.getByRole("switch", { name: "enabled" }))
  await waitFor(() => expect(setPreferencesMock).toHaveBeenCalledWith({ enabled: false }))
})

it("shows both switches off by default and says why", () => {
  capabilities = caps({})
  render(<RegionPickerSwitches />)
  expect(screen.getByRole("switch", { name: "enabled" })).not.toBeChecked()
  expect(screen.getByRole("switch", { name: "elementSnap" })).not.toBeChecked()
  // Control snapping cannot be on without the picker.
  expect(screen.getByRole("switch", { name: "elementSnap" })).toBeDisabled()
  expect(screen.getByText('defaultOffNote:{"platform":"macOS"}')).toBeInTheDocument()
  expect(screen.getAllByText('followsDefault:{"state":"stateOff"}')).toHaveLength(2)
  expect(screen.queryByRole("button", { name: "resetDefaults" })).toBeNull()
  expect(document.querySelector(`[data-setting-id="${REGION_PICKER_SETTING_ID}"]`)).not.toBeNull()
})

it("turns the picker on, keeping the other choice as it was", async () => {
  capabilities = caps({ platform: "windows" })
  render(<RegionPickerSwitches />)
  expect(screen.getByText('defaultOffNote:{"platform":"Windows"}')).toBeInTheDocument()
  fireEvent.click(screen.getByRole("switch", { name: "enabled" }))
  await waitFor(() => expect(setPreferencesMock).toHaveBeenCalledWith({ enabled: true }))
})

it("turns control snapping off on its own and goes back to the defaults", async () => {
  capabilities = caps({
    enabled: true,
    elementSnap: true,
    preferences: { enabled: true, elementSnap: true },
  })
  render(<RegionPickerSwitches />)
  const snap = screen.getByRole("switch", { name: "elementSnap" })
  expect(snap).toBeChecked()
  expect(screen.queryByText(/followsDefault/)).toBeNull()
  fireEvent.click(snap)
  await waitFor(() =>
    expect(setPreferencesMock).toHaveBeenCalledWith({ enabled: true, elementSnap: false })
  )
  fireEvent.click(screen.getByRole("button", { name: "resetDefaults" }))
  await waitFor(() => expect(setPreferencesMock).toHaveBeenLastCalledWith({}))
})

it("points at the missing Accessibility permission when control snapping is on", () => {
  capabilities = caps({
    enabled: true,
    elementSnap: true,
    accessibility: "missing",
    preferences: { enabled: true, elementSnap: true },
  })
  render(<RegionPickerSwitches />)
  expect(screen.getByText("accessibilityNeeded")).toBeInTheDocument()
})

it("says so when the choice could not be saved, and holds the switches while saving", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  let fail: (error: unknown) => void = () => {}
  setPreferencesMock.mockReturnValue(
    new Promise((_, reject) => {
      fail = reject
    })
  )
  capabilities = caps({})
  render(<RegionPickerSwitches />)
  fireEvent.click(screen.getByRole("switch", { name: "enabled" }))
  await waitFor(() => expect(screen.getByRole("switch", { name: "enabled" })).toBeDisabled())
  await act(async () => fail({ code: "preferencesFailed", message: "read-only" }))
  expect(toast.error).toHaveBeenCalledWith("saveFailed")
  expect(screen.getByRole("switch", { name: "enabled" })).not.toBeDisabled()
  warn.mockRestore()
})
