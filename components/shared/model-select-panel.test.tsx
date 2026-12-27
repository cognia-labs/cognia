/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import enMessages from "@/i18n/messages/en.json"
import { useSettingsStore } from "@/stores/settings"
import { useModelPickerPreferencesStore } from "@/stores/shared/model-picker-preferences-store"
import { ModelSelectPanel, type ModelSelectPanelProps } from "./model-select-panel"
import type { ModelProviderGroup } from "./model-select-rows"

jest.mock("@/lib/runtime/standalone-mode", () => ({
  ...jest.requireActual("@/lib/runtime/standalone-mode"),
  isStandaloneChatMode: () => true,
}))

let mockCoarsePointer = false
let mockNarrow = false
jest.mock("@/hooks/ui/use-pointer", () => ({
  ...jest.requireActual("@/hooks/ui/use-pointer"),
  useCoarsePointer: () => mockCoarsePointer,
}))
jest.mock("@/hooks/ui/use-mobile", () => ({ useIsMobile: () => mockNarrow }))

const ROW = 44
const VIEW = 300
const strings = enMessages.chat.composer.modelPicker

// jsdom lays nothing out: every row is one height, and scrolling moves.
beforeAll(() => {
  jest.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(VIEW)
  jest.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(ROW)
  jest.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return parseFloat(this.querySelector<HTMLElement>("[role=listbox]")?.style.height ?? "0")
  })
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    this.scrollTop = typeof options === "object" ? (options.top ?? 0) : 0
    fireEvent.scroll(this)
  }
})
afterAll(() => jest.restoreAllMocks())

const group = (size: number, over: Partial<ModelProviderGroup> = {}): ModelProviderGroup => ({
  providerId: "gw",
  providerName: "Gateway",
  models: Array.from({ length: size }, (_, index) => ({
    id: `model-${index}`,
    name: `Model ${index}`,
  })),
  ...over,
})

function renderPanel(props: Partial<ModelSelectPanelProps> = {}) {
  const onPickModel = jest.fn()
  const view = render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <ModelSelectPanel
        model=""
        provider="gw"
        hideProviderGroups
        leadingGroups={[group(20)]}
        onPickModel={onPickModel}
        {...props}
      />
    </NextIntlClientProvider>
  )
  return { ...view, onPickModel }
}

const search = () => screen.getByRole("combobox")
const press = (key: string, init: object = {}) => fireEvent.keyDown(search(), { key, ...init })
const type = (value: string) => fireEvent.change(search(), { target: { value } })
const highlighted = () => {
  const id = search().getAttribute("aria-activedescendant")
  return id ? document.getElementById(id) : null
}

beforeEach(() => {
  mockCoarsePointer = false
  mockNarrow = false
  useModelPickerPreferencesStore.setState({ favoriteModels: [], recentModels: [] })
})
afterEach(() => act(() => useSettingsStore.setState({ settings: undefined as never })))

describe("windowing", () => {
  it("mounts the same few rows for 100 and for 5,000 models", () => {
    const small = renderPanel({ leadingGroups: [group(100)] })
    const few = screen.getAllByRole("option").length
    small.unmount()
    renderPanel({ leadingGroups: [group(5_000)] })
    expect(screen.getAllByRole("option")).toHaveLength(few)
    expect(few).toBeLessThan(25)
  })

  it("tells assistive tech how long the list is and where a row sits in it", () => {
    renderPanel({ leadingGroups: [group(5_000)], model: "model-2500" })
    const row = screen.getByRole("option", { selected: true })
    expect(row).toHaveTextContent("Model 2500")
    expect(row).toHaveAttribute("aria-setsize", "5000")
    expect(row).toHaveAttribute("aria-posinset", "2501")
    expect(row).toHaveAttribute("aria-description", "Gateway")
  })

  it("opens at the active model once and leaves the user's scrolling alone", () => {
    const { rerender } = renderPanel({ leadingGroups: [group(500)], model: "model-250" })
    const list = screen.getByRole("listbox").parentElement!
    expect(list.scrollTop).toBeGreaterThan(200 * ROW)
    act(() => list.scrollTo({ top: 0 }))
    expect(screen.getByText("Model 0")).toBeInTheDocument()
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <ModelSelectPanel
          model="model-251"
          provider="gw"
          hideProviderGroups
          leadingGroups={[group(500)]}
          onPickModel={jest.fn()}
        />
      </NextIntlClientProvider>
    )
    expect(list.scrollTop).toBe(0)
  })
})

describe("keyboard", () => {
  it("keeps the active model on Enter, not the Auto row above it", () => {
    const onPickAuto = jest.fn()
    const { onPickModel } = renderPanel({ model: "model-3", onPickAuto })
    expect(highlighted()).toHaveTextContent("Model 3")
    press("Enter")
    expect(onPickAuto).not.toHaveBeenCalled()
    expect(onPickModel).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "gw" }),
      expect.objectContaining({ id: "model-3" })
    )
  })

  it("does nothing on Enter while no row is active", () => {
    const onPickAuto = jest.fn()
    const { onPickModel } = renderPanel({ onPickAuto })
    expect(highlighted()).toBeNull()
    press("Enter")
    expect(onPickAuto).not.toHaveBeenCalled()
    expect(onPickModel).not.toHaveBeenCalled()
  })

  it("walks past what is mounted and always names a mounted row", () => {
    const { onPickModel } = renderPanel({ leadingGroups: [group(500)] })
    for (let step = 0; step < 60; step += 1) press("ArrowDown")
    expect(highlighted()).toHaveTextContent("Model 59")
    press("PageDown")
    expect(highlighted()).toHaveTextContent("Model 65")
    press("End")
    expect(highlighted()).toHaveTextContent("Model 499")
    press("ArrowDown")
    expect(highlighted()).toHaveTextContent("Model 499")
    press("Home")
    expect(highlighted()).toHaveTextContent("Model 0")
    press("n", { ctrlKey: true })
    press("Enter")
    expect(onPickModel.mock.calls[0][1]).toMatchObject({ id: "model-1" })
  })

  it("keeps the highlighted row mounted after the list scrolled away from it", () => {
    renderPanel({ leadingGroups: [group(500)] })
    press("ArrowDown")
    act(() => screen.getByRole("listbox").parentElement!.scrollTo({ top: 300 * ROW }))
    expect(screen.getByText("Model 300")).toBeInTheDocument()
    expect(highlighted()).toHaveTextContent("Model 0")
  })

  it("skips rows that cannot be picked", () => {
    const models = [
      { id: "a", name: "A" },
      { id: "b", name: "B", disabled: true, disabledReason: "Retired" },
      { id: "c", name: "C" },
    ]
    renderPanel({ leadingGroups: [group(0, { models })] })
    press("ArrowDown")
    press("ArrowDown")
    expect(highlighted()).toHaveTextContent("C")
  })

  it("leaves Enter to an input method that is still composing", () => {
    const { onPickModel } = renderPanel({ model: "model-3" })
    press("Enter", { keyCode: 229 })
    expect(onPickModel).not.toHaveBeenCalled()
  })

  it("lets a filter, a star and a heading action take their own Enter", () => {
    const { onPickModel } = renderPanel({
      model: "model-1",
      leadingGroups: [
        group(3, { headingAction: <button type="button">Refresh models</button> }),
        group(0, {
          providerId: "eyes",
          models: [{ id: "see", name: "See", supportsVision: true }],
        }),
      ],
    })
    for (const name of [strings.capVision, "Refresh models", "Favorite Model 1"]) {
      fireEvent.keyDown(screen.getByRole("button", { name }), { key: "Enter" })
    }
    expect(onPickModel).not.toHaveBeenCalled()
  })
})

describe("focus", () => {
  const eyes = group(0, {
    models: [
      { id: "see", name: "See", supportsVision: true },
      { id: "blind", name: "Blind", supportsVision: false },
    ],
  })

  it.each([
    ["a wide window with a mouse", false, false, true],
    ["a narrow window with a mouse", true, false, true],
    ["a phone, where it would raise the keyboard over the list", true, true, false],
    ["a wide touch screen", false, true, false],
  ])("starts in the search box or not: %s", (_case, narrow, touch, focused) => {
    mockNarrow = narrow
    mockCoarsePointer = touch
    renderPanel()
    expect(document.activeElement === search()).toBe(focused)
  })

  it("stays in the search box when a filter is clicked, so the arrows and Enter go on", async () => {
    const user = userEvent.setup()
    const { onPickModel } = renderPanel({ leadingGroups: [eyes] })
    await user.click(screen.getByRole("button", { name: strings.capVision }))
    expect(screen.queryByText("Blind")).toBeNull()
    expect(search()).toHaveFocus()
    await user.keyboard("{ArrowDown}{Enter}")
    expect(onPickModel.mock.calls[0][1]).toMatchObject({ id: "see" })
  })

  it("returns to the search box when clearing the filters takes the button away", async () => {
    const user = userEvent.setup()
    renderPanel({ leadingGroups: [eyes] })
    await user.click(screen.getByRole("button", { name: strings.capVision }))
    await user.type(search(), "blind")
    await user.click(screen.getByRole("button", { name: strings.clearFilters }))
    expect(screen.getByText("Blind")).toBeInTheDocument()
    expect(search()).toHaveFocus()
  })
})

describe("search", () => {
  const openai: ModelProviderGroup = {
    providerId: "openai",
    providerName: "OpenAI",
    models: [
      { id: "gpt-5-mini", name: "GPT-5 mini" },
      { id: "gpt-5", name: "GPT-5" },
    ],
  }

  it("highlights the best match, so Enter takes it", () => {
    const { onPickModel } = renderPanel({ leadingGroups: [group(500), openai] })
    type("gpt5")
    expect(highlighted()).toHaveTextContent("GPT-5")
    press("Enter")
    expect(onPickModel.mock.calls[0][1]).toMatchObject({ id: "gpt-5" })
  })

  it("starts again at the top when the text changes", () => {
    renderPanel({ leadingGroups: [group(500)], model: "model-400" })
    type("model")
    expect(screen.getByRole("listbox").parentElement!.scrollTop).toBe(0)
    expect(screen.getByText("Model 0")).toBeInTheDocument()
  })

  it("says when nothing matches and leaves no empty heading behind", () => {
    renderPanel({ onPickAuto: jest.fn() })
    type("no such model")
    expect(screen.getByRole("status")).toHaveTextContent(strings.noMatchingModels)
    expect(screen.queryAllByTestId("model-group-heading")).toHaveLength(0)
    press("Enter")
  })
})

describe("a provider that needs setup", () => {
  beforeEach(() => {
    act(() =>
      useSettingsStore.setState({
        settings: {
          providerSettings: {
            anthropic: { enabled: false },
            openai: { enabled: true, discoveredModels: [{ id: "gpt-a", name: "GPT A" }] },
          },
          customProviders: [],
        },
      } as never)
    )
  })

  it("keeps a favorite under its heading, where it can be fixed or unstarred", () => {
    useModelPickerPreferencesStore.setState({ favoriteModels: ["openai:gpt-a"] })
    const onConfigureProvider = jest.fn()
    const { onPickModel } = renderPanel({
      hideProviderGroups: false,
      leadingGroups: [],
      onConfigureProvider,
    })
    const heading = screen.getByTestId("model-group-heading")
    expect(heading).toHaveTextContent("OpenAI")
    fireEvent.click(within(heading).getByRole("button", { name: strings.availability.configure }))
    expect(onConfigureProvider).toHaveBeenCalledWith("openai")

    fireEvent.click(screen.getByText("GPT A"))
    expect(onPickModel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Remove GPT A from favorites" }))
    expect(useModelPickerPreferencesStore.getState().favoriteModels).toEqual([])
  })
})

describe("where a model that is not listed can be added", () => {
  const settingsButton = () => screen.queryByRole("button", { name: strings.openProviderSettings })
  const configure = { hideProviderGroups: false, leadingGroups: [], onConfigureProvider: jest.fn() }
  beforeEach(() => {
    configure.onConfigureProvider.mockClear()
    act(() =>
      useSettingsStore.setState({
        settings: { customProviders: [{ id: "gw", name: "GW", enabled: true, models: ["m"] }] },
      } as never)
    )
  })

  it("is pointed to when a search finds nothing", () => {
    renderPanel(configure)
    expect(settingsButton()).toBeNull()
    type("no such model")
    expect(screen.getByRole("status")).toHaveTextContent(strings.addMissingModel)
    fireEvent.click(settingsButton()!)
    expect(configure.onConfigureProvider).toHaveBeenCalledWith()
  })

  it.each([
    ["the surface cannot open provider settings", { onConfigureProvider: undefined }],
    ["the list is the caller's own", { hideProviderGroups: true, leadingGroups: [group(3)] }],
  ])("is not mentioned when %s", (_case, props) => {
    renderPanel({ ...configure, ...props })
    type("no such model")
    expect(screen.getByRole("status")).toHaveTextContent(strings.noMatchingModels)
    expect(screen.queryByText(strings.addMissingModel)).toBeNull()
    expect(settingsButton()).toBeNull()
  })
})

describe("with no provider set up", () => {
  const button = () => screen.queryByRole("button", { name: strings.setUpProvider })
  beforeEach(() =>
    act(() =>
      useSettingsStore.setState({
        settings: { providerSettings: { anthropic: { enabled: false } }, customProviders: [] },
      } as never)
    )
  )

  it("offers the way to set one up", () => {
    const onConfigureProvider = jest.fn()
    renderPanel({ hideProviderGroups: false, leadingGroups: [], onConfigureProvider })
    expect(screen.getByText(strings.noProviders)).toBeInTheDocument()
    fireEvent.click(button()!)
    expect(onConfigureProvider).toHaveBeenCalledWith()
  })

  it("only says so where provider settings cannot be opened", () => {
    renderPanel({ hideProviderGroups: false, leadingGroups: [] })
    expect(screen.getByText(strings.noProviders)).toBeInTheDocument()
    expect(button()).toBeNull()
  })
})

describe("layout", () => {
  it("draws a section above its first group only", () => {
    const section = { id: "s", label: "Cognia models", notice: "Applies next message." }
    renderPanel({
      leadingGroups: [
        group(1, { providerId: "a", providerName: "A", section }),
        group(1, { providerId: "b", providerName: "B", section }),
      ],
    })
    expect(screen.getAllByText("Cognia models")).toHaveLength(1)
    expect(screen.getAllByTestId("model-group-heading").map((node) => node.textContent)).toEqual([
      "A",
      "B",
    ])
  })
})
