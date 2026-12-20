import { act, renderHook, waitFor } from "@testing-library/react"

import type { GlanceFleetSlice } from "@/lib/glance/snapshot"
import type {
  GlanceHomeSettings,
  GlanceLayoutEntry,
} from "@cognia/plugin-contract/types/glance/layout"

jest.mock("./use-glance-sources", () => ({ useGlanceSources: jest.fn() }))
jest.mock("@/hooks/use-document-hidden", () => ({ useDocumentHidden: jest.fn() }))
jest.mock("@/lib/glance/desktop-requests", () => ({ executeDesktopGlanceRequest: jest.fn() }))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn() }))
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }))
const mockPush = jest.fn()
// Next's router is one stable instance.
const mockRouter = { push: mockPush }
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter }))
jest.mock("@/stores/settings", () => {
  const state = {
    settings: {} as Record<string, unknown> | null,
    save: jest.fn(),
  }
  return {
    useSettingsStore: Object.assign(
      jest.fn((selector: (s: typeof state) => unknown) => selector(state)),
      { getState: () => state }
    ),
  }
})

import { useDocumentHidden } from "@/hooks/use-document-hidden"
import {
  executeDesktopGlanceRequest,
  type DesktopGlanceRequestDeps,
} from "@/lib/glance/desktop-requests"
import {
  DEFAULT_GLANCE_HOME_SETTINGS,
  homeSourceConfig,
  normalizeHomeEntries,
} from "@/lib/glance/home-layout"
import { withHomePreset } from "@/lib/glance/layout-edit"
import { DEFAULT_GLANCE_MOBILE_SETTINGS } from "@/lib/glance/mobile-layout"
import { DEFAULT_GLANCE_PANEL_SETTINGS, layoutFromPreset } from "@/lib/glance/presets"
import { isTauri } from "@/lib/tauri"
import { useSettingsStore } from "@/stores/settings"
import { toast } from "sonner"

import { useGlanceSources } from "./use-glance-sources"
import { useWelcomeGlance } from "./use-welcome-glance"

const sourcesMock = useGlanceSources as jest.Mock
const hiddenMock = useDocumentHidden as jest.Mock
const executeMock = executeDesktopGlanceRequest as jest.Mock
const isTauriMock = isTauri as jest.Mock
const settingsState = (
  useSettingsStore as unknown as {
    getState: () => { settings: Record<string, unknown> | null; save: jest.Mock }
  }
).getState()

const NOW = 1_900_000_000_000

function makeFleet(overrides: Partial<GlanceFleetSlice> = {}): GlanceFleetSlice {
  return {
    updatedAt: NOW,
    counts: { working: 0, awaiting: 0, failed: 0 },
    total: 0,
    rows: [],
    workflows: { running: 0, latest: null },
    ...overrides,
  }
}

const quota = { refreshAll: jest.fn(), refreshOne: jest.fn(), enable: jest.fn() }
const refreshUsage = jest.fn()

function mockSources(slices: Record<string, unknown> = {}) {
  sourcesMock.mockReturnValue({
    body: {
      generatedAt: NOW,
      config: DEFAULT_GLANCE_PANEL_SETTINGS,
      workspace: null,
      when: {},
      actions: [],
      fleet: null,
      usage: null,
      quota: null,
      agenda: null,
      activity: null,
      recents: null,
      pet: null,
      plugins: null,
      ...slices,
    },
    quota: { slice: null, ...quota },
    refreshUsage,
  })
}

const stored = (entries: GlanceLayoutEntry[], extra: Partial<GlanceHomeSettings> = {}) => ({
  ...DEFAULT_GLANCE_HOME_SETTINGS,
  preset: "custom" as const,
  entries: normalizeHomeEntries(entries),
  ...extra,
})

/** The deps the hook handed the executor on its last `send`. */
function lastDeps(): DesktopGlanceRequestDeps {
  return executeMock.mock.calls.at(-1)?.[1] as DesktopGlanceRequestDeps
}

beforeEach(() => {
  jest.clearAllMocks()
  settingsState.settings = {}
  settingsState.save.mockResolvedValue(undefined)
  hiddenMock.mockReturnValue(false)
  isTauriMock.mockReturnValue(true)
  executeMock.mockResolvedValue(null)
  mockSources()
})

describe("useWelcomeGlance", () => {
  describe("building", () => {
    it("builds nothing until an overview registers, and stops when it leaves", () => {
      const { result } = renderHook(() => useWelcomeGlance())
      expect(sourcesMock.mock.calls.at(-1)?.[0]).toBe(false)
      let unregister = () => {}
      act(() => {
        unregister = result.current.register()
      })
      expect(sourcesMock.mock.calls.at(-1)?.[0]).toBe(true)
      act(() => unregister())
      expect(sourcesMock.mock.calls.at(-1)?.[0]).toBe(false)
    })

    it("builds nothing while the window is hidden", () => {
      hiddenMock.mockReturnValue(true)
      const { result } = renderHook(() => useWelcomeGlance())
      act(() => {
        result.current.register()
      })
      expect(sourcesMock.mock.calls.at(-1)?.[0]).toBe(false)
    })

    it("builds for the welcome's own layout, fleet always on, on the desktop", () => {
      const layout = stored([
        { id: "usage", size: "expanded", hidden: false },
        { id: "fleet", size: "standard", hidden: true },
      ])
      settingsState.settings = { welcomeGlanceLayout: layout }
      renderHook(() => useWelcomeGlance())
      const options = sourcesMock.mock.calls.at(-1)?.[1]
      expect(options).toEqual({ config: homeSourceConfig(layout), platform: "desktop" })
      expect(options.config.entries.find((e: GlanceLayoutEntry) => e.id === "fleet").hidden).toBe(
        false
      )
    })

    it("reads the defaults when nothing is stored", () => {
      const { result } = renderHook(() => useWelcomeGlance())
      expect(result.current.settings).toEqual(DEFAULT_GLANCE_HOME_SETTINGS)
    })

    it("gives the modules a desktop context over the build", () => {
      const { result } = renderHook(() => useWelcomeGlance())
      const { glance } = result.current
      expect(glance.platform).toBe("desktop")
      expect(glance.width).toBe("standard")
      expect(glance.now).toBe(NOW)
      expect(glance.snapshot).toMatchObject({ version: 1, generatedAt: NOW })
      expect(glance.originOf).toBeUndefined()
    })
  })

  describe("what the grid draws", () => {
    it("keeps visible modules that speak, in order, and drops quiet ones", () => {
      settingsState.settings = {
        welcomeGlanceLayout: stored([
          { id: "fleet", size: "standard", hidden: false },
          { id: "recents", size: "standard", hidden: false },
          { id: "agenda", size: "standard", hidden: false },
          { id: "pet", size: "standard", hidden: true },
        ]),
      }
      // Nothing running, no conversations yet: fleet and recents are quiet.
      mockSources({ fleet: makeFleet(), recents: { updatedAt: NOW, rows: [] } })
      const { result } = renderHook(() => useWelcomeGlance())
      expect(result.current.entries.map((e) => e.id)).toEqual(["agenda"])
      expect(result.current.fleetShown).toBe(false)
    })

    it("draws fleet once something runs", () => {
      settingsState.settings = {
        welcomeGlanceLayout: stored([
          { id: "fleet", size: "standard", hidden: false },
          { id: "agenda", size: "standard", hidden: false },
        ]),
      }
      mockSources({ fleet: makeFleet({ counts: { working: 1, awaiting: 0, failed: 0 } }) })
      const { result } = renderHook(() => useWelcomeGlance())
      expect(result.current.entries.map((e) => e.id)).toEqual(["fleet", "agenda"])
      expect(result.current.fleetShown).toBe(true)
    })

    it("keeps a visible plugin entry for the grid to resolve", () => {
      settingsState.settings = {
        welcomeGlanceLayout: stored([
          { id: "plugin:acme:status", size: "standard", hidden: false },
        ]),
      }
      const { result } = renderHook(() => useWelcomeGlance())
      expect(result.current.entries.map((e) => e.id)).toEqual(["plugin:acme:status"])
    })

    it("offers the build's plugin catalogue to the editor", () => {
      const catalog = [
        {
          id: "plugin:acme:status",
          pluginId: "acme",
          title: "Status",
          icon: null,
          sizes: ["standard"],
          platforms: ["desktop"],
        },
      ]
      mockSources({ plugins: { updatedAt: NOW, catalog, modules: {} } })
      const { result } = renderHook(() => useWelcomeGlance())
      expect(result.current.pluginCatalog).toBe(catalog)
    })
  })

  describe("summary", () => {
    it("counts from the fleet slice, shown or not", () => {
      settingsState.settings = {
        welcomeGlanceLayout: stored([{ id: "fleet", size: "standard", hidden: true }]),
      }
      mockSources({
        fleet: makeFleet({
          counts: { working: 1, awaiting: 1, failed: 1 },
          workflows: { running: 1, latest: null },
        }),
      })
      const { result } = renderHook(() => useWelcomeGlance())
      expect(result.current.summary).toEqual({ needs: 2, running: 2 })
      // The card is hidden, so the summary is plain text.
      expect(result.current.fleetShown).toBe(false)
    })

    it("is null with nothing to report", () => {
      mockSources({ fleet: makeFleet() })
      const { result } = renderHook(() => useWelcomeGlance())
      expect(result.current.summary).toBeNull()
    })
  })

  describe("requests", () => {
    it("runs a module's request through the shared desktop executor", async () => {
      const { result } = renderHook(() => useWelcomeGlance())
      await expect(result.current.glance.send({ kind: "refresh" })).resolves.toBeNull()
      expect(executeMock).toHaveBeenCalledWith({ kind: "refresh" }, expect.any(Object))
      const deps = lastDeps()
      expect(deps.quota.refreshAll).toBe(quota.refreshAll)
      expect(deps.refreshUsage).toBe(refreshUsage)
      deps.navigate("/scheduler")
      expect(mockPush).toHaveBeenCalledWith("/scheduler")
    })

    it("routes a click the same way", () => {
      const { result } = renderHook(() => useWelcomeGlance())
      result.current.glance.route({ kind: "open-session", sessionId: "s-1" })
      expect(executeMock).toHaveBeenCalledWith(
        { kind: "open-session", sessionId: "s-1" },
        expect.any(Object)
      )
    })

    it("says so when a routed click fails, and stays quiet when it works", async () => {
      const { result } = renderHook(() => useWelcomeGlance())
      executeMock.mockResolvedValueOnce(null)
      result.current.glance.route({ kind: "start-step", step: "schedule" })
      await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(1))
      await Promise.resolve()
      expect(toast.error).not.toHaveBeenCalled()
      executeMock.mockResolvedValueOnce("errors.commandUnavailable")
      result.current.glance.route({ kind: "start-step", step: "folder" })
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("That command isn't available right now.")
      )
    })

    it("reads the usage scope of the welcome's layout when asked", async () => {
      const { result } = renderHook(() => useWelcomeGlance())
      await result.current.glance.send({ kind: "refresh" })
      expect(lastDeps().usageScope()).toBe("cognia")
      settingsState.settings = {
        welcomeGlanceLayout: stored([], {
          options: { usage: { scope: "all-tools", showSpend: false }, activity: { range: "3m" } },
        }),
      }
      expect(lastDeps().usageScope()).toBe("all-tools")
    })

    describe("layout requests edit the welcome's own layout", () => {
      async function apply(request: Parameters<DesktopGlanceRequestDeps["applyLayout"]>[0]) {
        const { result } = renderHook(() => useWelcomeGlance())
        await result.current.glance.send({ kind: "refresh" })
        return lastDeps().applyLayout(request)
      }
      const saved = () => settingsState.save.mock.calls.at(-1)?.[0]?.welcomeGlanceLayout

      it("sets the scope", async () => {
        await expect(apply({ kind: "set-scope", scope: "workspace" })).resolves.toBeNull()
        expect(saved().scope).toBe("workspace")
      })

      it("sets the usage options and the activity range", async () => {
        await apply({ kind: "set-usage-scope", scope: "all-tools" })
        expect(saved().options.usage.scope).toBe("all-tools")
        await apply({ kind: "set-show-spend", showSpend: true })
        expect(saved().options.usage.showSpend).toBe(true)
        await apply({ kind: "set-activity-range", range: "1y" })
        expect(saved().options.activity.range).toBe("1y")
      })

      it("applies an edit, without quick, and marks it custom", async () => {
        await apply({
          kind: "set-layout",
          entries: [
            { id: "quick", size: "standard", hidden: false },
            { id: "pet", size: "standard", hidden: false },
          ],
        })
        expect(saved().preset).toBe("custom")
        expect(saved().entries.filter((e: GlanceLayoutEntry) => !e.hidden)).toEqual([
          { id: "pet", size: "standard", hidden: false },
        ])
        expect(saved().entries.some((e: GlanceLayoutEntry) => e.id === "quick")).toBe(false)
      })

      it("hides one module, keeping its size, and marks the layout custom", async () => {
        await expect(apply({ kind: "hide-module", id: "start" })).resolves.toBeNull()
        const entry = saved().entries.find((e: GlanceLayoutEntry) => e.id === "start")
        expect(entry).toEqual({ id: "start", size: "expanded", hidden: true })
        expect(saved().preset).toBe("custom")
        // The rest of the default stays as it was.
        expect(
          saved()
            .entries.filter((e: GlanceLayoutEntry) => !e.hidden)
            .map((e: GlanceLayoutEntry) => e.id)
        ).toEqual(["fleet", "recents", "agenda", "quota", "usage"])
      })

      it("applies the welcome's own preset", async () => {
        await apply({ kind: "apply-preset", preset: "agent-ops" })
        expect(saved()).toEqual(withHomePreset(DEFAULT_GLANCE_HOME_SETTINGS, "agent-ops"))
      })

      it.each([
        { kind: "set-max-height", maxHeight: 400 },
        { kind: "set-width", width: "wide" },
        { kind: "set-delegate-visible", visible: false },
      ] as const)("refuses the tray's own $kind", async (request) => {
        await expect(apply(request)).resolves.toBe("errors.requestFailed")
        expect(settingsState.save).not.toHaveBeenCalled()
      })

      it("reports a failed write", async () => {
        settingsState.save.mockRejectedValue(new Error("disk"))
        await expect(apply({ kind: "set-scope", scope: "all" })).resolves.toBe(
          "errors.requestFailed"
        )
      })
    })
  })

  describe("save", () => {
    it("persists the welcome layout", async () => {
      const { result } = renderHook(() => useWelcomeGlance())
      const next = withHomePreset(DEFAULT_GLANCE_HOME_SETTINGS, "minimal")
      await expect(result.current.save(next)).resolves.toBeNull()
      expect(settingsState.save).toHaveBeenCalledWith({ welcomeGlanceLayout: next })
    })

    it("resolves an error key when the write fails", async () => {
      settingsState.save.mockRejectedValue(new Error("disk"))
      const { result } = renderHook(() => useWelcomeGlance())
      await expect(result.current.save(DEFAULT_GLANCE_HOME_SETTINGS)).resolves.toBe(
        "errors.requestFailed"
      )
    })
  })

  describe("layouts to copy", () => {
    it("offers the tray's layout in the desktop app, stored or default", () => {
      const { result, rerender } = renderHook(() => useWelcomeGlance())
      expect(result.current.trayEntries).toEqual(layoutFromPreset("balanced"))
      settingsState.settings = {
        trayPanelLayout: { ...DEFAULT_GLANCE_PANEL_SETTINGS, entries: layoutFromPreset("minimal") },
      }
      rerender()
      expect(result.current.trayEntries).toEqual(layoutFromPreset("minimal"))
    })

    it("offers no tray outside the desktop app", () => {
      isTauriMock.mockReturnValue(false)
      const { result } = renderHook(() => useWelcomeGlance())
      expect(result.current.trayEntries).toBeNull()
    })

    it("offers the phone's layout only once a phone has saved one", () => {
      const { result, rerender } = renderHook(() => useWelcomeGlance())
      expect(result.current.phoneEntries).toBeNull()
      settingsState.settings = { mobileGlanceLayout: DEFAULT_GLANCE_MOBILE_SETTINGS }
      rerender()
      expect(result.current.phoneEntries).toEqual(DEFAULT_GLANCE_MOBILE_SETTINGS.entries)
    })
  })

  it("returns the same object while nothing changed", () => {
    const { result, rerender } = renderHook(() => useWelcomeGlance())
    const first = result.current
    rerender()
    expect(result.current).toBe(first)
  })
})
