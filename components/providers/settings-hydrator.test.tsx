import { render, waitFor } from "@testing-library/react"
import { useSettingsStore } from "@/stores/settings"
import { SettingsHydrator } from "./settings-hydrator"
import { getSettings } from "@/lib/db/settings"
import { BOOT_MIRROR_STORAGE_KEY } from "@/lib/appearance/boot-script"
import {
  DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
  getBehaviorTelemetrySettings,
} from "@/lib/telemetry/events/settings"

jest.mock("@/lib/db/settings", () => ({
  getSettings: jest.fn().mockResolvedValue({
    id: "singleton",
    permissionMode: "default",
    alwaysAllowTools: [],
    builtinTools: {},
    theme: "dark",
  }),
  // Loading stores the tier aliases a new user starts with.
  saveSettings: jest.fn(async (patch: object) => ({ id: "singleton", theme: "dark", ...patch })),
  addAlwaysAllow: jest.fn(),
  removeAlwaysAllow: jest.fn(),
}))

jest.mock("@/lib/tts/keyring", () => ({
  loadAllProviderKeys: jest.fn().mockResolvedValue({}),
  setProviderKey: jest.fn(),
  clearProviderKey: jest.fn(),
}))

const mockStopFollowing = jest.fn()
jest.mock("@/stores/settings/follow-stored-settings", () => ({
  followStoredSettings: jest.fn(() => mockStopFollowing),
}))
import { followStoredSettings } from "@/stores/settings/follow-stored-settings"

let mockResolvedTheme: "light" | "dark" | undefined = "dark"
const mockSetPricingSource = jest.fn((_source: () => unknown) => mockDisposePricing)
const mockDisposePricing = jest.fn()
jest.mock("@/lib/usage/usage-ledger", () => ({
  setUsagePricingSettingsSource: (source: () => unknown) => mockSetPricingSource(source),
}))

jest.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: mockResolvedTheme }),
}))

describe("SettingsHydrator", () => {
  beforeEach(() => {
    useSettingsStore.setState({ settings: null, loaded: false })
    window.localStorage.clear()
    mockResolvedTheme = "dark"
  })

  it("preserves the mirror before settings load", async () => {
    window.localStorage.setItem(BOOT_MIRROR_STORAGE_KEY, "pending")
    render(<SettingsHydrator />)
    expect(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY)).toBe("pending")
    await waitFor(() => expect(useSettingsStore.getState().loaded).toBe(true))
    expect(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY)).toBeNull()
  })

  it("calls load() on mount and transitions loaded → true", async () => {
    expect(useSettingsStore.getState().loaded).toBe(false)
    render(<SettingsHydrator />)
    await waitFor(() => {
      expect(useSettingsStore.getState().loaded).toBe(true)
    })
  })

  it("hands the usage ledger the user's own rates while mounted (F15)", async () => {
    const { unmount } = render(<SettingsHydrator />)
    expect(mockSetPricingSource).toHaveBeenCalledTimes(1)
    const source = mockSetPricingSource.mock.calls[0][0]
    await waitFor(() => expect(useSettingsStore.getState().loaded).toBe(true))
    expect(source()).toBe(useSettingsStore.getState().settings)
    unmount()
    expect(mockDisposePricing).toHaveBeenCalled()
  })

  it("follows writes other than the store's for as long as it is mounted", async () => {
    // Account sync, a paired Host pull or write and other windows change the
    // row; without a follower the loaded store kept the values read at boot.
    const { unmount } = render(<SettingsHydrator />)
    expect(followStoredSettings).toHaveBeenCalledTimes(1)
    unmount()
    expect(mockStopFollowing).toHaveBeenCalledTimes(1)
  })

  it("is idempotent — second mount does not re-call getSettings", async () => {
    render(<SettingsHydrator />)
    await waitFor(() => {
      expect(useSettingsStore.getState().loaded).toBe(true)
    })
    expect((getSettings as jest.Mock).mock.calls.length).toBe(1)
    ;(getSettings as jest.Mock).mockClear()
    render(<SettingsHydrator />)
    await waitFor(() => {
      expect(useSettingsStore.getState().loaded).toBe(true)
    })
    expect((getSettings as jest.Mock).mock.calls.length).toBe(0)
  })

  it("writes the appearance mirror to localStorage for a non-default theme", async () => {
    // The default preset is governed by globals.css and is intentionally NOT
    // mirrored (see the default-base test below); a color preset is. Mark the
    // store loaded so the mount's load() early-returns instead of resetting
    // colorTheme back to "default".
    useSettingsStore.setState({
      settings: { id: "singleton" } as never,
      loaded: true,
      colorTheme: "ocean",
      activeCustomThemeId: null,
    })
    render(<SettingsHydrator />)
    await waitFor(() => {
      const raw = window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY)
      expect(raw).not.toBeNull()
    })
    const raw = window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY) ?? "{}"
    const mirror = JSON.parse(raw) as Record<string, string>
    expect(mirror.colorScheme).toBe("dark")
    expect(typeof mirror["--background"]).toBe("string")
    expect(typeof mirror["--foreground"]).toBe("string")
    expect(typeof mirror["--primary"]).toBe("string")
    expect(typeof mirror["--accent"]).toBe("string")
  })

  it("mirrors the full palette, so the account gate screens match the themed app", async () => {
    useSettingsStore.setState({
      settings: { id: "singleton" } as never,
      loaded: true,
      colorTheme: "ocean",
      activeCustomThemeId: null,
    })
    render(<SettingsHydrator />)
    await waitFor(() => {
      expect(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY)).not.toBeNull()
    })
    const mirror = JSON.parse(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY) ?? "{}") as {
      palette?: Record<string, string>
    }
    for (const cssVar of ["--card", "--muted", "--muted-foreground", "--input", "--border"]) {
      expect(typeof mirror.palette?.[cssVar]).toBe("string")
    }
  })

  it("mirrors the palette for an a11y override even on the default preset", async () => {
    useSettingsStore.setState({
      settings: { id: "singleton", a11y: { highContrast: "dark" } } as never,
      loaded: true,
      colorTheme: "default",
      activeCustomThemeId: null,
    })
    render(<SettingsHydrator />)
    await waitFor(() => {
      expect(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY)).not.toBeNull()
    })
    const mirror = JSON.parse(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY) ?? "{}") as {
      palette?: Record<string, string>
    }
    expect(typeof mirror.palette?.["--background"]).toBe("string")
  })

  it("does not write the mirror for the default preset, and clears any stale one", async () => {
    // Seed a stale mirror as if a custom theme had previously been active.
    window.localStorage.setItem(
      BOOT_MIRROR_STORAGE_KEY,
      JSON.stringify({ "--background": "#0b1220" })
    )
    // Default base: colorTheme "default" + no active custom theme. loaded:true
    // keeps load() from re-deriving the flat fields.
    useSettingsStore.setState({
      settings: { id: "singleton" } as never,
      loaded: true,
      colorTheme: "default",
      activeCustomThemeId: null,
    })
    render(<SettingsHydrator />)
    await waitFor(() => {
      expect(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY)).toBeNull()
    })
  })

  it("mirrors non-default layout knobs (radius/density) even for the default preset", async () => {
    useSettingsStore.setState({
      settings: {
        id: "singleton",
        radius: { base: 1 },
        density: { global: "spacious" },
      } as never,
      loaded: true,
      colorTheme: "default",
      activeCustomThemeId: null,
    })
    render(<SettingsHydrator />)
    await waitFor(() => {
      expect(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY)).not.toBeNull()
    })
    const mirror = JSON.parse(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY) ?? "{}")
    expect(mirror.vars["--radius"]).toBe("1rem")
    expect(mirror.attrs["data-density"]).toBe("spacious")
    // Default preset ⇒ no color vars in the mirror.
    expect(mirror["--background"]).toBeUndefined()
  })

  it("skips color mirroring while a plugin theme is directly active", async () => {
    useSettingsStore.setState({
      settings: { id: "singleton" } as never,
      loaded: true,
      colorTheme: "ocean",
      activeCustomThemeId: null,
      activePluginThemeId: "demo.neon",
    })
    render(<SettingsHydrator />)
    // A plugin theme paints via <style>, so no inline color mirror; and with
    // no non-default layout knobs the mirror is cleared entirely.
    await waitFor(() => {
      expect(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY)).toBeNull()
    })
  })

  it("does not write the mirror until next-themes has resolved", () => {
    mockResolvedTheme = undefined
    render(<SettingsHydrator />)
    expect(window.localStorage.getItem(BOOT_MIRROR_STORAGE_KEY)).toBeNull()
  })

  it("installs canonical behavior telemetry updates in the renderer runtime", async () => {
    const behaviorTelemetry = {
      ...DEFAULT_BEHAVIOR_TELEMETRY_SETTINGS,
      enabled: true,
      sampleRate: 0.25,
    }
    useSettingsStore.setState({
      settings: { id: "singleton", behaviorTelemetry } as never,
      loaded: true,
    })

    render(<SettingsHydrator />)

    await waitFor(() => {
      expect(getBehaviorTelemetrySettings()).toMatchObject({ enabled: true, sampleRate: 0.25 })
    })
    expect(
      JSON.parse(window.localStorage.getItem("cognia-behavior-telemetry-enabled") ?? "{}")
    ).toMatchObject({ enabled: true, sampleRate: 0.25 })
  })
})
