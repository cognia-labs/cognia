/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"
import { useAutoMode, wallpaperPhase } from "./use-auto-mode"
import { clearLocalAutoModeManualOverride, recordLocalAutoModeManualOverride } from "./auto-mode"
import {
  __INTERNALS__ as CACHE,
  analysisCacheKey,
  writeCachedAnalysis,
} from "./wallpaper-analysis-cache"
import type { WallpaperThemeAnalysis } from "./wallpaper-theme-generator"
import {
  DEFAULT_BACKGROUND_SETTINGS,
  type Wallpaper,
} from "@cognia/plugin-contract/types/appearance/index"
import { useSettingsStore } from "@/stores/settings"
import { DEFAULT_AUTOMODE } from "@cognia/plugin-contract/types/appearance/index"
import type { AutoModeSettings } from "@cognia/plugin-contract/types/appearance/index"

const mockSetThemeCalls = jest.fn()
let liveThemeState = "system"
// Mirror real `next-themes` behaviour: every render returns a fresh `setTheme`
// function identity whenever theme state changes (the exact trigger for A02).
jest.mock("next-themes", () => ({
  useTheme: () => {
    const current = liveThemeState
    return {
      theme: current,
      setTheme: (next: string) => {
        liveThemeState = next
        mockSetThemeCalls(next)
      },
    }
  },
}))

let prefersDark = false
let mediaListeners = new Set<() => void>()

function installMatchMedia() {
  mediaListeners = new Set()
  window.matchMedia = jest.fn().mockImplementation((query: string) => ({
    matches: query.includes("dark") ? prefersDark : false,
    media: query,
    onchange: null,
    addEventListener: (_evt: string, fn: () => void) => mediaListeners.add(fn),
    removeEventListener: (_evt: string, fn: () => void) => mediaListeners.delete(fn),
    addListener: jest.fn(),
    removeListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })) as unknown as typeof window.matchMedia
}

function setupStore(autoMode: AutoModeSettings, theme = "system") {
  const save = jest.fn().mockImplementation(async (patch: Record<string, unknown>) => {
    useSettingsStore.setState(patch)
  })
  liveThemeState = theme
  useSettingsStore.setState({ autoMode, theme: theme as never, save: save as never })
  return save
}

const automode = (patch: Partial<AutoModeSettings>): AutoModeSettings => ({
  ...DEFAULT_AUTOMODE,
  ...patch,
})

beforeEach(() => {
  jest.useFakeTimers()
  jest.setSystemTime(new Date(2024, 0, 1, 12, 0, 0))
  prefersDark = false
  liveThemeState = "system"
  mockSetThemeCalls.mockClear()
  localStorage.clear()
  clearLocalAutoModeManualOverride()
  installMatchMedia()
})

afterEach(() => {
  clearLocalAutoModeManualOverride()
  jest.useRealTimers()
})

describe("useAutoMode", () => {
  it("does nothing while disabled", () => {
    const save = setupStore(automode({ enabled: false }))
    renderHook(() => useAutoMode())
    jest.advanceTimersByTime(120_000)
    expect(mockSetThemeCalls).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it("applies the system phase locally without writing synced settings.theme (首轮 7)", () => {
    prefersDark = true
    const save = setupStore(automode({ enabled: true, trigger: "system" }))
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).toHaveBeenCalledWith("dark")
    // Computed device phase must NOT be persisted into synced `settings.theme`.
    expect(save).not.toHaveBeenCalled()
  })

  it("applies the system phase on mount (light)", () => {
    prefersDark = false
    setupStore(automode({ enabled: true, trigger: "system" }))
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).toHaveBeenCalledWith("light")
  })

  it("does not self-trigger 30-minute snooze when next-themes recreates setTheme (A02)", () => {
    prefersDark = false
    const save = setupStore(automode({ enabled: true, trigger: "system" }), "system")
    const { rerender } = renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).toHaveBeenLastCalledWith("light")
    // Re-render with a new setTheme identity (simulating next-themes state update).
    rerender()
    // Flip OS preference to dark and fire media change listener.
    prefersDark = true
    act(() => {
      for (const listener of mediaListeners) listener()
    })
    expect(mockSetThemeCalls).toHaveBeenLastCalledWith("dark")
    expect(save).not.toHaveBeenCalled()
  })

  it("applies the schedule phase for the current time", () => {
    // 12:00 is inside the 07:00–19:00 light window.
    setupStore(
      automode({
        enabled: true,
        trigger: "schedule",
        schedule: { lightAt: "07:00", darkAt: "19:00" },
      })
    )
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).toHaveBeenCalledWith("light")
  })

  it("does not re-apply when live theme already matches", () => {
    prefersDark = true
    const save = setupStore(automode({ enabled: true, trigger: "system" }), "dark")
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it("suppresses switching during a device-local manual snooze without writing synced settings", () => {
    const save = setupStore(
      automode({
        enabled: true,
        trigger: "system",
        snoozeMs: 60 * 60 * 1000,
      }),
      "light"
    )
    recordLocalAutoModeManualOverride(Date.now())
    prefersDark = true
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it("suppresses switching during explicit autoMode.lastManualAt snooze", () => {
    const save = setupStore(
      automode({
        enabled: true,
        trigger: "system",
        lastManualAt: Date.now(),
        snoozeMs: 60 * 60 * 1000,
      })
    )
    prefersDark = true
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it("cleans up the interval and media listener on unmount", () => {
    setupStore(automode({ enabled: true, trigger: "system" }))
    const { unmount } = renderHook(() => useAutoMode())
    expect(() => unmount()).not.toThrow()
  })
})

describe("useAutoMode — wallpaper trigger", () => {
  const night: Wallpaper = {
    id: "wp_night",
    name: "night",
    kind: "color",
    source: { kind: "color", value: "#0b1020" },
    builtin: false,
    createdAt: 1,
  }
  const paper: Wallpaper = {
    id: "wp_paper",
    name: "paper",
    kind: "color",
    source: { kind: "color", value: "#fafaf9" },
    builtin: false,
    createdAt: 1,
  }
  const analysisOf = (hex: string): WallpaperThemeAnalysis => ({
    accent: hex,
    secondary: hex,
    dominant: hex,
    averageLuminance: 0.5,
    luminanceSpread: 0,
    darkExtreme: hex,
    brightExtreme: hex,
    baseVariant: "dark",
  })

  function showWallpaper(activeId: string | null): void {
    useSettingsStore.setState({
      background: { ...DEFAULT_BACKGROUND_SETTINGS, enabled: activeId !== null, activeId },
      wallpapers: [night, paper],
    } as never)
  }

  beforeEach(() => {
    localStorage.clear()
    CACHE.resetMemory()
  })

  it("picks the variant the active wallpaper suits", () => {
    writeCachedAnalysis(analysisCacheKey(night), analysisOf("#0b1020"))
    setupStore(automode({ enabled: true, trigger: "wallpaper" }), "light")
    showWallpaper("wp_night")
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).toHaveBeenCalledWith("dark")
  })

  it("follows the system until the wallpaper is measured, then switches", () => {
    prefersDark = false
    setupStore(automode({ enabled: true, trigger: "wallpaper" }), "system")
    showWallpaper("wp_night")
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).toHaveBeenLastCalledWith("light")
    act(() => writeCachedAnalysis(analysisCacheKey(night), analysisOf("#0b1020")))
    expect(mockSetThemeCalls).toHaveBeenLastCalledWith("dark")
  })

  it("re-evaluates straight away when the wallpaper changes", () => {
    writeCachedAnalysis(analysisCacheKey(night), analysisOf("#0b1020"))
    writeCachedAnalysis(analysisCacheKey(paper), analysisOf("#fafaf9"))
    setupStore(automode({ enabled: true, trigger: "wallpaper" }), "system")
    showWallpaper("wp_night")
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).toHaveBeenLastCalledWith("dark")
    act(() => showWallpaper("wp_paper"))
    expect(mockSetThemeCalls).toHaveBeenLastCalledWith("light")
  })

  it("follows the system with no wallpaper up", () => {
    prefersDark = true
    setupStore(automode({ enabled: true, trigger: "wallpaper" }), "light")
    showWallpaper(null)
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).toHaveBeenCalledWith("dark")
  })

  it("ignores wallpaper analyses under the other triggers", () => {
    prefersDark = false
    writeCachedAnalysis(analysisCacheKey(night), analysisOf("#0b1020"))
    setupStore(automode({ enabled: true, trigger: "system" }), "system")
    showWallpaper("wp_night")
    renderHook(() => useAutoMode())
    expect(mockSetThemeCalls).toHaveBeenLastCalledWith("light")
  })
})

describe("wallpaperPhase", () => {
  beforeEach(() => {
    localStorage.clear()
    CACHE.resetMemory()
  })

  it("is null without a painted, measured wallpaper", () => {
    expect(wallpaperPhase({ ...DEFAULT_BACKGROUND_SETTINGS }, [])).toBeNull()
    expect(
      wallpaperPhase({ ...DEFAULT_BACKGROUND_SETTINGS, enabled: true, activeId: "missing" }, [])
    ).toBeNull()
  })
})
