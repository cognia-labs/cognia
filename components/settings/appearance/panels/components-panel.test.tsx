import type { ReactNode } from "react"
import { act, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { toast } from "sonner"
import { useSettingsStore } from "@/stores/settings"
import { ComponentsPanel } from "./components-panel"
import type { ComponentStyles } from "@cognia/plugin-contract/types/appearance/index"

jest.mock("next-intl", () => ({
  useFormatter: () => ({ list: (items: Iterable<string>) => [...items].join("+") }),
  useTranslations: () => {
    const t = (key: string, vals?: Record<string, unknown>) =>
      vals ? `${key}:${Object.values(vals).join()}` : key
    t.rich = (key: string, parts: { link: (chunks: string) => ReactNode }) => parts.link(key)
    return t
  },
}))
const mockPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock("sonner", () => ({ toast: Object.assign(jest.fn(), { dismiss: jest.fn() }) }))
jest.mock("@/stores/settings", () => ({
  useSettingsStore: jest.requireActual("zustand").create(() => ({})),
}))

const save = jest.fn()
const store = (componentStyles: ComponentStyles) =>
  useSettingsStore.setState({ settings: { componentStyles }, save } as never)
const stored = () => useSettingsStore.getState().settings!.componentStyles
const onOpenPanel = jest.fn()
const show = (styles: ComponentStyles = {}) => {
  store(styles)
  return render(<ComponentsPanel title="Components" onOpenPanel={onOpenPanel} />)
}
const tile = (key: string) => screen.getByRole("button", { name: `components.${key}.name` })
const button = (name: string) => screen.getByRole("button", { name })
const pick = (row: string, name: string) =>
  userEvent.click(
    within(screen.getByRole("radiogroup", { name: row })).getByRole("radio", { name })
  )

beforeEach(() => {
  jest.clearAllMocks()
  save.mockImplementation(async (patch: { componentStyles: ComponentStyles }) =>
    store(patch.componentStyles)
  )
})

it("changes the picked component and takes it back", async () => {
  show()
  expect(button("undo")).toBeDisabled()
  await userEvent.click(tile("card"))
  expect(screen.getByRole("heading", { name: "components.card.name" })).toBeInTheDocument()
  await pick("axes.elevation.title", "axes.elevation.2")
  expect(stored()).toEqual({ card: { elevation: "2" } })
  await userEvent.click(button("undo"))
  expect(stored()).toEqual({})
  expect(button("undo")).toBeDisabled()
})

it("resets everything, with a way back in the notice", async () => {
  const styles: ComponentStyles = { card: { elevation: "2" }, button: { padding: "loose" } }
  show(styles)
  await userEvent.click(button("resetAll"))
  expect(stored()).toEqual({})
  const [message, { action }] = jest.mocked(toast).mock.calls.at(-1) as unknown as [
    string,
    { action: { onClick: () => void } },
  ]
  expect(message).toBe("resetAllDone")
  await act(async () => action.onClick())
  expect(stored()).toEqual(styles)
})

it("takes the notice away once its undo would be about something else", async () => {
  show({ card: { elevation: "2" } })
  await userEvent.click(button("resetAll"))
  jest.mocked(toast.dismiss).mockClear()
  await pick("axes.size.title", "axes.size.loose")
  expect(toast.dismiss).toHaveBeenCalledWith("component-styles")
})

it("shows the components as they come and back", async () => {
  show({ card: { elevation: "2" } })
  await userEvent.click(button("showOriginal"))
  expect(button("showingOriginal")).toHaveAttribute("aria-pressed", "true")
  expect(stored()).toEqual({ card: { elevation: "2" } })
  await userEvent.click(button("showingOriginal"))
  expect(button("showOriginal")).toBeInTheDocument()
})

it("has nothing to compare or reset while nothing is changed", () => {
  show()
  expect(button("showOriginal")).toBeDisabled()
  expect(button("resetAll")).toBeDisabled()
})

it("puts a wallpaper behind every picture, with the rules that go with it", async () => {
  const { container } = show({ card: { tonality: "glass" } })
  const stages = () => container.querySelectorAll("[data-component-stage=wallpaper]")
  expect(stages()).toHaveLength(0)
  expect(container.querySelector("style")).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole("radio", { name: "wallpaper" }))
  // The tiles and the large preview.
  expect(stages()).toHaveLength(28)
  expect(container.querySelector("style")).toHaveTextContent("data-component-stage")
})

it("opens the options in the gallery's place, and comes back to the picture", async () => {
  show()
  const gallery = tile("card").closest(".overflow-y-auto")
  const options = () => screen.getByTestId("component-inspector").closest(".overflow-y-auto")
  expect(gallery).not.toHaveClass("hidden")
  expect(options()).toHaveClass("hidden")
  await userEvent.click(tile("card"))
  expect(gallery).toHaveClass("hidden")
  expect(options()).not.toHaveClass("hidden")
  expect(button("backToAll")).toHaveFocus()
  await userEvent.click(button("backToAll"))
  expect(gallery).not.toHaveClass("hidden")
  expect(tile("card")).toHaveFocus()
})

it("leads to the pages that set the rest", async () => {
  show()
  await userEvent.click(button("intro"))
  expect(onOpenPanel).toHaveBeenCalledWith("style")
  await userEvent.click(button("composerNote"))
  expect(mockPush).toHaveBeenCalledWith(expect.stringContaining("section=conversation"))
  await userEvent.click(tile("card"))
  await userEvent.click(button("noWallpaper"))
  expect(onOpenPanel).toHaveBeenCalledWith("wallpaper")
})
