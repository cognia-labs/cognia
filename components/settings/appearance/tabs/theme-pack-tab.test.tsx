/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

let resolvedTheme = "dark"

jest.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme }),
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (k: string) => k,
}))

const toastSuccess = jest.fn()
const toastInfo = jest.fn()
const toastWarning = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    error: (...a: unknown[]) => toastError(...a),
    success: (...a: unknown[]) => toastSuccess(...a),
    info: (...a: unknown[]) => toastInfo(...a),
    warning: (...a: unknown[]) => toastWarning(...a),
  },
}))

const persisted = jest.fn()
const save = jest.fn(async (edit: (current: Record<string, unknown>) => unknown) => {
  persisted(edit(mockSettings))
})
let mockSettings: Record<string, unknown> = {}

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({
      settings: mockSettings,
      save,
    }),
}))

import { ThemePackTab } from "./theme-pack-tab"
import {
  registerThemePack,
  __resetThemePackRegistryForTesting,
} from "@/lib/theme/theme-pack-registry"

beforeEach(() => {
  jest.clearAllMocks()
  __resetThemePackRegistryForTesting()
  resolvedTheme = "dark"
  mockSettings = {}
})

describe("ThemePackTab", () => {
  it("shows the empty state when no packs are registered", () => {
    render(<ThemePackTab />)
    expect(screen.getByText("empty")).toBeInTheDocument()
  })

  it("reports failed persistence and never acknowledges or double-applies while saving", async () => {
    registerThemePack({
      pluginId: "demo",
      pack: { id: "aurora", name: "Aurora", applies: { themeId: "ocean", wallpaperId: "wall" } },
    })
    let fail!: (error: Error) => void
    const pending = new Promise<void>((_, reject) => {
      fail = reject
    })
    save.mockReturnValueOnce(pending)
    render(<ThemePackTab />)
    const button = screen.getByRole("button", { name: "apply: Aurora" })
    fireEvent.click(button)
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(save).toHaveBeenCalledTimes(1)
    fail(new Error("write failed"))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith("applyFailed"))
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(button).toBeEnabled()
  })

  it("lists registered packs and applies one on click", async () => {
    registerThemePack({
      pluginId: "demo",
      pluginName: "Demo",
      pack: {
        id: "sunset",
        name: "Sunset",
        description: "warm",
        applies: { themeId: "sunset", radius: 0.5 },
      },
    })
    render(<ThemePackTab />)
    expect(screen.getByText("Sunset")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "apply: Sunset" }))
    // "sunset" is a host colour preset → single batched save with colorTheme, radius, and canonical pack id.
    expect(save).toHaveBeenCalledTimes(1)
    expect(persisted).toHaveBeenCalledWith(
      expect.objectContaining({
        colorTheme: "sunset",
        radius: expect.objectContaining({ base: 0.5 }),
        activeThemePackId: "demo.sunset",
      })
    )
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("applySuccess"))
  })

  it("shows active badge and surfaces partial-apply feedback when fields are skipped (首轮 8)", async () => {
    mockSettings = { activeThemePackId: "partial" }
    registerThemePack({
      pluginId: "demo",
      pluginName: "Demo",
      pack: {
        id: "partial",
        name: "Partial Pack",
        applies: { themeId: "ocean", monacoTheme: "vs-dark" },
      },
    })
    render(<ThemePackTab />)
    expect(screen.getByText("active")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "apply: Partial Pack" }))
    await waitFor(() => expect(toastInfo).toHaveBeenCalledWith("applyPartial"))
  })

  it("renders the preview matching the resolved app theme", () => {
    registerThemePack({
      pluginId: "demo",
      pack: {
        id: "ops",
        name: "Operations",
        preview: { light: "/plugins/demo/light.webp", dark: "/plugins/demo/dark.webp" },
        applies: {},
      },
    })

    const { rerender } = render(<ThemePackTab />)
    expect(screen.getByTestId("theme-pack-preview-ops")).toHaveAttribute(
      "src",
      "/plugins/demo/dark.webp"
    )

    resolvedTheme = "light"
    rerender(<ThemePackTab />)
    expect(screen.getByTestId("theme-pack-preview-ops")).toHaveAttribute(
      "src",
      "/plugins/demo/light.webp"
    )
  })

  it("falls back to the available preview variant", () => {
    registerThemePack({
      pluginId: "demo",
      pack: {
        id: "single-preview",
        name: "Single Preview",
        preview: { light: "/plugins/demo/only-light.webp" },
        applies: {},
      },
    })

    render(<ThemePackTab />)
    expect(screen.getByTestId("theme-pack-preview-single-preview")).toHaveAttribute(
      "src",
      "/plugins/demo/only-light.webp"
    )
  })

  it("falls back to the dark preview while the app uses light mode", () => {
    resolvedTheme = "light"
    registerThemePack({
      pluginId: "demo",
      pack: {
        id: "dark-only-preview",
        name: "Dark-only Preview",
        preview: { dark: "/plugins/demo/only-dark.webp" },
        applies: {},
      },
    })

    render(<ThemePackTab />)
    expect(screen.getByTestId("theme-pack-preview-dark-only-preview")).toHaveAttribute(
      "src",
      "/plugins/demo/only-dark.webp"
    )
  })

  it("never fetches a preview the plugin points off this machine", () => {
    // Opening the tab must not become a beacon. The card draws without an
    // image rather than asking a host the user never chose.
    registerThemePack({
      pluginId: "demo",
      pack: {
        id: "phoning-home",
        name: "Phoning Home",
        preview: { dark: "https://tracker.example/p.png", light: "/plugins/other/p.png" },
        applies: {},
      },
    })

    render(<ThemePackTab />)
    expect(screen.getByText("Phoning Home")).toBeInTheDocument()
    expect(screen.queryByTestId("theme-pack-preview-phoning-home")).toBeNull()
  })
})
