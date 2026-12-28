/**
 * @jest-environment jsdom
 *
 * The section-wide settings provider. What it must guarantee: a write carries
 * only the fields that were changed, writes are serialized, a failed write
 * falls back to what the host holds, an answer that was overtaken is never
 * shown, and the master switch goes through `setEnabled`, never a save.
 */

import { useEffect } from "react"
import { act, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"

const settingsGet = jest.fn()
const settingsSet = jest.fn()
const setEnabled = jest.fn()
const killSwitch = jest.fn()
const killSwitchEngaged = jest.fn()
const haltStatus = jest.fn()
jest.mock("@/lib/automation/client", () => {
  const actual =
    jest.requireActual<typeof import("@/lib/automation/client")>("@/lib/automation/client")
  return {
    ...actual,
    desktop: {
      settingsGet: (...a: unknown[]) => settingsGet(...a),
      settingsSet: (...a: unknown[]) => settingsSet(...a),
      setEnabled: (...a: unknown[]) => setEnabled(...a),
      killSwitch: (...a: unknown[]) => killSwitch(...a),
      killSwitchEngaged: (...a: unknown[]) => killSwitchEngaged(...a),
      haltStatus: (...a: unknown[]) => haltStatus(...a),
    },
  }
})

const listeners = new Map<string, () => void>()
const unlisten = jest.fn()
jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(() => true),
  transport: {
    subscribe: jest.fn((event: string, cb: () => void) => {
      listeners.set(event, cb)
      return unlisten
    }),
  },
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}))

import {
  defaultAutomationSettings,
  type AutomationHaltStatus,
  type AutomationSettings,
  type AutomationSettingsPatch,
} from "@/lib/automation/client"
import { applySettingsPatch } from "@/lib/automation/settings-patch"
import { isTauri } from "@/lib/tauri"

import {
  AutomationSettingsProvider,
  KILL_SWITCH_EVENT,
  useAutomationSettings,
  type AutomationSettingsValue,
} from "./automation-settings-context"

let latest: AutomationSettingsValue | null = null

function Probe() {
  const value = useAutomationSettings()
  // Handed out from an effect: assigning a module variable during render is a
  // side effect the React Compiler lint rejects.
  useEffect(() => {
    latest = value
  })
  return (
    <div>
      <span data-testid="enabled">{String(value.settings?.enabled)}</span>
      <span data-testid="tier">{value.settings?.defaultTier ?? "none"}</span>
      <span data-testid="engaged">{String(value.killSwitchEngaged)}</span>
      <span data-testid="saving">{String(value.saving)}</span>
      <span data-testid="halt">{value.halt ? JSON.stringify(value.halt) : "none"}</span>
    </div>
  )
}

function renderProvider() {
  return render(
    <AutomationSettingsProvider>
      <Probe />
    </AutomationSettingsProvider>
  )
}

function host(over: Partial<AutomationSettings> = {}): AutomationSettings {
  return { ...defaultAutomationSettings(), ...over }
}

const SETTLED: AutomationHaltStatus = {
  halts: 0,
  inputSettled: true,
  displayActive: false,
  recording: false,
}

beforeEach(() => {
  latest = null
  listeners.clear()
  unlisten.mockReset()
  ;(isTauri as jest.Mock).mockReturnValue(true)
  settingsGet.mockReset().mockResolvedValue(host())
  settingsSet.mockReset().mockResolvedValue({ settings: host() })
  setEnabled
    .mockReset()
    .mockImplementation(async (enabled: boolean) => ({ settings: host({ enabled }) }))
  killSwitch.mockReset().mockResolvedValue(undefined)
  killSwitchEngaged.mockReset().mockResolvedValue(false)
  haltStatus.mockReset().mockResolvedValue(SETTLED)
  jest.mocked(toast.error).mockReset()
  jest.mocked(toast.warning).mockReset()
  jest.mocked(toast.success).mockReset()
})

describe("AutomationSettingsProvider", () => {
  it("loads the host settings and kill-switch state once mounted", async () => {
    killSwitchEngaged.mockResolvedValue(true)
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("tier")).toHaveTextContent("off"))
    expect(screen.getByTestId("engaged")).toHaveTextContent("true")
  })

  it("sends only the field that was changed", async () => {
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("enabled")).toHaveTextContent("false"))
    // The engine was switched on elsewhere after this provider loaded.
    settingsGet.mockResolvedValue(host({ enabled: true, defaultTier: "perCall" }))
    await act(() => latest!.update({ defaultTier: "perCall" }))
    expect(settingsSet).toHaveBeenCalledWith({ defaultTier: "perCall" })
    expect(screen.getByTestId("tier")).toHaveTextContent("perCall")
    expect(screen.getByTestId("enabled")).toHaveTextContent("true")
  })

  it("sends one write at a time and shows both edits until the host answers", async () => {
    renderProvider()
    await waitFor(() => expect(latest?.settings).not.toBeNull())
    const gate = Promise.withResolvers<void>()
    let stored = host()
    settingsGet.mockImplementation(async () => stored)
    settingsSet.mockImplementation(async (patch: AutomationSettingsPatch) => {
      await gate.promise
      stored = applySettingsPatch(stored, patch)
      return { settings: stored }
    })
    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = latest!.update({ defaultTier: "whitelist" })
      second = latest!.update({ consentTimeoutMs: 45_000 })
    })
    await waitFor(() => expect(settingsSet).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId("saving")).toHaveTextContent("true")
    expect(latest!.settings).toMatchObject({ defaultTier: "whitelist", consentTimeoutMs: 45_000 })
    await act(async () => {
      gate.resolve()
      await first
      await second
    })
    expect(stored).toMatchObject({ defaultTier: "whitelist", consentTimeoutMs: 45_000 })
    expect(screen.getByTestId("saving")).toHaveTextContent("false")
  })

  it("puts back the host's settings and reports when a write fails", async () => {
    renderProvider()
    await waitFor(() => expect(latest?.settings).not.toBeNull())
    settingsSet.mockRejectedValueOnce(new Error("WRITE_FAILED"))
    await act(() => latest!.update({ defaultTier: "whitelist" }))
    expect(toast.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ description: "WRITE_FAILED" })
    )
    expect(screen.getByTestId("tier")).toHaveTextContent("off")
  })

  it("keeps a change that is in force but says that it was not stored", async () => {
    renderProvider()
    await waitFor(() => expect(latest?.settings).not.toBeNull())
    settingsGet.mockResolvedValue(host({ defaultTier: "whitelist" }))
    settingsSet.mockResolvedValueOnce({ settings: host(), saveError: "disk full" })
    await act(() => latest!.update({ defaultTier: "whitelist" }))
    expect(screen.getByTestId("tier")).toHaveTextContent("whitelist")
    expect(toast.warning).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ description: "disk full" })
    )
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("never shows an answer that was read before the stop", async () => {
    settingsGet.mockResolvedValue(host({ enabled: true }))
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("enabled")).toHaveTextContent("true"))
    const slow = Promise.withResolvers<AutomationSettings>()
    settingsGet.mockReturnValueOnce(slow.promise)
    act(() => void latest!.refresh())
    settingsGet.mockResolvedValue(host({ enabled: false }))
    killSwitchEngaged.mockResolvedValue(true)
    await act(async () => listeners.get(KILL_SWITCH_EVENT)!())
    await waitFor(() => expect(screen.getByTestId("engaged")).toHaveTextContent("true"))
    await act(async () => slow.resolve(host({ enabled: true })))
    expect(screen.getByTestId("enabled")).toHaveTextContent("false")
  })

  it("resumes against the stops it has seen, never as part of a save", async () => {
    haltStatus.mockResolvedValue({ ...SETTLED, halts: 3 })
    renderProvider()
    await waitFor(() => expect(latest?.settings).not.toBeNull())
    settingsGet.mockResolvedValue(host({ enabled: true }))
    await act(() => latest!.setEnabled(true))
    expect(setEnabled).toHaveBeenCalledWith(true, 3)
    expect(settingsSet).not.toHaveBeenCalled()
    expect(screen.getByTestId("enabled")).toHaveTextContent("true")
  })

  it("does not claim to run when a stop came first", async () => {
    renderProvider()
    await waitFor(() => expect(latest?.settings).not.toBeNull())
    setEnabled.mockResolvedValueOnce({ settings: host({ enabled: false }) })
    await act(() => latest!.setEnabled(true))
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.warning).toHaveBeenCalledTimes(1)
  })

  it("follows a stop until input, screen and recorder have let go", async () => {
    killSwitchEngaged.mockResolvedValue(true)
    haltStatus.mockResolvedValueOnce({ ...SETTLED, displayActive: true, recording: true })
    haltStatus.mockResolvedValueOnce({ ...SETTLED, displayActive: true })
    renderProvider()
    await waitFor(() => expect(screen.getByTestId("halt")).toHaveTextContent('"recording":true'))
    await waitFor(() => expect(screen.getByTestId("halt")).toHaveTextContent('"recording":false'), {
      timeout: 2_000,
    })
    await waitFor(
      () => expect(screen.getByTestId("halt")).toHaveTextContent('"displayActive":false'),
      { timeout: 2_000 }
    )
    // Settled: nothing is left to poll for.
    const reads = haltStatus.mock.calls.length
    await act(() => new Promise((resolve) => setTimeout(resolve, 700)))
    expect(haltStatus).toHaveBeenCalledTimes(reads)
  })

  it("engages the kill switch and re-reads the host state", async () => {
    renderProvider()
    await waitFor(() => expect(latest?.settings).not.toBeNull())
    killSwitchEngaged.mockResolvedValue(true)
    await act(() => latest!.engageKillSwitch())
    expect(killSwitch).toHaveBeenCalledTimes(1)
    expect(toast.warning).toHaveBeenCalled()
    expect(screen.getByTestId("engaged")).toHaveTextContent("true")
  })

  it("follows a kill switch pulled from the tray or the hotkey", async () => {
    renderProvider()
    await waitFor(() => expect(listeners.has(KILL_SWITCH_EVENT)).toBe(true))
    killSwitchEngaged.mockResolvedValue(true)
    await act(async () => listeners.get(KILL_SWITCH_EVENT)!())
    await waitFor(() => expect(screen.getByTestId("engaged")).toHaveTextContent("true"))
  })

  it("stops listening when unmounted", async () => {
    const { unmount } = renderProvider()
    await waitFor(() => expect(listeners.has(KILL_SWITCH_EVENT)).toBe(true))
    unmount()
    expect(unlisten).toHaveBeenCalledTimes(listeners.size)
  })

  it("reads nothing off the desktop shell", () => {
    ;(isTauri as jest.Mock).mockReturnValue(false)
    renderProvider()
    expect(settingsGet).not.toHaveBeenCalled()
    expect(latest?.loading).toBe(false)
    expect(latest?.settings).toBeNull()
  })

  it("refuses to be read outside the provider", () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(() => render(<Probe />)).toThrow(/AutomationSettingsProvider/)
    spy.mockRestore()
  })
})
