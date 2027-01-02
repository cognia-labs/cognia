/** @jest-environment jsdom */
/**
 * Tests for Theme Plugin API
 */

import {
  createThemeAPI,
  clearCustomThemesForPluginContext,
  __resetThemeApiOwnershipForTesting,
} from "./theme-api"
import { initializePluginPermissions } from "@/lib/plugin/api/permission-api"
import { registerPluginTheme, __resetThemeRegistryForTesting } from "@/lib/theme/theme-registry"
import type { CustomTheme, ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"

// Mock settings store
let mockTheme = "light"
let mockColorTheme = "default"
let mockActiveCustomThemeId: string | null = null
let mockActivePluginThemeId: string | null = null
let mockCreateCounter = 0
const mockCustomThemes: CustomTheme[] = []
const mockSubscribers: Array<(state: unknown) => void> = []

/** A custom theme row whose two variants share one palette. */
function bothVariants(
  baseVariant: "light" | "dark",
  colors: Partial<ThemeColors>
): Pick<CustomTheme, "baseVariant" | "tokens"> {
  const side = colors as ThemeColors
  return { baseVariant, tokens: { light: side, dark: side } }
}

jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: {
    getState: jest.fn(() => ({
      theme: mockTheme,
      colorTheme: mockColorTheme,
      activeCustomThemeId: mockActiveCustomThemeId,
      activePluginThemeId: mockActivePluginThemeId,
      customThemes: mockCustomThemes,
      setTheme: jest.fn((mode) => {
        mockTheme = mode
        mockSubscribers.forEach((cb) => cb({ theme: mockTheme }))
      }),
      createCustomTheme: jest.fn((theme) => {
        // Monotonic counter so back-to-back registrations don't collide on
        // `Date.now()` and produce duplicate ids in the mock store.
        mockCreateCounter += 1
        const id = `custom-${mockCreateCounter}`
        mockCustomThemes.push({ ...theme, id })
        return id
      }),
      updateCustomTheme: jest.fn((id, updates) => {
        const idx = mockCustomThemes.findIndex((t) => t.id === id)
        if (idx >= 0) {
          Object.assign(mockCustomThemes[idx], updates)
        }
      }),
      deleteCustomTheme: jest.fn((id) => {
        const idx = mockCustomThemes.findIndex((t) => t.id === id)
        if (idx >= 0) mockCustomThemes.splice(idx, 1)
      }),
      chooseTheme: jest.fn((choice) => {
        if (choice.kind === "preset") mockColorTheme = choice.id
        mockActiveCustomThemeId = choice.kind === "custom" ? choice.id : null
        mockActivePluginThemeId = choice.kind === "plugin" ? choice.id : null
        mockSubscribers.forEach((cb) => cb({ colorTheme: mockColorTheme }))
      }),
      dropTheme: jest.fn((gone) => {
        if (gone.kind === "plugin" && gone.id === mockActivePluginThemeId) {
          mockActivePluginThemeId = null
        }
      }),
    })),
    subscribe: jest.fn((callback) => {
      mockSubscribers.push(callback)
      return () => {
        const idx = mockSubscribers.indexOf(callback)
        if (idx >= 0) mockSubscribers.splice(idx, 1)
      }
    }),
  },
}))

jest.mock("@/lib/themes", () => {
  const createColors = (suffix: string) => ({
    primary: `${suffix}-primary`,
    primaryForeground: `${suffix}-primary-foreground`,
    secondary: `${suffix}-secondary`,
    secondaryForeground: `${suffix}-secondary-foreground`,
    accent: `${suffix}-accent`,
    accentForeground: `${suffix}-accent-foreground`,
    background: `${suffix}-background`,
    foreground: `${suffix}-foreground`,
    muted: `${suffix}-muted`,
    mutedForeground: `${suffix}-muted-foreground`,
    card: `${suffix}-card`,
    cardForeground: `${suffix}-card-foreground`,
    border: `${suffix}-border`,
    ring: `${suffix}-ring`,
    destructive: `${suffix}-destructive`,
    destructiveForeground: `${suffix}-destructive-foreground`,
  })

  return {
    resolveActiveThemeColors: jest.fn(
      (input: {
        colorTheme: string
        resolvedTheme: "light" | "dark"
        activeCustomThemeId: string | null
        customThemes: CustomTheme[]
      }) => {
        const activeCustomTheme = input.activeCustomThemeId
          ? (input.customThemes.find((theme) => theme.id === input.activeCustomThemeId) ?? null)
          : null

        if (activeCustomTheme) {
          const customColors = createColors("custom")
          return {
            themeSource: "custom",
            colors: {
              ...customColors,
              ...activeCustomTheme.tokens?.[input.resolvedTheme],
            },
            derivedVariables: {},
            activeCustomTheme,
          }
        }

        const suffix = `${input.colorTheme}-${input.resolvedTheme}`
        return {
          themeSource: "preset",
          colors: createColors(suffix),
          derivedVariables: {},
          activeCustomTheme: null,
        }
      }
    ),
  }
})

describe("Theme API", () => {
  const testPluginId = "test-plugin"

  beforeEach(() => {
    mockTheme = "light"
    mockColorTheme = "default"
    mockActiveCustomThemeId = null
    mockActivePluginThemeId = null
    mockCustomThemes.length = 0
    mockSubscribers.length = 0
    mockCreateCounter = 0
    __resetThemeApiOwnershipForTesting()
    __resetThemeRegistryForTesting()
  })

  describe("createThemeAPI", () => {
    it("should create an API object with all expected methods", () => {
      const api = createThemeAPI(testPluginId)

      expect(api).toBeDefined()
      expect(typeof api.getTheme).toBe("function")
      expect(typeof api.getMode).toBe("function")
      expect(typeof api.getResolvedMode).toBe("function")
      expect(typeof api.setMode).toBe("function")
      expect(typeof api.getColorPreset).toBe("function")
      expect(typeof api.setColorPreset).toBe("function")
      expect(typeof api.getAvailablePresets).toBe("function")
      expect(typeof api.getColors).toBe("function")
      expect(typeof api.registerCustomTheme).toBe("function")
      expect(typeof api.updateCustomTheme).toBe("function")
      expect(typeof api.deleteCustomTheme).toBe("function")
      expect(typeof api.getCustomThemes).toBe("function")
      expect(typeof api.activateCustomTheme).toBe("function")
      expect(typeof api.activateRegisteredTheme).toBe("function")
      expect(typeof api.onThemeChange).toBe("function")
      expect(typeof api.applyScopedColors).toBe("function")
    })
  })

  describe("getTheme", () => {
    it("should return current theme state", () => {
      const api = createThemeAPI(testPluginId)

      const theme = api.getTheme()

      expect(theme.mode).toBe("light")
      expect(theme.resolvedMode).toBe("light")
      expect(theme.colorPreset).toBe("default")
      expect(theme.themeSource).toBe("preset")
      expect(theme.colors).toBeDefined()
    })
  })

  describe("getMode / setMode", () => {
    it("should get current mode", () => {
      const api = createThemeAPI(testPluginId)

      expect(api.getMode()).toBe("light")
    })

    it("should set mode", () => {
      const api = createThemeAPI(testPluginId)

      api.setMode("dark")

      expect(mockTheme).toBe("dark")
    })

    it("should handle system mode", () => {
      mockTheme = "system"
      const api = createThemeAPI(testPluginId)

      expect(api.getMode()).toBe("system")
    })
  })

  describe("getResolvedMode", () => {
    it("should return resolved mode for light", () => {
      mockTheme = "light"
      const api = createThemeAPI(testPluginId)

      expect(api.getResolvedMode()).toBe("light")
    })

    it("should return resolved mode for dark", () => {
      mockTheme = "dark"
      const api = createThemeAPI(testPluginId)

      expect(api.getResolvedMode()).toBe("dark")
    })

    it("should resolve system mode", () => {
      mockTheme = "system"
      const api = createThemeAPI(testPluginId)

      // In test environment without window.matchMedia, should default to light
      const resolved = api.getResolvedMode()
      expect(["light", "dark"]).toContain(resolved)
    })
  })

  describe("getColorPreset / setColorPreset", () => {
    it("should get current color preset", () => {
      const api = createThemeAPI(testPluginId)

      expect(api.getColorPreset()).toBe("default")
    })

    it("should set color preset", () => {
      const api = createThemeAPI(testPluginId)

      api.setColorPreset("ocean")

      expect(mockColorTheme).toBe("ocean")
    })
  })

  describe("getAvailablePresets", () => {
    it("should return all available presets", () => {
      const api = createThemeAPI(testPluginId)

      const presets = api.getAvailablePresets()

      expect(Array.isArray(presets)).toBe(true)
      expect(presets).toContain("default")
      expect(presets).toContain("ocean")
    })
  })

  describe("getColors", () => {
    it("should return current theme colors", () => {
      const api = createThemeAPI(testPluginId)

      const colors = api.getColors()

      expect(colors).toBeDefined()
      expect(colors.primary).toBeDefined()
      expect(colors.background).toBeDefined()
      expect(colors.foreground).toBeDefined()
    })

    it("should return dark colors when in dark mode", () => {
      mockTheme = "dark"
      const api = createThemeAPI(testPluginId)

      const colors = api.getColors()

      expect(colors.background).toBe("default-dark-background")
    })

    it("should return active custom theme colors when custom theme is active", () => {
      mockTheme = "dark"
      mockActiveCustomThemeId = "custom-theme"
      mockCustomThemes.push({
        id: "custom-theme",
        name: "Custom Theme",
        ...bothVariants("dark", {
          primary: "#112233",
          secondary: "#223344",
          accent: "#334455",
          background: "#111111",
          foreground: "#eeeeee",
          muted: "#222222",
        }),
      })

      const api = createThemeAPI(testPluginId)
      const theme = api.getTheme()

      expect(theme.themeSource).toBe("custom")
      expect(theme.colors.primary).toBe("#112233")
      expect(theme.customThemeId).toBe("custom-theme")
    })
  })

  describe("Custom theme management", () => {
    it("should register a custom theme", () => {
      const api = createThemeAPI(testPluginId)

      const id = api.registerCustomTheme({
        name: "My Theme",
        ...bothVariants("light", {
          primary: "#3b82f6",
          secondary: "#64748b",
          accent: "#3b82f6",
          background: "#ffffff",
          foreground: "#0f172a",
          muted: "#f1f5f9",
        }),
      })

      expect(id).toBeDefined()
      expect(mockCustomThemes.length).toBe(1)
      expect(mockCustomThemes[0].name).toBe("My Theme")
    })

    it("should update an owned custom theme and refuse foreign or user themes", () => {
      mockCustomThemes.push({
        id: "update-theme",
        name: "Original",
        ownerPluginId: testPluginId,
        ...bothVariants("light", {
          primary: "#000",
          secondary: "#000",
          accent: "#000",
          background: "#fff",
          foreground: "#000",
          muted: "#ccc",
        }),
      })
      mockCustomThemes.push({
        id: "user-theme",
        name: "User Theme",
        ...bothVariants("light", {
          primary: "#000",
          secondary: "#000",
          accent: "#000",
          background: "#fff",
          foreground: "#000",
          muted: "#ccc",
        }),
      })

      const api = createThemeAPI(testPluginId)
      api.updateCustomTheme("update-theme", { name: "Updated" })
      expect(mockCustomThemes[0].name).toBe("Updated")

      expect(() => api.updateCustomTheme("user-theme", { name: "Hijacked" })).toThrow(/not owned/)
      expect(mockCustomThemes[1].name).toBe("User Theme")
    })

    it("should delete an owned custom theme and refuse deleting foreign or user themes", () => {
      mockCustomThemes.push({
        id: "delete-theme",
        name: "To Delete",
        ownerPluginId: testPluginId,
        ...bothVariants("light", {
          primary: "#000",
          secondary: "#000",
          accent: "#000",
          background: "#fff",
          foreground: "#000",
          muted: "#ccc",
        }),
      })
      mockCustomThemes.push({
        id: "foreign-theme",
        name: "Other Plugin Theme",
        ownerPluginId: "other-plugin",
        ...bothVariants("light", {
          primary: "#000",
          secondary: "#000",
          accent: "#000",
          background: "#fff",
          foreground: "#000",
          muted: "#ccc",
        }),
      })

      const api = createThemeAPI(testPluginId)
      expect(() => api.deleteCustomTheme("foreign-theme")).toThrow(/not owned/)
      api.deleteCustomTheme("delete-theme")

      expect(mockCustomThemes.map((t) => t.id)).toEqual(["foreign-theme"])
    })

    it("should get all custom themes", () => {
      mockCustomThemes.push(
        {
          id: "t1",
          name: "Theme 1",
          ...bothVariants("light", {
            primary: "#000",
            secondary: "#000",
            accent: "#000",
            background: "#fff",
            foreground: "#000",
            muted: "#ccc",
          }),
        },
        {
          id: "t2",
          name: "Theme 2",
          ...bothVariants("dark", {
            primary: "#fff",
            secondary: "#fff",
            accent: "#fff",
            background: "#000",
            foreground: "#fff",
            muted: "#333",
          }),
        }
      )

      const api = createThemeAPI(testPluginId)
      const themes = api.getCustomThemes()

      expect(themes.length).toBe(2)
    })

    it("should activate a custom theme", () => {
      const api = createThemeAPI(testPluginId)
      api.activateCustomTheme("custom-theme-id")

      expect(mockActiveCustomThemeId).toBe("custom-theme-id")
    })

    it("persists the dual-variant tokens shape and stamps ownerPluginId", () => {
      const api = createThemeAPI(testPluginId)
      const light = { primary: "#111", background: "#fff", foreground: "#000" }
      const dark = { primary: "#eee", background: "#000", foreground: "#fff" }
      const id = api.registerCustomTheme({
        name: "Dual",
        baseVariant: "dark",
        tokens: { light, dark } as CustomTheme["tokens"],
      })
      const row = mockCustomThemes.find((t) => t.id === id)!
      expect(row.tokens?.light.primary).toBe("#111")
      expect(row.tokens?.dark.background).toBe("#000")
      expect(row.baseVariant).toBe("dark")
      expect(row.ownerPluginId).toBe(testPluginId)
      expect(row).not.toHaveProperty("colors")
      expect(row).not.toHaveProperty("isDark")
    })

    it("does not persist a single colors set the input does not declare", () => {
      const api = createThemeAPI(testPluginId)
      const id = api.registerCustomTheme({
        name: "Single",
        colors: { primary: "#123456", background: "#fff", foreground: "#000" },
        isDark: true,
      } as never)
      const row = mockCustomThemes.find((t) => t.id === id)!
      expect(row).not.toHaveProperty("colors")
      expect(row).not.toHaveProperty("isDark")
      expect(row.tokens).toBeUndefined()
      expect(row.baseVariant).toBe("light")
    })
  })

  describe("plugin theme direct activation", () => {
    it("activateRegisteredTheme sets the plugin pointer and clears the custom one", () => {
      mockActiveCustomThemeId = "custom-x"
      const api = createThemeAPI(testPluginId)
      api.activateRegisteredTheme("test-plugin.neon")
      expect(mockActivePluginThemeId).toBe("test-plugin.neon")
      expect(mockActiveCustomThemeId).toBeNull()
    })

    it("getTheme reflects the active plugin theme's palette", () => {
      registerPluginTheme({
        id: "test-plugin.neon",
        name: "Neon",
        pluginId: "test-plugin",
        variant: "dark",
        variables: {},
        colors: {
          primary: "#a855f7",
          background: "#101014",
          foreground: "#fafafa",
        } as never,
      })
      mockActivePluginThemeId = "test-plugin.neon"
      const api = createThemeAPI(testPluginId)
      const state = api.getTheme()
      expect(state.themeSource).toBe("plugin")
      expect(state.activePluginThemeId).toBe("test-plugin.neon")
      expect(state.colors.primary).toBe("#a855f7")
    })
  })

  describe("onThemeChange", () => {
    it("should subscribe to theme changes", () => {
      const api = createThemeAPI(testPluginId)
      const handler = jest.fn()

      const unsubscribe = api.onThemeChange(handler)

      expect(typeof unsubscribe).toBe("function")
      expect(mockSubscribers.length).toBe(1)
    })

    it("should unsubscribe when cleanup is called", () => {
      const api = createThemeAPI(testPluginId)
      const handler = jest.fn()

      const unsubscribe = api.onThemeChange(handler)
      expect(mockSubscribers.length).toBe(1)

      unsubscribe()
      expect(mockSubscribers.length).toBe(0)
    })

    it("emits changes when active custom theme colors are updated", () => {
      mockActiveCustomThemeId = "custom-theme"
      mockCustomThemes.push({
        id: "custom-theme",
        name: "Custom",
        ...bothVariants("light", {
          primary: "#000000",
          secondary: "#111111",
          accent: "#222222",
          background: "#ffffff",
          foreground: "#000000",
          muted: "#f1f5f9",
        }),
      })

      const api = createThemeAPI(testPluginId)
      const handler = jest.fn()
      const unsubscribe = api.onThemeChange(handler)

      // Both variants share one palette object, so this edits the painted side.
      mockCustomThemes[0].tokens!.light.primary = "#123456"
      mockSubscribers.forEach((callback) =>
        callback({
          theme: mockTheme,
          colorTheme: mockColorTheme,
          activeCustomThemeId: mockActiveCustomThemeId,
          customThemes: mockCustomThemes,
        })
      )

      expect(handler).toHaveBeenCalled()
      const payload = handler.mock.calls[0][0]
      expect(payload.themeSource).toBe("custom")
      expect(payload.colors.primary).toBe("#123456")

      unsubscribe()
    })
  })

  describe("clearCustomThemesForPluginContext", () => {
    it("removes every custom theme the plugin registered through the API", () => {
      const api = createThemeAPI("plugin-a")
      const otherApi = createThemeAPI("plugin-b")

      api.registerCustomTheme({
        name: "A-1",
        ...bothVariants("light", {
          primary: "#000",
          secondary: "#000",
          accent: "#000",
          background: "#fff",
          foreground: "#000",
          muted: "#ccc",
        }),
      })
      api.registerCustomTheme({
        name: "A-2",
        ...bothVariants("dark", {
          primary: "#fff",
          secondary: "#fff",
          accent: "#fff",
          background: "#000",
          foreground: "#fff",
          muted: "#333",
        }),
      })
      otherApi.registerCustomTheme({
        name: "B-1",
        ...bothVariants("light", {
          primary: "#111",
          secondary: "#222",
          accent: "#333",
          background: "#fff",
          foreground: "#000",
          muted: "#eee",
        }),
      })

      expect(mockCustomThemes).toHaveLength(3)

      clearCustomThemesForPluginContext("plugin-a")

      // Only plugin-b's theme survives.
      expect(mockCustomThemes).toHaveLength(1)
      expect(mockCustomThemes[0].name).toBe("B-1")
    })

    it("is idempotent — a second call for the same plugin is a no-op", () => {
      const api = createThemeAPI("plugin-a")
      api.registerCustomTheme({
        name: "A-1",
        ...bothVariants("light", {
          primary: "#000",
          secondary: "#000",
          accent: "#000",
          background: "#fff",
          foreground: "#000",
          muted: "#ccc",
        }),
      })

      clearCustomThemesForPluginContext("plugin-a")
      clearCustomThemesForPluginContext("plugin-a")

      expect(mockCustomThemes).toHaveLength(0)
    })

    it("does not throw when the plugin never registered anything", () => {
      expect(() => clearCustomThemesForPluginContext("ghost-plugin")).not.toThrow()
    })

    it("clears a live plugin theme owned by the disabled plugin", () => {
      mockActivePluginThemeId = "plugin-a.neon"
      clearCustomThemesForPluginContext("plugin-a")
      expect(mockActivePluginThemeId).toBeNull()
    })

    it("leaves another plugin's live theme untouched", () => {
      mockActivePluginThemeId = "plugin-b.neon"
      clearCustomThemesForPluginContext("plugin-a")
      expect(mockActivePluginThemeId).toBe("plugin-b.neon")
    })

    it("garbage-collects persisted rows by ownerPluginId even without in-memory tracking", () => {
      // Simulate a row that outlived the session's in-memory ownership map
      // (e.g. after a restart) — only the persisted ownerPluginId remains.
      mockCustomThemes.push({
        id: "orphan",
        name: "Orphan",
        ownerPluginId: "plugin-a",
        ...bothVariants("light", { primary: "#000", background: "#fff", foreground: "#000" }),
      })
      clearCustomThemesForPluginContext("plugin-a")
      expect(mockCustomThemes.find((t) => t.id === "orphan")).toBeUndefined()
    })

    it("stops tracking ids after `deleteCustomTheme` so subsequent clears skip them", () => {
      const api = createThemeAPI("plugin-a")
      const id1 = api.registerCustomTheme({
        name: "A-1",
        ...bothVariants("light", {
          primary: "#000",
          secondary: "#000",
          accent: "#000",
          background: "#fff",
          foreground: "#000",
          muted: "#ccc",
        }),
      })
      const id2 = api.registerCustomTheme({
        name: "A-2",
        ...bothVariants("dark", {
          primary: "#fff",
          secondary: "#fff",
          accent: "#fff",
          background: "#000",
          foreground: "#fff",
          muted: "#333",
        }),
      })

      // Plugin explicitly deletes one of its themes ahead of time.
      api.deleteCustomTheme(id1)
      expect(mockCustomThemes.map((t) => t.id)).toEqual([id2])

      clearCustomThemesForPluginContext("plugin-a")
      expect(mockCustomThemes).toHaveLength(0)
    })
  })

  describe("applyScopedColors", () => {
    it("should apply scoped colors to element", () => {
      const api = createThemeAPI(testPluginId)

      const mockElement = {
        style: {
          getPropertyValue: jest.fn(() => ""),
          setProperty: jest.fn(),
          removeProperty: jest.fn(),
        },
      } as unknown as HTMLElement

      const cleanup = api.applyScopedColors(mockElement, {
        primary: "#ff0000",
        background: "#ffffff",
      })

      expect(mockElement.style.setProperty).toHaveBeenCalled()
      expect(typeof cleanup).toBe("function")
    })

    // The plugin host maps keys with the themes bridge's catalog mapping, so a
    // chart token reaches the custom property the stylesheet reads.
    it("writes each key to the custom property the token catalog names", () => {
      const api = createThemeAPI(testPluginId)
      const setProperty = jest.fn()
      const mockElement = {
        style: { getPropertyValue: jest.fn(() => ""), setProperty, removeProperty: jest.fn() },
      } as unknown as HTMLElement

      api.applyScopedColors(mockElement, { chart1: "#123456", primary: "#ff0000" })

      expect(setProperty).toHaveBeenCalledWith("--chart-1", "#123456")
      expect(setProperty).toHaveBeenCalledWith("--primary", "#ff0000")
    })

    it("should restore original styles on cleanup", () => {
      const api = createThemeAPI(testPluginId)

      const mockElement = {
        style: {
          getPropertyValue: jest.fn(() => "original-value"),
          setProperty: jest.fn(),
          removeProperty: jest.fn(),
        },
      } as unknown as HTMLElement

      const cleanup = api.applyScopedColors(mockElement, {
        primary: "#ff0000",
      })

      cleanup()

      // Should restore original value
      expect(mockElement.style.setProperty).toHaveBeenCalledWith(
        expect.any(String),
        "original-value"
      )
    })
  })
})

// W2.3: theme mutations are permission-gated (reads ride the default
// theme:read grant); grant the suite's plugins theme:write.
beforeAll(() => {
  for (const id of ["test-plugin", "plugin-a", "plugin-b"]) {
    initializePluginPermissions(id, ["theme:read", "theme:write"])
  }
})

describe("permission gate", () => {
  it("allows reads via the default grant but blocks writes", () => {
    const api = createThemeAPI("no-perms-plugin")
    initializePluginPermissions("no-perms-plugin", [])
    expect(() => api.getMode()).not.toThrow()
    expect(() => api.setMode("dark")).toThrow(/theme:write/)
  })
})
