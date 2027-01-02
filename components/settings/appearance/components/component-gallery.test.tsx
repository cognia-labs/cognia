import type { ComponentProps, ReactNode } from "react"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { COMPONENT_STYLE_REGISTRY } from "@/lib/appearance/component-style-registry"
import { ComponentGallery } from "./component-gallery"

jest.mock("next-intl", () => ({
  useTranslations: () => {
    const t = (key: string, vals?: Record<string, unknown>) =>
      vals ? `${key}:${Object.values(vals).join()}` : key
    t.rich = (key: string, parts: { link: (chunks: string) => ReactNode }) => parts.link(key)
    return t
  },
}))
jest.mock("./component-samples", () => ({
  ComponentSample: ({ id }: { id: string }) => <span>picture of {id}</span>,
}))

const onSelect = jest.fn()
const show = (props: Partial<ComponentProps<typeof ComponentGallery>> = {}) =>
  render(
    <ComponentGallery
      styles={{}}
      ground="page"
      selected={["button"]}
      onSelect={onSelect}
      onOpenStyle={jest.fn()}
      onOpenConversation={jest.fn()}
      {...props}
    />
  )
const tile = (key: string) => screen.getByRole("button", { name: `components.${key}.name` })
const tiles = () => screen.getAllByTestId(/^component-tile-/).map(({ dataset }) => dataset.testid)

beforeEach(() => jest.clearAllMocks())

it("pictures every component, the picked one marked", () => {
  show()
  expect(tiles()).toHaveLength(COMPONENT_STYLE_REGISTRY.length)
  expect(screen.getByText("picture of toast")).toBeInTheDocument()
  expect(tile("button")).toHaveAttribute("aria-pressed", "true")
  expect(tile("input")).toHaveAttribute("aria-pressed", "false")
})

it("picks one, adds to it with a modifier, and never ends up with none", async () => {
  const user = userEvent.setup()
  const { unmount } = show()
  await user.click(tile("card"))
  expect(onSelect).toHaveBeenLastCalledWith(["card"])
  await user.keyboard("{Meta>}")
  await user.click(tile("card"))
  expect(onSelect).toHaveBeenLastCalledWith(["button", "card"])
  onSelect.mockClear()
  await user.click(tile("button"))
  expect(onSelect).not.toHaveBeenCalled()
  unmount()
  show({ selected: ["button", "card"] })
  await user.click(tile("button"))
  expect(onSelect).toHaveBeenLastCalledWith(["card"])
})

it("picks a whole group", async () => {
  show()
  const group = screen.getByRole("region", { name: "groups.dialogs" })
  await userEvent.click(within(group).getByRole("button", { name: "editGroup" }))
  expect(onSelect).toHaveBeenCalledWith(["dialog", "alertDialog", "sheet", "drawer"])
})

it("narrows to a group, and to what was changed", async () => {
  show({ styles: { card: { elevation: "2", radiusScale: 1 }, tooltip: { elevation: "0" } } })
  await userEvent.click(screen.getByRole("radio", { name: "groups.panels" }))
  expect(tiles()).toEqual([
    "component-tile-card",
    "component-tile-alert",
    "component-tile-table",
    "component-tile-sidebar",
  ])
  await userEvent.click(screen.getByRole("radio", { name: "changed:2" }))
  expect(tiles()).toEqual(["component-tile-card", "component-tile-tooltip"])
  expect(screen.getByText("changes:2")).toBeInTheDocument()
  // What is shown is not a whole group now.
  expect(screen.queryByRole("button", { name: "editGroup" })).not.toBeInTheDocument()
})

it("says so when nothing was changed", async () => {
  show()
  await userEvent.click(screen.getByRole("radio", { name: "changed:0" }))
  expect(screen.getByText("changedEmpty")).toBeInTheDocument()
})

it("finds a component by its name, its description or its key", async () => {
  show()
  const search = screen.getByRole("searchbox", { name: "searchAria" })
  await userEvent.type(search, "alertDialog")
  expect(tiles()).toEqual(["component-tile-alertDialog"])
  await userEvent.clear(search)
  await userEvent.type(search, "card.hint")
  expect(tiles()).toEqual(["component-tile-card", "component-tile-hoverCard"])
  await userEvent.clear(search)
  await userEvent.type(search, "zzz")
  expect(screen.getByText("noMatch:zzz")).toBeInTheDocument()
})

it("leads to where the rest is set", async () => {
  const onOpenStyle = jest.fn()
  const onOpenConversation = jest.fn()
  show({ onOpenStyle, onOpenConversation })
  await userEvent.click(screen.getByRole("button", { name: "intro" }))
  expect(onOpenStyle).toHaveBeenCalled()
  await userEvent.click(screen.getByRole("button", { name: "composerNote" }))
  expect(onOpenConversation).toHaveBeenCalled()
})
