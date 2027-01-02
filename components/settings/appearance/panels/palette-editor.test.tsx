import { fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { auditTokens } from "@/lib/appearance/contrast-audit"
import { normalizeThemeColors } from "@/lib/appearance"
import { paletteColors } from "@/lib/themes/palettes"
import { DEFAULT_A11Y } from "@cognia/plugin-contract/types/appearance/index"
import type { CustomTheme, ThemeChoice } from "@cognia/plugin-contract/types/plugin/plugin"
import { newPaletteDraft, paletteDraftFrom, type PaletteDraft } from "../palette-draft"
import { UnsavedEditsGuard } from "../unsaved-edits"
import { PaletteEditor } from "./palette-editor"

jest.mock("next-intl", () => ({
  useTranslations: () =>
    Object.assign(
      (key: string, vals?: Record<string, unknown>) =>
        vals ? `${key}:${Object.values(vals).join()}` : key,
      { rich: (key: string) => key }
    ),
}))
const mockState = {
  settings: {} as { a11y?: object },
  chooseTheme: jest.fn(),
  createCustomTheme: jest.fn(() => "c-new"),
  updateCustomTheme: jest.fn(),
}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) => selector(mockState),
}))

const other: ThemeChoice = { kind: "preset", id: "nord" }
const onClose = jest.fn()
const show = (
  initial: PaletteDraft = newPaletteDraft("New", "light"),
  props: Partial<Parameters<typeof PaletteEditor>[0]> = {}
) =>
  render(
    <PaletteEditor
      initial={initial}
      mode="light"
      target="both"
      choices={{ light: other, dark: other }}
      onClose={onClose}
      {...props}
    />,
    { wrapper: UnsavedEditsGuard }
  )
const button = (name: string | RegExp) => screen.getByRole("button", { name })
const saved = () => mockState.createCustomTheme.mock.calls.at(-1)!.at(0) as unknown as CustomTheme
const field = (key: string) => screen.getByTestId(`color-token-${key}-hex`)
/** Light text on a light background. */
const faint: Omit<CustomTheme, "id"> = {
  name: "Faint",
  tokens: {
    light: { ...paletteColors("nord", "light"), foreground: "#dddddd", background: "#eeeeee" },
    dark: paletteColors("nord", "dark"),
  },
}

beforeEach(() => {
  jest.clearAllMocks()
  mockState.settings = {}
})

describe("a new palette", () => {
  it("is saved with its recipe and used at once", async () => {
    show()
    const name = screen.getByRole("textbox", { name: "name" })
    await userEvent.clear(name)
    expect(button("saveAndUse")).toBeDisabled()
    await userEvent.type(name, "Dusk")
    await userEvent.click(button("saveAndUse"))
    expect(saved()).toMatchObject({ name: "Dusk", recipe: expect.any(Object) })
    expect(mockState.chooseTheme).toHaveBeenCalledWith({ kind: "custom", id: "c-new" }, "both")
    expect(onClose).toHaveBeenCalled()
  })

  it("shows a change on real controls in both modes", async () => {
    show()
    const primary = (mode: string) =>
      screen.getByTestId(`palette-controls-${mode}`).style.getPropertyValue("--primary")
    const before = [primary("light"), primary("dark")]
    within(screen.getByTestId("palette-slider-primaryHue")).getByRole("slider").focus()
    await userEvent.keyboard("{Home}")
    expect(primary("light")).not.toBe(before[0])
    expect(primary("dark")).not.toBe(before[1])
  })

  it("goes to the mode being chosen for", async () => {
    show(undefined, { target: "dark" })
    await userEvent.click(button("saveAndUse"))
    expect(mockState.chooseTheme).toHaveBeenCalledWith(expect.anything(), "dark")
  })

  it("changes both modes with a slider, and keeps a colour set by hand", async () => {
    show()
    fireEvent.change(field("background"), { target: { value: "#fafafa" } })
    const hue = within(screen.getByTestId("palette-slider-primaryHue")).getByRole("slider")
    const primary = (field("primary") as HTMLInputElement).value
    hue.focus()
    await userEvent.keyboard("{Home}")
    expect(field("primary")).not.toHaveValue(primary)
    expect(field("background")).toHaveValue("#fafafa")
    await userEvent.click(button("putBack:background"))
    expect(field("background")).not.toHaveValue("#fafafa")
  })
})

describe("a saved palette", () => {
  const own = { ...newPaletteDraft("Mine", "light"), id: "c1" }

  it("is updated in place while it is in use", async () => {
    show(own, { choices: { light: { kind: "custom", id: "c1" }, dark: other } })
    await userEvent.click(button("save"))
    expect(mockState.updateCustomTheme).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ name: "Mine" })
    )
    expect(mockState.createCustomTheme).not.toHaveBeenCalled()
    expect(mockState.chooseTheme).not.toHaveBeenCalled()
  })

  it("is put on when it was not in use", async () => {
    show(own)
    await userEvent.click(button("saveAndUse"))
    expect(mockState.chooseTheme).toHaveBeenCalledWith({ kind: "custom", id: "c1" }, "both")
  })

  it("has sliders only once it is worked out again", async () => {
    show(paletteDraftFrom(faint))
    expect(screen.queryByTestId("palette-slider-tint")).not.toBeInTheDocument()
    await userEvent.click(button("regenerate"))
    expect(screen.getByTestId("palette-slider-tint")).toBeInTheDocument()
  })
})

describe("leaving", () => {
  it("goes at once without edits, and asks with them", async () => {
    show()
    await userEvent.click(button("cancel"))
    expect(onClose).toHaveBeenCalledTimes(1)
    await userEvent.type(screen.getByRole("textbox", { name: "name" }), "!")
    await userEvent.click(button("back"))
    expect(onClose).toHaveBeenCalledTimes(1)
    await userEvent.click(button("discard"))
    expect(onClose).toHaveBeenCalledTimes(2)
    expect(mockState.createCustomTheme).not.toHaveBeenCalled()
  })
})

describe("text that does not read", () => {
  it("is counted, and can be moved to where it reads", async () => {
    show(paletteDraftFrom(faint))
    expect(screen.getByTestId("palette-contrast")).toHaveTextContent(/contrast\.fail/)
    await userEvent.click(button("contrast.fix"))
    expect(screen.getByTestId("palette-contrast")).toHaveTextContent(/contrast\.pass/)
  })

  it("is pointed out before saving, with both ways on", async () => {
    show(paletteDraftFrom(faint))
    await userEvent.click(button("saveAndUse"))
    expect(mockState.createCustomTheme).not.toHaveBeenCalled()
    await userEvent.click(button("contrast.fixAndSave"))
    const { light } = saved().tokens!
    expect(auditTokens(normalizeThemeColors(light, "light"), "AA").failureCount).toBe(0)
  })

  it("is saved as it is when asked", async () => {
    show(paletteDraftFrom(faint))
    await userEvent.click(button("saveAndUse"))
    await userEvent.click(button("contrast.saveAnyway"))
    expect(saved().tokens!.light.foreground).toBe("#dddddd")
  })

  it("is left alone when the contrast check is off", () => {
    mockState.settings = { a11y: { ...DEFAULT_A11Y, wcagTarget: "off" } }
    show(paletteDraftFrom(faint))
    expect(screen.getByTestId("palette-contrast")).toHaveTextContent("contrast.off")
  })
})

describe("the colour list", () => {
  it("edits the mode it shows", async () => {
    show()
    await userEvent.click(screen.getByRole("radio", { name: "modes.dark" }))
    fireEvent.change(field("background"), { target: { value: "#101010" } })
    await userEvent.click(screen.getByRole("radio", { name: "modes.light" }))
    expect(field("background")).not.toHaveValue("#101010")
    await userEvent.click(button("saveAndUse"))
    expect(saved().tokens!.dark.background).toBe("#101010")
  })

  it("finds a colour in a closed group", async () => {
    show()
    const search = screen.getByRole("searchbox", { name: "tokensSearch" })
    await userEvent.type(search, "chart1")
    expect(field("chart1")).toBeInTheDocument()
    expect(screen.queryByTestId("color-token-background-hex")).not.toBeInTheDocument()
    await userEvent.clear(search)
    await userEvent.type(search, "zzz")
    expect(screen.getByText("tokensNoMatch:zzz")).toBeInTheDocument()
  })
})
