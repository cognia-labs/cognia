import type { ComponentProps, ReactNode } from "react"
import { fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  COMPONENT_STYLE_BY_KEY,
  COMPONENT_STYLE_REGISTRY,
} from "@/lib/appearance/component-style-registry"
import { ComponentInspector } from "./component-inspector"
import type { ComponentStyleKey } from "@cognia/plugin-contract/types/appearance/index"

jest.mock("next-intl", () => ({
  useFormatter: () => ({ list: (items: Iterable<string>) => [...items].join("+") }),
  useTranslations: () => {
    const t = (key: string, vals?: Record<string, unknown>) =>
      vals ? `${key}:${Object.values(vals).join()}` : key
    t.rich = (key: string, parts: { link: (chunks: string) => ReactNode }) => parts.link(key)
    return t
  },
}))
jest.mock("./component-samples", () => ({
  ComponentSample: ({ id, animate }: { id: string; animate?: boolean }) => (
    <span>{`picture of ${id}${animate ? ", opening" : ""}`}</span>
  ),
}))
const mockSettings = { current: {} as Record<string, unknown> }
jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ settings: mockSettings.current }),
}))

type Props = ComponentProps<typeof ComponentInspector>
const on = {
  onGroundChange: jest.fn(),
  onDrag: jest.fn(),
  onApply: jest.fn(),
  onOpenWallpaper: jest.fn(),
  onBack: jest.fn(),
}
const show = (keys: ComponentStyleKey[], styles: Props["styles"] = {}) =>
  render(
    <ComponentInspector
      styles={styles}
      shown={styles}
      selected={keys.map((key) => COMPONENT_STYLE_BY_KEY[key]!)}
      ground="page"
      {...on}
    />
  )
const option = (row: string, name: string) =>
  within(screen.getByRole("radiogroup", { name: row })).getByRole("radio", { name })
const applied = () => on.onApply.mock.calls.at(-1)![0]
const rows = () =>
  screen
    .getAllByRole("radiogroup")
    .map((group) => group.getAttribute("aria-label"))
    .filter((name) => name !== "ground")
const group = (name: string) =>
  COMPONENT_STYLE_REGISTRY.filter((entry) => entry.group === name).map(({ key }) => key)

beforeEach(() => {
  jest.clearAllMocks()
  mockSettings.current = {}
})

describe("one component", () => {
  it("offers its own choices, then the shared options it can use", () => {
    show(["button"])
    expect(screen.getByRole("heading", { name: "components.button.name" })).toBeInTheDocument()
    expect(screen.getByText("components.button.hint")).toBeInTheDocument()
    expect(rows()).toEqual([
      "components.button.choices.main.title",
      "components.button.choices.quiet.title",
      "components.button.choices.weight.title",
      // What padding does to a control is its size.
      "axes.size.title",
    ])
    expect(screen.getByRole("slider", { name: "axes.radiusScale.title" })).toBeInTheDocument()
  })

  it("marks what is chosen, and how it comes where nothing is", () => {
    show(["button"], { button: { choices: { main: "soft" }, padding: "loose" } })
    expect(
      option("components.button.choices.main.title", "components.button.choices.main.soft")
    ).toBeChecked()
    expect(
      option("components.button.choices.weight.title", "components.button.choices.weight.medium")
    ).toBeChecked()
    expect(option("axes.size.title", "axes.size.loose")).toBeChecked()
  })

  it("stores a choice, and nothing for the value it comes with", async () => {
    const { unmount } = show(["button"])
    await userEvent.click(
      option("components.button.choices.main.title", "components.button.choices.main.line")
    )
    expect(on.onApply).toHaveBeenLastCalledWith(
      { button: { choices: { main: "line" } } },
      "button:main"
    )
    unmount()
    show(["button"], { button: { choices: { main: "line" } } })
    await userEvent.click(
      option("components.button.choices.main.title", "components.button.choices.main.solid")
    )
    expect(applied()).toEqual({})
  })

  it("resets one option, and all of them", async () => {
    show(["card"], { card: { border: "strong", elevation: "3" }, tooltip: { elevation: "0" } })
    await userEvent.click(screen.getByRole("button", { name: "resetToDefault:axes.border.title" }))
    expect(applied()).toEqual({ card: { elevation: "3" }, tooltip: { elevation: "0" } })
    await userEvent.click(screen.getByRole("button", { name: "reset" }))
    expect(on.onApply).toHaveBeenLastCalledWith(
      { tooltip: { elevation: "0" } },
      "reset:card",
      "resetDone:components.card.name"
    )
  })

  it("has nothing to reset while nothing is changed", () => {
    show(["card"])
    expect(screen.queryByRole("button", { name: "reset" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /^resetToDefault/ })).not.toBeInTheDocument()
  })

  it("picks a fill by its colour, the first being the one it has", async () => {
    show(["card"])
    expect(option("axes.fill.title", "follow")).toBeChecked()
    expect(
      option("axes.fill.title", "follow").querySelector<HTMLElement>("span")!.style.background
    ).toBe("var(--card)")
    await userEvent.click(option("axes.fill.title", "tint"))
    expect(applied()).toEqual({ card: { fill: "tint" } })
  })
})

describe("the preview", () => {
  it("moves onto a wallpaper when what is over a wallpaper is chosen", async () => {
    show(["card"])
    await userEvent.click(option("axes.tonality.title", "axes.tonality.glass"))
    expect(on.onGroundChange).toHaveBeenCalledWith("wallpaper")
  })

  it("plays the opening when it is chosen, and on demand", async () => {
    show(["dialog"])
    expect(screen.getByText("picture of dialog")).toBeInTheDocument()
    await userEvent.click(option("axes.motion.title", "axes.motion.rise"))
    expect(applied()).toEqual({ dialog: { motion: "rise" } })
    expect(screen.getByText("picture of dialog, opening")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "replay" }))
    expect(screen.getByText("picture of dialog, opening")).toBeInTheDocument()
  })

  it("has no opening to play for what does not open", () => {
    show(["card"])
    expect(screen.queryByRole("button", { name: "replay" })).not.toBeInTheDocument()
  })

  it("says where to get a wallpaper while there is none", async () => {
    const { unmount } = show(["card"])
    await userEvent.click(screen.getByRole("button", { name: "noWallpaper" }))
    expect(on.onOpenWallpaper).toHaveBeenCalled()
    unmount()
    mockSettings.current = { background: { enabled: true } }
    show(["card"])
    expect(screen.queryByRole("button", { name: "noWallpaper" })).not.toBeInTheDocument()
  })
})

describe("the corners", () => {
  it("says how round it comes, in pixels of the app's own radius", () => {
    mockSettings.current = { radius: { base: 1 } }
    show(["card"])
    expect(screen.getByText("following:pixels:22")).toBeInTheDocument()
  })

  it("is fully round from the height of a control on", () => {
    mockSettings.current = { radius: { base: 1 } }
    const { unmount } = show(["button"], { button: { radiusScale: 2 } })
    expect(screen.getByText("round")).toBeInTheDocument()
    unmount()
    show(["card"], { card: { radiusScale: 2 } })
    expect(screen.getByText("pixels:32")).toBeInTheDocument()
  })

  it("shows a drag at once and stores where it ends", () => {
    show(["card"], { card: { radiusScale: 1 } })
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" })
    expect(on.onDrag).toHaveBeenCalledWith({ card: { radiusScale: 1.05 } })
    expect(on.onApply).toHaveBeenCalledWith({ card: { radiusScale: 1.05 } }, "card:radiusScale")
  })

  it("says so when the style leaves nothing to scale", () => {
    mockSettings.current = { stylePack: { packId: "sharp" } }
    show(["card"])
    expect(screen.getByText("squareStyle")).toBeInTheDocument()
  })

  it("gives no number for what is not equally round everywhere", () => {
    show(["table"])
    expect(screen.getByText("axes.radiusScale.follow")).toBeInTheDocument()
  })

  it("is about the rows in the sidebar", () => {
    show(["sidebar"])
    expect(screen.getByRole("slider", { name: "axes.radiusScale.rows" })).toBeInTheDocument()
  })
})

describe("several components", () => {
  it("changes them together and leaves out what only one of them has", async () => {
    show(["card", "popover"], { card: { elevation: "1" }, popover: { elevation: "1" } })
    expect(screen.getByRole("heading", { name: "several:2" })).toBeInTheDocument()
    expect(option("axes.elevation.title", "axes.elevation.1")).toBeChecked()
    await userEvent.click(option("axes.elevation.title", "axes.elevation.3"))
    expect(applied()).toEqual({ card: { elevation: "3" }, popover: { elevation: "3" } })
    expect(screen.queryByText("picture of card, opening")).not.toBeInTheDocument()
  })

  it("marks nothing where they differ", () => {
    show(["card", "popover"], { card: { elevation: "1" } })
    for (const radio of within(
      screen.getByRole("radiogroup", { name: "axes.elevation.title" })
    ).getAllByRole("radio")) {
      expect(radio).not.toBeChecked()
    }
    expect(screen.getByText("mixed")).toBeInTheDocument()
  })

  it("names a whole group, and says which of it an option leaves alone", () => {
    show(group("panels"))
    expect(screen.getByRole("heading", { name: "wholeGroup:groups.panels" })).toBeInTheDocument()
    expect(screen.getAllByText(/^without:/).length).toBeGreaterThan(0)
    // Only the cards and nothing else in the group has a shadow.
    expect(rows()).not.toContain("axes.elevation.title")
  })

  it("counts instead of naming when many go without", () => {
    show(group("controls"))
    expect(screen.getAllByText(/^someHave:/).length).toBeGreaterThan(0)
  })
})

describe("using the changes for the whole group", () => {
  it("copies what the others can take", async () => {
    show(["popover"], { popover: { elevation: "3" } })
    await userEvent.click(screen.getByRole("button", { name: "spread:groups.overlays" }))
    const [next, change, done] = on.onApply.mock.calls.at(-1)!
    expect(next).toMatchObject({ hoverCard: { elevation: "3" }, command: { elevation: "3" } })
    expect([change, done]).toEqual(["spread:popover", expect.stringMatching(/^spreadDone:\d/)])
  })

  it("is not offered when nobody else can take them", () => {
    show(["slider"], { slider: { choices: { thumb: "bar" } } })
    expect(screen.queryByRole("button", { name: /^spread:/ })).not.toBeInTheDocument()
  })
})
