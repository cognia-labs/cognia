import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { AppSettings } from "@cognia/agent-config-types"
import { saveSettings } from "@/lib/db/settings"
import { useSettingsStore } from "@/stores/settings"
import { detectPlatform } from "@/lib/platform/detect"
import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"
import { AiSdkRuntimeCard } from "./ai-sdk-runtime-card"

jest.mock("@/lib/db/settings", () => ({ saveSettings: jest.fn() }))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: jest.fn(() => "web"),
}))

let settings: AppSettings

beforeEach(() => {
  jest.mocked(detectPlatform).mockReturnValue("tauri")
  settings = { id: "singleton" } as AppSettings
  useSettingsStore.setState({ settings })
  jest.mocked(saveSettings).mockImplementation(async (input) => {
    const patch = typeof input === "function" ? input(settings) : input
    settings = { ...settings, ...patch }
    return settings
  })
})

afterEach(() => __resetRuntimeSnapshotForTesting())

it("persists defaults, independent meter override and kill switch without erasing the mode", async () => {
  const user = userEvent.setup()
  render(<AiSdkRuntimeCard />)
  const mode = screen.getByRole("combobox", { name: "Mode" })
  expect(mode).toHaveTextContent("Standard")
  await user.click(mode)
  await user.click(screen.getByRole("option", { name: "Minimal" }))
  const meter = screen.getByRole("combobox", { name: "Runtime meter" })
  expect(meter).toHaveTextContent("Automatic")
  await user.click(meter)
  await user.click(screen.getByRole("option", { name: "Off" }))
  const suspend = screen.getByRole("switch", { name: "Suspend minimal mode" })
  await user.click(suspend)
  expect(settings.aiSdkRuntime).toEqual({
    engineMode: "minimal",
    runtimeMeterEnabled: false,
    minimalDisabled: true,
  })
  expect(suspend).toBeChecked()
  await user.click(suspend)
  await user.click(meter)
  await user.click(screen.getByRole("option", { name: "Automatic" }))
  expect(settings.aiSdkRuntime?.runtimeMeterEnabled).toBeUndefined()
  expect(mode).toHaveTextContent("Minimal")
})

it("validates and clears the shell timeout, merging against the latest settings", async () => {
  render(<AiSdkRuntimeCard />)
  const timeout = () => screen.getByRole("spinbutton", { name: "Maximum shell timeout (ms)" })
  const edit = (value: string) => {
    fireEvent.change(timeout(), { target: { value } })
    fireEvent.blur(timeout())
  }
  for (const invalid of ["999", "86400001", "1200.5"]) {
    edit(invalid)
    expect(screen.getByRole("alert")).toHaveTextContent("1,000")
    expect(saveSettings).not.toHaveBeenCalled()
  }
  settings.aiSdkRuntime = { runtimeMeterEnabled: true }
  edit("86400000")
  await waitFor(() =>
    expect(settings.aiSdkRuntime).toEqual({
      runtimeMeterEnabled: true,
      bashMaxTimeoutMs: 86_400_000,
    })
  )
  edit("")
  await waitFor(() => expect(settings.aiSdkRuntime?.bashMaxTimeoutMs).toBeUndefined())
})

it("keeps defaults read-only on a paired client", () => {
  jest.mocked(detectPlatform).mockReturnValue("mobile")
  setRuntimeSnapshot({
    target: { id: "host", kind: "companion", platform: "mobile", hostKind: "desktop" },
    vaultState: "unlocked",
    connectionState: "online",
    host: { compatible: true, operations: ["host_state_submit", "host_state_ai_sdk_minimal"] },
  })
  render(<AiSdkRuntimeCard />)
  expect(screen.getByText(/Change these defaults on the paired host/)).toBeInTheDocument()
  expect(screen.getByRole("switch")).toBeDisabled()
  expect(screen.getByRole("spinbutton")).toBeDisabled()
  expect(screen.getByRole("combobox", { name: "Mode" })).toBeDisabled()
})

it("explains the missing host in a standalone browser", () => {
  jest.mocked(detectPlatform).mockReturnValue("web")
  render(<AiSdkRuntimeCard />)
  expect(screen.getByText(/Requires the desktop app/)).toBeInTheDocument()
  expect(screen.getByRole("switch")).toBeDisabled()
  expect(screen.getByRole("spinbutton")).toBeDisabled()
})

it("shows save failures and releases the controls", async () => {
  jest.mocked(saveSettings).mockRejectedValueOnce(new Error("storage failed"))
  render(<AiSdkRuntimeCard />)
  await userEvent.click(screen.getByRole("switch"))
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not save")
  expect(screen.getByRole("switch")).not.toBeChecked()
  expect(screen.getByRole("switch")).toBeEnabled()
})
