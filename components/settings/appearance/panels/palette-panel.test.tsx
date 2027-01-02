import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { exportThemeToJson } from "@/lib/appearance/theme-export"
import { literalThemeColors } from "@/lib/appearance/theme-token-catalog"
import {
  __resetThemeRegistryForTesting,
  registerPluginTheme,
  type PluginTheme,
} from "@/lib/theme/theme-registry"
import { paletteColors } from "@/lib/themes/palettes"
import type { CustomTheme, ThemeChoice } from "@cognia/plugin-contract/types/plugin/plugin"
import { PalettePanel } from "./palette-panel"

jest.mock("next-intl", () => {
  const t = (key: string, vals?: Record<string, unknown>) =>
    vals ? `${key}:${Object.values(vals).join()}` : key
  return { useTranslations: () => t }
})
jest.mock("next-themes", () => ({ useTheme: () => ({ resolvedTheme: "light" }) }))
const mockReplace = jest.fn()
let mockQuery = ""
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => new URLSearchParams(mockQuery),
}))
const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (text: string) => mockToast.success(text),
    error: (text: string) => mockToast.error(text),
  },
}))
const mockDownload = jest.fn()
jest.mock("@/lib/files/download", () => ({
  downloadFile: (...args: unknown[]) => mockDownload(...args),
}))
jest.mock("@/lib/boot/capabilities", () => ({ ensureBootCapability: () => Promise.resolve() }))
const mockDisable = jest.fn()
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({ disablePlugin: (...args: unknown[]) => mockDisable(...args) }),
}))
jest.mock("../components/appearance-mode-picker", () => ({ AppearanceModePicker: () => null }))
jest.mock("../components/accent-row", () => ({ AccentRow: () => null }))
jest.mock("../vscode-import-dialog", () => ({
  VscodeImportDialog: ({ open, target }: { open: boolean; target: string }) =>
    open ? <p>{`vscode for ${target}`}</p> : null,
}))
jest.mock("./palette-editor", () => ({
  PaletteEditor: ({
    initial,
    target,
    mode,
    onClose,
  }: {
    initial: { id?: string; name: string }
    target: string
    mode: string
    onClose: () => void
  }) => (
    <button onClick={onClose} data-testid="editor">
      {[initial.id ?? "new", initial.name, target, mode].join("|")}
    </button>
  ),
}))

const mine: CustomTheme = {
  id: "c1",
  name: "Mine",
  ownerPluginId: "demo",
  tokens: { light: paletteColors("nord", "light"), dark: paletteColors("nord", "dark") },
}
const ink: PluginTheme = {
  id: "demo.ink",
  name: "Ink",
  pluginId: "demo",
  pluginName: "Demo",
  isDark: true,
  variables: {},
  colors: literalThemeColors("dark"),
}
const mockState = {
  colorTheme: "default",
  activeCustomThemeId: null as string | null,
  activePluginThemeId: null,
  darkModeTheme: null as ThemeChoice | null,
  customThemes: [mine],
  accentColor: null,
  settings: {},
  chooseTheme: jest.fn(),
  createCustomTheme: jest.fn((_theme: Omit<CustomTheme, "id">) => "c-new"),
  deleteCustomTheme: jest.fn(),
}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) => selector(mockState),
}))

const button = (name: string | RegExp) => screen.getByRole("button", { name })
const item = (name: string) => screen.getByRole("menuitem", { name })
const openCard = (name: string) => userEvent.click(button(`menu.label:${name}`))
const jsonFile = (content: string) => {
  const file = new File([content], "a.json")
  Object.defineProperty(file, "text", { value: () => Promise.resolve(content) })
  return file
}
const importFile = async (content: string) => {
  await userEvent.click(button("import"))
  await act(async () => {
    fireEvent.change(screen.getByTestId("palette-import-input"), {
      target: { files: [jsonFile(content)] },
    })
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockQuery = "section=appearance"
  mockState.darkModeTheme = null
  mockDownload.mockResolvedValue({ kind: "downloaded" })
  __resetThemeRegistryForTesting()
  registerPluginTheme(ink)
})

describe("picking", () => {
  it("puts the palette on both modes", async () => {
    render(<PalettePanel />)
    await userEvent.click(button(/^ocean/))
    expect(mockState.chooseTheme).toHaveBeenCalledWith({ kind: "preset", id: "ocean" }, "both")
  })

  it("puts it on the chosen mode while each has its own", async () => {
    mockState.darkModeTheme = { kind: "preset", id: "nord" }
    render(<PalettePanel />)
    await userEvent.click(screen.getByRole("radio", { name: "slot.dark:nord" }))
    await userEvent.click(button(/^ocean/))
    expect(mockState.chooseTheme).toHaveBeenCalledWith({ kind: "preset", id: "ocean" }, "dark")
  })

  it("starts a pair from the theme that is on, and ends it on the one in view", async () => {
    const { unmount } = render(<PalettePanel />)
    await userEvent.click(screen.getByRole("switch", { name: "pair" }))
    expect(mockState.chooseTheme).toHaveBeenCalledWith({ kind: "preset", id: "default" }, "dark")
    unmount()
    mockState.darkModeTheme = { kind: "preset", id: "nord" }
    render(<PalettePanel />)
    await userEvent.click(screen.getByRole("switch", { name: "pair" }))
    expect(mockState.chooseTheme).toHaveBeenLastCalledWith(
      { kind: "preset", id: "default" },
      "both"
    )
  })
})

describe("the editor", () => {
  it("opens through the URL, which keeps the rest of the address", async () => {
    render(<PalettePanel />)
    await userEvent.click(button("create"))
    expect(mockReplace).toHaveBeenLastCalledWith("?section=appearance&palette=new", {
      scroll: false,
    })
    await openCard("Mine")
    await userEvent.click(item("menu.edit"))
    expect(mockReplace).toHaveBeenLastCalledWith("?section=appearance&palette=custom%3Ac1", {
      scroll: false,
    })
  })

  it.each([
    ["new", "new|newName|both|light"],
    ["custom:c1", "c1|Mine|both|light"],
    ["preset:nord", "new|copyName:nord|both|light"],
    ["plugin:demo.ink", "new|copyName:Ink|both|light"],
  ])("for %s starts as %s", (key, text) => {
    mockQuery = `palette=${encodeURIComponent(key)}`
    render(<PalettePanel />)
    expect(screen.getByTestId("editor")).toHaveTextContent(text)
    fireEvent.click(screen.getByTestId("editor"))
    expect(mockReplace).toHaveBeenCalledWith("?", { scroll: false })
  })

  it("shows the gallery for a link to a palette that is gone", () => {
    mockQuery = "palette=custom:gone"
    render(<PalettePanel />)
    expect(screen.queryByTestId("editor")).not.toBeInTheDocument()
    expect(screen.getByTestId("palette-preset:nord")).toBeInTheDocument()
  })
})

describe("the card menu", () => {
  it("duplicates a saved palette as the user's own", async () => {
    render(<PalettePanel />)
    await openCard("Mine")
    await userEvent.click(item("menu.duplicate"))
    const copy = mockState.createCustomTheme.mock.calls[0][0]
    expect(copy).toMatchObject({ name: "copyName:Mine", tokens: mine.tokens })
    // The plugin that owns a row deletes it; a copy must outlive it.
    expect(copy.ownerPluginId).toBeUndefined()
  })

  it("deletes only after asking", async () => {
    render(<PalettePanel />)
    await openCard("Mine")
    await userEvent.click(item("menu.delete"))
    expect(screen.getByText("delete.body:Mine")).toBeInTheDocument()
    expect(mockState.deleteCustomTheme).not.toHaveBeenCalled()
    await userEvent.click(button("menu.delete"))
    expect(mockState.deleteCustomTheme).toHaveBeenCalledWith("c1")
  })

  it("exports a shipped palette with its colours written out", async () => {
    render(<PalettePanel />)
    await openCard("nord")
    await userEvent.click(item("menu.export"))
    await waitFor(() => expect(mockDownload).toHaveBeenCalled())
    const [filename, content] = mockDownload.mock.calls[0] as [string, string]
    expect(filename).toMatch(/\.cognia-theme\.json$/)
    expect(content).toContain(paletteColors("nord", "dark").background)
  })

  it("says when the export failed", async () => {
    mockDownload.mockResolvedValue({ kind: "error", message: "disk full" })
    render(<PalettePanel />)
    await openCard("nord")
    await userEvent.click(item("menu.export"))
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("exportFailed:disk full"))
  })

  it("turns off the plugin a theme came with after asking, and says when it could not", async () => {
    mockDisable.mockRejectedValueOnce(new Error("busy"))
    render(<PalettePanel />)
    for (const _try of [1, 2]) {
      await openCard("Ink")
      await userEvent.click(item("menu.disablePlugin"))
      expect(screen.getByText("disablePlugin.body:Demo")).toBeInTheDocument()
      await userEvent.click(button("menu.disablePlugin"))
    }
    await waitFor(() => expect(mockDisable).toHaveBeenCalledTimes(2))
    expect(mockDisable).toHaveBeenCalledWith("demo", "user-disable-from-theme-card")
    expect(mockToast.error).toHaveBeenCalledTimes(1)
    expect(mockToast.error).toHaveBeenCalledWith("disablePlugin.failed:busy")
  })
})

describe("importing", () => {
  it("adds a palette file and puts it on", async () => {
    render(<PalettePanel />)
    await importFile(exportThemeToJson(mine))
    expect(mockState.createCustomTheme).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Mine" })
    )
    expect(mockState.chooseTheme).toHaveBeenCalledWith({ kind: "custom", id: "c-new" }, "both")
    expect(mockToast.success).toHaveBeenCalledWith("imported:Mine")
  })

  it("says what is wrong with a file it cannot read", async () => {
    render(<PalettePanel />)
    await importFile("{ nope")
    expect(mockToast.error).toHaveBeenCalledWith(expect.stringMatching(/^importFailed:/))
    expect(mockState.createCustomTheme).not.toHaveBeenCalled()
  })

  it("opens the VS Code importer for the mode being chosen for", async () => {
    mockState.darkModeTheme = { kind: "preset", id: "nord" }
    render(<PalettePanel />)
    await userEvent.click(button("import"))
    await userEvent.click(item("importVscode"))
    expect(screen.getByText("vscode for light")).toBeInTheDocument()
  })
})
