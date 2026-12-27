/**
 * @jest-environment jsdom
 */
import { useState } from "react"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { offeredModelIds } from "@cognia/provider-routing/provider-model-catalog"
import type { UserProviderSettings } from "@cognia/provider-types/provider"

import providers from "@/i18n/messages/en/providers.json"

import { listManagedModels, modelListSource, type ManagedModel } from "./managed-models"
import { ProviderModelsTab, type ProviderModelsTabProps } from "./provider-models-tab"
import type { ModelRefreshState } from "./use-provider-model-refresh"

const mockToast = jest.fn()
jest.mock("sonner", () => ({
  toast: Object.assign((...args: unknown[]) => mockToast(...args), { success: jest.fn() }),
}))

const strings = providers.modelsTab
const ROW = 48
const VIEW = 480

// jsdom lays nothing out: every row is one height, and scrolling moves.
beforeAll(() => {
  jest.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(VIEW)
  jest.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(ROW)
  jest.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(1_000_000)
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    const before = this.scrollTop
    this.scrollTop = typeof options === "object" ? (options.top ?? 0) : 0
    if (this.scrollTop !== before) this.dispatchEvent(new Event("scroll"))
  }
})
afterAll(() => jest.restoreAllMocks())

const row = (fields: Partial<UserProviderSettings> = {}): UserProviderSettings => ({
  providerId: "gw",
  enabled: true,
  defaultModel: "",
  discoveredModels: [
    { id: "alpha", name: "Alpha", supportsTools: true, supportsVision: true },
    { id: "beta", name: "Beta", supportsTools: true },
    { id: "gamma", name: "Gamma" },
  ],
  discoveredModelsLastFetched: Date.now() - 5 * 60_000,
  ...fields,
})

/** What the settings store holds after the last write. */
const stored = { row: row() }
const writes = jest.fn()

/** Keeps the row like the settings store does, so the page is seen after each write. */
function Host({
  initial,
  ...props
}: { initial: UserProviderSettings } & Partial<ProviderModelsTabProps>) {
  const [settings, setSettings] = useState(initial)
  return (
    <ProviderModelsTab
      providerId="gw"
      providerName="Gateway"
      models={listManagedModels("gw", settings)}
      settings={settings}
      source={modelListSource("gw", settings)}
      onSettingsChange={(patch) => {
        const fields = patch(stored.row)
        writes(fields)
        if (!fields) return
        stored.row = { ...stored.row, ...fields }
        setSettings(stored.row)
      }}
      refresh={{ status: "idle" }}
      onRefresh={jest.fn()}
      {...props}
    />
  )
}
function show(fields?: Partial<UserProviderSettings>, props?: Partial<ProviderModelsTabProps>) {
  stored.row = row(fields)
  return render(
    <NextIntlClientProvider locale="en" messages={{ providers }}>
      <Host initial={stored.row} {...props} />
    </NextIntlClientProvider>
  )
}

const offered = () => offeredModelIds("gw", stored.row)
const mode = () =>
  screen.getAllByRole("radio").find((option) => option.getAttribute("aria-checked") === "true")
    ?.textContent
const pickMode = (name: string) => fireEvent.click(screen.getByRole("radio", { name }))
const switchOf = (id: string) => screen.getByTestId(`model-switch-${id}`)
const rowIds = () =>
  screen.queryAllByTestId(/^model-row-/).map((entry) => entry.getAttribute("data-model-id"))
const publicModel = (id: string): ManagedModel => ({
  id,
  name: id,
  origin: "public",
  usable: true,
  metadata: {},
})

beforeEach(() => {
  writes.mockClear()
  mockToast.mockClear()
})

describe("which models are on", () => {
  it("says which of the three states is in force and moves between them", () => {
    show({ defaultModel: "beta" })
    expect(mode()).toBe("All")
    expect(screen.getByTestId("models-selection-state")).toHaveTextContent(
      strings.selectionHint.all
    )

    pickMode("None")
    expect(mode()).toBe("None")
    expect(offered()).toEqual([])
    expect(screen.getByTestId("models-selection-state")).toHaveTextContent(
      strings.selectionHint.none
    )
    for (const id of ["alpha", "beta", "gamma"]) expect(switchOf(id)).not.toBeChecked()

    pickMode("Chosen")
    expect(offered()).toEqual(["beta"])
    fireEvent.click(switchOf("alpha"))
    expect(screen.getByTestId("models-selection-state")).toHaveTextContent("2 models are on.")

    pickMode("All")
    expect(offered()).toEqual(["beta", "alpha", "gamma"])
    expect(stored.row.enabledModels).toBeUndefined()
  })

  it("moves from all to a chosen list when one model is switched off", () => {
    show()
    fireEvent.click(switchOf("alpha"))
    expect(mode()).toBe("Chosen")
    expect(offered()).toEqual(["beta", "gamma"])
    expect(switchOf("alpha")).not.toBeChecked()
  })

  it("reaches none by switching the last model off, and comes back", () => {
    show({ enabledModels: ["beta"] })
    fireEvent.click(switchOf("beta"))
    expect(mode()).toBe("None")
    expect(offered()).toEqual([])
    fireEvent.click(switchOf("gamma"))
    expect(mode()).toBe("Chosen")
    expect(offered()).toEqual(["gamma"])
  })

  it("keeps the default model on and says why", () => {
    show({ defaultModel: "alpha" })
    expect(switchOf("alpha")).toHaveAttribute("title", strings.defaultLocked)
    expect(within(screen.getByTestId("model-row-alpha")).getByText("Default")).toBeInTheDocument()
    fireEvent.click(switchOf("alpha"))
    expect(writes).not.toHaveBeenCalled()
    expect(switchOf("alpha")).toBeChecked()
  })

  it("switches only the models a filter shows", () => {
    show()
    expect(screen.queryByText(strings.switchShownOff)).toBeNull()
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "ALPHA" } })
    expect(rowIds()).toEqual(["alpha"])
    fireEvent.click(screen.getByText(strings.switchShownOff))
    expect(offered()).toEqual(["beta", "gamma"])
    fireEvent.click(screen.getByText(strings.switchShownOn))
    expect(offered()).toEqual(["beta", "gamma", "alpha"])
  })
})

describe("a chosen list that All clears", () => {
  const undo = () => act(() => mockToast.mock.calls[0][1].action.onClick())

  it("comes back with Undo", () => {
    show({ enabledModels: ["beta"] })
    pickMode("All")
    expect(stored.row.enabledModels).toBeUndefined()
    expect(mockToast.mock.calls[0][0]).toBe(
      "Gateway: every model is on. Your chosen list (1) was cleared."
    )
    undo()
    expect(offered()).toEqual(["beta"])
    expect(mode()).toBe("Chosen")
  })

  it("comes back as it was kept while everything was off", () => {
    show({ enabledModels: ["beta"], allModelsDisabled: true })
    pickMode("All")
    undo()
    expect(offered()).toEqual([])
    expect(stored.row.enabledModels).toEqual(["beta"])
  })

  it("does not replace what was chosen since", () => {
    show({ enabledModels: ["beta"] })
    pickMode("All")
    fireEvent.click(switchOf("alpha"))
    undo()
    expect(offered()).toEqual(["beta", "gamma"])
  })

  it("is not mentioned when there was none", () => {
    show()
    pickMode("None")
    pickMode("All")
    expect(mockToast).not.toHaveBeenCalled()
  })
})

describe("a model the provider does not list", () => {
  const add = (id: string) => {
    if (!screen.queryByTestId("models-add-id")) fireEvent.click(screen.getByTestId("models-add"))
    fireEvent.change(screen.getByLabelText(strings.addModelLabel), { target: { value: id } })
    fireEvent.click(screen.getByTestId("models-add-submit"))
  }

  it("can be added by its id, is offered at once and can be taken out again", () => {
    show()
    add(" my-deployment ")
    expect(offered().toSorted()).toEqual(["alpha", "beta", "gamma", "my-deployment"])
    expect(mode()).toBe("All")
    expect(screen.getByTestId("model-row-my-deployment")).toHaveTextContent(strings.addedByHand)
    expect(screen.getByTestId("models-add-id")).toHaveValue("")

    fireEvent.click(screen.getByRole("button", { name: "Remove my-deployment" }))
    expect(offered()).toEqual(["alpha", "beta", "gamma"])
    expect(stored.row.customModels).toBeUndefined()
  })

  it.each([
    ["my deployment", strings.addModelSpaces],
    ["alpha", strings.addModelTaken],
  ])("is refused with the reason: %s", (id, reason) => {
    show()
    add(id)
    expect(screen.getByTestId("models-add-id")).toHaveAccessibleDescription(reason)
    expect(writes).not.toHaveBeenCalled()
  })

  it("can be one that only the public catalog names", () => {
    show({}, { models: [publicModel("public-1")] })
    add("public-1")
    expect(stored.row.customModels).toEqual(["public-1"])
  })

  it("offers no removal for what the provider lists itself, nor for the default model", () => {
    show({ customModels: ["mine"], defaultModel: "mine" })
    expect(screen.getByTestId("model-row-mine")).toBeInTheDocument()
    expect(screen.queryAllByTestId(/^model-remove-/)).toHaveLength(0)
  })

  it("is typed in a custom provider's own form instead", () => {
    const onEditModels = jest.fn()
    show({}, { onEditModels })
    expect(screen.queryByTestId("models-add")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: strings.editModels }))
    expect(onEditModels).toHaveBeenCalled()
  })
})

describe("Auto", () => {
  const autoOf = (id: string) => screen.getByTestId(`model-auto-${id}`)

  it("keeps a model from Auto while it stays on for the user", () => {
    show()
    expect(autoOf("alpha")).toBeChecked()
    fireEvent.click(autoOf("alpha"))
    expect(stored.row.autoExcludedModels).toEqual(["alpha"])
    expect(autoOf("alpha")).not.toBeChecked()
    expect(switchOf("alpha")).toBeChecked()
    fireEvent.click(screen.getByRole("checkbox", { name: "Let Auto pick Alpha" }))
    expect(stored.row.autoExcludedModels).toBeUndefined()
  })

  it("offers no choice for a model that is off", () => {
    show({ enabledModels: ["beta"] })
    expect(autoOf("alpha")).toBeDisabled()
    expect(autoOf("alpha")).not.toBeChecked()
  })

  it("says when routing keeps it from the whole provider", () => {
    show({}, { autoBlocked: true })
    expect(screen.getByTestId("models-auto-blocked")).toHaveTextContent(strings.autoBlocked)
    expect(autoOf("alpha")).toBeDisabled()
  })
})

describe("where the list comes from", () => {
  const source = () => screen.getByTestId("models-source")

  it("tells the account's own list from the public catalog", () => {
    const checkedAt = Date.parse("2026-12-24T10:00:00Z")
    show({ discoveredModelsLastFetched: checkedAt })
    expect(source()).toHaveTextContent(
      "Listed by Gateway for your account. Checked 2026-12-24T10:00:00.000Z."
    )
    show({ discoveredModels: undefined })
    expect(screen.getAllByTestId("models-source")[1]).toHaveTextContent(
      "From the public catalog. Gateway has not been asked what your account can use."
    )
  })

  it("sets models only the public catalog has apart", () => {
    const models = [...listManagedModels("gw", row()), publicModel("public-1")]
    show({}, { models })
    expect(rowIds()).not.toContain("public-1")
    fireEvent.click(screen.getByText("1 more in the public catalog"))
    expect(screen.getByTestId("model-row-public-1")).toHaveTextContent(strings.publicOnly)
    expect(switchOf("public-1")).not.toBeChecked()
    fireEvent.click(switchOf("public-1"))
    expect(offered()).toEqual(["alpha", "beta", "gamma", "public-1"])
  })

  it("shows the public catalog when there is no other list", () => {
    show({ discoveredModels: undefined }, { models: [publicModel("public-1")] })
    expect(rowIds()).toEqual(["public-1"])
  })

  it("marks a model that is on but no longer listed", () => {
    show({ enabledModels: ["beta", "gone"], defaultModel: "old-default" })
    expect(screen.getByTestId("model-row-gone")).toHaveTextContent(strings.unlisted)
    expect(screen.getByTestId("model-row-old-default")).toHaveTextContent(strings.unlisted)
    expect(switchOf("old-default")).toBeChecked()
  })
})

describe("refresh", () => {
  it.each<[ModelRefreshState, string]>([
    [{ status: "done", result: { kind: "listed", added: 3 } }, "Refreshed. 3 new models."],
    [{ status: "done", result: { kind: "listed", added: 0 } }, "Refreshed. No new models."],
    [
      { status: "done", result: { kind: "not-asked", reason: "no-list", catalogUpdated: true } },
      "Gateway does not publish a list of models to ask for. Only the public catalog was updated.",
    ],
    [
      {
        status: "done",
        result: { kind: "not-asked", reason: "no-sign-in", catalogUpdated: false },
      },
      "This device has no key or account for Gateway, so it could not be asked.",
    ],
  ])("says what it did: %j", (refresh, text) => {
    show({}, { refresh })
    expect(screen.getByTestId("models-refresh-outcome")).toHaveTextContent(text)
  })

  it("shows the provider's refusal, and waits while it asks", () => {
    const onRefresh = jest.fn()
    show({}, { refresh: { status: "failed", message: "401 Unauthorized" }, onRefresh })
    expect(screen.getByTestId("models-refresh-failed")).toHaveTextContent(
      "Gateway did not give its list: 401 Unauthorized"
    )
    fireEvent.click(screen.getByTestId("models-refresh"))
    expect(onRefresh).toHaveBeenCalledTimes(1)
    show({}, { refresh: { status: "running" } })
    expect(screen.getAllByTestId("models-refresh")[1]).toBeDisabled()
  })

  it("is not the connection test", () => {
    const onRefresh = jest.fn()
    const onTestConnection = jest.fn()
    show({}, { onRefresh, onTestConnection })
    fireEvent.click(screen.getByTestId("models-tab-test-connection"))
    expect(onTestConnection).toHaveBeenCalledTimes(1)
    expect(onRefresh).not.toHaveBeenCalled()
  })
})

describe("filters", () => {
  it("requires every chosen capability and only offers the ones present", () => {
    show()
    expect(screen.queryByTestId("models-cap-filter-reasoning")).toBeNull()
    fireEvent.click(screen.getByTestId("models-cap-filter-tools"))
    expect(rowIds()).toEqual(["alpha", "beta"])
    fireEvent.click(screen.getByTestId("models-cap-filter-vision"))
    expect(rowIds()).toEqual(["alpha"])
    fireEvent.click(screen.getByText(strings.clearFilters))
    expect(rowIds()).toHaveLength(3)
  })

  it("shows the models that are on, while a list is chosen", () => {
    show({ enabledModels: ["beta"] })
    fireEvent.click(screen.getByText(strings.enabledOnly))
    expect(rowIds()).toEqual(["beta"])
    pickMode("All")
    expect(screen.queryByText(strings.enabledOnly)).toBeNull()
  })

  it("says so when nothing matches", () => {
    show()
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "zzz" } })
    expect(screen.getByText(strings.noModels)).toBeInTheDocument()
  })
})

describe("the comparison", () => {
  const compare = (keys: string[]) => ({
    keys,
    onToggle: jest.fn(),
    onOpen: jest.fn(),
    onClear: jest.fn(),
  })

  it("has no column without a selection to fill", () => {
    show()
    expect(screen.queryByTestId("model-compare-alpha")).toBeNull()
  })

  it("ticks this provider's rows and reports the qualified key", () => {
    const selection = compare(["gw:alpha", "openai:beta"])
    show({}, { compare: selection })
    expect(screen.getByTestId("model-compare-alpha")).toBeChecked()
    expect(screen.getByTestId("model-compare-beta")).not.toBeChecked()
    fireEvent.click(screen.getByTestId("model-compare-beta"))
    expect(selection.onToggle).toHaveBeenCalledWith("gw:beta")
    fireEvent.click(screen.getByTestId("models-compare-open"))
    expect(selection.onOpen).toHaveBeenCalled()
    fireEvent.click(screen.getByTestId("models-compare-clear"))
    expect(selection.onClear).toHaveBeenCalled()
  })

  it("takes two to four models", () => {
    const { unmount } = show({}, { compare: compare(["gw:alpha"]) })
    expect(screen.getByTestId("models-compare-open")).toBeDisabled()
    unmount()
    show({}, { compare: compare(["gw:alpha", "a:1", "a:2", "a:3"]) })
    expect(screen.getByTestId("model-compare-beta")).toBeDisabled()
    expect(screen.getByTestId("model-compare-alpha")).toBeEnabled()
  })
})

describe("a provider with thousands of models", () => {
  const many = (count: number) => ({
    discoveredModels: Array.from({ length: count }, (_, index) => ({ id: `m-${index}` })),
  })

  it("mounts what is in view, and tells a screen reader how many there are", () => {
    show(many(5000))
    expect(rowIds().length).toBeLessThan(40)
    const table = screen.getByRole("table")
    expect(table).toHaveAttribute("aria-rowcount", "5001")
    expect(screen.getByTestId("model-row-m-0")).toHaveAttribute("aria-rowindex", "2")
    expect(screen.getByText("5000 of 5000")).toBeInTheDocument()
    // A cell spanning the columns a phone hides would take their width from the name.
    const gaps = [...table.querySelectorAll<HTMLTableCellElement>("tbody tr[aria-hidden] td")]
    expect(gaps.map((cell) => cell.colSpan)).toEqual([1])
  })

  it("switches the right model after scrolling", () => {
    show(many(2000))
    act(() => screen.getByTestId("models-scroll").scrollTo({ top: 1000 * ROW }))
    expect(rowIds()).toContain("m-1000")
    expect(rowIds()).not.toContain("m-0")
    fireEvent.click(switchOf("m-1000"))
    expect(offered()).toHaveLength(1999)
    expect(offered()).not.toContain("m-1000")
  })

  it("moves between rows with the arrow keys, Home and End", () => {
    show(many(2000))
    act(() => switchOf("m-0").focus())
    fireEvent.keyDown(switchOf("m-0"), { key: "ArrowDown" })
    expect(switchOf("m-1")).toHaveFocus()
    fireEvent.keyDown(switchOf("m-1"), { key: "End" })
    expect(switchOf("m-1999")).toHaveFocus()
    fireEvent.keyDown(switchOf("m-1999"), { key: "ArrowDown" })
    expect(switchOf("m-1999")).toHaveFocus()
    fireEvent.keyDown(switchOf("m-1999"), { key: "Home" })
    expect(switchOf("m-0")).toHaveFocus()
  })

  it("stays on the same control, and on the row's switch where it is disabled", () => {
    show({ enabledModels: ["alpha", "beta"] })
    act(() => screen.getByTestId("model-auto-alpha").focus())
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" })
    expect(screen.getByTestId("model-auto-beta")).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" })
    expect(switchOf("gamma")).toHaveFocus()
  })

  it("keeps the focused row while the list scrolls away from it", () => {
    show(many(2000))
    act(() => switchOf("m-3").focus())
    act(() => screen.getByTestId("models-scroll").scrollTo({ top: 1000 * ROW }))
    expect(rowIds()).toContain("m-1000")
    expect(switchOf("m-3")).toHaveFocus()
  })
})
