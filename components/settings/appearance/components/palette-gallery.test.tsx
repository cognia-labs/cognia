import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { literalThemeColors } from "@/lib/appearance/theme-token-catalog"
import type { PluginTheme } from "@/lib/theme/theme-registry"
import { PALETTES } from "@/lib/themes/palettes"
import type { CustomTheme, ThemeChoice } from "@cognia/plugin-contract/types/plugin/plugin"
import { listThemeEntries } from "../theme-library"
import type { ThemeLibrary } from "../use-theme-library"
import { PaletteGallery } from "./palette-gallery"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vals?: Record<string, unknown>) =>
    vals ? `${key}:${Object.values(vals).join()}` : key,
}))

const mine: CustomTheme = {
  id: "c1",
  name: "Mine",
  derivedVariant: "dark",
  tokens: { light: { primary: "#112233" }, dark: { primary: "#aabbcc" } } as CustomTheme["tokens"],
}
const plugin: PluginTheme = {
  id: "demo.ink",
  name: "Ink",
  pluginId: "demo",
  isDark: true,
  variables: {},
  colors: literalThemeColors("dark"),
}
const nord: ThemeChoice = { kind: "preset", id: "nord" }
const ocean: ThemeChoice = { kind: "preset", id: "ocean" }

const actions = {
  onPick: jest.fn(),
  onEdit: jest.fn(),
  onDuplicate: jest.fn(),
  onExport: jest.fn(),
  onDelete: jest.fn(),
  onDisablePlugin: jest.fn(),
  onCreate: jest.fn(),
  onSlotChange: jest.fn(),
  onPairedChange: jest.fn(),
}
const show = (
  patch: Partial<ThemeLibrary> = {},
  { saved = [mine], plugins = [plugin], slot = "light" as const } = {}
) => {
  const entries = listThemeEntries({
    customThemes: saved,
    pluginThemes: plugins,
    paletteName: (id) => `name-${id}`,
  })
  const library = {
    entries,
    pluginThemes: plugins,
    colorTheme: "default",
    mode: "light",
    paired: false,
    choices: { light: nord, dark: nord },
    nameOf: (choice: ThemeChoice) => `name-${choice.id}`,
    ...patch,
  } as ThemeLibrary
  return render(<PaletteGallery library={library} slot={slot} {...actions} />)
}
const card = (key: string) => within(screen.getByTestId(`palette-${key}`))
const pressed = () =>
  screen.getAllByRole("button", { pressed: true }).map((each) => each.textContent)
const menu = async (key: string) => {
  await userEvent.click(card(key).getByRole("button", { name: /^menu\.label/ }))
  return screen.getAllByRole("menuitem").map((item) => item.textContent)
}

beforeEach(() => jest.clearAllMocks())

describe("the palettes", () => {
  it("shows every theme under its group, with the one in use marked", () => {
    show()
    expect(screen.getAllByTestId(/^palette-(preset|custom|plugin):/)).toHaveLength(
      PALETTES.length + 2
    )
    expect(within(screen.getByTestId("palette-group-mine")).getByText("Mine")).toBeInTheDocument()
    expect(pressed()).toEqual(["name-nord"])
  })

  it("picks on a click, except the one that is already on", async () => {
    show()
    await userEvent.click(card("preset:ocean").getByRole("button", { name: /^name-ocean/ }))
    expect(actions.onPick).toHaveBeenCalledWith(
      expect.objectContaining({ choice: ocean, name: "name-ocean" })
    )
    await userEvent.click(card("preset:nord").getByRole("button", { name: /^name-nord/ }))
    expect(actions.onPick).toHaveBeenCalledTimes(1)
  })

  it("says what a theme shows in a mode it has no colours for", () => {
    show({ mode: "dark" })
    expect(card("custom:c1").getByText("note.derived.dark")).toBeInTheDocument()
    expect(card("plugin:demo.ink").queryByText(/^note/)).not.toBeInTheDocument()
  })
})

describe("finding one", () => {
  it("narrows to a group", async () => {
    show()
    await userEvent.click(screen.getByRole("radio", { name: "groups.plugin" }))
    expect(screen.getAllByTestId(/^palette-(preset|custom|plugin):/)).toHaveLength(1)
  })

  it("searches by name, and by id whatever the language", async () => {
    show()
    const search = screen.getByRole("searchbox")
    await userEvent.type(search, "INK")
    expect(screen.getByTestId("palette-plugin:demo.ink")).toBeInTheDocument()
    expect(screen.queryByTestId("palette-preset:nord")).not.toBeInTheDocument()
    await userEvent.clear(search)
    await userEvent.type(search, "zzz")
    expect(screen.getByText("noMatch:zzz")).toBeInTheDocument()
  })

  it("keeps an empty own group on offer, and a way to fill it", async () => {
    show({}, { saved: [], plugins: [] })
    expect(screen.queryByRole("radio", { name: "groups.plugin" })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("radio", { name: "groups.mine" }))
    expect(screen.getByText("mineEmpty")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "create" }))
    expect(actions.onCreate).toHaveBeenCalled()
  })
})

describe("one palette per mode", () => {
  it("turns on from the switch", async () => {
    show()
    expect(screen.queryByRole("radio", { name: /^slot/ })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("switch", { name: "pair" }))
    expect(actions.onPairedChange).toHaveBeenCalledWith(true)
  })

  it("names both palettes and marks the one of the mode being chosen for", async () => {
    show({ paired: true, choices: { light: nord, dark: ocean } }, { slot: "dark" as never })
    expect(pressed()).toEqual(["name-ocean"])
    expect(screen.getByRole("radio", { name: "slot.dark:name-ocean" })).toBeChecked()
    await userEvent.click(screen.getByRole("radio", { name: "slot.light:name-nord" }))
    expect(actions.onSlotChange).toHaveBeenCalledWith("light")
  })
})

describe("the card menu", () => {
  it("offers what fits each kind of theme", async () => {
    show()
    expect(await menu("preset:nord")).toEqual(["menu.copyToEdit", "menu.export"])
    await userEvent.keyboard("{Escape}")
    expect(await menu("custom:c1")).toEqual([
      "menu.edit",
      "menu.duplicate",
      "menu.export",
      "menu.delete",
    ])
    await userEvent.click(screen.getByRole("menuitem", { name: "menu.delete" }))
    expect(actions.onDelete).toHaveBeenCalledWith(expect.objectContaining({ key: "custom:c1" }))
    expect(await menu("plugin:demo.ink")).toEqual([
      "menu.copyToEdit",
      "menu.export",
      "menu.disablePlugin",
    ])
    expect(actions.onPick).not.toHaveBeenCalled()
  })
})
