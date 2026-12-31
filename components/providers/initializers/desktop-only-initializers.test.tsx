import { render, act } from "@testing-library/react"

import { DesktopOnlyInitializers } from "./desktop-only-initializers"

// Replace every `next/dynamic(...)` call with the same lightweight stub so we
// can assert how many gated children get rendered without pulling the real
// desktop subsystem graphs into the test.
jest.mock("next/dynamic", () => (loader: () => unknown) => {
  const consent = String(loader).includes("consent-overlay")
  const inventory = String(loader).includes("use-sandbox-connections")
  const lsp = String(loader).includes("editor-lsp-runtime-initializer")
  const dictation = String(loader).includes("dictation-initializer")
  const regionCapture = String(loader).includes("region-capture-initializer")
  const Stub = () => (
    <span
      data-testid="desktop-child"
      data-consent-overlay={consent || undefined}
      data-lsp={lsp || undefined}
      data-docker-inventory={inventory || undefined}
      data-dictation={dictation || undefined}
      data-region-capture={regionCapture || undefined}
    />
  )
  Stub.displayName = "MockDesktopChild"
  return Stub
})

const isTauriMock = jest.fn()
jest.mock("@/lib/native/utils", () => ({
  isTauri: () => isTauriMock(),
}))

let mockDesktopRequested = true
const mockMarkDesktopReady = jest.fn()
jest.mock("@/lib/boot/capabilities", () => ({
  getBootCapabilitySnapshot: () => (mockDesktopRequested ? 1 : 0),
  subscribeBootCapabilities: () => () => {},
  isBootCapabilityRequested: () => mockDesktopRequested,
  markBootCapabilityReady: (...args: unknown[]) => mockMarkDesktopReady(...args),
}))

let mockPetRole:
  | "main"
  | "web"
  | "overlay"
  | "popup"
  | "island"
  | "selection-toolbar"
  | "tray-panel"
  | "chat-copilot"
  | "region-picker" = "main"
jest.mock("@/lib/platform/window-role", () => ({
  getWindowRole: () => mockPetRole,
  isSecondaryOverlayRole: (role: string) =>
    role === "overlay" ||
    role === "popup" ||
    role === "island" ||
    role === "selection-toolbar" ||
    role === "tray-panel" ||
    role === "chat-copilot" ||
    role === "region-picker",
}))

describe("DesktopOnlyInitializers", () => {
  beforeEach(() => {
    isTauriMock.mockReset()
    mockMarkDesktopReady.mockClear()
    mockPetRole = "main"
    mockDesktopRequested = true
  })

  it("only mounts the editor LSP initializer for a web desktop-tools request", async () => {
    isTauriMock.mockReturnValue(false)
    let container!: HTMLElement
    await act(async () => {
      container = render(<DesktopOnlyInitializers />).container
    })
    expect(container.querySelectorAll('[data-testid="desktop-child"]')).toHaveLength(1)
    expect(container.querySelector('[data-lsp="true"]')).not.toBeNull()
    expect(container.querySelector('[data-docker-inventory="true"]')).toBeNull()
    mockDesktopRequested = false
    const { container: idle } = render(<DesktopOnlyInitializers />)
    expect(idle.querySelectorAll('[data-testid="desktop-child"]')).toHaveLength(0)
  })

  it("renders every desktop child once mounted on Tauri", async () => {
    isTauriMock.mockReturnValue(true)
    let container!: HTMLElement
    await act(async () => {
      container = render(<DesktopOnlyInitializers />).container
    })
    // Mirrors the count of gated children in the component — a guard against
    // silently dropping one when the list changes. (WindowShowInitializer,
    // WebviewHeartbeatInitializer and ExitConfirmationDialog moved up to
    // WindowLivenessInitializers. UpdateCheckInitializer moved out entirely:
    // the Update Center sweep covers every host, not just the desktop.
    // PetWindowInitializer was removed: PetMount owns the overlay's cold-start
    // open, and the two together opened the window twice at boot.
    // FileShareHostSyncInitializer joined for live file sharing, ADR-0222.
    // GlancePublisherInitializer joined for the tray panel, ADR-0225.
    // HarnessEvolutionInitializer joined for Harness Evolution, ADR-0237.
    // Best-of-N recovery was retired. Docker inventory joins at boot.)
    expect(container.querySelectorAll('[data-testid="desktop-child"]')).toHaveLength(34)
    expect(mockMarkDesktopReady).toHaveBeenCalledWith("desktop-tools")
  })

  it("keeps tray communication mounted before main profile requests desktop tools", async () => {
    isTauriMock.mockReturnValue(true)
    mockDesktopRequested = false
    let container!: HTMLElement
    await act(async () => {
      container = render(<DesktopOnlyInitializers />).container
    })
    expect(container.querySelectorAll('[data-docker-inventory="true"]')).toHaveLength(1)
    // Tray panel, glance publisher, consent overlay, desktop takeover, the window
    // for desktop tasks, region picker, dictation and Docker inventory.
    expect(container.querySelectorAll('[data-dictation="true"]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-testid="desktop-child"]')).toHaveLength(8)
  })

  it("takes region picker results and end notices before any desktop-tools route", async () => {
    isTauriMock.mockReturnValue(true)
    mockDesktopRequested = false
    let container!: HTMLElement
    await act(async () => {
      container = render(<DesktopOnlyInitializers />).container
    })
    expect(container.querySelectorAll('[data-region-capture="true"]')).toHaveLength(1)
    mockDesktopRequested = true
    const { container: full } = render(<DesktopOnlyInitializers />)
    // Mounted once, not again inside the desktop-tools bundle.
    expect(full.querySelectorAll('[data-region-capture="true"]')).toHaveLength(1)
  })

  it("can receive consent before any desktop-tools route has been opened", async () => {
    isTauriMock.mockReturnValue(true)
    mockDesktopRequested = false
    let container!: HTMLElement
    await act(async () => {
      container = render(<DesktopOnlyInitializers />).container
    })
    expect(container.querySelector('[data-consent-overlay="true"]')).not.toBeNull()
    expect(mockMarkDesktopReady).not.toHaveBeenCalled()
  })

  it.each([
    "overlay",
    "popup",
    "island",
    "selection-toolbar",
    "tray-panel",
    "chat-copilot",
    "region-picker",
  ] as const)("renders nothing in the %s pet window even on Tauri", async (role) => {
    isTauriMock.mockReturnValue(true)
    mockPetRole = role
    let container!: HTMLElement
    await act(async () => {
      container = render(<DesktopOnlyInitializers />).container
    })
    // The bundled initializers are all main-window concerns; the pet windows
    // must not run them (e.g. the character-pack fs scan the caps deny).
    expect(container.querySelectorAll('[data-testid="desktop-child"]')).toHaveLength(0)
  })
})
