import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AppearanceSection } from "./appearance-section"
import type { ComponentsPanelProps } from "./panels/components-panel"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
const mockReplace = jest.fn()
let mockQuery = ""
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => new URLSearchParams(mockQuery),
}))
let mockHasExtensions = false
jest.mock("@/components/plugins/plugin-extension-slot", () => ({
  PluginExtensionSlot: () => <p>plugin slot</p>,
  usePluginSlotHasExtensions: () => mockHasExtensions,
}))
let mockDirty = false
jest.mock("./panels/palette-panel", () => {
  const { useUnsavedEdits } = jest.requireActual("./unsaved-edits")
  const { PanelFrame } = jest.requireActual("./components/panel-frame")
  return {
    PalettePanel: () => {
      useUnsavedEdits("palette", mockDirty)
      return <PanelFrame title="palette title">palette panel</PanelFrame>
    },
  }
})
jest.mock("./panels/components-panel", () => {
  const { PanelFrame } = jest.requireActual("./components/panel-frame")
  return {
    ComponentsPanel: ({ title, onOpenPanel }: ComponentsPanelProps) => (
      <PanelFrame title={title}>
        <button onClick={() => onOpenPanel("wallpaper")}>components panel</button>
      </PanelFrame>
    ),
  }
})
jest.mock("./panels/style-panel", () => ({ StylePanel: () => <p>style panel</p> }))
jest.mock("./panels/typography-panel", () => ({
  AppearanceTypographyPanel: () => <p>typography panel</p>,
}))
jest.mock("./panels/personalization-panel", () => ({
  PersonalizationPanel: () => <p>personalization panel</p>,
}))
jest.mock("./tabs/wallpaper-tab", () => ({ WallpaperTab: () => <p>wallpaper panel</p> }))
jest.mock("./tabs/cursor-tab", () => ({ CursorTab: () => <p>cursor panel</p> }))
jest.mock("./tabs/theme-pack-tab", () => ({ ThemePackTab: () => <p>packs panel</p> }))
jest.mock("./tabs/a11y-tab", () => ({ A11yTab: () => <p>a11y panel</p> }))
jest.mock("./tabs/advanced-tab", () => ({ AdvancedTab: () => <p>advanced panel</p> }))
jest.mock("./components/appearance-preview", () => ({
  AppearancePreview: () => <p>preview</p>,
}))
jest.mock("./components/appearance-config-menu", () => ({
  AppearanceConfigMenu: () => <p>config menu</p>,
}))

const show = (query = "", props: Parameters<typeof AppearanceSection>[0] = {}) => {
  mockQuery = query
  return render(<AppearanceSection {...props} />)
}
const title = () => screen.getByTestId("appearance-panel-title")
const nav = (id: string) => screen.getAllByTestId(`appearance-nav-item-${id}`)[0]

beforeEach(() => {
  mockReplace.mockClear()
  mockHasExtensions = false
  mockDirty = false
})

describe("the panel", () => {
  it("is the palette page without an address, which frames itself", () => {
    show()
    expect(screen.getByText("palette panel")).toBeInTheDocument()
    expect(title()).toHaveTextContent("palette title")
  })

  it.each([
    "style",
    "wallpaper",
    "typography",
    "components",
    "cursor",
    "personalization",
    "packs",
    "a11y",
    "advanced",
  ])("is %s when the address says so", (id) => {
    show(`appearanceTab=${id}`)
    expect(screen.getByText(`${id} panel`)).toBeInTheDocument()
    expect(title()).toHaveTextContent(`nav.items.${id}`)
  })

  it("is the one an old address was merged into", () => {
    show("appearanceTab=themePack")
    expect(screen.getByText("packs panel")).toBeInTheDocument()
  })

  it("is the plugins one only while a plugin has something in it", () => {
    const { unmount } = show("appearanceTab=plugins")
    expect(screen.getByText("palette panel")).toBeInTheDocument()
    expect(screen.queryByTestId("appearance-nav-item-plugins")).not.toBeInTheDocument()
    unmount()
    mockHasExtensions = true
    show("appearanceTab=plugins")
    expect(screen.getByText("plugin slot")).toBeInTheDocument()
    expect(nav("plugins")).toBeInTheDocument()
  })
})

describe("the preview", () => {
  it("is on the panels whose changes do not show on themselves", () => {
    for (const [id, previewed] of [
      ["style", true],
      ["typography", true],
      ["components", false],
      ["palette", false],
      ["wallpaper", false],
      ["a11y", false],
    ] as const) {
      const { unmount } = show(`appearanceTab=${id}`)
      expect(screen.queryAllByText("preview")).toHaveLength(previewed ? 1 : 0)
      unmount()
    }
  })
})

describe("going to another panel", () => {
  it("changes the address and keeps the rest of it", async () => {
    show("section=appearance")
    await userEvent.click(nav("packs"))
    expect(mockReplace).toHaveBeenCalledWith("?section=appearance&appearanceTab=packs", {
      scroll: false,
    })
  })

  it("works from inside a panel too", async () => {
    show("appearanceTab=components")
    await userEvent.click(screen.getByRole("button", { name: "components panel" }))
    expect(mockReplace).toHaveBeenCalledWith("?appearanceTab=wallpaper", { scroll: false })
  })

  it("does nothing for the one that is open", async () => {
    show("appearanceTab=palette&palette=new")
    await userEvent.click(nav("palette"))
    expect(mockReplace).not.toHaveBeenCalled()
  })

  it("asks before dropping unsaved edits", async () => {
    mockDirty = true
    show()
    await userEvent.click(nav("style"))
    await userEvent.click(await screen.findByRole("button", { name: "cancel" }))
    expect(mockReplace).not.toHaveBeenCalled()
    await userEvent.click(nav("style"))
    await userEvent.click(await screen.findByRole("button", { name: "discard" }))
    expect(mockReplace).toHaveBeenCalledWith("?appearanceTab=style", { scroll: false })
  })
})

it("puts the import and export menu where the settings header wants it", () => {
  const target = document.body.appendChild(document.createElement("div"))
  const { rerender } = show()
  expect(screen.queryByText("config menu")).not.toBeInTheDocument()
  rerender(<AppearanceSection headerActionsTarget={target} />)
  expect(target).toHaveTextContent("config menu")
  target.remove()
})

it("scrolls with the page on the phone, and by itself elsewhere", () => {
  const { unmount } = show()
  expect(screen.getByTestId("appearance-panel-body")).toHaveClass("overflow-y-auto")
  unmount()
  show("", { embeddedInMobileSubPage: true })
  expect(screen.getByTestId("appearance-panel-body")).not.toHaveClass("overflow-y-auto")
})
