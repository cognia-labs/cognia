/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"

import providers from "@/i18n/messages/en/providers.json"

import { CustomProviderModelList } from "./custom-provider-model-list"

const ROW = 54

// jsdom lays nothing out: every row is one height, and scrolling moves.
beforeAll(() => {
  jest.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(ROW)
  Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
    this.scrollTop = typeof options === "object" ? (options.top ?? 0) : 0
    fireEvent.scroll(this)
  }
})
afterAll(() => jest.restoreAllMocks())

function show(props: Partial<Parameters<typeof CustomProviderModelList>[0]> = {}) {
  const spies = { onSetDefault: jest.fn(), onRemove: jest.fn(), onMetadataChange: jest.fn() }
  render(
    <NextIntlClientProvider locale="en" messages={{ providers }}>
      <CustomProviderModelList
        models={[{ id: "alpha", name: "Alpha", contextLength: 8000 }, { id: "beta" }]}
        defaultModel="alpha"
        metadata={{}}
        {...spies}
        {...props}
      />
    </NextIntlClientProvider>
  )
  return spies
}
const many = Array.from({ length: 5_000 }, (_, index) => ({ id: `m-${index}` }))
const button = (name: string) => screen.getByRole("button", { name })

it("builds the rows in view and says how many there are", () => {
  show({ models: many })
  const rows = screen.getAllByRole("listitem")
  expect(rows.length).toBeLessThan(30)
  expect(rows[1]).toHaveAttribute("aria-setsize", "5000")
  expect(rows[1]).toHaveAttribute("aria-posinset", "2")
})

it("keeps the row that is being edited while the list scrolls away from it", () => {
  const { onMetadataChange } = show({ models: many })
  fireEvent.click(button("Settings for m-1"))
  const field = screen.getByLabelText(providers.contextLength)
  act(() => field.focus())
  act(() => screen.getByTestId("custom-provider-models").scrollTo({ top: 3000 * ROW }))
  expect(screen.getByRole("button", { name: "m-3000" })).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "m-0" })).toBeNull()
  expect(field).toHaveFocus()
  fireEvent.change(field, { target: { value: "64000" } })
  expect(onMetadataChange).toHaveBeenCalledWith("m-1", { contextLength: 64000 })
})

it("marks the default model and takes another", () => {
  const { onSetDefault } = show()
  expect(button("Alpha (default)")).toHaveAttribute("aria-pressed", "true")
  fireEvent.click(button("beta"))
  expect(onSetDefault).toHaveBeenCalledWith("beta")
})

it("takes a model out", () => {
  const { onRemove } = show()
  fireEvent.click(button("Remove beta"))
  expect(onRemove).toHaveBeenCalledWith("beta")
})

it("shows the user's value over the provider's, and a cleared field as unknown", () => {
  const { onMetadataChange } = show({
    metadata: { alpha: { id: "alpha", maxOutputTokens: 512, pricing: { completionPer1M: 2 } } },
  })
  fireEvent.click(button("Settings for Alpha"))
  expect(screen.getByLabelText(providers.contextLength)).toHaveValue(8000)
  const output = screen.getByLabelText(providers.maxOutputTokens)
  expect(output).toHaveValue(512)
  fireEvent.change(output, { target: { value: "" } })
  expect(onMetadataChange).toHaveBeenCalledWith("alpha", { maxOutputTokens: undefined })
  fireEvent.change(screen.getByLabelText(providers.inputPricing), { target: { value: "0.25" } })
  expect(onMetadataChange).toHaveBeenCalledWith("alpha", {
    pricing: { promptPer1M: 0.25, completionPer1M: 2 },
  })
})
