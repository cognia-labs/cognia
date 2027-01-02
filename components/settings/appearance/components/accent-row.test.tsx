import { act, fireEvent, render, screen } from "@testing-library/react"
import { withAccentColor } from "@/lib/themes/palette-recipe"
import { paletteColors } from "@/lib/themes/palettes"
import { resolveAppPalette } from "@/lib/appearance/resolve-app-palette"
import { AccentRow } from "./accent-row"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vals?: { color: string }) =>
    vals ? `${key} ${vals.color}` : key,
}))
const mockState = {
  accentColor: null as string | null,
  setAccentColor: jest.fn().mockResolvedValue(undefined),
}
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) => selector(mockState),
}))

const plain = resolveAppPalette({
  colorTheme: "nord",
  activeCustomThemeId: null,
  customThemes: [],
  resolvedTheme: "light",
}).colors
const show = (accentColor: string | null) => {
  mockState.accentColor = accentColor
  return render(<AccentRow plain={plain} mode="light" />)
}
const radio = (name: string) => screen.getByRole("radio", { name })

beforeEach(() => jest.clearAllMocks())

it("follows the palette until a colour is picked", () => {
  show(null)
  expect(radio("fromPalette")).toBeChecked()
  expect(radio("fromPalette").querySelector("span")).toHaveStyle({
    background: paletteColors("nord", "light").primary,
  })
  fireEvent.click(radio("hues.blue"))
  expect(mockState.setAccentColor).toHaveBeenCalledWith("#2563eb")
})

it("goes back to the palette's own colour", () => {
  show("#2563EB")
  expect(radio("hues.blue")).toBeChecked()
  fireEvent.click(radio("fromPalette"))
  expect(mockState.setAccentColor).toHaveBeenCalledWith(null)
})

it("paints a swatch the way the colour comes out on this palette", () => {
  show(null)
  expect(radio("hues.yellow").querySelector("span")).toHaveStyle({
    background: withAccentColor(plain, "#dca017", "light").primary,
  })
})

describe("a colour of one's own", () => {
  it("is the choice when it is none of the swatches", () => {
    show("#123456")
    for (const option of screen.getAllByRole("radio")) expect(option).not.toBeChecked()
    expect(screen.getByLabelText("customIs #123456")).toHaveValue("#123456")
  })

  it("saves once when the picker closes, not for each colour crossed", async () => {
    show(null)
    const input = screen.getByLabelText("custom")
    fireEvent.input(input, { target: { value: "#111111" } })
    fireEvent.input(input, { target: { value: "#222222" } })
    expect(mockState.setAccentColor).not.toHaveBeenCalled()
    // The browser's own `change`; React's handler of that name hears `input`.
    await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })))
    expect(mockState.setAccentColor).toHaveBeenCalledTimes(1)
    expect(mockState.setAccentColor).toHaveBeenCalledWith("#222222")
  })
})
