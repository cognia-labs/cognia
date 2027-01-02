/**
 * @jest-environment jsdom
 */
import {
  CHAT_COPILOT_WINDOW_LABEL,
  getWindowRole,
  isBackgroundSmoke,
  ISLAND_WINDOW_LABEL,
  isMainAppWindow,
  isSecondaryOverlayRole,
  SELECTION_TOOLBAR_WINDOW_LABEL,
  PET_CARD_WINDOW_LABEL,
  PET_WINDOW_LABEL,
  REGION_PICKER_WINDOW_LABEL,
  USAGE_DOCK_WINDOW_LABEL,
} from "./window-role"

const TAURI_KEY = "__TAURI_INTERNALS__"

function setTauri(on: boolean, internals?: unknown) {
  if (on) {
    ;(window as unknown as Record<string, unknown>)[TAURI_KEY] = internals ?? {}
  } else {
    delete (window as unknown as Record<string, unknown>)[TAURI_KEY]
  }
}

describe("getWindowRole", () => {
  afterEach(() => setTauri(false))

  it("reserves background startup for the explicit marker on the current document", () => {
    expect(isBackgroundSmoke()).toBe(false)
    try {
      Object.defineProperty(window, "__COGNIA_BACKGROUND_SMOKE__", {
        configurable: true,
        value: false,
      })
      expect(isBackgroundSmoke()).toBe(false)
      Object.defineProperty(window, "__COGNIA_BACKGROUND_SMOKE__", {
        configurable: true,
        value: true,
      })
      expect(isBackgroundSmoke()).toBe(true)
    } finally {
      Reflect.deleteProperty(window, "__COGNIA_BACKGROUND_SMOKE__")
    }
  })

  it("returns 'web' outside Tauri (and never reads the label)", () => {
    setTauri(false)
    const getLabel = jest.fn<string | undefined, []>().mockReturnValue("pet")
    expect(getWindowRole(getLabel)).toBe("web")
    expect(getLabel).not.toHaveBeenCalled()
  })

  it("returns 'overlay' when the Tauri label is 'pet'", () => {
    setTauri(true)
    expect(getWindowRole(() => PET_WINDOW_LABEL)).toBe("overlay")
  })

  it("treats the retired 'pet-popup' label as an ordinary window", () => {
    // ADR-0273 replaced the pet's popup with a native menu: no window has the label.
    setTauri(true)
    expect(getWindowRole(() => "pet-popup")).toBe("main")
  })

  it("returns 'main' for any other Tauri label", () => {
    setTauri(true)
    expect(getWindowRole(() => "main")).toBe("main")
    expect(getWindowRole(() => "settings")).toBe("main")
  })

  it("returns 'main' when the Tauri label is missing", () => {
    setTauri(true)
    expect(getWindowRole(() => undefined)).toBe("main")
  })

  it("reads the webview label from __TAURI_INTERNALS__.metadata.currentWebview by default", () => {
    setTauri(true, { metadata: { currentWebview: { label: "pet" } } })
    expect(getWindowRole()).toBe("overlay")
  })

  it("falls back to the window label when the webview label is absent", () => {
    setTauri(true, { metadata: { currentWindow: { label: "pet" } } })
    expect(getWindowRole()).toBe("overlay")
  })

  it("falls back to the window label when currentWebview exists but has no label", () => {
    setTauri(true, { metadata: { currentWebview: {}, currentWindow: { label: "pet" } } })
    expect(getWindowRole()).toBe("overlay")
  })

  it("defaults to 'main' when the internals metadata is entirely missing", () => {
    setTauri(true, {})
    expect(getWindowRole()).toBe("main")
  })

  it("returns 'island' when the Tauri label is 'island'", () => {
    setTauri(true)
    expect(getWindowRole(() => ISLAND_WINDOW_LABEL)).toBe("island")
  })

  it("returns 'selection-toolbar' for the selection overlay label", () => {
    setTauri(true)
    expect(getWindowRole(() => SELECTION_TOOLBAR_WINDOW_LABEL)).toBe("selection-toolbar")
  })

  it("returns 'region-picker' for the region picker's overlay label", () => {
    setTauri(true)
    expect(getWindowRole(() => REGION_PICKER_WINDOW_LABEL)).toBe("region-picker")
    expect(REGION_PICKER_WINDOW_LABEL).toBe("region-picker")
  })

  it("returns 'pet-card' for the pet card window's label", () => {
    setTauri(true)
    expect(getWindowRole(() => PET_CARD_WINDOW_LABEL)).toBe("pet-card")
    expect(PET_CARD_WINDOW_LABEL).toBe("pet-card")
  })

  it("exposes the canonical pet window labels", () => {
    expect(PET_WINDOW_LABEL).toBe("pet")
    expect(ISLAND_WINDOW_LABEL).toBe("island")
    expect(SELECTION_TOOLBAR_WINDOW_LABEL).toBe("selection-toolbar")
  })
})

describe("isSecondaryOverlayRole", () => {
  it("covers every secondary overlay window and nothing else", () => {
    expect(isSecondaryOverlayRole("overlay")).toBe(true)
    expect(isSecondaryOverlayRole("island")).toBe(true)
    expect(isSecondaryOverlayRole("selection-toolbar")).toBe(true)
    expect(isSecondaryOverlayRole("region-picker")).toBe(true)
    expect(isSecondaryOverlayRole("pet-card")).toBe(true)
    expect(isSecondaryOverlayRole("main")).toBe(false)
    expect(isSecondaryOverlayRole("web")).toBe(false)
  })
})

describe("isMainAppWindow", () => {
  afterEach(() => setTauri(false))

  it("is true on the web (single browsing context)", () => {
    setTauri(false)
    expect(isMainAppWindow(() => PET_WINDOW_LABEL)).toBe(true)
  })

  it("is true for the main Tauri window", () => {
    setTauri(true)
    expect(isMainAppWindow(() => "main")).toBe(true)
    expect(isMainAppWindow(() => undefined)).toBe(true)
  })

  it("is false for the least-privilege pet overlay window", () => {
    setTauri(true)
    expect(isMainAppWindow(() => PET_WINDOW_LABEL)).toBe(false)
  })

  it("is false for the fleet island window", () => {
    setTauri(true)
    expect(isMainAppWindow(() => ISLAND_WINDOW_LABEL)).toBe(false)
  })

  it("is false for the system selection toolbar window", () => {
    setTauri(true)
    expect(isMainAppWindow(() => SELECTION_TOOLBAR_WINDOW_LABEL)).toBe(false)
  })

  it("is false for the region picker's overlay window", () => {
    setTauri(true)
    expect(isMainAppWindow(() => REGION_PICKER_WINDOW_LABEL)).toBe(false)
  })
})

describe("the Capacity Dock window (ADR-0165)", () => {
  beforeEach(() => setTauri(true))
  afterEach(() => setTauri(false))

  it("resolves its own role from the window label", () => {
    expect(getWindowRole(() => USAGE_DOCK_WINDOW_LABEL)).toBe("usage-dock")
  })

  it("is a secondary overlay, so no controller or initializer mounts in it", () => {
    expect(isSecondaryOverlayRole("usage-dock")).toBe(true)
  })

  it("is not the main app window", () => {
    // Its capability file grants a handful of commands. Anything gated on
    // `isMainAppWindow` would otherwise log denied-capability warnings there.
    expect(isMainAppWindow(() => USAGE_DOCK_WINDOW_LABEL)).toBe(false)
  })
})

describe("the desktop chat copilot overlay (ADR-0194)", () => {
  beforeEach(() => setTauri(true))
  afterEach(() => setTauri(false))

  it("is a secondary overlay with its own role, never the main window", () => {
    expect(getWindowRole(() => CHAT_COPILOT_WINDOW_LABEL)).toBe("chat-copilot")
    expect(isSecondaryOverlayRole("chat-copilot")).toBe(true)
    // The copilot controller and its capture command must mount only in main.
    expect(isMainAppWindow(() => CHAT_COPILOT_WINDOW_LABEL)).toBe(false)
  })
})

describe("the recorder controller window", () => {
  afterEach(() => setTauri(false))

  it("hydrates as a secondary window without owning main-window initializers", () => {
    setTauri(true)
    expect(getWindowRole(() => "recorder-controller")).toBe("recorder-controller")
    expect(isSecondaryOverlayRole(getWindowRole(() => "recorder-controller"))).toBe(true)
    expect(isMainAppWindow(() => "recorder-controller")).toBe(false)
  })
})
